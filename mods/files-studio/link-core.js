// Pure terminal file-link helpers for Files Studio: raw/URI decoding, path
// resolution, target splitting and finding the Files block in the layout tree.
import { normalizeDirPath, resolveDirectoryPath } from "./edit-core.js";

/** Decode a local file:// URI into a filesystem path, or null when unsupported. */
export function decodeFileUri(raw) {
  const text = String(raw ?? "").trim();
  if (!/^file:\/\//i.test(text)) return null;
  let rest = text.slice(7);
  let path;
  if (rest.startsWith("/")) path = rest;
  else {
    const slash = rest.indexOf("/");
    if (slash < 0) return null;
    const host = rest.slice(0, slash);
    if (host && host.toLowerCase() !== "localhost") return null;
    path = rest.slice(slash);
  }
  try { path = decodeURIComponent(path); } catch { /* keep undecoded */ }
  // file:///C:/path -> C:/path
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  return path;
}

/** Strip :line, :line:col, ranges or #L anchors only when Herdr found a location. */
export function stripLocationSuffix(raw, hasLocation = false) {
  let text = String(raw ?? "").trim();
  if (!text || !hasLocation) return text;
  text = text.replace(/#L\d+(?:-L?\d+)?$/i, "");
  text = text.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, "");
  return text;
}

/**
 * Turn raw/link.path into a normalized absolute path. Relative paths resolve
 * against the terminal's cwd; ~ uses the supplied home directory.
 */
export function resolveLinkPath(input, cwd, homeDir = null) {
  let raw = String(input ?? "").trim();
  if (!raw) return null;
  if (/^file:\/\//i.test(raw)) {
    raw = decodeFileUri(raw);
    if (!raw) return null;
  } else {
    raw = raw.replaceAll("\\", "/");
  }
  const resolved = resolveDirectoryPath(raw, cwd, homeDir);
  if (!resolved) return null;
  return resolved;
}

/** Split an absolute path into the Files root to show and its root-relative path. */
export function linkTarget(absPath, isDir = false) {
  const abs = normalizeDirPath(String(absPath ?? ""));
  if (!abs || abs === ".") return null;
  if (isDir) return { root: abs, path: "", dir: true };
  const drive = /^[A-Za-z]:\//.test(abs);
  if (drive && /^[A-Za-z]:\/$/.test(abs)) return null;
  if (!drive && !abs.startsWith("/")) return null;
  const slash = abs.lastIndexOf("/");
  if (slash < 0) return null;
  const name = abs.slice(slash + 1);
  if (!name) return null;
  let root;
  if (slash === 0) root = "/";
  else if (drive && slash === 2) root = abs.slice(0, 3);
  else root = abs.slice(0, slash);
  return { root, path: name, dir: false };
}

/** Root-relative path when abs is inside root, else null. */
export function relativeIfInside(root, abs) {
  const r = normalizeDirPath(root), a = normalizeDirPath(abs);
  if (!r || !a || r === "." || a === ".") return null;
  const prefix = r.endsWith("/") ? r : `${r}/`;
  const match = /^[A-Za-z]:\//.test(prefix)
    ? a.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
    : a.startsWith(prefix);
  if (!match) return null;
  const rel = a.slice(prefix.length);
  if (!rel || rel === ".." || rel.startsWith("../")) return null;
  return rel;
}

/** Candidate raw/path text for a terminal file link, before resolution. */
function rawLinkPath(click) {
  const link = click?.link;
  if (!link || link.kind !== "file") return "";
  if (typeof link.path === "string" && link.path) return link.path;
  const raw = String(link.raw ?? "").trim();
  if (!raw) return "";
  const hasLoc = (Number.isFinite(Number(link.line)) && Number(link.line) > 0)
    || (Number.isFinite(Number(link.column)) && Number(link.column) > 0);
  return stripLocationSuffix(raw, hasLoc);
}

/** Whether resolving this link needs the home directory (for ~ or ~/...). */
export function linkNeedsHome(click) {
  const text = rawLinkPath(click);
  return text === "~" || text.startsWith("~/");
}

/**
 * Turn a LinkClick + files panel info into the shared open request. Returns
 * null when the click has no usable path. `isDir` comes from the link handler's
 * probe (or a trailing slash); `nonce` should be unique per click.
 */
export function buildLinkRequest(click, panel, { isDir = false, homeDir = null, now = Date.now(), nonce = null } = {}) {
  const link = click?.link, source = click?.source;
  if (!link || link.kind !== "file" || !source || !panel) return null;
  const machine = source.machine || null;
  const raw = String(link.raw ?? "").trim();
  const line = Number.isFinite(Number(link.line)) && Number(link.line) > 0 ? Number(link.line) : null;
  const column = Number.isFinite(Number(link.column)) && Number(link.column) > 0 ? Number(link.column) : null;
  let sourcePath = rawLinkPath(click);
  if (!sourcePath) return null;
  if (/^file:\/\//i.test(sourcePath)) {
    sourcePath = decodeFileUri(sourcePath) ?? "";
    if (!sourcePath) return null;
  }
  const absolutePath = resolveLinkPath(sourcePath, source.cwd, homeDir);
  if (!absolutePath) return null;
  const dir = isDir || /[\\/]$/.test(sourcePath) || /[\\/]$/.test(raw);
  const target = linkTarget(absolutePath, dir);
  if (!target) return null;
  return {
    reveal: panel,
    request: {
      fromLink: true,
      source: "link",
      nonce: nonce ?? `${now}-${Math.random().toString(36).slice(2, 10)}`,
      createdAt: now,
      root: target.root,
      on: machine,
      path: target.path,
      absolutePath,
      dir: target.dir,
      line,
      column,
      length: line !== null ? 1 : 0,
    },
  };
}

export const LINK_REQUEST_TTL = 15000;
export const LINK_FUTURE_SKEW = 5000;

/** Whether a shared link request is recent enough to consume. */
export function isFreshLinkRequest(req, now = Date.now()) {
  if (!req || req.fromLink !== true) return false;
  const created = Number(req.createdAt);
  if (!Number.isFinite(created)) return false;
  const age = now - created;
  return age >= -LINK_FUTURE_SKEW && age <= LINK_REQUEST_TTL;
}

/**
 * Find the files-studio block in a layout tree and the reveal actions needed
 * (hidden ancestors to show, stack + direct child to select).
 */
export function filesLayoutTarget(tree, modName = "files-studio") {
  if (!tree || typeof tree !== "object") return null;
  const walk = (node, ancestors) => {
    if (!node || typeof node !== "object") return null;
    const path = [...ancestors, node];
    if (node.content?.mod === modName) return { node, path };
    for (const child of Array.isArray(node.children) ? node.children : []) {
      const found = walk(child, path);
      if (found) return found;
    }
    return null;
  };
  const found = walk(tree, []);
  if (!found) return null;
  const { node, path } = found;
  const contains = (part, target, depth = 0) => part === target
    || (depth < 20 && (Array.isArray(part?.children) ? part.children : []).some((c) => contains(c, target, depth + 1)));
  let stack = null, childId = null;
  for (let i = path.length - 2; i >= 0; i--) {
    const candidate = path[i];
    if (candidate?.type !== "stack") continue;
    const direct = (Array.isArray(candidate.children) ? candidate.children : []).find((c) => contains(c, node));
    if (direct?.id) { stack = candidate; childId = direct.id; break; }
  }
  const hiddenIds = [];
  const seen = new Set();
  for (const part of path) {
    if (part?.hidden === true && part.id && !seen.has(part.id)) {
      seen.add(part.id);
      hiddenIds.push(part.id);
    }
  }
  return {
    id: node.id ?? null,
    hiddenIds,
    stackId: stack?.id ?? null,
    childId,
  };
}
