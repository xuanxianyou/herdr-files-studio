import test from "node:test";
import assert from "node:assert/strict";

import {
  parseMarkdownMath, sanitizeTex, texToUnicode, replaceMathWithUnicode,
  mathCacheKey, pngSize, MATH_DPI, inlineMathDisplaySize, mayContainMath,
  MATH_DISK_KEEP, mathDiskName, parseMathDiskName, mathEntryFromPng, indexMathDiskFiles,
  findDiskMathEntry, parseMathManifest, trimMathManifest, planStagedCleanup,
} from "../mods/files-studio/math-core.js";
import {
  lineColumnAt, selectionFromRange, selectionLineCount, absolutePath,
  fenceFor, clipSelectionText, buildSelectionPrompt, buildPathPrompt, pickAgentTarget, clipboardRestore,
} from "../mods/files-studio/selection-core.js";
import { markdownInlineToHtml } from "../mods/files-studio/design-core.js";

test("math parser finds inline/display math outside code, preserving text", () => {
  const src = "Cost $5 and $10; math $x^2$ and \\(a+b\\).\n$$\na^2 + b^2\n$$\n\\[c\\]\n```\n$notmath$\n```\ninline `$code$` and \\$9";
  const tokens = parseMarkdownMath(src);
  const inline = tokens.filter((t) => t.type === "inline");
  const display = tokens.filter((t) => t.type === "display");
  assert.deepEqual(inline.map((t) => t.tex), ["x^2", "a+b"]);
  assert.deepEqual(display.map((t) => t.tex), ["a^2 + b^2", "c"]);
  assert.ok(tokens.some((t) => t.type === "text" && t.text.includes("Cost $5 and $10")));
  assert.ok(tokens.some((t) => t.type === "text" && t.text.includes("```\n$notmath$\n```")));
  assert.ok(tokens.some((t) => t.type === "text" && t.text.includes("`$code$`")));
  assert.ok(tokens.some((t) => t.type === "text" && t.text.includes("\\$9")));
  // Rejoining token raw/text preserves the exact source.
  const rebuilt = tokens.map((t) => t.type === "text" ? t.text : t.raw).join("");
  assert.equal(rebuilt, src);
});

test("math parser rejects currency and handles adjacent inline math", () => {
  assert.equal(parseMarkdownMath("price $5").filter((t) => t.type !== "text").length, 0);
  assert.equal(parseMarkdownMath("$5.00 and $10.50").filter((t) => t.type !== "text").length, 0);
  assert.equal(parseMarkdownMath("$5$").filter((t) => t.type !== "text").length, 0);
  assert.equal(parseMarkdownMath("$2\\pi$").filter((t) => t.type === "inline").length, 1);
  const tokens = parseMarkdownMath("Let $x$ and $y$ be given.");
  assert.deepEqual(tokens.filter((t) => t.type === "inline").map((t) => t.tex), ["x", "y"]);
});

test("sanitizeTex removes presentation wrappers matplotlib does not know", () => {
  assert.equal(sanitizeTex("\\boxed{x=1}"), "{x=1}");
  assert.equal(sanitizeTex("\\underbrace{a+b}_{c}"), "{a+b}_{c}");
  assert.equal(sanitizeTex("\\overbrace{x}^{n}"), "{x}^{n}");
});

test("sanitizeTex strips unsupported display macros and trim $TeX$ delimiters", () => {
  assert.equal(sanitizeTex("$$\\displaystyle \\frac{1}{2} & \\label{eq} \\nonumber$$".slice(2, -2)), "\\frac{1}{2}");
  assert.equal(sanitizeTex("\\begin{aligned} a \\\\ b & c \\end{aligned}"), "a b c");
  assert.equal(sanitizeTex("\\dfrac{\\pi}{2}"), "\\frac{\\pi}{2}");
  assert.equal(sanitizeTex("\\operatorname{argmax}_{x}"), "\\mathrm{argmax}_{x}");
});

