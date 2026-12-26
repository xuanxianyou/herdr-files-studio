// Pure Markdown reading helpers: Herdr UI-font selection and cache keys,
// typography scale, outline construction/location and fence copy keys.
// No Herdr or DOM imports so node:test can cover them directly.

export const DEFAULT_UI_READING_FONT = "Geist";
export const MARKDOWN_BODY_SIZE = 15;
export const MARKDOWN_BODY_LINE_HEIGHT = 1.6; // 15px body -> 24px line box

/** Font family for Markdown prose: the Herdr UI font, else the bundled Geist. */
export function readingFontName(font) {
  const ui = typeof font?.ui_font === "string" ? font.ui_font.trim() : "";
  return ui || DEFAULT_UI_READING_FONT;
}

/**
 * Cache signature for the reading font. Includes the UI font, legacy font
 * fields and the current theme so a font, theme or UI-font change never reuses
 * a stale resolved family.
 */
export function readingFontCacheKey(font, themeTokens = null) {
  const value = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
  const themeSig = themeTokens && typeof themeTokens === "object"
    ? Object.keys(themeTokens).sort().map((key) => `${key}=${value(themeTokens[key])}`).join(";")
    : value(themeTokens);
  return [
    readingFontName(font),
    value(font?.ui_font),
    value(font?.font_family),
    value(font?.font_size),
    value(font?.appearance),
    themeSig,
  ].join("\u0000");
}

/** Body typography for Markdown prose (herdr-md feel: 15px / ~1.6). */
export function markdownBodyTypography() {
  return {
    size: MARKDOWN_BODY_SIZE,
    lineHeight: MARKDOWN_BODY_LINE_HEIGHT,
    lineHeightPx: Math.round(MARKDOWN_BODY_SIZE * MARKDOWN_BODY_LINE_HEIGHT),
    lineHeightCss: `${Math.round(MARKDOWN_BODY_SIZE * MARKDOWN_BODY_LINE_HEIGHT)}px`,
  };
}

const HEADING_SPECS = {
  1: { size: 34, lineHeight: 1.2, topPad: 16, bottomPad: 8 },
  2: { size: 26, lineHeight: 1.25, topPad: 14, bottomPad: 7 },
  3: { size: 21, lineHeight: 1.3, topPad: 12, bottomPad: 5 },
  4: { size: 18, lineHeight: 1.35, topPad: 10, bottomPad: 4 },
  5: { size: 16, lineHeight: 1.4, topPad: 8, bottomPad: 3 },
  6: { size: 15, lineHeight: 1.45, topPad: 8, bottomPad: 3 },
};

/** Heading typography: H1–H6 are 34/26/21/18/16/15 px. */
export function markdownHeadingTypography(level) {
  const n = Math.max(1, Math.min(6, Math.floor(Number(level)) || 1));
  const spec = HEADING_SPECS[n];
  const lineHeightPx = Math.round(spec.size * spec.lineHeight);
  return {
    level: n,
    size: spec.size,
    lineHeight: spec.lineHeight,
    lineHeightPx,
    lineHeightCss: `${lineHeightPx}px`,
    topPad: spec.topPad,
    bottomPad: spec.bottomPad,
  };
}

/**
 * Whether a Markdown part produces a child in the preview column. Must match
 * renderMarkdown's loop so outline child indexes stay in sync with the UI.
 */
export function markdownBlockRenders(block) {
  if (!block) return false;
  if (block.type === "text") return Boolean(String(block.text ?? "").trim());
  return block.type === "heading" || block.type === "image" || block.type === "fence" || block.type === "math-display";
}

/**
 * Outline entries for headings (default H1–H3). `blockIndex` is the index in
 * doc.blocks, `childIndex` the rendered block child in the scroll column —
 * duplicate heading names still jump to their own block.
 */
export function buildMarkdownOutline(blocks, { minLevel = 1, maxLevel = 3 } = {}) {
  const out = [];
  let childIndex = 0;
  const list = Array.isArray(blocks) ? blocks : [];
  for (let blockIndex = 0; blockIndex < list.length; blockIndex++) {
    const block = list[blockIndex];
    if (!markdownBlockRenders(block)) continue;
    if (block.type === "heading") {
      const level = Math.max(1, Math.floor(Number(block.level)) || 1);
      if (level >= minLevel && level <= maxLevel) {
        const text = String(block.text ?? block.raw ?? "").trim();
        out.push({ id: `heading-${blockIndex}`, blockIndex, childIndex, level, text: text || "(untitled)" });
      }
    }
    childIndex++;
  }
  return out;
}

/** Find an outline item by its source block index (never by heading text). */
export function findOutlineEntry(items, blockIndex) {
  const index = Number(blockIndex);
  if (!Array.isArray(items) || !Number.isFinite(index)) return null;
  return items.find((item) => item.blockIndex === index) ?? null;
}

/** Stable key for per-fence "Copied" state (file + block index). */
export function fenceCopyKey(file, index) {
  return `${String(file ?? "")}#${Number.isFinite(Number(index)) ? Number(index) : 0}`;
}
