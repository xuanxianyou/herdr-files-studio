// Pure preview helpers (Markdown block splitting, CSV/TSV rows, JSON tree rows).
// Portions adapted from gsydler/herdr-cria (Apache-2.0); see NOTICE.md.
// No Herdr or DOM imports, so node --test covers them directly.

const IMAGE = /\[!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)\]\(\s*<?([^)\s>]+)>?\s*\)|!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const DEFINITION = /^ {0,3}\[[^\]\n]+\]:[ \t]*\S.*$/gm;

/**
 * Cut Markdown around image blocks. Herdr's native Markdown view draws no
 * local pictures, so the panel inserts image() elements between the text
 * blocks. Fenced code and inline code are left untouched.
 */
export function splitMarkdownBlocks(text) {
  const blocks = [];
  let buffer = "", fence = null;
  const flush = () => { if (buffer.trim()) blocks.push({ type: "text", text: buffer }); buffer = ""; };
  for (const line of String(text).split(/(?<=\n)/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      buffer += line;
      if (marker?.[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) { fence = marker; buffer += line; continue; }
    let last = 0;
    for (const m of line.matchAll(IMAGE)) {
      if ((line.slice(0, m.index).match(/`/g)?.length ?? 0) % 2) continue; // inline code
      buffer += line.slice(last, m.index);
      flush();
      blocks.push(m[2]
        ? { type: "image", alt: m[1], src: m[2], link: m[3] }
        : { type: "image", alt: m[4], src: m[5] });
      last = m.index + m[0].length;
    }
    buffer += line.slice(last);
  }
  flush();
  if (!blocks.length) blocks.push({ type: "text", text: "" });
  // Reference links can live in a different block after an image splits the
  // document; repeat definitions in every text block so they still resolve.
  const definitions = String(text).match(DEFINITION);
  if (definitions && blocks.length > 1) {
    for (const b of blocks) if (b.type === "text") b.text += "\n\n" + definitions.join("\n");
  }
  return blocks;
}

/** Tab for .tsv; for .csv, semicolon when the first line has more semicolons. */
export function delimiterOf(ext, text) {
  if (ext === "tsv") return "\t";
  const first = text.slice(0, text.indexOf("\n") + 1 || text.length);
  return (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ";" : ",";
}

/** Rows of cells (RFC 4180 quotes), at most `limit` rows. */
export function parseDelimited(text, delimiter, limit = Infinity) {
  const rows = [];
  let row = [], cell = "", quoted = false, i = 0;
  const end = () => { row.push(cell); rows.push(row); row = []; cell = ""; };
  for (; i < text.length && rows.length < limit; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === delimiter) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; end(); }
    else cell += c;
  }
  if (rows.length < limit && (cell !== "" || row.length)) end();
  return { rows, truncated: i < text.length };
}

/** Pixel widths per column from the longest sampled cell. */
export function columnWidths(rows, { sample = 200, char = 7.5, min = 48, max = 360 } = {}) {
  const widths = [];
  for (const row of rows.slice(0, sample)) row.forEach((cell, c) => {
    widths[c] = Math.max(widths[c] ?? 0, String(cell).length);
  });
  return widths.map((n) => Math.round(Math.min(max, Math.max(min, n * char + 20))));
}

// --- JSON tree (JSON Pointer paths; expanded is a Set of open paths) ---------

const pointer = (path, key) => `${path}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;
const kindOf = (v) => v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
const isContainer = (v) => v !== null && typeof v === "object";

export const JSON_MAX_DEPTH = 64;
export const JSON_CONTAINER_LIMIT = 2000;

function containerSize(v) {
  if (Array.isArray(v)) return v.length;
  let n = 0;
  for (const k in v) if (Object.hasOwn(v, k)) n++;
  return n;
}

function summary(v) {
  const n = containerSize(v);
  return Array.isArray(v) ? `[ ${n} item${n === 1 ? "" : "s"} ]` : `{ ${n} key${n === 1 ? "" : "s"} }`;
}

/**
 * Bounded JSON tree walk: stops at `limit` rows and `maxDepth` nesting levels
 * instead of walking the whole document. Returns `{ rows, truncated }`.
 */
export function flattenJsonLimited(value, expanded, { limit = Infinity, maxDepth = JSON_MAX_DEPTH } = {}) {
  const rows = [];
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Infinity;
  const depthCap = Number.isFinite(maxDepth) ? Math.max(0, Math.floor(maxDepth)) : JSON_MAX_DEPTH;
  let truncated = false;
  const walk = (v, path, depth, key) => {
    if (rows.length >= cap || depth > depthCap) { truncated = true; return; }
    const container = isContainer(v), open = container && expanded.has(path);
    rows.push({
      path, depth, key, kind: kindOf(v), open,
      text: container ? summary(v) : typeof v === "string" ? JSON.stringify(v) : String(v),
    });
    if (!open) return;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        if (rows.length >= cap) { truncated = true; break; }
        walk(v[i], pointer(path, i), depth + 1, i);
      }
    } else {
      for (const k in v) {
        if (!Object.hasOwn(v, k)) continue;
        if (rows.length >= cap) { truncated = true; break; }
        walk(v[k], pointer(path, k), depth + 1, k);
      }
    }
  };
  walk(value, "", 0, null);
  return { rows, truncated };
}

export function flattenJson(value, expanded, limit = Infinity) {
  return flattenJsonLimited(value, expanded, { limit }).rows;
}

/** Expanded container paths, bounded by depth and node count. */
export function jsonContainers(value, depth = Infinity, maxNodes = JSON_CONTAINER_LIMIT) {
  const out = new Set();
  const cap = Number.isFinite(maxNodes) ? Math.max(0, Math.floor(maxNodes)) : Infinity;
  const depthCap = Number.isFinite(depth) ? Math.min(depth, JSON_MAX_DEPTH) : JSON_MAX_DEPTH;
  const walk = (v, path, d) => {
    if (!isContainer(v) || d > depthCap || out.size >= cap) return;
    out.add(path);
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        if (out.size >= cap) break;
        walk(v[i], pointer(path, i), d + 1);
      }
    } else {
      for (const k in v) {
        if (!Object.hasOwn(v, k)) continue;
        if (out.size >= cap) break;
        walk(v[k], pointer(path, k), d + 1);
      }
    }
  };
  walk(value, "", 0);
  return out;
}

function valueAt(value, path) {
  let v = value;
  for (const part of path.split("/").slice(1)) {
    if (v === null || typeof v !== "object") return undefined;
    v = v[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return v;
}

export function toggleJsonDeep(value, expanded, path) {
  const out = new Set(expanded), opening = !expanded.has(path);
  for (const sub of jsonContainers(valueAt(value, path))) {
    const full = path + sub;
    if (opening) out.add(full); else out.delete(full);
  }
  return out;
}

// --- Files Studio preview helpers -------------------------------------------

const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "tiff", "tif", "avif"]);
const DELIMITED_EXTS = new Set(["csv", "tsv"]);

/** Lower-case extension without the dot ("txt" when there is none). */
export function extOf(path) {
  const base = String(path ?? "").split(/[\\/]/).pop() ?? "";
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i + 1).toLowerCase() : "";
}

/** Viewer category for a file path. */
export function fileKind(path) {
  const ext = extOf(path);
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (DELIMITED_EXTS.has(ext)) return "csv";
  if (ext === "json") return "json";
  return "code";
}

/** Small stable hash for staged cache names (FNV-1a, base 36). */
export function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * Resolve a Markdown image reference relative to the Markdown file's folder.
 * Returns { kind, path }: local paths are normalized relative to the Files root
 * (leading "/" is root-relative); external and data URLs are never fetched.
 */
export function resolveMarkdownImage(src, docPath) {
  let p = String(src ?? "").trim();
  if (!p) return null;
  try { p = decodeURIComponent(p); } catch { /* keep literal */ }
  if (/^\/\//.test(p) || (/^[a-z][a-z0-9+.-]*:/i.test(p) && !/^[a-z]:[\\/]/i.test(p))) {
    return { kind: /^data:/i.test(p) ? "data" : "external", path: p };
  }
  p = p.replace(/\\/g, "/");
  const parts = p.startsWith("/") ? p.split("/") : [...String(docPath ?? "").split("/").slice(0, -1), ...p.split("/")];
  const out = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (out.length && out[out.length - 1] !== "..") out.pop(); else out.push(".."); }
    else out.push(seg);
  }
  return out.length ? { kind: "local", path: out.join("/") } : null;
}

/** Pixel size from an SVG's width/height or viewBox, or null. */
export function parseSvgSize(text) {
  const tag = String(text ?? "").match(/<svg\b[^>]*>/i)?.[0];
  if (!tag) return null;
  const attr = (name) => tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']+)["']`, "i"))?.[1]?.trim();
  const num = (v) => {
    if (!v) return null;
    const m = v.match(/^([0-9]*\.?[0-9]+)\s*(?:px)?$/i);
    return m ? Number(m[1]) : null;
  };
  const vb = attr("viewBox")?.split(/[\s,]+/).map(Number);
  const vbW = vb && vb.length === 4 && vb[2] > 0 ? vb[2] : null;
  const vbH = vb && vb.length === 4 && vb[3] > 0 ? vb[3] : null;
  const w = num(attr("width")), h = num(attr("height"));
  if (w && h) return { width: Math.round(w), height: Math.round(h) };
  if (w && vbW && vbH) return { width: Math.round(w), height: Math.round(w * vbH / vbW) };
  if (h && vbW && vbH) return { width: Math.round(h * vbW / vbH), height: Math.round(h) };
  if (vbW && vbH) return { width: Math.round(vbW), height: Math.round(vbH) };
  return null;
}

/** Reads `sips -g pixelWidth -g pixelHeight` output. */
export function parseSipsSize(output) {
  const text = String(output ?? "");
  const w = Number(text.match(/pixelWidth:\s*(\d+)/)?.[1]);
  const h = Number(text.match(/pixelHeight:\s*(\d+)/)?.[1]);
  return w > 0 && h > 0 ? { width: w, height: h } : null;
}

/** Scale an image to fit a box, keeping its aspect ratio. */
export function fitImageSize(width, height, availWidth, availHeight, { upscale = false } = {}) {
  if (!(width > 0) || !(height > 0)) return null;
  const aw = Math.max(1, Number(availWidth) || 1), ah = Math.max(1, Number(availHeight) || 1);
  let scale = Math.min(aw / width, ah / height);
  if (!upscale) scale = Math.min(scale, 1);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Trim table rows to at most maxCols columns. */
export function clampTable(rows, maxCols = 30) {
  let cols = 0;
  for (const row of rows) cols = Math.max(cols, row.length);
  const truncated = cols > maxCols;
  return {
    rows: truncated ? rows.map((row) => row.slice(0, maxCols)) : rows,
    cols: Math.min(cols, maxCols),
    truncated,
  };
}

/** Arguments for `osascript -l JavaScript -e <script> ...` PDF page rendering. */
export function pdfOsascriptArgs(script, file, outdir, key, from, to, width) {
  return ["-l", "JavaScript", "-e", script, String(file), String(outdir), String(key), String(from), String(to), String(width)];
}

/** Timestamp embedded in a staged cache filename, or null. */
export function stagedTimestamp(name) {
  const m = /-(\d{13})(?:-p\d+)?\.[A-Za-z0-9]+$/.exec(String(name ?? ""));
  return m ? Number(m[1]) : null;
}
