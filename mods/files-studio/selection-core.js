// Pure Selection -> Agent context helpers: line/column mapping, prompt builder
// and agent terminal target picking. No Herdr/DOM imports.
import { extOf } from "./preview-core.js";

/** 1-based line/column for a UTF-16 offset in text. */
export function lineColumnAt(text, offset) {
  const source = String(text ?? "");
  const at = Math.max(0, Math.min(source.length, Number(offset) || 0));
  let line = 1, lineStart = 0;
  for (let i = 0; i < at; i++) {
    if (source[i] === "\n") { line++; lineStart = i + 1; }
  }
  return { line, column: at - lineStart + 1 };
}

/** Selection metadata from a UTF-16 [start, end) range. */
export function selectionFromRange(text, start, end) {
  const source = String(text ?? "");
  const a = Math.max(0, Math.min(source.length, Number(start) || 0));
  const b = Math.max(a, Math.min(source.length, Number(end) || 0));
  const startPos = lineColumnAt(source, a);
  const endPos = b > a && source[b - 1] === "\n" ? lineColumnAt(source, b - 1) : lineColumnAt(source, b);
  return {
    text: source.slice(a, b), start: a, end: b,
    startLine: startPos.line, startColumn: startPos.column,
    endLine: endPos.line, endColumn: endPos.column,
  };
}

/** Number of lines covered by a selection descriptor. */
export function selectionLineCount(selection) {
  if (!selection) return 0;
  const start = Number(selection.startLine), end = Number(selection.endLine);
  if (Number.isFinite(start) && Number.isFinite(end) && start > 0) return Math.max(1, end - start + 1);
  const text = String(selection.text ?? "");
  if (!text) return 0;
  return Math.max(1, text.split("\n").length);
}

/** Join the Files root and a root-relative path for the agent prompt. */
export function absolutePath(root, relative) {
  const base = String(root ?? "").replace(/[\\/]+$/, "");
  const rel = String(relative ?? "").replace(/^\/+/, "");
  if (!base) return rel;
  if (/^[A-Za-z]:[\\/]/.test(rel) || (!rel && !base)) return rel;
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base}${sep}${rel.replaceAll("/", sep)}`;
}

/** Longest safe Markdown code fence for a selected excerpt. */
export function fenceFor(text) {
  let longest = 0;
  for (const match of String(text ?? "").matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

/** Clip a selection to a line/char budget, returning counts for the note. */
export function clipSelectionText(text, { maxLines = 100, maxChars = 8000 } = {}) {
  const source = String(text ?? "");
  const lines = source.split("\n");
  let clipped = lines.slice(0, Math.max(1, maxLines)).join("\n");
  let truncated = lines.length > maxLines;
  if (clipped.length > maxChars) { clipped = clipped.slice(0, Math.max(1, maxChars)); truncated = true; }
  if (!truncated) clipped = source;
  const visible = clipped.split("\n");
  return {
    text: clipped, truncated,
    shownLines: visible.length, totalLines: lines.length,
    shownChars: clipped.length, totalChars: source.length,
  };
}

/** Build the locatable context message pasted into an agent input box. */
export function buildSelectionPrompt({
  path, root = null, text = "", startLine = null, endLine = null,
  startColumn = null, endColumn = null, blockRelative = false,
  language = null, maxLines = 100, maxChars = 8000,
} = {}) {
  const file = String(path ?? "selection");
  const sLine = Number.isFinite(Number(startLine)) && Number(startLine) > 0 ? Number(startLine) : null;
  const eLine = Number.isFinite(Number(endLine)) && Number(endLine) > 0 ? Number(endLine) : sLine;
  let range = "";
  if (sLine) {
    if (blockRelative) range = sLine === eLine ? `block line ${sLine}` : `block lines ${sLine}–${eLine}`;
    else range = sLine === eLine ? `line ${sLine}` : `lines ${sLine}–${eLine}`;
  }
  const header = `Files Studio selection — ${file}${range ? ` (${range})` : ""}`;
  const abs = absolutePath(root, file);
  const col = Number.isFinite(Number(startColumn)) && Number(startColumn) > 0 ? `:${Number(startColumn)}` : "";
  const pointer = abs + (!blockRelative && sLine ? `:${sLine}${col}` : "");
  const clipped = clipSelectionText(text, { maxLines, maxChars });
  const fence = fenceFor(clipped.text);
  const body = clipped.text.replace(/\n$/, "");
  const lang = language ?? (extOf(file) || "text");
  const lines = [header, `Path: ${pointer}`, `${fence}${lang}`, body, fence];
  if (clipped.truncated) {
    lines.push(`… selection truncated (${clipped.shownLines} of ${clipped.totalLines} lines, ${clipped.shownChars} of ${clipped.totalChars} chars shown)`);
  }
  return lines.join("\n") + "\n";
}

/** Build a lightweight file-only reference for an agent terminal. */
export function buildPathPrompt({ path, root = null, machine = null } = {}) {
  const file = String(path ?? "file");
  const lines = [`Files Studio file reference — ${file}`, `Path: ${absolutePath(root, file)}`];
  if (machine) lines.push(`Machine: ${machine}`);
  return lines.join("\n") + "\n";
}

/**
 * Text to restore to the clipboard after Ask agent pastes. Only restores when
 * the clipboard still holds the prompt (a user copy or a newer run must win)
 * and the previous clipboard had non-empty text.
 */
export function clipboardRestore(previous, current, prompt) {
  if (typeof previous !== "string" || previous.length === 0) return null;
  if (typeof prompt !== "string" || current !== prompt) return null;
  return previous;
}

/** Pick the focused/recent agent terminal in the active tab for paste target. */
export function pickAgentTarget(agentList, focusedInfo, spaceList = [], preferredAddress = null) {
  const list = Array.isArray(agentList) ? agentList : [];
  const f = focusedInfo ?? null;
  let spaceId = f?.space ?? null, tabId = f?.tab ?? null;
  if (!tabId) {
    const space = (spaceList ?? []).find((s) => s?.active);
    const tab = space?.tabs?.find((t) => t?.active);
    spaceId = space?.id ?? null;
    tabId = tab?.id ?? null;
  }
  if (!tabId) return null;
  const inTab = list.filter((a) => a && a.tab === tabId && (!spaceId || !a.space || a.space === spaceId));
  if (!inTab.length) return null;
  return inTab.find((a) => a.focused || (f?.terminal && a.address === f.terminal) || (f?.pane && a.pane === f.pane))
    ?? (preferredAddress ? inTab.find((a) => a.address === preferredAddress) : null)
    ?? inTab[0];
}