test("texToUnicode converts common TeX to readable Unicode (no raw commands)", () => {
  assert.equal(texToUnicode("\\frac{\\pi}{2}"), "π/2");
  assert.equal(texToUnicode("\\alpha_1^2"), "α₁²");
  assert.equal(texToUnicode("\\sqrt{x}"), "√x");
  assert.equal(texToUnicode("\\sum_{i=1}^{n} i"), "∑ᵢ₌₁ⁿ i");
  assert.equal(texToUnicode("\\mathbb{R}^n"), "ℝⁿ");
  const integral = texToUnicode("\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}");
  assert.ok(integral.includes("∫"));
  assert.ok(integral.includes("∞"));
  assert.ok(integral.includes("π"));
  assert.ok(!integral.includes("\\"));
  assert.equal(replaceMathWithUnicode("Energy $E = mc^2$ and `$code$`"), "Energy E = mc² and `$code$`");
});

test("math cache key and PNG size helper", () => {
  const a = mathCacheKey("x^2", "#eeeeef", MATH_DPI);
  assert.equal(a, mathCacheKey("x^2", "#eeeeef", MATH_DPI));
  assert.notEqual(a, mathCacheKey("x^2", "#111111", MATH_DPI));
  assert.notEqual(a, mathCacheKey("y^2", "#eeeeef", MATH_DPI));
  const png = new Uint8Array(24);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(png.buffer);
  view.setUint32(16, 640); view.setUint32(20, 240);
  assert.deepEqual(pngSize(png), { width: 640, height: 240 });
  assert.equal(pngSize(new Uint8Array(4)), null);
});

test("inline math gets HTML fallback styling in simple paragraphs", () => {
  const html = markdownInlineToHtml("Energy is $E = mc^2$ and **bold** with `$x$`.");
  assert.match(html, /<strong>E = mc²<\/strong>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code>\$x\$<\/code>/);
});

test("selection line mapping and counts use UTF-16 offsets", () => {
  const text = "line one\nline two\nline three\n";
  const one = lineColumnAt(text, 9); // start of line two
  assert.deepEqual(one, { line: 2, column: 1 });
  const sel = selectionFromRange(text, 9, 18); // "line two\n"
  assert.equal(sel.text, "line two\n");
  assert.equal(sel.startLine, 2);
  assert.equal(sel.endLine, 2);
  assert.equal(sel.startColumn, 1);
  const sel2 = selectionFromRange(text, 4, 23);
  assert.equal(sel2.startLine, 1);
  assert.equal(sel2.endLine, 3);
  assert.equal(selectionLineCount(sel2), 3);
  assert.equal(selectionLineCount({ text: "a\nb\nc" }), 3);
  assert.equal(selectionLineCount(null), 0);
});

