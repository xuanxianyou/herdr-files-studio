// Pure Markdown math helpers: math delimiter parsing, TeX sanitising,
// Unicode inline fallback conversion, cache key and PNG size reading.
// No Herdr/DOM imports, so node --test covers them directly.
import { hashString, stagedTimestamp } from "./preview-core.js";

export const MAX_MATH_BLOCKS = 30;
export const MAX_INLINE_MATH = 40;
export const MAX_MATH_TEX_CHARS = 4000;
export const MATH_DPI = 192;
export const MATH_FONT_SIZE = 15;

function pushText(out, buffer, text) {
  if (text) buffer += text;
  return buffer;
}

/** Quick check before running the full math tokenizer on plain Markdown text. */
export function mayContainMath(text) {
  const source = String(text ?? "");
  return source.includes("$") || source.includes("\\(") || source.includes("\\[");
}

/**
 * Scan Markdown into text/inline-math/display-math tokens outside fenced code
 * and inline code. Supports `$...$`, `\(...\)`, `$$...$$` and `\[...\]`;
 * escaped dollars (`\$`) and obvious currency (`$5`, `$5.00`, `$5 and $10`)
 * stay literal. Inline math tokens include `raw` and `tex`.
 */
export function parseMarkdownMath(text) {
  const source = String(text ?? "");
  const out = [];
  let buffer = "";
  let i = 0;
  const flush = () => { if (buffer) { out.push({ type: "text", text: buffer }); buffer = ""; } };
  const emit = (token) => { flush(); out.push(token); };
  const appendRange = (end) => { buffer += source.slice(i, end); i = end; };
  while (i < source.length) {
    const atLineStart = i === 0 || source[i - 1] === "\n";
    if (atLineStart) {
      const rest = source.slice(i);
      const fence = rest.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fence) {
        const marker = fence[1];
        const firstNl = source.indexOf("\n", i);
        let j = firstNl < 0 ? source.length : firstNl + 1;
        while (j < source.length) {
          const nl = source.indexOf("\n", j);
          const line = source.slice(j, nl < 0 ? source.length : nl);
          const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
          j = nl < 0 ? source.length : nl + 1;
          if (close && close[1][0] === marker[0] && close[1].length >= marker.length) break;
        }
        appendRange(j);
        continue;
      }
    }
    const ch = source[i];
    if (ch === "\\") {
      const next = source[i + 1];
      if (next === "$" || next === "\\" || next === "`") { buffer += source.slice(i, i + 2); i += 2; continue; }
      if (next === "(") {
        const end = source.indexOf("\\)", i + 2);
        if (end > i + 2) {
          const tex = source.slice(i + 2, end).trim();
          if (tex) { emit({ type: "inline", tex, raw: source.slice(i, end + 2), srcStart: i, srcEnd: end + 2 }); i = end + 2; continue; }
        }
        buffer += "\\("; i += 2; continue;
      }
      if (next === "[") {
        const end = source.indexOf("\\]", i + 2);
        if (end > i + 2) {
          const tex = source.slice(i + 2, end).trim();
          if (tex) { emit({ type: "display", tex, raw: source.slice(i, end + 2), srcStart: i, srcEnd: end + 2 }); i = end + 2; continue; }
        }
        buffer += "\\["; i += 2; continue;
      }
      buffer += ch; i++; continue;
    }
    if (ch === "`") {
      let run = 1;
      while (source[i + run] === "`") run++;
      const marker = "`".repeat(run);
      const end = source.indexOf(marker, i + run);
      if (end >= 0) { appendRange(end + run); continue; }
      buffer += source.slice(i, i + run); i += run; continue;
    }
    if (ch === "$" && source[i + 1] === "$") {
      const end = source.indexOf("$$", i + 2);
      if (end > i + 2) {
        const tex = source.slice(i + 2, end).trim();
        if (tex) { emit({ type: "display", tex, raw: source.slice(i, end + 2), srcStart: i, srcEnd: end + 2 }); i = end + 2; continue; }
      }
      buffer += "$$"; i += 2; continue;
    }
    if (ch === "$") {
      const next = source[i + 1];
      if (!next || /\s/.test(next) || next === "$") { buffer += "$"; i++; continue; }
      let j = i + 1, end = -1;
      while (j < source.length && source[j] !== "\n" && source[j] !== "\r") {
        if (source[j] === "\\" && source[j + 1] === "$") { j += 2; continue; }
        if (source[j] === "$") { end = j; break; }
        j++;
      }
      if (end > i + 1 && !/\s/.test(source[end - 1])) {
        const inner = source.slice(i + 1, end);
        const after = source[end + 1] ?? "";
        const currency = /^\d[\d,.]*$/.test(inner.trim()) || (after && /\d/.test(after));
        if (!currency && inner.trim()) {
          emit({ type: "inline", tex: inner.trim(), raw: source.slice(i, end + 1), srcStart: i, srcEnd: end + 1 });
          i = end + 1;
          continue;
        }
      }
      buffer += "$"; i++; continue;
    }
    buffer += ch; i++;
  }
  flush();
  return out;
}

