// Pure Design v2 helpers: theme-derived syntax palette, file-type accent
// tokens, Markdown fence splitting/heights and tab working-set helpers.
// No Herdr or DOM imports, so node --test exercises them directly.

import { extOf, fileKind } from "./preview-core.js";
import { parseMarkdownMath, texToUnicode } from "./math-core.js";

export const MAX_OPEN_TABS = 10;

/** Supported view modes per file kind, default first (Markdown starts in Source). */
export const VIEW_MODES = {
  markdown: ["source", "preview"],
  csv: ["table", "source"],
  json: ["tree", "source"],
  image: ["image"],
  pdf: ["pdf"],
  code: ["source"],
};

/** Default mode for a freshly opened file kind. */
export function defaultViewMode(kind) {
  return (VIEW_MODES[kind] ?? VIEW_MODES.code)[0];
}

/** Toolbar mode buttons in display order; null when the kind has no switcher. */
export function modeChoices(kind) {
  if (kind === "markdown") return [["source", "Source"], ["preview", "Preview"]];
  if (kind === "csv") return [["table", "Table"], ["source", "Source"]];
  if (kind === "json") return [["tree", "Tree"], ["source", "Source"]];
  return null;
}

const JS_LIKE = new Set(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"]);

// Broad families, never one hue per extension: the point is quick visual
// orientation, not a rainbow. Values are theme-token names, so both dark and
// light themes stay in control of contrast.
const EXTENSION_ACCENTS = {
  // documents / notes
  txt: "ansi4", text: "ansi4", rst: "ansi4", org: "ansi4", adoc: "ansi4",
  // scripting / systems languages
  py: "ansi4", pyi: "ansi4", lua: "ansi4",
  rb: "ansi1", php: "ansi1", java: "ansi1", kt: "ansi1", kts: "ansi1", swift: "ansi1", cs: "ansi1", rs: "ansi1",
  c: "ansi1", h: "ansi1", cc: "ansi1", cpp: "ansi1", cxx: "ansi1", hpp: "ansi1",
  go: "ansi6", sql: "ansi6",
  // web markup / styling
  html: "ansi5", htm: "ansi5", css: "ansi5", scss: "ansi5", sass: "ansi5", less: "ansi5",
  vue: "ansi5", svelte: "ansi5", astro: "ansi5",
  // shells
  sh: "ansi2", bash: "ansi2", zsh: "ansi2", fish: "ansi2", ps1: "ansi2", bat: "ansi2", cmd: "ansi2",
  // configuration / structured data
  yaml: "ansi6", yml: "ansi6", toml: "ansi6", ini: "ansi6", conf: "ansi6", env: "ansi6", jsonc: "ansi3", jsonl: "ansi3",
};

/** Theme token name used for a file's accent dot/icon (resolved by the caller). */
export function fileAccentToken(path) {
  const kind = fileKind(path), ext = extOf(path);
  if (kind === "markdown") return "ansi4"; // blue
  if (kind === "image") return "ansi2"; // green
  if (kind === "pdf") return "ansi1"; // red
  if (kind === "csv") return "ansi6"; // teal/cyan
  if (kind === "json") return "ansi3"; // amber/yellow
  if (JS_LIKE.has(ext)) return "ansi3"; // scripts: warm yellow
  return EXTENSION_ACCENTS[ext] ?? "ansi5"; // other code: violet
}

/**
 * Deliberate semantic syntax colors derived from theme() tokens. Keeps the
 * same keys on dark (Nord) and light (paper) themes; no fixed hex values.
 */
export function syntaxPalette(t, kind = "code") {
  const theme = t ?? {};
  const pick = (...names) => {
    for (const name of names) if (theme[name]) return theme[name];
    return theme.foreground;
  };
  const base = {
    keyword: pick("ansi5", "accent"),
    string: pick("ansi2"),
    comment: pick("muted"),
    function: pick("ansi4", "accent"),
    type: pick("ansi3"),
    number: pick("ansi1"),
    constant: pick("ansi6", "ansi4"),
    variable: pick("foreground"),
    operator: pick("accent", "ansi6"),
    punctuation: pick("muted"),
    boolean: pick("ansi1", "ansi5"),
    "string.escape": pick("ansi3", "ansi1"),
  };
  if (kind === "markdown") {
    return {
      ...base,
      heading: pick("accent", "ansi6"),
      strong: pick("ansi3", "ansi1"),
      emphasis: pick("ansi5"),
      code: pick("ansi2"),
      quote: pick("muted"),
      list: pick("ansi4"),
      link: pick("ansi6", "ansi4"),
    };
  }
  return base;
}

const FENCE_LANG = {
  ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js",
  js: "js", javascript: "js", typescript: "js",
  json: "json", jsonc: "json", json5: "json",
  toml: "yaml", yml: "yaml", yaml: "yaml",
  svelte: "html", vue: "html", html: "html", xml: "html",
  sh: "bash", shell: "bash", zsh: "bash", bash: "bash",
  py: "python", python: "python",
  rb: "ruby", ruby: "ruby",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  txt: "txt", text: "txt", plaintext: "txt", plain: "txt",
};

/** Clean language label and EditorState language for a fence info string. */
export function fenceInfo(info) {
  let token = String(info ?? "").trim().split(/\s+/)[0] ?? "";
  token = token.replace(/^\{\.?/, "").replace(/\}$/, "").toLowerCase();
  const language = token ? (FENCE_LANG[token] ?? token) : "txt";
  return { lang: token || "text", language };
}

/**
 * Split a Markdown text block into prose and fenced code pieces:
 * `{ type: "text", text }` and `{ type: "code", lang, language, code }`.
 * Unclosed fences run to the end of the block (CommonMark-style).
 */
export function splitFencedCodeLimited(text, limit = Infinity) {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Infinity;
  const blocks = [];
  let truncated = false;
  let prose = [], code = [], fence = null;
  const pushBlock = (block) => {
    if (blocks.length >= cap) { truncated = true; return false; }
    blocks.push(block);
    return true;
  };
  const flushProse = () => {
    if (!prose.length) return true;
    const joined = prose.join("\n");
    prose = [];
    if (joined.trim() && !pushBlock({ type: "text", text: joined })) return false;
    return true;
  };
  const flushCode = () => {
    if (!fence) return true;
    const { lang, language } = fenceInfo(fence.info);
    const block = { type: "code", lang, language, code: code.join("\n") };
    code = [];
    fence = null;
    return pushBlock(block);
  };
  const lines = String(text ?? "").split("\n");
  for (const line of lines) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.marker[0] && close[1].length >= fence.marker.length) {
        if (!flushCode()) break;
      } else code.push(line);
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      if (!flushProse()) break;
      fence = { marker: open[1], info: open[2].trim() };
      code = [];
      continue;
    }
    prose.push(line);
  }
  if (!truncated) {
    if (fence) { if (!flushCode()) truncated = true; }
    else if (!flushProse()) truncated = true;
  }
  return { blocks, truncated };
}

