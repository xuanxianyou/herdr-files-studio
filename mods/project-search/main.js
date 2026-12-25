// Project-wide search and replace overlay.
// Opened by files-studio with props { root, on }; opened directly it falls back
// to the focused pane's folder like the Files mod.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import * as fs from "fs/promises";
import { createHash } from "crypto";
import {
  exec, readTextFile, writeTextFile, props, closeOverlay, setShared,
  theme, settings, spaces, panes, focused, appHome, home, checking,
} from "herdr";
import {
  rgArgs, grepArgs, parseRgJson, parseGrepOutput, validateQuery, replacePlan,
  joinRoot, snippetSegments, describeRgError, messageOf, MAX_MATCHES_PER_FILE,
  searchRunToken, searchPidFile, searchWrapArgs, searchCancelArgs, isMissingCommand,
} from "./search-core.js";

const DEBOUNCE_MS = 250;
const SEARCH_TIMEOUT = 30_000;
const WRITE_TIMEOUT = 30_000;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

export default class ProjectSearch extends View {
  init(_props, cx) {
    this.closed = false;
    const p = props() ?? {};
    this.overlay = p.overlay ?? null;
    this.givenRoot = typeof p.root === "string" && p.root.trim() ? p.root.trim() : null;
    this.givenOn = typeof p.on === "string" && p.on ? p.on : null;
    this.detectRoot();

    // Optional props let a deep link (or a screenshot test) open with a search ready.
    const initialQuery = typeof p.query === "string" ? p.query : "";
    this.queryInput = InputState.new({ placeholder: "Search project…", value: initialQuery });
    this.replaceInput = InputState.new({ placeholder: "Replace with… (empty deletes)", value: typeof p.replacement === "string" ? p.replacement : "" });
    this.caseSensitive = p.caseSensitive === true;
    this.regex = p.regex === true;
    this.queryFocused = false;
    this.replaceFocused = false;
    this.seq = 0; // bumped on every query/option change; stale searches ignore their result
    this.searching = false;
    this.searchRunning = false;
    this.searchTimer = null;
    this.searchTask = null;
    this.pendingSearch = null;
    this.activeSearch = null;
    this.runCounter = 0;
    this.error = null;
    this.result = null;
    this.confirm = null; // snapshot taken when Replace All… is pressed
    this.replacing = false;
    this.replaceReport = null;
    this.hcPath = null;
    this.selected = null; // index into the flattened result rows, moved with ↑/↓
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();

    this.queryInput.on("change", (_e, cx) => {
      this.confirm = null;
      this.replaceReport = null;
      this.scheduleSearch(cx, DEBOUNCE_MS);
    });
    this.queryInput.on("submit", (_e, cx) => this.submitQuery(cx));
    this.queryInput.on("focus", (_e, cx) => { this.queryFocused = true; cx.notify(); });
    this.queryInput.on("blur", (_e, cx) => { this.queryFocused = false; cx.notify(); });
    this.replaceInput.on("change", (_e, cx) => {
      if (this.confirm) { this.confirm = null; cx.notify(); }
    });
    this.replaceInput.on("submit", (_e, cx) => {
      if (this.root && this.queryInput.value().trim()) this.scheduleSearch(cx, 0);
    });
    this.replaceInput.on("focus", (_e, cx) => { this.replaceFocused = true; cx.notify(); });
    this.replaceInput.on("blur", (_e, cx) => { this.replaceFocused = false; cx.notify(); });

    if (checking()) return;
    this.focusQuery();
    cx.timer.after(80, () => this.focusQuery());
    if (initialQuery.trim() && this.root) this.scheduleSearch(cx, 80);
  }

  async close() {
    // In-flight searches/replacements may outlive the view; stop them touching
    // released InputStates or writing files after the user closed the dialog.
    this.closed = true;
    this.seq++;
    this.searchTimer?.cancel?.();
    this.searchTimer = null;
    this.pendingSearch = null;
    this.searchRunning = false;
    // Kill the running rg/grep at the OS level on its machine (Task.cancel alone
    // would leave the subprocess and its promise hanging until timeout).
    const cancelling = this.cancelActiveSearch();
    try { this.queryInput.release(); } catch {}
    try { this.replaceInput.release(); } catch {}
    try { this.scroll.release(); } catch {}
    await cancelling;
  }

