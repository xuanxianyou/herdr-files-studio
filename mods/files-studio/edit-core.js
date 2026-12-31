// Pure editing / directory-jump helpers for Files Studio.
export const BOM = "\uFEFF";

/** Split a leading UTF-8 BOM from raw file text. */
export function splitBom(raw) {
  const text = String(raw ?? "");
  return text.startsWith(BOM) ? { bom: BOM, text: text.slice(1) } : { bom: "", text };
}

/** Re-attach the saved BOM when composing on-disk text. */
export function composeBom(bom, value) {
  return (bom === BOM ? BOM : "") + String(value ?? "");
}

/** Whether the editor draft differs from the baseline shown/loaded from disk. */
export function isEditDirty(value, baseline) {
  return String(value ?? "") !== String(baseline ?? "");
}

/**
 * Decide whether the current source/code editor is editable and why not.
 * info: { kind, logFile, largeFile, emptyFile, emptyEditing, fileTruncated,
 *         encodingWarning, mode }
 */
export function editState(info = {}) {
  const kind = info.kind ?? "code";
  if (kind === "code" && info.logFile) return { editable: false, reason: "Read-only log" };
  if (info.largeFile) return { editable: false, reason: "Editing disabled — large file" };
  if (info.emptyFile && !info.emptyEditing) return { editable: false, reason: "Editing disabled — empty file" };
  if (info.fileTruncated) return { editable: false, reason: "Editing disabled — truncated preview" };
  if (Number(info.encodingWarning) > 0) return { editable: false, reason: "Editing disabled — invalid UTF-8" };
  if (kind === "image" || kind === "pdf") return { editable: false, reason: "Read-only preview" };
  if ((kind === "markdown" || kind === "csv" || kind === "json") && info.mode !== "source") {
    return { editable: false, reason: "Read-only preview" };
  }
  if (info.emptyEditing) return { editable: true, reason: "" };
  return { editable: true, reason: "" };
}

/** Empty text files can start from an editable Source buffer; logs and binary previews cannot. */
export function canStartEmptyEdit(kind, { logFile = false } = {}) {
  if (logFile) return false;
  return ["code", "markdown", "csv", "json"].includes(kind);
}

/**
 * Recognise only the explicit compare-and-swap failures emitted by
 * writeTextFile / writeRemoteCas / our own save checks. Ordinary IO errors
 * (permission denied, cannot modify, paths containing "changes") must stay
 * plain save failures so they never offer a destructive Reload.
 */
export function isConflictMessage(message) {
  const text = String(message ?? "");
  return /changed on disk|stale snapshot|snapshot is stale|compare-and-swap/i.test(text)
    || /\bfile (?:has |was )?changed since\b/i.test(text);
}

/** Monotonic token for directory-jump requests/context changes. */
export class DirectoryJumpTracker {
  constructor() { this.current = 0; }
  /** Start a new request; earlier in-flight requests become stale. */
  start() { return ++this.current; }
  /** Invalidate in-flight requests after a context/root change. */
  invalidate() { return ++this.current; }
  isCurrent(token) { return token === this.current; }
}

export const MAX_STORED_DRAFTS = 20;
export const MAX_STORED_DRAFT_CHARS = 4_000_000;

/** Validate one persisted draft record. */
export function validDraft(draft) {
  if (!draft || typeof draft !== "object") return false;
  if (typeof draft.value !== "string" || typeof draft.baseline !== "string" || typeof draft.baselineRaw !== "string") return false;
  if (draft.bom !== "" && draft.bom !== BOM) return false;
  return isEditDirty(draft.value, draft.baseline);
}

/** Parse localStorage draft JSON, ignoring corrupt entries/records. */
export function decodeDrafts(raw) {
  const out = {};
  if (typeof raw !== "string" || !raw) return out;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return out; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  for (const [key, draft] of Object.entries(parsed)) {
    if (!key || !validDraft(draft)) continue;
    out[key] = {
      value: draft.value, baseline: draft.baseline, baselineRaw: draft.baselineRaw,
      bom: draft.bom === BOM ? BOM : "", savedAt: Number.isFinite(Number(draft.savedAt)) ? Number(draft.savedAt) : 0,
    };
  }
  return out;
}

/**
 * Serialize drafts for localStorage, keeping the newest entries within count
 * and character budgets. Returns "" when nothing is worth storing.
 */
