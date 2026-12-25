// Mirror of ../files-studio/search-core.js. A Herdr mod may not import from outside
// its own folder, so project-search keeps an identical copy; keep the two in sync
// (tests/search.test.mjs checks they match).
import { Buffer } from "buffer";

// Pure project-search helpers. No Herdr or DOM imports: `node --test` exercises them.
//
// Search runs rg (JSON stream) when installed and falls back to grep on remote
// machines that only ship grep. Matching and replacement themselves use JS
// RegExp so the result the UI previews is the result that gets written.

export const MAX_VISIBLE_MATCHES = 500;
export const MAX_FILE_BYTES = 1_000_000; // readTextFile's limit
export const MAX_REPLACE_CHARS = 400_000; // larger files are skipped when replacing
export const MAX_MATCHES_PER_FILE = 200; // rg --max-count / grep -m per file

export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Checks a query before searching: invalid regexes and patterns that can match
 * empty text (useless for results and dangerous for replace) are refused.
 */
export function validateQuery(query, options = {}) {
  if (!query) return { ok: false, message: "Enter a search term" };
  let re;
  try {
    re = makeRegExp(query, options);
  } catch (e) {
    return { ok: false, message: `Invalid regular expression: ${messageOf(e)}` };
  }
  if (options.regex) {
    // A pattern that matches "" (or a zero-width sample) would insert text between every character.
    const probe = new RegExp(re.source, re.flags.replace("g", ""));
    for (const sample of ["", "a 0_b\n"]) {
      const m = probe.exec(sample);
      if (m && m[0] === "") {
        return { ok: false, message: "Pattern can match empty text; add characters around it" };
      }
    }
  }
  return { ok: true, re };
}

/** A global RegExp for the query, or a thrown Error for an invalid regex.
 *  `m` keeps ^ and $ at line boundaries, matching rg/grep line-by-line results. */
export function makeRegExp(query, { regex = false, caseSensitive = false } = {}) {
  const source = regex ? query : escapeRegExp(query);
  return new RegExp(source, caseSensitive ? "gm" : "gim");
}

function cleanPath(path) {
  let p = String(path ?? "").replaceAll("\\", "/");
  while (p.startsWith("./")) p = p.slice(2);
  return p;
}