  focusQuery() {
    try { this.queryInput.focus(); } catch {}
  }

  // Same rule as Files: a mod pane uses the active space's folder; a terminal
  // block focused on another machine uses that machine.
  detectRoot() {
    if (this.givenRoot) {
      this.root = this.givenRoot;
      this.on = this.givenOn;
      return;
    }
    const space = spaces().find((s) => s.active), f = focused();
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    const on = f?.pane === null
      ? (f?.terminal?.includes("/") ? f.terminal.split("/")[0] : null)
      : space?.machine ?? null;
    this.root = pane?.cwd || f?.cwd || space?.folder || null;
    this.on = on ?? null;
  }

  // ---- search -------------------------------------------------------------

  scheduleSearch(cx, delay) {
    if (this.closed || !this.root) return;
    this.searchTimer?.cancel?.();
    this.searchTimer = null;
    this.pendingSearch = null;
    const token = ++this.seq;
    // A newer query/option change makes the active search obsolete: kill its
    // process now so the pending query starts promptly instead of waiting 30s.
    if (this.searchRunning) this.cancelActiveSearch();
    const query = this.queryInput.value();
    this.confirm = null;
    this.selected = null;
    if (!query.trim()) {
      this.result = null;
      this.error = null;
      this.searching = false;
      cx.notify();
      return;
    }
    this.searching = true;
    this.error = null;
    cx.notify();
    const options = { regex: this.regex, caseSensitive: this.caseSensitive };
    const launch = (cx) => {
      this.searchTimer = null;
      if (this.closed || token !== this.seq) return;
      this.enqueueSearch(cx, token, query, options);
    };
    if (delay > 0) this.searchTimer = cx.timer.after(delay, launch);
    else launch(cx);
  }

  // Single-flight search: at most one rg/grep pipeline runs at a time. Newer
  // queries replace the pending slot; the latest one starts when the running
  // search finishes, so rapid typing never spawns overlapping processes.
  enqueueSearch(cx, token, query, options) {
    if (this.closed) return;
    if (this.searchRunning) {
      this.pendingSearch = { token, query, options };
      if (this.activeSearch) this.cancelActiveSearch();
      return;
    }
    this.startSearchTask(cx, token, query, options);
  }

  // True OS-level cancellation for the active rg/grep run. The wrapper wrote
  // its shell + child PIDs to a per-run file on the same machine; the cancel
  // script kills both and removes the file. Unique run ids make a late cancel
  // unable to hit a later query.
  cancelActiveSearch() {
    const run = this.activeSearch;
    if (!run) return Promise.resolve();
    this.activeSearch = null;
    return this.cancelSearchRun(run);
  }

  async cancelSearchRun(run) {
    if (!run?.pidFile) return;
    try {
      await exec("sh", searchCancelArgs(run.pidFile), { on: run.on ?? null, timeout: 5000 });
    } catch { /* best effort; the old exec still settles on its own */ }
    if (this.activeSearch === run) this.activeSearch = null;
  }

  // Launch rg/grep through the cancellable sh wrapper, recording the PID file
  // on the target machine. Throws on exec timeout/launch failure.
  async runCommand(command, args, token = null) {
    const current = () => !this.closed && (token === null || token === this.seq);
    if (!current()) throw new Error("Search cancelled");
    const runId = searchRunToken(++this.runCounter, Date.now(), Math.random);
    const on = this.on ?? null;
    let pidFile = searchPidFile(runId, on, on ? "/tmp" : appHome());
    if (!on) {
      const dir = pidFile.slice(0, pidFile.lastIndexOf("/"));
      try { await fs.mkdir(dir, { recursive: true }); }
      catch { pidFile = searchPidFile(runId, "tmp", appHome()); }
    }
    // A newer query/close may have arrived during the mkdir await.
    if (!current()) throw new Error("Search cancelled");
    const run = { id: runId, command, on, pidFile };
    this.activeSearch = run;
    try {
      return await exec("sh", searchWrapArgs(pidFile, command, args), {
        cwd: this.root, on, timeout: SEARCH_TIMEOUT,
      });
    } catch (e) {
      if (this.activeSearch === run) await this.cancelSearchRun(run);
      throw e;
    } finally {
      if (this.activeSearch === run) this.activeSearch = null;
    }
  }