/** Strip LaTeX constructs matplotlib's mathtext rejects, without running code. */
export function sanitizeTex(tex) {
  return String(tex ?? "").trim()
    .replace(/\\(?:display|text|script|scriptscript)style\b/g, "")
    .replace(/\\(?:label|tag)\{[^{}]*\}/g, "")
    .replace(/\\(?:nonumber|notag|limits|nolimits)\b/g, "")
    .replace(/\\(?:big|Big|bigg|Bigg)[lr]?\b/g, "")
    .replace(/\\[dt]frac\b/g, "\\frac")
    .replace(/\\[dt]binom\b/g, "\\binom")
    .replace(/\\operatorname\{([^{}]*)\}/g, "\\mathrm{$1}")
    .replace(/\\(?:begin|end)\{[^{}]*\}/g, "")
    .replace(/\\\\/g, " ")
    .replace(/&/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SYMBOLS = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η",
  theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π",
  varpi: "ϖ", rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ", phi: "φ",
  varphi: "φ", chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ",
  Xi: "Ξ", Pi: "Π", Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  infty: "∞", sum: "∑", prod: "∏", int: "∫", oint: "∮", partial: "∂", nabla: "∇",
  cdot: "·", cdots: "⋯", ldots: "…", dots: "…", times: "×", div: "÷", pm: "±", mp: "∓",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈", equiv: "≡",
  sim: "∼", simeq: "≃", propto: "∝", to: "→", rightarrow: "→", leftarrow: "←",
  leftrightarrow: "↔", Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", mapsto: "↦",
  in: "∈", notin: "∉", ni: "∋", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇",
  cup: "∪", cap: "∩", emptyset: "∅", varnothing: "∅", forall: "∀", exists: "∃", neg: "¬",
  land: "∧", lor: "∨", implies: "⇒", iff: "⇔", hbar: "ℏ", ell: "ℓ", Re: "ℜ", Im: "ℑ",
  angle: "∠", perp: "⊥", parallel: "∥", triangle: "△", degree: "°", prime: "′", circ: "∘",
  ast: "∗", star: "⋆", bullet: "•", langle: "⟨", rangle: "⟩", lfloor: "⌊", rfloor: "⌋",
  lceil: "⌈", rceil: "⌉", quad: " ", qquad: "  ", ",": " ", ";": " ", ":": " ", "!": "", " ": " ",
  "{": "{", "}": "}", "_": "_", "%": "%", "$": "$", "#": "#", "&": "&", "~": " ",
};
const SUPER = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻", "−": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", n: "ⁿ", i: "ⁱ", x: "ˣ", a: "ᵃ", b: "ᵇ", c: "ᶜ", k: "ᵏ", m: "ᵐ", t: "ᵗ" };
const SUB = { "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉", "+": "₊", "-": "₋", "−": "₋", "=": "₌", "(": "₍", ")": "₎", a: "ₐ", e: "ₑ", i: "ᵢ", n: "ₙ", x: "ₓ" };
const DOUBLE_STRUCK = { A: "𝔸", B: "𝔹", C: "ℂ", D: "𝔻", E: "𝔼", F: "𝔽", G: "𝔾", H: "ℍ", I: "𝕀", J: "𝕁", K: "𝕂", L: "𝕃", M: "𝕄", N: "ℕ", O: "𝕆", P: "ℙ", Q: "ℚ", R: "ℝ", S: "𝕊", T: "𝕋", U: "𝕌", V: "𝕍", W: "𝕎", X: "𝕏", Y: "𝕐", Z: "ℤ" };

