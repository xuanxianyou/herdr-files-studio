import test from "node:test";
import assert from "node:assert/strict";

import {
  headingThemeKey, splitMarkdownHeadings, markdownInlineToHtml,
  isSimpleMarkdownParagraph, safeLinkUrl,
} from "../mods/files-studio/design-core.js";

test("Markdown headings split outside fences and map to theme colors", () => {
  const pieces = splitMarkdownHeadings([
    "Intro",
    "# Title",
    "Body text",
    "```md",
    "# not a heading",
    "```",
    "## Sub ##",
    "tail",
  ].join("\n"));
  assert.deepEqual(pieces.map((p) => p.type), ["text", "heading", "text", "heading", "text"]);
  assert.equal(pieces[1].level, 1);
  assert.equal(pieces[1].text, "Title");
  assert.equal(pieces[1].raw, "# Title");
  assert.ok(pieces[2].text.includes("# not a heading"));
  assert.equal(pieces[3].level, 2);
  assert.equal(pieces[3].text, "Sub");
  assert.equal(headingThemeKey(1), "accent");
  assert.equal(headingThemeKey(2), "accent");
  assert.equal(headingThemeKey(3), "ansi4");
  assert.equal(headingThemeKey(5), "muted");
  assert.deepEqual(splitMarkdownHeadings("no headings here"), [{ type: "text", text: "no headings here" }]);
});

test("inline Markdown HTML fallback renders strong/emphasis/code/links and escapes HTML", () => {
  const html = markdownInlineToHtml("**Bold should be warm.** *Emphasis should be distinct.* `x < y` [docs](https://example.com/a?x=1&y=2)");
  assert.match(html, /<strong>Bold should be warm\.<\/strong>/);
  assert.match(html, /<em>Emphasis should be distinct\.<\/em>/);
  assert.match(html, /<code>x &lt; y<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2">docs<\/a>/);
  const escaped = markdownInlineToHtml("snake_case and <script>alert(1)</script>");
  assert.ok(!escaped.includes("<script>"));
  assert.ok(escaped.includes("snake_case"));
  assert.ok(escaped.includes("&lt;script&gt;"));
  assert.equal(safeLinkUrl("javascript:alert(1)"), "");
  assert.equal(safeLinkUrl("mailto:a@b.c"), "mailto:a@b.c");
  assert.equal(markdownInlineToHtml("[bad](javascript:alert)").includes("<a"), false);
});

test("only plain paragraph blocks use the HTML inline fallback", () => {
  assert.equal(isSimpleMarkdownParagraph("A **bold** paragraph with *em*."), true);
  assert.equal(isSimpleMarkdownParagraph("line one\nline two with **bold**"), true);
  assert.equal(isSimpleMarkdownParagraph("- list item with **bold**"), false);
  assert.equal(isSimpleMarkdownParagraph("| a | **b** |"), false);
  assert.equal(isSimpleMarkdownParagraph("> quote **bold**"), false);
  assert.equal(isSimpleMarkdownParagraph("[ref]: https://example.com"), false);
  assert.equal(isSimpleMarkdownParagraph("para one\n\npara two **bold**"), false);
  assert.equal(isSimpleMarkdownParagraph("```\n**code**\n```"), false);
});
