import test from "node:test";
import assert from "node:assert/strict";

import {
  extOf, fileKind, hashString, resolveMarkdownImage, parseSvgSize, parseSipsSize,
  fitImageSize, clampTable, pdfOsascriptArgs, stagedTimestamp,
} from "../mods/files-studio/preview-core.js";

test("fileKind routes previews by extension", () => {
  assert.equal(extOf("docs/README.MD"), "md");
  assert.equal(extOf("Makefile"), "");
  assert.equal(fileKind("a/b/readme.markdown"), "markdown");
  assert.equal(fileKind("a/page.mdx"), "markdown");
  assert.equal(fileKind("img/photo.JPEG"), "image");
  assert.equal(fileKind("img/icon.svg"), "image");
  assert.equal(fileKind("doc/manual.pdf"), "pdf");
  assert.equal(fileKind("data/table.tsv"), "csv");
  assert.equal(fileKind("config.json"), "json");
  assert.equal(fileKind("src/main.ts"), "code");
});

test("Markdown image paths resolve locally without fetching external URLs", () => {
  assert.deepEqual(resolveMarkdownImage("images/pic.png", "docs/guide.md"), { kind: "local", path: "docs/images/pic.png" });
  assert.deepEqual(resolveMarkdownImage("../assets/a%20b.png", "docs/guide.md"), { kind: "local", path: "assets/a b.png" });
  assert.deepEqual(resolveMarkdownImage("/images/logo.png", "docs/guide.md"), { kind: "local", path: "images/logo.png" });
  assert.equal(resolveMarkdownImage("https://example.com/a.png", "a.md").kind, "external");
  assert.equal(resolveMarkdownImage("//cdn.example.com/a.png", "a.md").kind, "external");
  assert.equal(resolveMarkdownImage("data:image/png;base64,AAAA", "a.md").kind, "data");
  assert.equal(resolveMarkdownImage("   ", "a.md"), null);
});

test("SVG and sips dimensions parse into pixel sizes", () => {
  assert.deepEqual(parseSvgSize('<svg width="120" height="80" viewBox="0 0 12 8"></svg>'), { width: 120, height: 80 });
  assert.deepEqual(parseSvgSize('<svg viewBox="0 0 300 150"><path /></svg>'), { width: 300, height: 150 });
  assert.deepEqual(parseSvgSize('<svg width="200px" viewBox="0 0 100 50"></svg>'), { width: 200, height: 100 });
  assert.equal(parseSvgSize('<svg width="100%"></svg>'), null);
  assert.deepEqual(parseSipsSize("/tmp/pic.png\n  pixelWidth: 640\n  pixelHeight: 480\n"), { width: 640, height: 480 });
  assert.equal(parseSipsSize("nope"), null);
});

test("fitImageSize keeps aspect ratio and caps at the pane", () => {
  assert.deepEqual(fitImageSize(1000, 500, 400, 300), { width: 400, height: 200 });
  assert.deepEqual(fitImageSize(500, 1000, 400, 300), { width: 150, height: 300 });
  assert.deepEqual(fitImageSize(100, 50, 400, 300), { width: 100, height: 50 });
  assert.deepEqual(fitImageSize(100, 50, 400, 300, { upscale: true }), { width: 400, height: 200 });
  assert.equal(fitImageSize(0, 50, 400, 300), null);
});

test("clampTable limits wide tables and reports truncation", () => {
  const rows = [["a", "b", "c"], ["1", "2"], ["3", "4", "5", "6"]];
  const clamped = clampTable(rows, 3);
  assert.equal(clamped.cols, 3);
  assert.equal(clamped.truncated, true);
  assert.deepEqual(clamped.rows[2], ["3", "4", "5"]);
  const exact = clampTable([["a", "b"]], 2);
  assert.equal(exact.truncated, false);
});

test("staging helpers produce stable hashes, timestamps and osascript argv", () => {
  assert.equal(hashString("same"), hashString("same"));
  assert.notEqual(hashString("a"), hashString("b"));
  assert.equal(stagedTimestamp("img-abcd-1735689600000.png"), 1735689600000);
  assert.equal(stagedTimestamp("pdf-abcd-1735689600000-p2.png"), 1735689600000);
  assert.equal(stagedTimestamp("notes.txt"), null);
  const args = pdfOsascriptArgs("script", "/a.pdf", "/cache", "k-1", 0, 6, 900);
  assert.deepEqual(args.slice(0, 4), ["-l", "JavaScript", "-e", "script"]);
  assert.deepEqual(args.slice(4), ["/a.pdf", "/cache", "k-1", "0", "6", "900"]);
});