function readArg(src, start) {
  let i = start;
  while (i < src.length && /\s/.test(src[i])) i++;
  if (i >= src.length) return { content: "", next: i };
  if (src[i] === "{") {
    let depth = 0, j = i;
    for (; j < src.length; j++) {
      if (src[j] === "\\") { j++; continue; }
      if (src[j] === "{") depth++;
      else if (src[j] === "}") { depth--; if (depth === 0) { j++; break; } }
    }
    return { content: src.slice(i + 1, j - 1), next: j };
  }
  if (src[i] === "\\") {
    let j = i + 1;
    if (j < src.length && /[A-Za-z]/.test(src[j])) { while (j < src.length && /[A-Za-z]/.test(src[j])) j++; }
    else j++;
    return { content: src.slice(i, j), next: j };
  }
  return { content: src[i], next: i + 1 };
}

function mapScript(text, map, marker) {
  let out = "", all = true;
  for (const ch of text) {
    if (map[ch] !== undefined) out += map[ch];
    else { all = false; break; }
  }
  if (all && out) return out;
  return `${marker}(${text})`;
}

function wrapTerm(s) { return s.length <= 1 ? s : `(${s})`; }

function texConvert(src) {
  let out = "", i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) break;
      if (/[A-Za-z]/.test(next)) {
        let j = i + 1;
        while (j < src.length && /[A-Za-z]/.test(src[j])) j++;
        const word = src.slice(i + 1, j);
        i = j;
        if (word === "frac") {
          const a = readArg(src, i); const b = readArg(src, a.next);
          out += `${wrapTerm(texConvert(a.content))}/${wrapTerm(texConvert(b.content))}`;
          i = b.next; continue;
        }
        if (word === "sqrt") {
          let idx = null;
          if (src[i] === "[") {
            const close = src.indexOf("]", i + 1);
            if (close > i + 1) { idx = texConvert(src.slice(i + 1, close)); i = close + 1; }
          }
          const a = readArg(src, i);
          const inner = texConvert(a.content);
          out += idx ? `${mapScript(idx, SUPER, "^")}${wrapTerm(inner)}` : `√${wrapTerm(inner)}`;
          i = a.next; continue;
        }
        if (word === "text") {
          const a = readArg(src, i);
          out += a.content.replace(/[{}]/g, "");
          i = a.next; continue;
        }
        if (word === "mathbb") {
          const a = readArg(src, i);
          out += a.content.split("").map((c) => DOUBLE_STRUCK[c] ?? c).join("");
          i = a.next; continue;
        }
        if (["mathrm", "mathbf", "mathit", "mathcal", "mathsf", "mathtt", "operatorname", "overline", "underline", "vec", "hat", "bar", "tilde"].includes(word)) {
          const a = readArg(src, i);
          out += texConvert(a.content);
          i = a.next; continue;
        }
        if (["left", "right", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr", "displaystyle", "textstyle", "scriptstyle", "limits", "nolimits"].includes(word)) continue;
        if (word === "begin" || word === "end") { const a = readArg(src, i); i = a.next; continue; }
        if (SYMBOLS[word] !== undefined) { out += SYMBOLS[word]; continue; }
        out += word; continue;
      }
      if (SYMBOLS[next] !== undefined) { out += SYMBOLS[next]; i += 2; continue; }
      out += next; i += 2; continue;
    }
    if (ch === "^" || ch === "_") {
      const a = readArg(src, i + 1);
      const inner = texConvert(a.content);
      out += mapScript(inner, ch === "^" ? SUPER : SUB, ch);
      i = a.next; continue;
    }
    if (ch === "{") {
      const a = readArg(src, i);
      out += texConvert(a.content);
      i = a.next; continue;
    }
    if (ch === "}" || ch === "$") { i++; continue; }
    if (ch === "&" || ch === "~") { out += " "; i++; continue; }
    if (ch === "\n" || ch === "\r" || ch === "\t") { out += " "; i++; continue; }
    out += ch; i++;
  }
  return out;
}

