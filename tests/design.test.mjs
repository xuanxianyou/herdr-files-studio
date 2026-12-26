import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_OPEN_TABS, fileAccentToken, syntaxPalette, fenceInfo, splitFencedCode,
  fenceHeight, lineCount, closeTabTarget, trimOpenFiles,
  markdownInlineRuns, inlineMathFallbackHtml,
  VIEW_MODES, defaultViewMode, modeChoices,
} from "../mods/files-studio/design-core.js";

const THEME = {
  foreground: "fg", muted: "muted", dim: "dim", accent: "accent",
  ansi1: "a1", ansi2: "a2", ansi3: "a3", ansi4: "a4", ansi5: "a5", ansi6: "a6",
};

test("fileAccentToken picks theme tokens per kind", () => {
  assert.equal(fileAccentToken("README.md"), "ansi4");
  assert.equal(fileAccentToken("pic.png"), "ansi2");
  assert.equal(fileAccentToken("doc.pdf"), "ansi1");
  assert.equal(fileAccentToken("data.csv"), "ansi6");
  assert.equal(fileAccentToken("data.tsv"), "ansi6");
  assert.equal(fileAccentToken("package.json"), "ansi3");
  assert.equal(fileAccentToken("src/app.ts"), "ansi3");
  assert.equal(fileAccentToken("src/main.rs"), "ansi1");
  assert.equal(fileAccentToken("LICENSE"), "ansi5");
  assert.equal(fileAccentToken("tools/sync.py"), "ansi4");
  assert.equal(fileAccentToken("web/app.css"), "ansi5");
  assert.equal(fileAccentToken("deploy.sh"), "ansi2");
  assert.equal(fileAccentToken("config.yaml"), "ansi6");
});

test("syntaxPalette covers code and markdown tokens from theme colors", () => {
  const base = syntaxPalette(THEME, "code");
  for (const key of [
    "keyword", "string", "comment", "function", "type", "number", "constant",
    "variable", "operator", "punctuation", "boolean", "string.escape",
  ]) {
    assert.ok(base[key], `missing ${key}`);
    assert.ok(Object.values(THEME).includes(base[key]), `${key} not from theme`);
  }
  assert.equal(base.keyword, "a5");
  assert.equal(base.string, "a2");
  assert.equal(base.comment, "muted");
  assert.equal(base.function, "a4");
  assert.equal(base.type, "a3");
  assert.equal(base.number, "a1");
  assert.equal(base.constant, "a6");
  assert.equal(base.variable, "fg");
  assert.notEqual(base.keyword, base.string);
  assert.notEqual(base.string, base.number);

  const md = syntaxPalette(THEME, "markdown");
  for (const key of ["heading", "strong", "emphasis", "code", "quote", "list", "link"]) {
    assert.ok(md[key], `missing markdown ${key}`);
    assert.ok(Object.values(THEME).includes(md[key]), `${key} not from theme`);
  }
  const distinct = new Set([md.heading, md.strong, md.emphasis, md.code, md.list, md.link]);
  assert.equal(distinct.size, 6, "markdown source hues should be distinct");
  assert.equal(md.emphasis, "a5");
  assert.equal(md.code, "a2");
  assert.equal(md.link, "a6");
});

test("fenceInfo maps language aliases and strips attributes", () => {
  assert.deepEqual(fenceInfo("ts title=\"x\""), { lang: "ts", language: "js" });
  assert.deepEqual(fenceInfo("{.py}"), { lang: "py", language: "python" });
  assert.deepEqual(fenceInfo(""), { lang: "text", language: "txt" });
  assert.deepEqual(fenceInfo("rust"), { lang: "rust", language: "rust" });
});

test("splitFencedCode separates prose and fences, including tildes and unclosed fences", () => {
  const text = "Intro\n\n```js\nconst a = 1;\n```\n\nMiddle\n\n~~~python\nprint('x')\n~~~\n\nEnd";
  const pieces = splitFencedCode(text);
  assert.deepEqual(pieces.map((p) => p.type), ["text", "code", "text", "code", "text"]);
  assert.equal(pieces[0].text, "Intro\n");
  assert.deepEqual(pieces[1], { type: "code", lang: "js", language: "js", code: "const a = 1;" });
  assert.equal(pieces[2].text, "\nMiddle\n");
  assert.deepEqual(pieces[3], { type: "code", lang: "python", language: "python", code: "print('x')" });
  assert.equal(pieces[4].text, "\nEnd");

  const unclosed = splitFencedCode("before\n```sh\necho hi");
  assert.equal(unclosed.length, 2);
  assert.equal(unclosed[1].type, "code");
  assert.equal(unclosed[1].code, "echo hi");

  assert.deepEqual(splitFencedCode("just text"), [{ type: "text", text: "just text" }]);
  assert.deepEqual(splitFencedCode(""), []);
});

test("fenceHeight clamps to a readable range", () => {
  assert.equal(fenceHeight("a", 13), 36);
  const mid = fenceHeight("a\nb\nc", 13);
  assert.ok(mid > 36 && mid < 360);
  assert.equal(fenceHeight(Array.from({ length: 100 }, () => "x").join("\n"), 13), 360);
});