  startSearchTask(cx, token, query, options) {
    if (this.closed) return;
    this.searchRunning = true;
    this.searchTask = cx.spawn(async (cx) => {
      try {
        await this.runSearch(cx, token, query, options);
      } finally {
        this.searchTask = null;
        this.searchRunning = false;
        const next = this.pendingSearch;
        this.pendingSearch = null;
        if (!this.closed && next && next.token === this.seq) {
          this.startSearchTask(cx, next.token, next.query, next.options);
        }
      }
    });
  }

  async runSearch(cx, token, query, options) {
    const current = () => !this.closed && token === this.seq;
    try {
      const check = validateQuery(query, options);
      if (!check.ok) {
        this.failSearch(token, check.message, cx);
        return;
      }
      let raw = null, engine = "rg", warning = null;
      let rgUnavailable = null;
      try {
        const r = await this.runCommand("rg", rgArgs(query, options), token);
        if (!current()) return;
        if (isMissingCommand(r)) {
          // rg is missing on this machine: fall back to grep (the remote case).
          rgUnavailable = new Error(String(r.stderr || r.stdout || "rg: command not found").trim());
        } else if (r.code === 0 || r.code === 1) {
          raw = parseRgJson(r.stdout, query, options);
        } else {
          const message = describeRgError(r.stderr, r.code);
          if (r.stdout.trim()) {
            raw = parseRgJson(r.stdout, query, options);
            warning = message;
          } else {
            this.failSearch(token, message, cx);
            return;
          }
        }
      } catch (rgError) {
        if (!current()) return;
        rgUnavailable = rgError;
      }
      if (rgUnavailable) {
        engine = "grep";
        let g;
        try {
          g = await this.runCommand("grep", grepArgs(query, options), token);
        } catch (grepError) {
          if (!current()) return;
          this.failSearch(token, `Cannot search: ${messageOf(grepError)} (ripgrep: ${messageOf(rgUnavailable)})`, cx);
          return;
        }
        if (!current()) return;
        if (isMissingCommand(g)) {
          this.failSearch(token, `Cannot search: grep not found (ripgrep: ${messageOf(rgUnavailable)})`, cx);
          return;
        }
        if (g.code === 0 || g.code === 1) {
          raw = parseGrepOutput(g.stdout, query, options);
        } else {
          this.failSearch(token, `grep failed: ${(g.stderr || "").trim() || `exit code ${g.code}`}`, cx);
          return;
        }
      }
      if (!current()) return;
      this.result = { ...raw, query, options, engine, warning };
      this.selected = null;
      this.error = null;
      this.searching = false;
      cx.notify();
    } catch (e) {
      if (current()) this.failSearch(token, messageOf(e), cx);
    }
  }

  submitQuery(cx) {
    const hit = this.selectedHit();
    if (hit && this.resultsFresh()) {
      this.openMatch(hit.group, hit.match);
      return;
    }
    this.scheduleSearch(cx, 0);
  }

  // ---- keyboard navigation ------------------------------------------------

  flatMatches() {
    const out = [];
    for (const group of this.result?.groups ?? []) {
      for (const match of group.matches) out.push({ group, match });
    }
    return out;
  }

  selectedHit() {
    if (!this.result || this.selected === null || this.selected === undefined) return null;
    return this.flatMatches()[this.selected] ?? null;
  }