/**
 * Size an inline formula image to match the surrounding text. Stored math
 * widths/heights are half of the 192dpi PNG (the display sizing); scaling by
 * fontSize / stored em px matches the prose cap height, and maxWidth caps long
 * formulas like display math.
 */
export function inlineMathDisplaySize(width, height, fontSize = 15, maxWidth = Infinity) {
  const storedEm = (MATH_FONT_SIZE * MATH_DPI / 72) / 2;
  const scale = Math.max(0.05, (Number(fontSize) || 15) / storedEm);
  let w = Math.max(1, Math.round((Number(width) || 1) * scale));
  let h = Math.max(1, Math.round((Number(height) || 1) * scale));
  const cap = Number(maxWidth);
  if (Number.isFinite(cap) && cap > 0 && w > cap) {
    const k = cap / w;
    w = Math.max(1, Math.floor(cap));
    h = Math.max(1, Math.round(h * k));
  }
  return { width: w, height: h };
}

/** Unicode fallback for inline TeX formulas (Greek, scripts, fractions, sqrt, operators). */
export function texToUnicode(tex) {
  return texConvert(String(tex ?? "").trim()).replace(/\s+/g, " ").trim();
}

/** Replace inline/display math in Markdown text with Unicode fallback text. */
export function replaceMathWithUnicode(text) {
  const source = String(text ?? "");
  if (!source.includes("$") && !source.includes("\\(") && !source.includes("\\[")) return source;
  const tokens = parseMarkdownMath(source);
  let out = "";
  for (const token of tokens) {
    if (token.type === "text") out += token.text;
    else out += texToUnicode(token.tex);
  }
  return out;
}

export const MATH_DISK_KEEP = 400;
export const MATH_MANIFEST_LIMIT = 1000;
export const MATH_MANIFEST_NAME = ".math-cache.json";

/** Timestamped PNG name for a rendered formula (matches stagedTimestamp cleanup). */
export function mathDiskName(key, tone, ts, index = 0) {
  const safeTone = tone === "light" ? "light" : "dark";
  return `math-${key}-${safeTone}-${Number(ts) + (Number(index) || 0)}.png`;
}

/** Parse a formula cache filename; null for images/PDFs/other staged files. */
export function parseMathDiskName(name) {
  const text = String(name ?? "");
  const m = /^math-([0-9a-z]+)-(light|dark)-(\d{13})\.png$/i.exec(text);
  if (!m) return null;
  return { name: text, key: m[1], tone: m[2], ts: Number(m[3]) };
}

/** Validate a cached PNG and return the stored display dimensions (half 192dpi). */
export function mathEntryFromPng(name, bytes) {
  const size = pngSize(bytes);
  if (!size) return null;
  return {
    name,
    width: Math.max(1, Math.ceil(size.width / 2)),
    height: Math.max(1, Math.ceil(size.height / 2)),
  };
}

