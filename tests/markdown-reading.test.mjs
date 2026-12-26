import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_UI_READING_FONT, readingFontName, readingFontCacheKey,
  markdownBodyTypography, markdownHeadingTypography,
  markdownBlockRenders, buildMarkdownOutline, findOutlineEntry, fenceCopyKey,
} from "../mods/files-studio/reading-core.js";

test("Markdown reading font follows the Herdr UI font with a Geist fallback", () => {
  assert.equal(readingFontName({ ui_font: "Inter", font_family: "JetBrains Mono" }), "Inter");
  assert.equal(readingFontName({ ui_font: "  Geist  " }), "Geist");
  assert.equal(readingFontName({}), DEFAULT_UI_READING_FONT);
  assert.equal(readingFontName({ font_family: "JetBrains Mono" }), "Geist");
  assert.equal(readingFontName(null), "Geist");
});

test("reading font cache key invalidates on UI font, font fields and theme changes", () => {
  const theme = { foreground: "#eeeeee", background: "#111111", accent: "#88aaff" };
  const base = readingFontCacheKey({ ui_font: "Inter", font_family: "JetBrains Mono", font_size: 14 }, theme);
  assert.equal(base, readingFontCacheKey({ ui_font: "Inter", font_family: "JetBrains Mono", font_size: 14 }, { ...theme }));
  assert.notEqual(base, readingFontCacheKey({ ui_font: "SF Pro", font_family: "JetBrains Mono", font_size: 14 }, theme));
  assert.notEqual(base, readingFontCacheKey({ ui_font: "Inter", font_family: "Geist Mono", font_size: 14 }, theme));
  assert.notEqual(base, readingFontCacheKey({ ui_font: "Inter", font_family: "JetBrains Mono", font_size: 15 }, theme));
  assert.notEqual(base, readingFontCacheKey({ ui_font: "Inter", font_family: "JetBrains Mono", font_size: 14 }, { ...theme, foreground: "#ffffff" }));
  assert.notEqual(readingFontCacheKey({ ui_font: "Inter" }), readingFontCacheKey({ ui_font: "Inter" }, { foreground: "#fff" }));
});

test("Markdown typography uses 15px body and herdr-md heading sizes", () => {
  const body = markdownBodyTypography();
  assert.equal(body.size, 15);
  assert.equal(body.lineHeight, 1.6);
  assert.equal(body.lineHeightPx, 24);
  const sizes = [1, 2, 3, 4, 5, 6].map((level) => markdownHeadingTypography(level).size);
  assert.deepEqual(sizes, [34, 26, 21, 18, 16, 15]);
  for (let level = 1; level <= 6; level++) {
    const t = markdownHeadingTypography(level);
    assert.equal(t.level, level);
    assert.ok(t.lineHeightPx > t.size);
    assert.ok(t.topPad >= 0 && t.bottomPad >= 0);
    assert.match(t.lineHeightCss, /^\d+px$/);
  }
  assert.equal(markdownHeadingTypography(0).level, 1);
  assert.equal(markdownHeadingTypography(99).level, 6);
});

test("outline lists H1–H3 with unique block and rendered child indexes", () => {
  const blocks = [
    { type: "heading", level: 1, text: "Intro", raw: "# Intro" },
    { type: "text", text: "paragraph" },
    { type: "text", text: "   " }, // not rendered: must not advance childIndex
    { type: "heading", level: 4, text: "Skipped H4", raw: "#### Skipped H4" },
    { type: "heading", level: 2, text: "Details", raw: "## Details" },
    { type: "fence", code: "x", language: "js", lang: "js" },
    { type: "heading", level: 2, text: "Details", raw: "## Details" }, // duplicate name
    { type: "heading", level: 3, text: "Deep", raw: "### Deep" },
    { type: "image", block: {}, entryIndex: 0 },
    { type: "heading", level: 5, text: "Small", raw: "##### Small" },
  ];
  const outline = buildMarkdownOutline(blocks);
  assert.deepEqual(outline.map((item) => [item.blockIndex, item.childIndex, item.level, item.text]), [
    [0, 0, 1, "Intro"],
    [4, 3, 2, "Details"],
    [6, 5, 2, "Details"],
    [7, 6, 3, "Deep"],
  ]);
  assert.equal(new Set(outline.map((item) => item.id)).size, outline.length);
  assert.equal(findOutlineEntry(outline, 6).childIndex, 5);
  assert.equal(findOutlineEntry(outline, 2), null);
  assert.equal(findOutlineEntry(outline, "6").text, "Details");
  assert.deepEqual(buildMarkdownOutline([]), []);
  assert.deepEqual(buildMarkdownOutline(null), []);
  assert.equal(markdownBlockRenders({ type: "text", text: "" }), false);
  assert.equal(markdownBlockRenders({ type: "heading", text: "x" }), true);
});

test("fence copy keys distinguish files and block indexes", () => {
  assert.equal(fenceCopyKey("README.md", 0), "README.md#0");
  assert.equal(fenceCopyKey("README.md", 2), "README.md#2");
  assert.notEqual(fenceCopyKey("README.md", 2), fenceCopyKey("docs/a.md", 2));
});
