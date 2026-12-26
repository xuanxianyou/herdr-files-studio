// Centered Quick Open dialog. It mirrors the Project Search overlay's shell
// (same 980×700 window, header, query field, result list and footer) so the
// two file-navigation surfaces feel like one family.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { theme, props, closeOverlay, setShared, exec, checking } from "herdr";
import {
  QUICK_FIRST_PAGE, MAX_QUICK_FILES, MAX_QUICK_RESULTS,
  rgFilesArgs, findFilesArgs, normalizeQuickFiles, parseQuickQuery,
  rankQuickFiles, cycleQuickIndex,
} from "./quick-open-core.js";

function fmtCount(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function errText(error, fallback) {
  const raw = error && typeof error === "object" ? (error.message ?? error.stderr ?? "") : String(error ?? "");
  return String(raw).trim() || fallback;
}

const JS_LIKE = new Set(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"]);
const EXTENSION_ACCENTS = {
  txt: "ansi4", text: "ansi4", rst: "ansi4", org: "ansi4", adoc: "ansi4",
  py: "ansi4", pyi: "ansi4", lua: "ansi4",
  rb: "ansi1", php: "ansi1", java: "ansi1", kt: "ansi1", kts: "ansi1", swift: "ansi1", cs: "ansi1", rs: "ansi1",
  c: "ansi1", h: "ansi1", cc: "ansi1", cpp: "ansi1", cxx: "ansi1", hpp: "ansi1",
  go: "ansi6", sql: "ansi6",
  html: "ansi5", htm: "ansi5", css: "ansi5", scss: "ansi5", sass: "ansi5", less: "ansi5",
  vue: "ansi5", svelte: "ansi5", astro: "ansi5",
  sh: "ansi2", bash: "ansi2", zsh: "ansi2", fish: "ansi2", ps1: "ansi2", bat: "ansi2", cmd: "ansi2",
  yaml: "ansi6", yml: "ansi6", toml: "ansi6", ini: "ansi6", conf: "ansi6", env: "ansi6", jsonc: "ansi3", jsonl: "ansi3",
};

function accentToken(path) {
  const name = String(path ?? "").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  if (ext === "md" || ext === "markdown") return "ansi4";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"].includes(ext)) return "ansi2";
  if (ext === "pdf") return "ansi1";
  if (ext === "csv") return "ansi6";
  if (ext === "json") return "ansi3";
  if (JS_LIKE.has(ext)) return "ansi3";
  return EXTENSION_ACCENTS[ext] ?? "ansi5";
}

export default class QuickOpen extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay ?? null;
    this.root = typeof p.root === "string" ? p.root : "";
    this.on = p.on ?? null;
    const initialQuery = typeof p.initialQuery === "string" ? p.initialQuery : "";
    this.closed = false;
    this.query = initialQuery;
    this.parsed = parseQuickQuery(initialQuery);
    this.files = [];
    this.filesLoaded = false;
    this.loading = false;
    this.truncated = false;
    this.error = null;
    this.notice = null;
    this.scanToken = 0;
    this.results = [];
    this.total = 0;
    this.selected = 0;
    this.queryFocused = false;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();

    this.recentPaths = Array.isArray(p.recentFiles)
      ? p.recentFiles.filter((path) => typeof path === "string" && path).slice(0, 30)
      : [];

    this.queryInput = InputState.new({ placeholder: "Go to file… (path:line)", value: initialQuery });
    this.queryInput.on("change", (_e, cx) => {
      this.query = this.queryInput.value();
      this.selected = 0;
      this.refresh(true);
      cx.notify();
    });
    this.queryInput.on("submit", (_e, cx) => this.choose(this.selected, cx));
    this.queryInput.on("focus", (_e, cx) => {
      if (!this.queryFocused) { this.queryFocused = true; cx.notify(); }
    });
    this.queryInput.on("blur", (_e, cx) => {
      if (this.queryFocused) { this.queryFocused = false; cx.notify(); }
    });

    if (checking()) return;
    this.focusQuery();
    cx.timer.after(80, () => this.focusQuery());
    this.startScan(cx);
    this.refresh(true);
  }

  async close() {
    this.closed = true;
    this.scanToken++;
    try { this.queryInput.release(); } catch { /* already released */ }
    try { this.scroll.release(); } catch { /* already released */ }
  }

  focusQuery() {
    try { this.queryInput.focus(); } catch { /* gone */ }
  }

  refresh(resetSelection = false) {
    const recent = this.recentPaths;
    const candidates = this.filesLoaded ? this.files : recent;
    const ranked = rankQuickFiles(candidates, this.query, { recent, limit: MAX_QUICK_RESULTS });
    this.parsed = ranked.parsed;
    this.results = ranked.results;
    this.total = ranked.total;
    if (resetSelection || !this.results.length) this.selected = 0;
    else this.selected = Math.max(0, Math.min(this.results.length - 1, this.selected ?? 0));
  }

  async listFiles(limit) {
    const cap = String(limit + 1);
    const rgArgs = rgFilesArgs();
    const findArgs = findFilesArgs();
    const rgSh = 'limit=$1; shift; if ! command -v rg >/dev/null 2>&1; then exit 127; fi; rg "$@" | head -n "$limit"';
    const findSh = 'limit=$1; shift; if ! command -v find >/dev/null 2>&1; then exit 127; fi; find "$@" | head -n "$limit"';
    const stderrOf = (r) => String(r?.stderr ?? "").trim();
    const parse = (stdout) => normalizeQuickFiles(stdout, limit);
    const timeout = limit > QUICK_FIRST_PAGE ? 30000 : 10000;
    try {
      const r = await exec("sh", ["-c", rgSh, "quick-open-files", cap, ...rgArgs], { cwd: this.root, on: this.on, timeout });
      if (r.code === 0) {
        if (!String(r.stdout ?? "").trim() && stderrOf(r)) throw new Error(stderrOf(r));
        return parse(r.stdout);
      }
      if (r.code !== 127) throw new Error(stderrOf(r) || `rg failed (exit code ${r.code})`);
      const f = await exec("sh", ["-c", findSh, "quick-open-files", cap, ...findArgs], { cwd: this.root, on: this.on, timeout });
      if (f.code === 0) return parse(f.stdout);
      if (f.code === 127) throw new Error("rg and find are not available on this machine");
      throw new Error(stderrOf(f) || `find failed (exit code ${f.code})`);
    } catch (e) {
      const message = errText(e, "Cannot list files");
      if (!/cannot start sh|program not found|not found/i.test(message)) throw e;
      // No usable shell: direct argv fallback (output is still bounded after read).
      let r = null;
      try { r = await exec("rg", rgArgs, { cwd: this.root, on: this.on, timeout }); } catch { r = null; }
      if (r && (r.code === 0 || r.code === 1)) return parse(r.stdout);
      if (r && r.code === 2 && String(r.stdout ?? "").trim()) return parse(r.stdout);
      try {
        const f = await exec("find", findArgs, { cwd: this.root, on: this.on, timeout });
        if (f.code === 0) return parse(f.stdout);
      } catch { /* fall through */ }
      throw new Error("rg and find are not available on this machine");
    }
  }

  startScan(cx) {
    if (!this.root) {
      this.filesLoaded = true;
      this.error = null;
      this.notice = "No folder to search";
      return;
    }
    const token = ++this.scanToken;
    this.loading = true;
    this.error = null;
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let first = null, firstError = null;
      try { first = await this.listFiles(QUICK_FIRST_PAGE); } catch (e) { firstError = e; }
      if (this.closed || token !== this.scanToken) return;
      if (!first) {
        this.files = [];
        this.filesLoaded = true;
        this.loading = false;
        this.error = errText(firstError, "Cannot list files");
        this.refresh(true);
        cx.notify();
        return;
      }
      this.files = first.files;
      this.filesLoaded = true;
      this.truncated = first.truncated;
      const more = first.truncated && QUICK_FIRST_PAGE < MAX_QUICK_FILES;
      this.loading = more;
      this.refresh();
      cx.notify();
      if (!more) return;

      // A quick page lands almost instantly. If there are more files, keep
      // indexing in the background and swap in the complete ranked set when
      // it arrives. The dialog stays usable while that happens.
      let full = null, fullError = null;
      try { full = await this.listFiles(MAX_QUICK_FILES); } catch (e) { fullError = e; }
      if (this.closed || token !== this.scanToken) return;
      this.loading = false;
      if (full) {
        this.files = full.files;
        this.truncated = full.truncated;
        this.error = null;
        this.notice = null;
        this.refresh();
      } else {
        this.notice = `Could not finish scanning — showing the first ${fmtCount(QUICK_FIRST_PAGE)} files`;
      }
      cx.notify();
    });
  }

  revealSelected() {
    if (!this.results.length) return;
    try { this.scroll.scroll_to_item(this.selected ?? 0); } catch { /* layout settling */ }
  }

  moveSelection(delta, cx) {
    const n = this.results.length;
    if (!n) return;
    // Quick Open is a loop: the row after the last one is the first one.
    this.selected = cycleQuickIndex(this.selected, delta, n);
    this.revealSelected();
    cx.notify();
  }

  onKey(e, cx) {
    const key = e.key;
    if (key === "down" || key === "up") {
      this.moveSelection(key === "down" ? 1 : -1, cx);
      cx.stop_propagation();
      return;
    }
    if (key === "escape") {
      cx.stop_propagation();
      if (this.overlay) closeOverlay(this.overlay);
    }
  }

  choose(index, cx) {
    const row = this.results?.[index];
    if (!row) return;
    const parsed = this.parsed ?? parseQuickQuery(this.query);
    setShared("files-studio.open", {
      root: this.root,
      on: this.on,
      path: row.path,
      line: parsed.line,
      column: parsed.column,
      length: null,
      nonce: Date.now() + Math.random(),
    });
    if (this.overlay) closeOverlay(this.overlay);
  }

  button(id, label, enabled, onClick) {
    const t = theme();
    return h_flex().id(id).h(30).px(12).flex_none().items_center().justify_center().rounded(7).border_1()
      .border_color(t.input).bg(t.raised).text_color(enabled ? t.foreground : t.dim).text_size(12).font_medium()
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)))
      .child(label);
  }

  inputBox() {
    const t = theme();
    return div().id("qo-query").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1()
      .border_color(this.queryFocused ? t.accent : t.input).bg(t.background).cursor_text()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Input.new(this.queryInput).h_full().text_size(12.5).text_color(t.foreground));
  }

  statusText() {
    if (this.error) return this.error;
    if (this.notice) return this.notice;
    const parsed = this.parsed ?? parseQuickQuery(this.query);
    if (!parsed.text) {
      if (this.results.length) {
        let text = `Recent · ${this.results.length}`;
        if (this.loading) text += " · scanning more files…";
        if (this.truncated) text += ` · file list limited to ${fmtCount(MAX_QUICK_FILES)}`;
        return text;
      }
      if (this.loading || !this.filesLoaded) return "Scanning files…";
      if (!this.files.length) return "This folder has no files";
      return "Type a file name or path…";
    }
    if (!this.total) {
      if (this.loading) return "No matches yet — scanning more files…";
      if (!this.filesLoaded) return "Scanning files…";
      return "No matching files";
    }
    let text = `${fmtCount(this.total)} match${this.total === 1 ? "" : "es"}`;
    if (this.total > this.results.length) text += ` · showing first ${this.results.length}`;
    if (this.loading) text += " · scanning more files…";
    if (this.truncated) text += ` · file list limited to ${fmtCount(MAX_QUICK_FILES)}`;
    return text;
  }

  emptyText() {
    if (this.error) return this.error;
    if (this.loading || !this.filesLoaded) return "Scanning files…";
    const parsed = this.parsed ?? parseQuickQuery(this.query);
    if (parsed.text) return "No matching files";
    if (!this.files.length) return "This folder has no files";
    return "No recent files yet — start typing to search";
  }

  highlight(text, ranges, normalColor, matchColor, size, medium = false) {
    const source = String(text ?? "");
    const list = Array.isArray(ranges) ? ranges : [];
    if (!list.length) {
      return h_flex().w_full().min_w(0).overflow_hidden().text_size(size)
        .when(medium, (el) => el.font_medium())
        .child(div().truncate().text_color(normalColor).child(source));
    }
    const children = [];
    let pos = 0;
    for (const [start, end] of list) {
      const a = Math.max(pos, Math.min(source.length, start));
      const b = Math.max(a, Math.min(source.length, end));
      if (a > pos) children.push(div().flex_none().text_color(normalColor).child(source.slice(pos, a)));
      if (b > a) children.push(div().flex_none().text_color(matchColor).font_semibold().child(source.slice(a, b)));
      pos = b;
    }
    if (pos < source.length) children.push(div().flex_none().text_color(normalColor).child(source.slice(pos)));
    return h_flex().w_full().min_w(0).overflow_hidden().items_center().text_size(size)
      .when(medium, (el) => el.font_medium()).children(children);
  }

  row(row, index, t, parsed) {
    const selected = this.selected === index;
    const target = parsed?.line != null ? `:${parsed.line}${parsed.column != null ? `:${parsed.column}` : ""}` : "";
    const nameLine = this.highlight(row.name, row.nameRanges, t.foreground, t.accent, 13, true);
    const pathLine = row.dir ? this.highlight(row.path, row.pathRanges, t.dim, t.accent, 11, false) : null;
    return h_flex().id(`qo-row-${index}`).w_full().h(46).flex_none().px(12).gap(8).items_center().rounded(6)
      .when(selected, (el) => el.bg(t.selected))
      .cursor_pointer().hover((s) => s.bg(selected ? t.selected : t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); this.choose(index, cx); })
      .child(svg("mods/files-studio/file.svg").size(14).flex_none().text_color(t[accentToken(row.path)] ?? t.muted))
      .child(v_flex().flex_1().min_w(0).gap(0).justify_center()
        .child(nameLine)
        .when(Boolean(pathLine), (el) => el.child(pathLine)))
      .when(Boolean(target), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(target)));
  }

  render(cx) {
    const t = theme();
    const parsed = this.parsed ?? parseQuickQuery(this.query);
    const location = this.root ? `${this.root}${this.on ? `  ·  ${this.on}` : ""}` : "";
    const rows = this.results.map((row, index) => this.row(row, index, t, parsed));
    const hint = parsed.text
      ? "↑/↓ select (wraps) · Enter open · Esc close"
      : "↑/↓ recent (wraps) · Enter open · Esc close";
    const status = this.statusText();
    const scanning = !this.error && !this.notice && this.loading;
    const statusColor = this.error ? t.blocked
      : (this.notice || this.truncated || this.total > this.results.length) ? t.ansi3
      : scanning ? t.accent : t.dim;

    return v_flex().id("files-quick-open").size_full().min_h(0).overflow_hidden().rounded(8)
      .bg(t.popover).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      // Header — same geometry as Project Search.
      .child(h_flex().id("qo-head").flex_none().h(42).px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().text_size(14).child("Quick Open"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(location))
        .child(this.button("qo-close", "Close", true, () => {
          if (this.overlay) closeOverlay(this.overlay);
        })))
      // Query row
      .child(h_flex().flex_none().px(14).pt(10).gap(6).items_center()
        .child(this.inputBox())
        .child(this.button("qo-open", "Open", this.results.length > 0, (cx) => this.choose(this.selected, cx))))
      // Status line
      .child(h_flex().id("qo-status-line").flex_none().px(16).pt(8).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(statusColor).child(status)))
      .when(!parsed.text && rows.length > 0, (el) => el.child(div().flex_none().px(16).pt(8).text_size(11)
        .text_color(t.dim).child("Recent")))
      // Results
      .when(rows.length > 0, (el) => el.child(v_flex().id("qo-results").flex_1().min_h(0).overflow_y_scrollbar()
        .px(8).pt(4).pb(8).track_scroll(this.scroll).children(rows)))
      .when(rows.length === 0, (el) => el.child(v_flex().id("qo-empty").flex_1().min_h(0).items_center().justify_center()
        .child(div().text_size(12.5).text_color(this.error ? t.blocked : t.muted).child(this.emptyText()))))
      // Footer
      .child(h_flex().id("qo-footer").flex_none().h(36).px(14).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(hint))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc closes")));
  }
}