/** Group cached math filenames by formula key, newest timestamp first. */
export function indexMathDiskFiles(names) {
  const index = new Map();
  for (const raw of names ?? []) {
    const parsed = parseMathDiskName(raw);
    if (!parsed) continue;
    const list = index.get(parsed.key) ?? [];
    list.push(parsed);
    index.set(parsed.key, list);
  }
  for (const list of index.values()) {
    list.sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name));
  }
  return index;
}

/**
 * Pick the newest valid cached PNG for a formula key. Corrupt files are skipped
 * (and optionally removed) so a bad leftover never surfaces as a broken image.
 */
export async function findDiskMathEntry(index, key, readBytes, removeInvalid = null) {
  for (const candidate of index?.get?.(key) ?? []) {
    try {
      const bytes = await readBytes(candidate.name);
      const info = mathEntryFromPng(candidate.name, bytes);
      if (!info) {
        if (removeInvalid) await removeInvalid(candidate.name);
        continue;
      }
      return { ...candidate, ...info };
    } catch { /* vanished/unreadable candidate; try the next one */ }
  }
  return null;
}

/** Parse the small last-used manifest; corrupt/old data falls back to {}. */
export function parseMathManifest(raw) {
  let parsed;
  try { parsed = JSON.parse(String(raw ?? "")); } catch { return {}; }
  const entries = parsed && typeof parsed === "object" ? parsed.entries : null;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return {};
  const out = {};
  for (const [key, value] of Object.entries(entries)) {
    const n = Number(value);
    if (key && Number.isFinite(n) && n > 0) out[key] = n;
  }
  return out;
}

/** Keep the manifest bounded to the most recently used keys. */
export function trimMathManifest(entries, limit = MATH_MANIFEST_LIMIT) {
  const pairs = Object.entries(entries ?? {})
    .map(([key, value]) => [key, Number(value)])
    .filter(([key, value]) => key && Number.isFinite(value) && value > 0)
    .sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(pairs.slice(0, Math.max(1, Number(limit) || 1)));
}

/**
 * Decide which staged files to delete. Formula PNGs are kept in a separate
 * (larger) pool, ordered by manifest last-used time then filename timestamp,
 * so a recently reused old formula is not evicted by ordinary image staging.
 */
export function planStagedCleanup(names, { keepStaged = 80, keepMath = MATH_DISK_KEEP, lastUsed = {} } = {}) {
  const math = [], other = [];
  for (const raw of names ?? []) {
    const parsed = parseMathDiskName(raw);
    if (parsed) {
      const used = Number(lastUsed?.[parsed.key]);
      math.push({ name: parsed.name, ts: Math.max(parsed.ts, Number.isFinite(used) ? used : 0) });
      continue;
    }
    const ts = stagedTimestamp(raw);
    if (ts !== null) other.push({ name: raw, ts });
  }
  const remove = [];
  const prune = (list, keep) => {
    const cap = Math.max(0, Number(keep) || 0);
    if (list.length <= cap) return;
    list.sort((a, b) => b.ts - a.ts || a.name.localeCompare(b.name));
    if (cap === 0) { for (const item of list) remove.push(item.name); return; }
    const cutoff = list[cap - 1].ts;
    for (const item of list) if (item.ts < cutoff) remove.push(item.name);
  };
  prune(math, keepMath);
  prune(other, keepStaged);
  return remove;
}

/** Cache key for a rendered formula (TeX + color + dpi). */
export function mathCacheKey(tex, color, dpi = MATH_DPI) {
  return hashString(`${sanitizeTex(tex)}\u0000${color}\u0000${dpi}`);
}

/** Read PNG width/height from its IHDR bytes (Uint8Array/Buffer), or null. */
export function pngSize(bytes) {
  if (!bytes || bytes.length < 24) return null;
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return null;
  const view = new DataView(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength ?? bytes.length);
  const width = view.getUint32(16, false), height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}