  onKey(e, cx) {
    if (this.replaceFocused) return; // keys belong to the replacement field
    const key = e.key;
    if (key === "down" || key === "up") {
      const flat = this.flatMatches();
      if (!flat.length) return;
      const at = this.selected;
      let next;
      if (at === null || at === undefined || at < 0 || at >= flat.length) {
        next = key === "down" ? 0 : flat.length - 1;
      } else {
        next = key === "down" ? Math.min(flat.length - 1, at + 1) : Math.max(0, at - 1);
      }
      this.selected = next;
      this.revealSelected();
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (key === "enter") {
      const hit = this.selectedHit();
      if (hit && this.resultsFresh()) {
        cx.stop_propagation();
        this.openMatch(hit.group, hit.match);
      }
    }
  }

  // Direct-child index of the selected match row in #ps-results (file headers count).
  selectedChildIndex() {
    if (!this.result || this.selected === null || this.selected === undefined) return null;
    const offset = this.resultsRowOffset();
    let child = 0, seen = 0;
    for (const group of this.result.groups) {
      child++; // file header row
      for (let i = 0; i < group.matches.length; i++) {
        if (seen === this.selected) return offset + child;
        seen++;
        child++;
      }
    }
    return null;
  }

  revealSelected() {
    const child = this.selectedChildIndex();
    if (child !== null) {
      try { this.scroll.scroll_to_item(child); } catch {}
    }
  }

  failSearch(token, message, cx) {
    if (token !== this.seq) return;
    this.error = message;
    this.result = null;
    this.searching = false;
    cx.notify();
  }

  toggleCase(cx) {
    this.caseSensitive = !this.caseSensitive;
    this.confirm = null;
    if (this.queryInput.value().trim()) this.scheduleSearch(cx, 0);
    else cx.notify();
  }

  toggleRegex(cx) {
    this.regex = !this.regex;
    this.confirm = null;
    if (this.queryInput.value().trim()) this.scheduleSearch(cx, 0);
    else cx.notify();
  }

  optionsNow() {
    return { regex: this.regex, caseSensitive: this.caseSensitive };
  }

  resultsFresh(result = this.result) {
    if (!result) return false;
    const options = this.optionsNow();
    return result.query === this.queryInput.value()
      && result.options.regex === options.regex
      && result.options.caseSensitive === options.caseSensitive;
  }

  canReplace() {
    return Boolean(
      this.root && this.result && !this.searching && !this.replacing && !this.confirm
      && !this.error && this.result.totalMatches > 0 && this.result.files.length > 0
      && this.resultsFresh(),
    );
  }

  // ---- replace ------------------------------------------------------------

  askReplace(cx) {
    if (!this.canReplace()) return;
    const r = this.result;
    this.confirm = {
      query: r.query,
      options: { ...r.options },
      replacement: this.replaceInput.value(),
      matches: r.totalMatches,
      files: r.files.length,
      fileList: [...r.files],
    };
    cx.notify();
  }

  cancelReplace(cx) {
    this.confirm = null;
    cx.notify();
  }

  doReplace(cx) {
    const plan = this.confirm;
    if (!plan || this.replacing) return;
    this.confirm = null;
    this.replacing = true;
    this.error = null;
    this.replaceReport = { line: "Replacing…", details: [], failed: false };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.replaceAll(cx, plan);
      } catch (e) {
        if (!this.closed) this.replaceReport = { line: `Replace failed: ${messageOf(e)}`, details: [], failed: true };
      } finally {
        this.replacing = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  async replaceAll(cx, plan) {
    const root = this.root, on = this.on;
    if (this.closed) return;
    if (on && !(await this.findHc())) {
      if (this.closed) return;
      this.replaceReport = {
        line: `Replace failed: hc not found on PATH or in ~/.local/bin; cannot write files on ${on}`,
        details: [],
        failed: true,
      };
      cx.notify();
      return;
    }
    const skipped = { unreadable: 0, binary: 0, tooLarge: 0, noMatches: 0 };
    const failed = [];
    let replaced = 0, filesChanged = 0;
    for (const rel of plan.fileList) {
      if (this.closed) return;
      const abs = joinRoot(root, rel);
      let text;
      try {
        text = await readTextFile(abs, { on });
      } catch {
        skipped.unreadable++;
        continue;
      }
      if (text === null) { skipped.unreadable++; continue; }
      if (this.closed) return;
      const step = replacePlan(text, plan.query, plan.options, plan.replacement);
      if (step.skip) {
        if (step.skip === "unreadable") skipped.unreadable++;
        else if (step.skip === "binary") skipped.binary++;
        else if (step.skip === "too large") skipped.tooLarge++;
        else skipped.noMatches++;
        continue;
      }
      try {
        if (this.closed) return;
        if (on) {
          await this.writeRemote(abs, step.text, text);
          // Written through an atomic compare-and-swap on the remote side; read
          // once more to catch a later edit or a transport surprise.
          const after = await readTextFile(abs, { on }).catch(() => null);
          if (after !== null && after !== step.text) {
            failed.push({ path: rel, reason: "written, but a fresh read differs" });
            continue;
          }
        } else {
          // CAS: writeTextFile rejects when the file changed since the read above.
          await writeTextFile(abs, step.text, text);
        }
        replaced += step.count;
        filesChanged++;
      } catch (e) {
        failed.push({ path: rel, reason: messageOf(e) });
      }
    }
    if (this.closed) return;
    const parts = [`Replaced ${plural(replaced, "match", "matches")} in ${plural(filesChanged, "file")}`];
    const skipParts = [];
    if (skipped.unreadable) skipParts.push(`${skipped.unreadable} unreadable or missing`);
    if (skipped.binary) skipParts.push(`${skipped.binary} binary`);
    if (skipped.tooLarge) skipParts.push(`${skipped.tooLarge} too large`);
    if (skipped.noMatches) skipParts.push(`${skipped.noMatches} no longer matching or unchanged`);
    if (failed.length) skipParts.push(`${failed.length} failed`);
    let line = parts.join("");
    if (skipParts.length) line += ` · skipped ${skipParts.join(", ")}`;
    const details = failed.slice(0, 5).map((f) => `${f.path}: ${f.reason}`);
    if (failed.length > 5) details.push(`… and ${failed.length - 5} more failed`);
    this.replaceReport = { line, details, failed: failed.length > 0 };
    cx.notify();
    // Refresh the result list for the new contents (keeps the report visible).
    // Read the InputState only after checking that close() has not released it.
    if (!this.closed && this.root && this.queryInput.value().trim()) this.scheduleSearch(cx, 0);
  }

  async findHc() {
    if (this.hcPath) return this.hcPath;
    let found = null;
    try {
      const r = await exec("sh", ["-c", "command -v hc || which hc"], { timeout: 5000 });
      if (r.code === 0) found = r.stdout.trim().split("\n").find((line) => line.startsWith("/")) ?? null;
    } catch {}
    if (!found) {
      const userHome = home();
      const candidates = [userHome ? `${userHome}/.local/bin/hc` : null, "/opt/homebrew/bin/hc", "/usr/local/bin/hc"].filter(Boolean);
      for (const candidate of candidates) {
        try { if (await fs.readFile(candidate).then(() => true, () => false)) { found = candidate; break; } } catch {}
      }
    }
    if (found) this.hcPath = found;
    return found;
  }

  // Remote writes go through hc with stdin redirected from a temp file in appHome;
  // file text never passes through a shell argument.
  async writeRemote(absPath, text, before) {
    const hc = await this.findHc();
    if (!hc) throw new Error("hc not found on PATH (also checked ~/.local/bin/hc); cannot write on " + this.on);
    const dir = `${appHome()}/data/project-search`;
    await fs.mkdir(dir, { recursive: true });
    const temp = `${dir}/write-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    const remoteTmp = `${absPath}.files-studio-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    await fs.writeFile(temp, text);
    let swapped = false;
    try {
      const w = await exec("sh", [
        "-c", '"$1" file write --on "$2" "$3" < "$4"', "project-search", hc, this.on, remoteTmp, temp,
      ], { timeout: WRITE_TIMEOUT });
      if (w.code !== 0) throw new Error((w.stderr || w.stdout || `hc exited with code ${w.code}`).trim());
      // Compare-and-swap on the machine: only replace when the file still has
      // the hash of `before`; fail closed otherwise. Never shell-interpolate text.
      const expected = sha256(before);
      const PY = [
        "import hashlib,os,stat,sys",
        "expected,path,tmp=sys.argv[1:4]",
        "h=hashlib.sha256(open(path,'rb').read()).hexdigest()",
        "if h!=expected:",
        "    os.unlink(tmp) if os.path.exists(tmp) else None",
        "    sys.stderr.write('the file changed on disk since it was read')",
        "    sys.exit(1)",
        "try: os.chmod(tmp, stat.S_IMODE(os.stat(path).st_mode))",
        "except OSError: pass",
        "os.replace(tmp,path)",
      ].join("\n");
      let cas;
      try {
        cas = await exec("python3", ["-c", PY, expected, absPath, remoteTmp], { on: this.on, timeout: WRITE_TIMEOUT });
      } catch {
        const SH = 'set -e; f=$1; e=$2; t=$3; if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum "$f" | cut -d" " -f1); elif command -v shasum >/dev/null 2>&1; then h=$(shasum -a 256 "$f" | cut -d" " -f1); else echo "no sha256 tool on this machine" >&2; exit 4; fi; if [ "$h" != "$e" ]; then rm -f "$t"; echo "the file changed on disk since it was read" >&2; exit 1; fi; chmod --reference="$f" "$t" 2>/dev/null || true; mv -f "$t" "$f"';
        cas = await exec("sh", ["-c", SH, "cas", absPath, expected, remoteTmp], { on: this.on, timeout: WRITE_TIMEOUT });
      }
      if (cas.code !== 0) throw new Error((cas.stderr || cas.stdout || `compare-and-swap failed with code ${cas.code}`).trim());
      swapped = true;
    } finally {
      if (!swapped && this.on) await exec("rm", ["-f", remoteTmp], { on: this.on }).catch(() => {});
      await fs.unlink(temp).catch(() => {});
    }
  }

  // ---- results ------------------------------------------------------------

  openMatch(group, match) {
    if (this.closed || this.replacing) return;
    setShared("files-studio.open", {
      root: this.root,
      on: this.on,
      path: group.path,
      line: match.line,
      column: match.column,
      length: match.length,
      nonce: Date.now(),
    });
    if (this.overlay) closeOverlay(this.overlay);
  }

  summaryText() {
    if (this.error) return this.error;
    if (this.replacing) return "Replacing…";
    if (this.searching) return "Searching…";
    const r = this.result;
    if (!r) return this.root ? "Type to search this folder." : "No folder to search.";
    if (!r.totalMatches) return `No matches${r.engine === "grep" ? " (grep)" : ""}`;
    let text = `${plural(r.totalMatches, "match", "matches")} in ${plural(r.totalFiles, "file")}`;
    if (r.truncated) text += ` · showing first ${r.shown}`;
    if (r.perFileCapped) text += ` · max ${MAX_MATCHES_PER_FILE} lines/file`;
    if (r.engine !== "rg") text += ` · ${r.engine}`;
    return text;
  }

  button(id, label, kind, enabled, onClick) {
    const t = theme();
    const bg = !enabled ? t.raised : kind === "primary" ? t.solid : kind === "danger" ? t.blocked : t.raised;
    const fg = !enabled ? t.dim : kind === "primary" ? t.solid_foreground : kind === "danger" ? t.background : t.foreground;
    return h_flex().id(id).h(30).px(12).flex_none().items_center().justify_center().rounded(7).border_1()
      .border_color(!enabled || kind === "plain" ? t.input : bg).bg(bg).text_color(fg).text_size(12).font_medium()
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)))
      .child(label);
  }

  inputBox(id, state, focused) {
    const t = theme();
    return div().id(id).flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1()
      .border_color(focused ? t.accent : t.input).bg(t.background).cursor_text()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Input.new(state).h_full().text_size(12.5).text_color(t.foreground));
  }

  toggle(id, label, active, onClick) {
    const t = theme();
    return h_flex().id(id).h(32).px(10).flex_none().items_center().justify_center().rounded(8).border_1()
      .border_color(active ? t.accent : t.input).bg(active ? t.selected : t.raised)
      .text_color(active ? t.foreground : t.muted).text_size(12).font_medium().cursor_pointer()
      .hover((s) => s.bg(active ? t.selected : t.hover))
      .on_click((_e, cx) => onClick(cx)).child(label);
  }

  matchRow(group, match, index, t, mono, codeSize, snippetChars) {
    const segments = snippetSegments(match.text, match.ranges, snippetChars);
    return h_flex().id(`ps-match-${index}`).flex_none().gap(8).items_center().px(8).py(2).rounded(6)
      .cursor_pointer().when(this.selected === index, (el) => el.bg(t.hover)).hover((s) => s.bg(t.hover))
      .on_click(() => this.openMatch(group, match))
      .child(div().w(44).flex_none().text_right().text_size(11).text_color(t.dim).child(String(match.line)))
      .child(h_flex().flex_1().min_w(0).overflow_hidden().items_center().font_family(mono).text_size(codeSize).text_color(t.foreground)
        .children(segments.map((seg) => div().flex_none()
          .when(seg.match, (el) => el.bg(t.selected).font_semibold())
          .child(seg.text))));
  }

  resultRows(t, mono, codeSize, snippetChars) {
    const out = [];
    if (!this.result) return out;
    let row = 0;
    for (const [gi, group] of this.result.groups.entries()) {
      const parts = group.path.split("/");
      const name = parts.pop() ?? group.path;
      const dir = parts.length ? `${parts.join("/")}/` : "";
      out.push(h_flex().id(`ps-file-${gi}`).mt(6).flex_none().gap(6).items_center().px(8).py(4).rounded(6).bg(t.surface)
        .child(h_flex().flex_1().min_w(0).items_center().truncate().text_size(12)
          .child(div().truncate().text_color(t.dim).child(dir))
          .child(div().flex_none().truncate().text_color(t.foreground).font_medium().child(name)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(group.matches.length))));
      for (const match of group.matches) {
        out.push(this.matchRow(group, match, row++, t, mono, codeSize, snippetChars));
      }
    }
    if (this.result.truncated) {
      out.push(div().mt(8).px(8).py(4).text_size(11).text_color(t.dim)
        .child(`Showing the first ${this.result.shown} of ${this.result.totalMatches} matches; refine the query to see the rest.`));
    }
    if (this.result.perFileCapped) {
      out.push(div().px(8).py(2).text_size(11).text_color(t.ansi3)
        .child(`Some files reached the per-file limit (${MAX_MATCHES_PER_FILE} matching lines); refine the query for full coverage there.`));
    }
    return out;
  }

  resultsRowOffset() {
    const res = this.result;
    if (!this.root) return 1; // empty state
    if (!res && !this.searching && !this.error) return 1; // help text
    let n = 0;
    if (res && !res.groups.length && !this.searching) n++;
    if (res && this.searching) n++;
    return n;
  }

  resultChildren(t, mono, codeSize, snippetChars) {
    const children = [];
    const res = this.result;
    if (!this.root) {
      children.push(v_flex().p(14).gap(10).items_start()
        .child(div().text_size(12.5).text_color(t.muted)
          .child("No folder to search. Open Project Search from Files, or focus a terminal in a space, then try again."))
        .child(this.button("ps-retry", "Detect folder again", "plain", true, (cx) => {
          this.detectRoot();
          this.error = null;
          cx.notify();
        })));
    } else if (!res && !this.searching && !this.error) {
      children.push(div().p(10).text_size(11.5).text_color(t.dim)
        .child("Search this folder for text. Turn on Aa for case-sensitive matching, or .* to use a regular expression."));
    } else {
      if (res && !res.groups.length && !this.searching) {
        children.push(div().p(10).text_size(12).text_color(t.dim).child("No matches"));
      }
      if (res && this.searching) {
        children.push(div().p(10).text_size(11).text_color(t.dim).child("Updating results…"));
      }
    }
    children.push(...this.resultRows(t, mono, codeSize, snippetChars));
    return children;
  }

  render(cx) {
    const t = theme();
    const fontFamily = settings().font_family ?? "JetBrains Mono";
    const codeSize = Number(settings().font_size) || 12.5;
    const snippetChars = Math.max(40, Math.floor(840 / (codeSize * 0.6)));
    const query = this.queryInput.value();
    const canSearch = Boolean(this.root && query.trim() && !this.replacing);
    const canReplace = this.canReplace();
    const location = this.root ? `${this.root}${this.on ? `  ·  ${this.on}` : ""}` : "";

    return v_flex().id("project-search").size_full().min_h(0).overflow_hidden().rounded(8)
      .bg(t.popover).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      // Header
      .child(h_flex().flex_none().h(42).px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().text_size(14).child("Project search"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(location))
        .child(this.button("ps-close", "Close", "plain", true, () => {
          const overlay = props()?.overlay;
          if (overlay) closeOverlay(overlay);
        })))
      // Query row
      .child(h_flex().flex_none().px(14).pt(10).gap(6).items_center()
        .child(this.inputBox("ps-query", this.queryInput, this.queryFocused))
        .child(this.toggle("ps-case", "Aa", this.caseSensitive, (c) => this.toggleCase(c)))
        .child(this.toggle("ps-regex", ".*", this.regex, (c) => this.toggleRegex(c)))
        .child(this.button("ps-search", "Search", "plain", canSearch, (c) => this.scheduleSearch(c, 0))))
      // Replace row
      .child(h_flex().flex_none().px(14).pt(6).gap(6).items_center()
        .child(this.inputBox("ps-replace", this.replaceInput, this.replaceFocused))
        .child(this.button("ps-replace-all", "Replace All…", "plain", canReplace, (c) => this.askReplace(c))))
      // Confirmation bar
      .when(Boolean(this.confirm), (el) => {
        const plan = this.confirm;
        const shown = plan.replacement.length > 40 ? plan.replacement.slice(0, 40) + "…" : plan.replacement;
        const target = plan.replacement === "" ? "nothing (deletes the matches)" : `“${shown}”`;
        return el.child(h_flex().flex_none().mx(14).mt(8).px(12).py(8).gap(8).items_center().rounded(8)
          .bg(t.raised).border_1().border_color(t.blocked)
          .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground)
            .child(`Replace ${plural(plan.matches, "match", "matches")} in ${plural(plan.files, "file")} with ${target}?`))
          .child(this.button("ps-confirm-cancel", "Cancel", "plain", !this.replacing, (c) => this.cancelReplace(c)))
          .child(this.button("ps-confirm-replace", "Replace", "danger", !this.replacing, (c) => this.doReplace(c))));
      })
      // Status line
      .child(h_flex().flex_none().px(16).pt(8).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12)
          .text_color(this.error ? t.ansi1 : this.searching || this.replacing ? t.accent : t.muted)
          .child(this.summaryText()))
        .when(Boolean(this.result?.warning), (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi3).child(this.result.warning))))
      // Replace report
      .when(Boolean(this.replaceReport), (el) => el.child(v_flex().flex_none().px(16).pb(4).gap(2)
        .child(div().text_size(11.5).text_color(this.replaceReport.failed ? t.ansi1 : t.ansi2).child(this.replaceReport.line))
        .children((this.replaceReport.details ?? []).map((detail) =>
          div().text_size(11).text_color(t.dim).truncate().child(detail)))))
      // Results
      .child(v_flex().id("ps-results").flex_1().min_h(0).overflow_y_scrollbar().px(8).pb(8)
        .track_scroll(this.scroll)
        .children(this.resultChildren(t, fontFamily, codeSize, snippetChars)))
      // Footer
      .child(h_flex().flex_none().px(14).py(8).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .child("Enter searches · ↑/↓ select · Enter or click opens in Files · Replace All asks first"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc closes")));
  }
}