export function splitFencedCode(text) {
  return splitFencedCodeLimited(text).blocks;
}

/** Fixed Editor height for a fenced code block in the Markdown preview. */
export function fenceHeight(code, fontSize = 13, maxHeight = 360) {
  const lines = Math.max(1, String(code ?? "").split("\n").length);
  const lineHeight = Math.max(12, Math.round((Number(fontSize) || 13) * 1.55));
  return Math.min(maxHeight, Math.max(36, lines * lineHeight + 16));
}

/** Line count for the footer/status strip. */
export function lineCount(text) {
  const value = String(text ?? "");
  if (!value) return 0;
  return value.split("\n").length - (value.endsWith("\n") ? 1 : 0);
}

/** Next tab to show (or null for the tree) after closing `closing`. */
export function closeTabTarget(openFiles, closing, current) {
  const list = Array.isArray(openFiles) ? openFiles : [];
  const at = list.indexOf(closing);
  const remaining = list.filter((path) => path !== closing);
  if (current !== closing) return { openFiles: remaining, next: current ?? null };
  if (!remaining.length) return { openFiles: [], next: null };
  const index = Math.min(at < 0 ? remaining.length - 1 : at, remaining.length - 1);
  return { openFiles: remaining, next: remaining[index] };
}

/**
 * Add/enforce the max tab count by dropping least-recently-used tabs, never
 * dropping `keep` (the just-activated file). `lastUsed` is a Map of path -> number.
 */
export function trimOpenFiles(openFiles, lastUsed, keep, max = MAX_OPEN_TABS) {
  const out = (openFiles ?? []).slice();
  const removed = [];
  const cap = Math.max(1, max);
  while (out.length > cap) {
    let victim = -1, oldest = Infinity;
    for (let i = 0; i < out.length; i++) {
      if (out[i] === keep) continue;
      const used = lastUsed?.get?.(out[i]) ?? 0;
      if (used < oldest) { oldest = used; victim = i; }
    }
    if (victim < 0) break;
    removed.push(out.splice(victim, 1)[0]);
  }
  return { openFiles: out, removed };
}