/** UTF-16 [start, end) ranges of all matches on one line (without the newline). */
export function rangesOnLine(line, query, options) {
  if (!query) return [];
  const re = makeRegExp(query, options);
  const out = [];
  for (const m of line.matchAll(re)) {
    if (!m[0]) break; // zero-width matches are not useful for navigation
    out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

/** UTF-16 index for a UTF-8 byte offset in the same line, or null if out of range. */
function utf16IndexForByte(text, byteOffset) {
  if (!(byteOffset >= 0)) return null;
  let bytes = 0, i = 0;
  for (const ch of text) {
    if (bytes >= byteOffset) return i;
    bytes += Buffer.byteLength(ch);
    i += ch.length;
  }
  return bytes >= byteOffset ? i : null;
}

/** Convert rg's UTF-8 byte submatches into UTF-16 ranges for the line buffer. */
function rgSubmatchRanges(text, submatches) {
  const out = [];
  for (const sub of submatches ?? []) {
    const a = utf16IndexForByte(text, Number(sub?.start));
    const b = utf16IndexForByte(text, Number(sub?.end));
    if (a !== null && b !== null && b > a) out.push([a, b]);
  }
  return out;
}

/** Iterate lines without creating a giant split() array. */
function forEachLine(text, visit) {
  const source = String(text ?? "");
  let start = 0;
  while (start <= source.length) {
    const end = source.indexOf("\n", start);
    const line = end < 0 ? source.slice(start) : source.slice(start, end);
    visit(line);
    if (end < 0) break;
    start = end + 1;
  }
}

function addMatch(groups, files, path, line, text, ranges, limit, state) {
  files.add(path);
  state.totalMatches += ranges.length || 1;
  if (state.perFileLimit) {
    const count = (state.fileCounts.get(path) ?? 0) + 1;
    state.fileCounts.set(path, count);
    if (count >= state.perFileLimit) state.capped = true;
  }
  if (state.shown >= limit) { state.truncated = true; return; }
  let group = groups.get(path);
  if (!group) {
    group = { path, matches: [] };
    groups.set(path, group);
  }
  const first = ranges[0] ?? [0, 0];
  group.matches.push({
    line,
    column: first[0] + 1,
    length: first[1] - first[0],
    text,
    ranges,
  });
  state.shown++;
}

/** Parse `rg --json` output into groups for the UI plus every candidate path for replacing. */
export function parseRgJson(stdout, query, options = {}, limit = MAX_VISIBLE_MATCHES) {
  const groups = new Map(), files = new Set();
  const state = {
    shown: 0, totalMatches: 0, truncated: false, capped: false,
    fileCounts: new Map(), perFileLimit: options?.perFileLimit ?? MAX_MATCHES_PER_FILE,
  };
  let summaryMatches = null;
  forEachLine(stdout, (raw) => {
    if (!raw.startsWith("{")) return;
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === "summary") {
      const n = message.data?.stats?.matches;
      if (Number.isFinite(n)) summaryMatches = n;
      return;
    }
    if (message.type !== "match") return;
    const data = message.data ?? {};
    const path = cleanPath(data.path?.text ?? "");
    if (!path) return;
    const text = String(data.lines?.text ?? "").replace(/\r?\n$/, "");
    let ranges = rgSubmatchRanges(text, data.submatches);
    if (!ranges.length) ranges = rangesOnLine(text, query, options);
    // A match can be reported with a line shortened by --max-columns; still count it.
    addMatch(groups, files, path, data.line_number ?? 1, text, ranges, limit, state);
  });
  return {
    groups: [...groups.values()],
    files: [...files],
    totalMatches: summaryMatches ?? state.totalMatches,
    totalFiles: files.size,
    shown: state.shown,
    truncated: state.truncated || state.capped,
    perFileCapped: state.capped,
  };
}

/** Parse grep -rIn output: path:line:text (paths are relative to the cwd that ran grep). */
export function parseGrepOutput(stdout, query, options = {}, limit = MAX_VISIBLE_MATCHES) {
  const groups = new Map(), files = new Set();
  const state = {
    shown: 0, totalMatches: 0, truncated: false, capped: false,
    fileCounts: new Map(), perFileLimit: options?.perFileLimit ?? MAX_MATCHES_PER_FILE,
  };
  forEachLine(stdout, (raw) => {
    const m = /^(.+?):(\d+):(.*)$/.exec(raw.replace(/\r$/, ""));
    if (!m) return;
    const path = cleanPath(m[1]);
    if (!path) return;
    const text = m[3];
    const ranges = rangesOnLine(text, query, options);
    addMatch(groups, files, path, Number(m[2]), text, ranges, limit, state);
  });
  return {
    groups: [...groups.values()],
    files: [...files],
    totalMatches: state.totalMatches,
    totalFiles: files.size,
    shown: state.shown,
    truncated: state.truncated || state.capped,
    perFileCapped: state.capped,
  };
}

/** Args for ripgrep's JSON match stream. Paths are relative to the cwd we pass. */
export function rgArgs(query, { regex = false, caseSensitive = false } = {}) {
  return [
    "--json", "--color", "never", "--line-number", "--column",
    "--max-columns", "400", "--max-columns-preview",
    "--max-filesize", "1M", "--max-count", String(MAX_MATCHES_PER_FILE),
    caseSensitive ? "--case-sensitive" : "--ignore-case",
    ...(regex ? [] : ["--fixed-strings"]),
    "--regexp", query, ".",
  ];
}

/** Args for the grep fallback used where ripgrep is not installed. */
export function grepArgs(query, { regex = false, caseSensitive = false } = {}) {
  return [
    "-rInI", "--exclude-dir=.git", "--exclude-dir=node_modules",
    "--exclude-dir=.venv", "--exclude-dir=venv", "--exclude-dir=dist",
    "--exclude-dir=build", "--exclude-dir=__pycache__",
    "-m", String(MAX_MATCHES_PER_FILE),
    ...(regex ? ["-E"] : ["-F"]),
    ...(caseSensitive ? [] : ["-i"]),
    "-e", query, ".",
  ];
}

/**
 * Every non-overlapping match of query in text, replaced with replacement.
 * Matching is per line (keeping each line's own \n / \r\n ending), which is the
 * same unit rg and grep search. Zero-width matches are ignored. A fixed-string
 * replacement is literal: `$&`, `$1` and `$$` only mean captures in regex mode.
 */
export function replaceInText(text, query, options, replacement) {
  const probe = makeRegExp(query, options);
  const flags = probe.flags;
  const lines = String(text).split(/(?<=\n)/);
  const out = [];
  let count = 0;
  for (const piece of lines) {
    let ending = "";
    let body = piece;
    if (body.endsWith("\r\n")) { ending = "\r\n"; body = body.slice(0, -2); }
    else if (body.endsWith("\n")) { ending = "\n"; body = body.slice(0, -1); }
    const re = new RegExp(probe.source, flags);
    const matches = [...body.matchAll(re)];
    if (!matches.length || matches.some((m) => !m[0])) { out.push(piece); continue; }
    const next = options.regex ? body.replace(re, replacement) : body.replace(re, () => replacement);
    count += matches.length;
    out.push(next + ending);
  }
  if (!count) return { text, count: 0 };
  return { text: out.join(""), count };
}

export function countInText(text, query, options) {
  return replaceInText(text, query, options, "").count;
}

/**
 * Decides what replacing in one freshly read file would do.
 * Returns `{ skip }` (unreadable, binary, too large, no matches, unchanged) or `{ text, count }`.
 */
export function replacePlan(text, query, options, replacement) {
  if (text === null || text === undefined) return { skip: "unreadable" };
  if (text.includes("\0")) return { skip: "binary" };
  if (text.length > MAX_REPLACE_CHARS) return { skip: "too large" };
  const { text: next, count } = replaceInText(text, query, options, replacement);
  if (!count) return { skip: "no matches" };
  if (next === text) return { skip: "unchanged" };
  return { text: next, count };
}

/** Joins a project root and a root-relative path from rg/grep output. */
export function joinRoot(root, relative) {
  const base = String(root ?? "").replace(/[\\/]+$/, "");
  const sep = String(root ?? "").includes("\\") && !String(root ?? "").includes("/") ? "\\" : "/";
  const rel = cleanPath(relative).replaceAll("/", sep);
  return base ? `${base}${sep}${rel}` : `${sep}${rel}`;
}

/**
 * Splits one result line into spans for highlighting, clipped to `maxLength` chars
 * around the first match: `[{ text, match }]`. A leading/trailing "…" marks clipped text.
 */
export function snippetSegments(text, ranges = [], maxLength = 120) {
  const source = String(text ?? "");
  if (!source) return [];
  const cap = Math.max(16, maxLength);
  let start = 0;
  if (source.length > cap) {
    const first = ranges[0]?.[0] ?? 0;
    start = first > cap - 24 ? Math.max(0, first - 24) : 0;
  }
  const end = Math.min(source.length, start + cap);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < source.length ? "…" : "";
  const marks = [];
  for (const [a, b] of ranges) {
    const s = Math.max(0, Math.min(end, a) - start);
    const e = Math.max(0, Math.min(end, b) - start);
    if (e > s) marks.push([s, e]);
  }
  const out = [];
  const push = (str, match) => {
    if (!str) return;
    const last = out[out.length - 1];
    if (last && last.match === match) last.text += str;
    else out.push({ text: str, match });
  };
  push(prefix, false);
  let pos = 0;
  for (const [s, e] of marks) {
    if (s < pos) continue;
    push(source.slice(start + pos, start + s), false);
    push(source.slice(start + s, start + e), true);
    pos = e;
  }
  push(source.slice(start + pos, end), false);
  push(suffix, false);
  return out;
}

/** Turns rg's stderr (exit code 2) into a short, human-readable error. */
export function describeRgError(stderr, code) {
  const text = String(stderr ?? "").trim();
  if (!text) return `ripgrep failed (exit code ${code})`;
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const detail = lines.find((line) => /^error:/i.test(line)) ?? lines[lines.length - 1] ?? text;
  const cleaned = detail.replace(/^error:\s*/i, "").replace(/^rg:\s*/i, "");
  if (/regex/i.test(text)) return `Invalid regular expression: ${cleaned}`;
  return `ripgrep: ${cleaned}`;
}

export function messageOf(error) {
  return String(error?.message ?? error ?? "Unknown error");
}

// ---- cancellable process wrapper -----------------------------------------
// exec() has no AbortSignal. The wrapper runs the real command as a child of
// a small sh process, writes both PIDs to a per-run file and removes it on
// exit. Cancel kills those PIDs through the same machine; query/args always
// travel as argv, never interpolated into a shell string.

export const SEARCH_PID_DIR = "data/project-search";

export const SEARCH_LAUNCHER = `
pidfile=$1; shift
cmd=$1; shift
child=""
cleanup() { rm -f "$pidfile"; }
trap 'if [ -n "$child" ]; then kill "$child" 2>/dev/null || true; fi; cleanup; exit 143' TERM INT HUP
printf '%s\\n' "$$" > "$pidfile" 2>/dev/null || true
"$cmd" "$@" &
child=$!
printf '%s\\n' "$child" >> "$pidfile" 2>/dev/null || true
wait "$child"
rc=$?
cleanup
exit $rc
`;

export const SEARCH_CANCEL_SCRIPT = `
f=$1
if [ -f "$f" ]; then
  while IFS= read -r pid; do
    case "$pid" in ''|*[!0-9]*) continue;; esac
    kill "$pid" 2>/dev/null || true
  done < "$f"
fi
rm -f "$f"
`;

export function searchRunToken(seq = 0, now = Date.now(), rand = Math.random) {
  const r = Math.floor(Math.max(0, Math.min(0.999999999, Number(rand()) || 0)) * 0xffffffff).toString(36);
  return `${Number(now).toString(36)}-${Number(seq).toString(36)}-${r}`;
}

export function searchPidFile(runId, on, appHomeDir = "/tmp") {
  const base = on
    ? "/tmp"
    : `${String(appHomeDir || "/tmp").replace(/\/+$/, "")}/${SEARCH_PID_DIR}`;
  return `${base}/search-${runId}.pid`;
}

export function searchWrapArgs(pidFile, command, args = []) {
  return ["-c", SEARCH_LAUNCHER, "files-search", pidFile, command, ...args];
}

export function searchCancelArgs(pidFile) {
  return ["-c", SEARCH_CANCEL_SCRIPT, "files-search-cancel", pidFile];
}

/** A shell child exits 127 when the wrapped command is missing. */
export function isMissingCommand(result) {
  return result?.code === 127;
}