test("lineCount ignores a single trailing newline", () => {
  assert.equal(lineCount(""), 0);
  assert.equal(lineCount("a"), 1);
  assert.equal(lineCount("a\nb\n"), 2);
  assert.equal(lineCount("a\n\n"), 2);
});

test("closeTabTarget picks next/previous and leaves current when closing another", () => {
  const tabs = ["a", "b", "c"];
  assert.deepEqual(closeTabTarget(tabs, "b", "b"), { openFiles: ["a", "c"], next: "c" });
  assert.deepEqual(closeTabTarget(tabs, "c", "c"), { openFiles: ["a", "b"], next: "b" });
  assert.deepEqual(closeTabTarget(tabs, "a", "a"), { openFiles: ["b", "c"], next: "b" });
  assert.deepEqual(closeTabTarget(tabs, "a", "c"), { openFiles: ["b", "c"], next: "c" });
  assert.deepEqual(closeTabTarget(["only"], "only", "only"), { openFiles: [], next: null });
});

test("trimOpenFiles drops least-recently-used tabs but keeps the active one", () => {
  assert.equal(MAX_OPEN_TABS, 10);
  const files = Array.from({ length: 10 }, (_, i) => `f${i}`);
  const used = new Map(files.map((f, i) => [f, i]));
  const added = [...files, "new"];
  used.set("new", 99);
  // Make f0 recently used so f1 is the oldest.
  used.set("f0", 50);
  const trimmed = trimOpenFiles(added, used, "new", 10);
  assert.equal(trimmed.openFiles.length, 10);
  assert.deepEqual(trimmed.removed, ["f1"]);
  assert.ok(trimmed.openFiles.includes("new"));
  assert.ok(trimmed.openFiles.includes("f0"));
  const capped = trimOpenFiles(files, new Map(files.map((f, i) => [f, i])), "f0", 8);
  assert.equal(capped.openFiles.length, 8);
  assert.ok(capped.openFiles.includes("f0"));
  assert.equal(capped.removed.length, 2);
});

test("inline math runs keep markdown constructs atomic and split text for wrap", () => {
  const res = markdownInlineRuns("Energy is $E = mc^2$ and **bold** [link](https://x.test) text.", { maxChars: 18 });
  const math = res.runs.filter((r) => r.type === "math");
  assert.equal(math.length, 1);
  assert.equal(math[0].tex, "E = mc^2");
  assert.equal(math[0].spaceBefore, true);
  const text = res.runs.filter((r) => r.type === "text");
  assert.ok(text.every((r) => r.html.startsWith("<span>") && r.html.endsWith("</span>")));
  const joined = text.map((r) => r.source).join(" ");
  assert.ok(joined.includes("**bold**"));
  assert.ok(joined.includes("[link](https://x.test)"));
  assert.equal(res.hasMath, true);
  // Spaces on both sides become spaceBefore flags, not chunk text.
  const afterMath = text.find((r) => r.source.includes("**bold**"));
  assert.equal(afterMath.spaceBefore, true);
  // Every text chunk stays within the limit unless a single construct is longer.
  assert.ok(text.every((r) => r.source.length <= 18 || /^\*\*|^\[|^`/.test(r.source)));

  // Code spans holding dollars are not math; punctuation after math keeps no gap.
  const code = markdownInlineRuns("Inline `$x$` code and $a+b$, done.");
  assert.equal(code.hasMath, true);
  assert.equal(code.runs.filter((r) => r.type === "math").length, 1);
  assert.ok(code.runs.some((r) => r.type === "text" && r.html.includes("<code>$x$</code>")));
  const comma = code.runs.find((r) => r.type === "text" && r.source.startsWith(","));
  assert.ok(comma);
  assert.equal(comma.source, ", done.");
  assert.equal(comma.spaceBefore, false);

  // Leading/trailing whitespace of segments is reported separately.
  const spaced = markdownInlineRuns(" foo bar ", { maxChars: 100 });
  assert.equal(spaced.leadingSpace, true);
  assert.equal(spaced.trailingSpace, true);
  assert.equal(spaced.runs[0].source, "foo bar");
  assert.deepEqual(markdownInlineRuns("   ").runs, []);
});

test("inline math fallback HTML escapes and styles Unicode roughly like strong", () => {
  assert.equal(inlineMathFallbackHtml("E = mc^2"), "<strong>E = mc²</strong>");
  assert.equal(inlineMathFallbackHtml("x < y"), "<strong>x &lt; y</strong>");
});

test("Markdown defaults to Source and toolbar lists Source before Preview", () => {
  assert.deepEqual(VIEW_MODES.markdown, ["source", "preview"]);
  assert.equal(defaultViewMode("markdown"), "source");
  assert.deepEqual(modeChoices("markdown"), [["source", "Source"], ["preview", "Preview"]]);
  // Other kinds keep their existing defaults / order.
  assert.equal(defaultViewMode("csv"), "table");
  assert.equal(defaultViewMode("json"), "tree");
  assert.equal(defaultViewMode("code"), "source");
  assert.equal(defaultViewMode("unknown"), "source");
  assert.deepEqual(modeChoices("csv"), [["table", "Table"], ["source", "Source"]]);
  assert.deepEqual(modeChoices("json"), [["tree", "Tree"], ["source", "Source"]]);
  assert.equal(modeChoices("code"), null);
  assert.equal(modeChoices("image"), null);
});