test("selection prompt includes locatable path, safe fence and truncation note", () => {
  const prompt = buildSelectionPrompt({
    path: "src/app.ts", root: "/repo", text: "const a = 1;\nconst b = 2;",
    startLine: 12, endLine: 13, startColumn: 1,
  });
  assert.match(prompt, /^Files Studio selection — src\/app\.ts \(lines 12–13\)\n/);
  assert.match(prompt, /\nPath: \/repo\/src\/app\.ts:12:1\n/);
  assert.match(prompt, /```ts\nconst a = 1;\nconst b = 2;\n```\n$/);
  const block = buildSelectionPrompt({ path: "docs/a.md", root: "/repo", text: "hello", startLine: 2, endLine: 2, blockRelative: true });
  assert.match(block, /\(block line 2\)/);
  assert.match(block, /Path: \/repo\/docs\/a\.md\n/);
  const risky = buildSelectionPrompt({ path: "x.md", text: "before\n```\ncode\n```\nafter" });
  assert.match(risky, /````(?:\n|markdown)/);
  assert.ok(risky.includes("\n````\n"));
  const many = Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join("\n");
  const clipped = buildSelectionPrompt({ path: "big.txt", text: many, startLine: 1, endLine: 150 });
  assert.match(clipped, /selection truncated \(100 of 150 lines/);
  assert.equal(clipSelectionText("abcdefghij", { maxLines: 5, maxChars: 4 }).shownChars, 4);
  assert.equal(fenceFor("a ``` b"), "````");
  assert.equal(absolutePath("/repo/", "a/b.md"), "/repo/a/b.md");
});

test("buildPathPrompt is a compact locatable file reference", () => {
  const local = buildPathPrompt({ path: "src/app.ts", root: "/repo/" });
  assert.equal(local, "Files Studio file reference — src/app.ts\nPath: /repo/src/app.ts\n");
  const remote = buildPathPrompt({ path: "docs/a.md", root: "/work", machine: "devspace" });
  assert.match(remote, /\nMachine: devspace\n$/);
  assert.equal(buildPathPrompt({ path: "README.md" }), "Files Studio file reference — README.md\nPath: README.md\n");
});

test("pickAgentTarget prefers the agent in the focused tab", () => {
  const agents = [
    { address: "t1", pane: "p1", tab: "tabA", space: "s1", focused: false, title: "Claude" },
    { address: "t2", pane: "p2", tab: "tabB", space: "s1", focused: true, title: "Codex" },
    { address: "t3", pane: "p3", tab: "tabA", space: "s1", focused: false, title: "Shell agent" },
  ];
  assert.equal(pickAgentTarget(agents, { space: "s1", tab: "tabA", pane: "modfiles", terminal: null }, []).address, "t1");
  assert.equal(pickAgentTarget(agents, { space: "s1", tab: "tabA", pane: "p3", terminal: "t3" }, []).address, "t3");
  assert.equal(pickAgentTarget(agents, { space: "s1", tab: "tabC", pane: null, terminal: null }, []), null);
  assert.equal(pickAgentTarget([], { space: "s1", tab: "tabA" }, []), null);
  const spaces = [{ id: "s1", active: true, tabs: [{ id: "tabA", active: true }] }];
  assert.equal(pickAgentTarget(agents, null, spaces).address, "t1");
  assert.equal(pickAgentTarget(agents, { space: "s1", tab: "tabA", pane: "modfiles", terminal: null }, [], "t3").address, "t3");
});

test("clipboard restore only rewrites the clipboard when it still holds our prompt", () => {
  assert.equal(clipboardRestore("user copy", "PROMPT", "PROMPT"), "user copy");
  assert.equal(clipboardRestore("user copy", "something else", "PROMPT"), null);
  assert.equal(clipboardRestore("", "PROMPT", "PROMPT"), null);
  assert.equal(clipboardRestore(undefined, "PROMPT", "PROMPT"), null);
  assert.equal(clipboardRestore("user copy", undefined, "PROMPT"), null);
  assert.equal(clipboardRestore("user copy", "PROMPT", ""), null);
});

test("inline math display scales with text size and caps long formulas", () => {
  // 20px em at 192dpi/2: 15px text -> 0.75 scale.
  assert.deepEqual(inlineMathDisplaySize(80, 40, 15, 600), { width: 60, height: 30 });
  assert.deepEqual(inlineMathDisplaySize(80, 40, 16, 600), { width: 64, height: 32 });
  assert.deepEqual(inlineMathDisplaySize(1000, 200, 15, 300), { width: 300, height: 60 });
  assert.deepEqual(inlineMathDisplaySize(1, 1, 15, 300), { width: 1, height: 1 });
});

test("mayContainMath is a cheap gate that never rejects real math delimiters", () => {
  assert.equal(mayContainMath("# Plain markdown\n\nNo formulas here."), false);
  assert.equal(mayContainMath(""), false);
  assert.equal(mayContainMath("inline $x^2$"), true);
  assert.equal(mayContainMath("inline \\(a+b\\)"), true);
  assert.equal(mayContainMath("display \\[c\\]"), true);
  assert.equal(mayContainMath("price $5"), true); // false positive is fine; parser rejects it
});

const fakePng = (width, height) => {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width); view.setUint32(20, height);
  return bytes;
};