/** Thousands-separated non-negative integer for banners/status. */
export function formatCount(n) {
  const value = Math.max(0, Math.round(Number(n) || 0));
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Number of U+FFFD replacement characters decoded from invalid UTF-8. */
export function invalidUtf8Count(text) {
  let count = 0;
  for (const ch of String(text ?? "")) if (ch === "\uFFFD") count++;
  return count;
}

/** Clear truncation banner text for any text viewer (code, log, previews). */
export function truncationNotice(totalChars, totalLines, shownChars = 400000) {
  const total = Math.max(0, Number(totalChars) || 0);
  const shown = Math.min(Math.max(0, Number(shownChars) || 0), total);
  const lines = Math.max(0, Number(totalLines) || 0);
  return `Showing the first ${formatCount(shown)} of ${formatCount(total)} chars · ${formatCount(lines)} ${lines === 1 ? "line" : "lines"} in file`;
}

/** Warning text when U+FFFD replacement characters were decoded. */
export function encodingWarningText(count) {
  const n = Math.max(0, Number(count) || 0);
  if (!n) return "";
  return `Invalid UTF-8 — ${formatCount(n)} replacement character${n === 1 ? "" : "s"} (\uFFFD) shown; the file may contain corrupted bytes`;
}

/** Theme token for a Markdown preview heading level. */
export function headingThemeKey(level) {
  const n = Number(level) || 1;
  if (n <= 2) return "accent";
  if (n <= 4) return "ansi4";
  return "muted";
}

/**
 * Split Markdown prose into text and ATX heading pieces without touching
 * fenced code blocks. Headings keep their raw line for TextView.markdown and
 * expose level/text for styling.
 */
export function splitMarkdownHeadingsLimited(text, limit = Infinity) {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Infinity;
  const out = [];
  let buffer = [], fence = null, truncated = false;
  const pushBlock = (block) => {
    if (out.length >= cap) { truncated = true; return false; }
    out.push(block);
    return true;
  };
  const flush = () => {
    const joined = buffer.join("\n");
    buffer = [];
    if (joined.trim() && !pushBlock({ type: "text", text: joined })) return false;
    return true;
  };
  for (const line of String(text ?? "").split("\n")) {
    if (fence) {
      buffer.push(line);
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = open[1];
      buffer.push(line);
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (heading) {
      if (!flush()) break;
      if (!pushBlock({ type: "heading", level: heading[1].length, text: heading[2].trim(), raw: line.trim() })) break;
    } else {
      buffer.push(line);
    }
  }
  if (!truncated) { if (!flush()) truncated = true; }
  return { blocks: out, truncated };
}

export function splitMarkdownHeadings(text) {
  return splitMarkdownHeadingsLimited(text).blocks;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Only http(s)/mailto and relative/anchor URLs survive HTML inline conversion. */
export function safeLinkUrl(url) {
  const target = String(url ?? "").trim();
  if (!target) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return /^(https?|mailto):/i.test(target) ? target : "";
  return target;
}

function inlineHtml(source) {
  const text = String(source ?? "");
  let out = "", i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}\[\]()#+\-.!]/.test(text[i + 1])) {
      out += escapeHtml(text[i + 1]);
      i += 2;
      continue;
    }
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        out += `<code>${escapeHtml(text.slice(i + 1, end))}</code>`;
        i = end + 1;
        continue;
      }
    }
    if (ch === "[") {
      const link = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(text.slice(i));
      if (link) {
        const href = safeLinkUrl(link[2]);
        const label = inlineHtml(link[1]);
        out += href ? `<a href="${escapeHtml(href)}">${label}</a>` : label;
        i += link[0].length;
        continue;
      }
    }
    if ((ch === "*" || ch === "_") && text[i + 1] !== ch) {
      const prev = i > 0 ? text[i - 1] : " ";
      const canOpen = ch === "*" ? true : !/[\w]/.test(prev);
      if (canOpen) {
        let j = i + 1;
        while (j < text.length) {
          if (text[j] === ch && text[j - 1] !== "\\") {
            if (j + 1 < text.length && ch === "_" && /[\w]/.test(text[j + 1])) { j++; continue; }
            break;
          }
          j++;
        }
        const inner = text.slice(i + 1, j);
        if (j > i + 1 && j < text.length && !/\s/.test(inner[0] ?? "") && !/\s/.test(inner[inner.length - 1] ?? "")) {
          out += `<em>${inlineHtml(inner)}</em>`;
          i = j + 1;
          continue;
        }
      }
    }
    if ((ch === "*" || ch === "_") && text[i + 1] === ch) {
      const marker = ch + ch, start = i + 2;
      const end = text.indexOf(marker, start);
      const inner = end > start ? text.slice(start, end) : "";
      if (end > start && !/\s/.test(inner[0] ?? "") && !/\s/.test(inner[inner.length - 1] ?? "")) {
        out += `<strong>${inlineHtml(inner)}</strong>`;
        i = end + 2;
        continue;
      }
    }
    out += escapeHtml(ch);
    i++;
  }
  return out;
}

