// Pure log-line tokenizer for the read-only .log viewer. No Herdr/DOM imports.
import { extOf } from "./preview-core.js";

export function isLogPath(path) {
  return extOf(path) === "log";
}

/** Maps a level word to its token kind. */
export function logLevelKind(word) {
  const value = String(word ?? "").toUpperCase();
  if (!value) return "text";
  if (value === "TRACE") return "trace";
  if (value === "DEBUG") return "debug";
  if (value === "INFO" || value === "INFORMATION" || value === "NOTICE") return "info";
  if (value === "WARN" || value === "WARNING") return "warn";
  if (["ERROR", "ERR", "FATAL", "CRITICAL", "PANIC"].includes(value)) return "error";
  return "text";
}

/** Theme token name for a log token kind (caller resolves it on theme()). */
export function logTokenThemeKey(kind) {
  switch (kind) {
    case "timestamp": return "muted";
    case "info": return "ansi2";
    case "warn": return "ansi3";
    case "error": return "ansi1";
    case "debug": return "ansi6";
    case "trace": return "muted";
    case "path": return "ansi4";
    case "url": return "ansi6";
    case "stack": return "accent";
    default: return "foreground";
  }
}

const LOG_TOKEN_RE = new RegExp(
  "(?<ts>\\b\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(?:[.,]\\d{1,6})?(?:Z|[+-]\\d{2}:?\\d{2})?\\b|\\b\\d{2}:\\d{2}:\\d{2}(?:[.,]\\d{1,6})?\\b)" +
  "|(?<url>\\bhttps?:\\/\\/[^\\s)\"'<>]+)" +
  "|(?<frame>\\bat\\s+[\\w.$<>]+\\s*\\([^)]*\\)|\\bFile\\s+\"[^\"]+\",\\s*line\\s+\\d+)" +
  "|(?<path>(?<![\\w:/])(?:[A-Za-z]:\\\\[^\\s:]+|\\/(?:[\\w.@+~-]+\\/)*[\\w.@+~-]+\\.[A-Za-z0-9]{1,8}|(?:\\.{1,2}\\/)?(?:[\\w.@+-]+\\/)+[\\w.@+-]+\\.[A-Za-z0-9]{1,8})(?::\\d+(?::\\d+)?)?)" +
  "|(?<level>\\b(?:TRACE|DEBUG|INFO(?:RMATION)?|NOTICE|WARN(?:ING)?|ERROR|ERR|FATAL|CRITICAL|PANIC)\\b)",
  "gi",
);

/**
 * Split one log line into typed spans: timestamp | info | warn | error |
 * debug | trace | path | url | stack | text. Adjacent same-kind spans merge.
 */
export function tokenizeLogLine(line) {
  const source = String(line ?? "");
  const out = [];
  const push = (kind, text) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  let last = 0;
  const re = new RegExp(LOG_TOKEN_RE.source, LOG_TOKEN_RE.flags);
  for (const match of source.matchAll(re)) {
    const index = match.index ?? 0;
    if (index > last) push("text", source.slice(last, index));
    const groups = match.groups ?? {};
    let kind = "text";
    if (groups.ts) kind = "timestamp";
    else if (groups.url) kind = "url";
    else if (groups.frame) kind = "stack";
    else if (groups.path) kind = "path";
    else if (groups.level) kind = logLevelKind(groups.level);
    push(kind, match[0]);
    last = index + match[0].length;
  }
  if (last < source.length) push("text", source.slice(last));
  return out;
}
