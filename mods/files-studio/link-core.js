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
 * `absolutePath` is an already-verified fallback candidate supplied by the
 * link handler after checking the literal relative path was missing.
 */
export function buildLinkRequest(click, panel, { isDir = false, homeDir = null, now = Date.now(), nonce = null, absolutePath: forcedPath = null } = {}) {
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
  const absolutePath = forcedPath ? normalizeDirPath(forcedPath) : resolveLinkPath(sourcePath, source.cwd, homeDir);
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

/**
 * When a terminal message writes a workspace-root-relative path from inside a
 * subdirectory (e.g. cwd=/work/app and text "app/DESIGN.md"), the literal
 * cwd-relative path is missing. Offer the same relative path at each ancestor
 * of cwd, nearest first. The link handler probes these through the same `on`
 * machine; this helper only proposes candidates.
 */
export function linkAncestorPaths(click, { maxUp = 4 } = {}) {
  if (!click?.link || click.link.kind !== "file" || !click.source) return [];
  const cwd = normalizeDirPath(click.source.cwd);
  if (!cwd || cwd === "." || (!cwd.startsWith("/") && !/^[A-Za-z]:\//.test(cwd))) return [];
  const tryInput = (sourcePath) => {
    if (!sourcePath || /^file:\/\//i.test(sourcePath)) return [];
    const normalizedInput = sourcePath.replaceAll("\\", "/");
    if (normalizedInput.startsWith("/") || /^[A-Za-z]:\//.test(normalizedInput)) return [];
    if (normalizedInput === "~" || normalizedInput.startsWith("~/")) return [];
    const primary = resolveLinkPath(sourcePath, cwd, null);
    const out = [];
    let dir = cwd;
    for (let i = 0; i < Math.max(0, maxUp); i++) {
      const parent = resolveDirectoryPath("..", dir, null);
      if (!parent || parent === dir) break;
      dir = parent;
      const candidate = resolveLinkPath(sourcePath, dir, null);
      if (candidate && candidate !== primary && !out.includes(candidate)) out.push(candidate);
    }
    return out;
  };
  const fromLinkPath = rawLinkPath(click);
  const direct = tryInput(fromLinkPath);
  if (direct.length) return direct;
  // `link.path` can be an absolute path Herdr derived from the display text.
  // If that candidate is missing, the original relative text is still a good
  // fallback hint; try it after stripping its optional :line suffix.
  const raw = String(click.link.raw ?? "").trim();
  if (!raw) return [];
  const hasLoc = (Number.isFinite(Number(click.link.line)) && Number(click.link.line) > 0)
    || (Number.isFinite(Number(click.link.column)) && Number(click.link.column) > 0);
  const fromRaw = stripLocationSuffix(raw, hasLoc);
  return fromRaw && fromRaw !== fromLinkPath ? tryInput(fromRaw) : [];
}

/**
 * Pick the request the link handler should use. It probes the literal path on
 * the link's machine; when that path is missing it tries the ancestor fallback
 * candidates in order and selects the first existing file/directory. `probe`
 * is an I/O primitive supplied by link.js (unit tests pass a fake).
 */
export async function chooseLinkRequest(click, panel, { isDir = false, homeDir = null, now = Date.now(), nonce = null, probe = null } = {}) {
  let built = buildLinkRequest(click, panel, { isDir, homeDir, now, nonce });
  if (!built) return null;
  if (built.request.dir || typeof probe !== "function") return built;
  const machine = built.request.on ?? null;
  const kind = await probe(built.request.absolutePath, machine);
  if (kind === "dir") return buildLinkRequest(click, panel, { isDir: true, homeDir, now, nonce });
  if (kind === "missing") {
    // Terminal text often shows a workspace-root-relative path while the
    // terminal cwd is a subdirectory. Try the same relative path at each
    // ancestor and use the first existing file/directory.
    for (const candidate of linkAncestorPaths(click)) {
      const candidateKind = await probe(candidate, machine);
      if (candidateKind === "file" || candidateKind === "dir") {
        return buildLinkRequest(click, panel, {
          isDir: candidateKind === "dir", homeDir, now, nonce, absolutePath: candidate,
        });
      }
    }
  }
  return built;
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