/** Unicode fallback styling for one inline formula. */
export function inlineMathFallbackHtml(tex) {
  return `<strong>${escapeHtml(texToUnicode(tex))}</strong>`;
}

// Every Markdown preview re-render asks for the same inline HTML. Keep a
// bounded memo so scrolling / sidebar actions do not repeat this CPU work.
const INLINE_HTML_CACHE = new Map();
const INLINE_HTML_CACHE_MAX = 512;

/** Escape inline Markdown to a tiny HTML fragment (strong/em/code/links). */
export function markdownInlineToHtml(text) {
  const source = String(text ?? "").trim();
  if (!source) return "";
  const hit = INLINE_HTML_CACHE.get(source);
  if (hit !== undefined) {
    INLINE_HTML_CACHE.delete(source);
    INLINE_HTML_CACHE.set(source, hit);
    return hit;
  }
  const paragraphs = source.split(/\n{2,}/)
    .map((part) => part.split("\n").map((line) => line.trim()).join(" ").trim())
    .filter(Boolean);
  const result = paragraphs.map((part) => {
    let html = "";
    for (const token of parseMarkdownMath(part)) {
      if (token.type === "text") html += inlineHtml(token.text);
      else html += inlineMathFallbackHtml(token.tex);
    }
    return `<span>${html}</span>`;
  }).join("<br>");
  INLINE_HTML_CACHE.set(source, result);
  if (INLINE_HTML_CACHE.size > INLINE_HTML_CACHE_MAX) {
    INLINE_HTML_CACHE.delete(INLINE_HTML_CACHE.keys().next().value);
  }
  return result;
}

function pushPlainAtoms(out, plain) {
  if (!plain) return;
  for (const part of plain.split(/(\s+)/)) {
    if (!part) continue;
    if (/^\s+$/.test(part)) out.push({ kind: "space" });
    else out.push({ kind: "inline", source: part });
  }
}

/** Top-level inline Markdown units; links/strong/em/code are never split. */
function inlineAtoms(source) {
  const out = [];
  const text = String(source ?? "");
  let plain = "", i = 0;
  const flushPlain = () => { pushPlainAtoms(out, plain); plain = ""; };
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      plain += text.slice(i, i + 2); i += 2; continue;
    }
    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      const marker = "`".repeat(run);
      const end = text.indexOf(marker, i + run);
      if (end >= 0) {
        flushPlain();
        out.push({ kind: "inline", source: text.slice(i, end + run) });
        i = end + run; continue;
      }
      plain += ch; i++; continue;
    }
    if (ch === "[") {
      const m = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(text.slice(i));
      if (m) {
        flushPlain();
        out.push({ kind: "inline", source: m[0] });
        i += m[0].length; continue;
      }
    }
    if (ch === "*" || ch === "_") {
      if (text[i + 1] === ch) {
        const marker = ch + ch, start = i + 2, end = text.indexOf(marker, start);
        const inner = end > start ? text.slice(start, end) : "";
        if (end > start && !/\s/.test(inner[0] ?? "") && !/\s/.test(inner[inner.length - 1] ?? "")) {
          flushPlain();
          out.push({ kind: "inline", source: text.slice(i, end + 2) });
          i = end + 2; continue;
        }
      } else {
        const prev = i > 0 ? text[i - 1] : " ";
        const canOpen = ch === "*" ? true : !/[\w]/.test(prev);
        if (canOpen) {
          let j = i + 1;
          while (j < text.length) {
            if (text[j] === ch && text[j - 1] !== "\\") {
              if (j + 1 < text.length && ch === "_" && /[\w]/.test(text[j + 1])) { j++; continue; }
              break;
            }
            j++;
          }
          const inner = text.slice(i + 1, j);
          if (j > i + 1 && j < text.length && !/\s/.test(inner[0] ?? "") && !/\s/.test(inner[inner.length - 1] ?? "")) {
            flushPlain();
            out.push({ kind: "inline", source: text.slice(i, j + 1) });
            i = j + 1; continue;
          }
        }
      }
    }
    plain += ch; i++;
  }
  flushPlain();
  return out;
}