export function encodeDrafts(drafts, { maxEntries = MAX_STORED_DRAFTS, maxChars = MAX_STORED_DRAFT_CHARS } = {}) {
  const entries = drafts instanceof Map ? [...drafts.entries()] : Object.entries(drafts ?? {});
  const valid = entries.filter(([key, draft]) => Boolean(key) && validDraft(draft))
    .map(([key, draft]) => [key, { ...draft, savedAt: Number(draft.savedAt) || 0 }])
    .sort((a, b) => b[1].savedAt - a[1].savedAt);
  const kept = {};
  let count = 0, chars = 0;
  for (const [key, draft] of valid) {
    if (count >= maxEntries) break;
    const size = draft.value.length + draft.baselineRaw.length;
    // Always keep the newest draft even if it alone exceeds the char budget.
    if (count > 0 && chars + size > maxChars) continue;
    kept[key] = draft;
    count++; chars += size;
  }
  return count ? JSON.stringify(kept) : "";
}

export const AUTO_SAVE_DELAY_MS = 1000;

/** Whether the idle auto-save it is safe to run the existing CAS save path. */
export function canAutoSave(state = {}) {
  return state.enabled === true
    && state.editable === true
    && state.dirty === true
    && state.saving !== true
    && state.conflict !== true
    && state.pending !== true
    && state.truncated !== true
    && state.invalidEncoding !== true;
}

/** Per-open-tab dirty flags from the active editor plus stored draft paths. */
export function dirtyTabFlags(openFiles, activeFile, activeDirty, draftPaths = []) {
  const drafts = new Set(draftPaths ?? []);
  return (openFiles ?? []).map((path) => Boolean(path === activeFile ? (activeDirty || drafts.has(path)) : drafts.has(path)));
}

/** Normalize an absolute/relative directory path: collapse ., .., duplicate and trailing slashes. */
export function normalizeDirPath(path) {
  let input = String(path ?? "").trim();
  if (!input) return "";
  input = input.replaceAll("\\", "/");
  const drive = /^([A-Za-z]:)(?:\/|$)/.exec(input);
  const absolute = Boolean(drive) || input.startsWith("/");
  const prefix = drive ? `${drive[1]}/` : input.startsWith("/") ? "/" : "";
  const body = drive ? input.slice(drive[1].length) : input;
  const stack = [];
  for (const part of body.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length && stack[stack.length - 1] !== "..") stack.pop();
      else if (!absolute) stack.push("..");
      continue;
    }
    stack.push(part);
  }
  if (drive) return stack.length ? `${prefix}${stack.join("/")}` : prefix;
  if (input.startsWith("/")) return `/${stack.join("/")}`.replace(/\/+$/, "") || "/";
  return stack.join("/") || ".";
}

/**
 * Resolve user directory input against the current root and home directory.
 * Supports absolute paths, ~/..., relative paths (including ..) and Windows
 * drive paths. Returns a normalized path, or null when input cannot resolve.
 */
export function resolveDirectoryPath(input, root, homeDir = null) {
  let raw = String(input ?? "").trim();
  if (!raw) return null;
  raw = raw.replaceAll("\\", "/");
  if (raw === "~") {
    if (!homeDir) return null;
    raw = homeDir;
  } else if (raw.startsWith("~/")) {
    if (!homeDir) return null;
    raw = `${String(homeDir).replace(/\/+$/, "")}/${raw.slice(2)}`;
  }
  const isAbs = raw.startsWith("/") || /^[A-Za-z]:\//.test(raw);
  if (!isAbs) {
    const base = String(root ?? "").trim();
    if (!base) return null;
    raw = `${base.replace(/[\\/]+$/, "")}/${raw}`;
  }
  return normalizeDirPath(raw);
}

/** True when two directory paths are the same after normalization. */
export function sameDir(a, b) {
  return normalizeDirPath(a) === normalizeDirPath(b);
}

/**
 * Whether a watchFolder batch for `root` can mean the currently open file
 * changed. watchFolder reports absolute changed paths; an entry equal to the
 * file, the watched root, or an ancestor directory covers it. A sibling whose
 * name merely starts with the file name does not.
 */
export function watchHitsFile(root, file, paths) {
  if (!root || !file || !Array.isArray(paths) || !paths.length) return false;
  const trim = value => (value === "/" ? "/" : value.replace(/\/+$/, ""));
  const rootPath = trim(normalizeDirPath(root));
  const target = trim(normalizeDirPath(`${rootPath}/${String(file).replaceAll("\\", "/")}`));
  for (const path of paths) {
    if (typeof path !== "string" || !path) continue;
    const changed = trim(normalizeDirPath(path));
    if (!changed) continue;
    if (changed === target || changed === rootPath || changed === "/") return true;
    if (target.startsWith(`${changed}/`)) return true;
  }
  return false;
}