test("disk math cache names, indexing and PNG validation", () => {
  assert.equal(MATH_DISK_KEEP, 400);
  const name = mathDiskName("abc123", "dark", 1700000000000, 2);
  assert.equal(name, "math-abc123-dark-1700000000002.png");
  assert.deepEqual(parseMathDiskName(name), { name, key: "abc123", tone: "dark", ts: 1700000000002 });
  assert.equal(parseMathDiskName("img-deadbeef-1700000000000.png"), null);
  assert.equal(parseMathDiskName("math-abc-dark-123.png"), null);
  assert.equal(parseMathDiskName("math-abc-dark-1700000000000.png.bak"), null);

  const index = indexMathDiskFiles([
    "math-k1-dark-1700000000100.png",
    "math-k1-light-1700000000300.png",
    "math-k2-dark-1700000000000.png",
    "img-x-1700000000000.png",
    "mathspec-1700000000000.json",
  ]);
  assert.deepEqual([...index.keys()].sort(), ["k1", "k2"]);
  assert.deepEqual(index.get("k1").map((x) => x.name), [
    "math-k1-light-1700000000300.png",
    "math-k1-dark-1700000000100.png",
  ]);
  assert.equal(index.get("k2").length, 1);

  const info = mathEntryFromPng("m.png", fakePng(81, 41));
  assert.deepEqual(info, { name: "m.png", width: 41, height: 21 });
  assert.equal(mathEntryFromPng("m.png", new Uint8Array(24)), null);
  assert.equal(mathEntryFromPng("m.png", fakePng(0, 20)), null);
});

test("staged cleanup keeps math cache separate and protects recently used files", () => {
  const names = [
    "img-a-1600000000000.png",
    "img-b-1700000000000.png",
    "pdf-c-1700000000001.png",
    "math-old-dark-1500000000000.png",
    "math-new-light-1690000000000.png",
    "math-new-dark-1700000000002.png",
    ".math-cache.json",
  ];
  // Without a manifest, the old math file is evicted when keeping 2.
  const basic = planStagedCleanup(names, { keepStaged: 1, keepMath: 2 });
  assert.ok(basic.includes("img-a-1600000000000.png"));
  assert.ok(basic.includes("math-old-dark-1500000000000.png"));
  assert.ok(!basic.includes("math-new-light-1690000000000.png"));
  assert.ok(!basic.includes("math-new-dark-1700000000002.png"));
  assert.ok(!basic.includes(".math-cache.json"));
  // A recently used old formula is protected by the manifest last-used time.
  const protectedPlan = planStagedCleanup(names, {
    keepStaged: 1, keepMath: 2, lastUsed: { old: 1700000000005 },
  });
  assert.ok(!protectedPlan.includes("math-old-dark-1500000000000.png"));
  assert.ok(protectedPlan.includes("math-new-light-1690000000000.png"));
  // Math files don't consume the ordinary staged-file budget.
  const mathOnly = Array.from({ length: 5 }, (_, i) => `math-k${i}-dark-${1700000000000 + i}.png`);
  assert.deepEqual(planStagedCleanup(mathOnly, { keepStaged: 1, keepMath: 5 }), []);
  assert.equal(planStagedCleanup(mathOnly, { keepStaged: 1, keepMath: 4 }).length, 1);
});

test("math last-used manifest parsing is safe and bounded", () => {
  assert.deepEqual(parseMathManifest("{bad"), {});
  assert.deepEqual(parseMathManifest("null"), {});
  assert.deepEqual(parseMathManifest('{"entries":[]}'), {});
  assert.deepEqual(parseMathManifest('{"entries":{"a":1700,"b":"nope","c":0,"d":1701}}'), { a: 1700, d: 1701 });
  const trimmed = trimMathManifest({ a: 100, b: 300, c: 200 }, 2);
  assert.deepEqual(trimmed, { b: 300, c: 200 });
});

test("disk math lookup skips corrupt files and picks the newest valid PNG", async () => {
  const index = indexMathDiskFiles([
    "math-k-dark-1700000000200.png",
    "math-k-dark-1700000000100.png",
  ]);
  const removed = [];
  const hit = await findDiskMathEntry(index, "k", async (name) => (
    name.includes("0200") ? new Uint8Array(24) : fakePng(61, 21)
  ), async (name) => { removed.push(name); });
  assert.equal(hit.name, "math-k-dark-1700000000100.png");
  assert.equal(hit.key, "k");
  assert.equal(hit.width, 31);
  assert.equal(hit.height, 11);
  assert.deepEqual(removed, ["math-k-dark-1700000000200.png"]);
  // Unreadable candidates are skipped; no hit means the caller renders anew.
  assert.equal(await findDiskMathEntry(index, "k", async () => { throw new Error("gone"); }), null);
  assert.equal(await findDiskMathEntry(index, "missing", async () => fakePng(10, 10)), null);
});