/**
 * Split a simple Markdown paragraph into flex-wrap inline runs for real inline
 * math images. Text runs carry tiny HTML (strong/em/code/links) and are cut at
 * top-level whitespace within maxChars; math runs carry tex/raw. `spaceBefore`
 * records whitespace between runs, with leading/trailing flags for callers
 * assembling paragraph segments around separate math runs.
 */
const INLINE_RUNS_CACHE = new Map();
const INLINE_RUNS_CACHE_MAX = 256;

export function markdownInlineRuns(text, { maxChars = 48 } = {}) {
  const raw = String(text ?? "");
  const cacheKey = `${maxChars}\u0000${raw}`;
  const hit = INLINE_RUNS_CACHE.get(cacheKey);
  if (hit !== undefined) {
    INLINE_RUNS_CACHE.delete(cacheKey);
    INLINE_RUNS_CACHE.set(cacheKey, hit);
    return hit;
  }
  const leadingSpace = /^\s/.test(raw);
  const trailingSpace = /\s$/.test(raw);
  const source = raw.split(/\r?\n/).map((line) => line.trim()).join(" ").trim();
  if (!source) return { runs: [], leadingSpace, trailingSpace, hasMath: false };
  const atoms = [];
  for (const token of parseMarkdownMath(source)) {
    if (token.type === "inline") atoms.push({ kind: "math", tex: token.tex, raw: token.raw });
    else if (token.type === "display") {
      for (const atom of inlineAtoms(token.raw)) atoms.push(atom);
    } else {
      for (const atom of inlineAtoms(token.text)) atoms.push(atom);
    }
  }
  const limit = Math.max(8, Number(maxChars) || 48);
  const runs = [];
  let chunk = "", chunkSpace = false, pendingSpace = false, hasMath = false;
  const flush = () => {
    if (!chunk) return;
    runs.push({ type: "text", source: chunk, html: `<span>${inlineHtml(chunk)}</span>`, spaceBefore: chunkSpace });
    chunk = ""; chunkSpace = false;
  };
  for (const atom of atoms) {
    if (atom.kind === "space") { pendingSpace = true; continue; }
    if (atom.kind === "math") {
      flush();
      runs.push({ type: "math", tex: atom.tex, raw: atom.raw, spaceBefore: pendingSpace });
      pendingSpace = false; hasMath = true;
      continue;
    }
    if (!chunk) {
      chunkSpace = pendingSpace;
      chunk = atom.source;
      pendingSpace = false;
    } else if (pendingSpace && chunk.length + 1 + atom.source.length > limit) {
      flush();
      chunkSpace = true;
      chunk = atom.source;
      pendingSpace = false;
    } else {
      chunk += (pendingSpace ? " " : "") + atom.source;
      pendingSpace = false;
    }
  }
  flush();
  const result = { runs, leadingSpace, trailingSpace, hasMath };
  INLINE_RUNS_CACHE.set(cacheKey, result);
  if (INLINE_RUNS_CACHE.size > INLINE_RUNS_CACHE_MAX) {
    INLINE_RUNS_CACHE.delete(INLINE_RUNS_CACHE.keys().next().value);
  }
  return result;
}

/**
 * True when a Markdown text block is plain paragraph content (no headings,
 * lists, tables, fences, reference definitions or raw HTML), so the HTML
 * inline fallback cannot regress block-level markdown.
 */
export function isSimpleMarkdownParagraph(text) {
  const source = String(text ?? "").trim();
  if (!source) return false;
  for (const line of source.split("\n")) {
    if (!line.trim()) return false;
    if (/^ {0,3}(?:#{1,6}(?:\s|$)|[-*+]\s|\d+[.)]\s|>|\||`{3,}|~{3,}|<[A-Za-z!\/]|\[[^\]]+\]:)/.test(line)) return false;
    if (/^ {4,}\S/.test(line)) return false;
    if (line.includes("|")) return false;
  }
  return true;
}
