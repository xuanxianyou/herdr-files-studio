import test from "node:test";
import assert from "node:assert/strict";

import {
  makeRegExp, rangesOnLine, replaceInText, countInText,
  parseRgJson, parseGrepOutput, rgArgs, grepArgs,
} from "../mods/files-studio/search-core.js";
import {
  splitMarkdownBlocks, delimiterOf, parseDelimited, columnWidths,
  flattenJson, jsonContainers, toggleJsonDeep,
} from "../mods/files-studio/preview-core.js";

test("fixed-string search escapes regex characters", () => {
  assert.deepEqual(rangesOnLine("a.b (x) a.b", "a.b", {}), [[0, 3], [8, 11]]);
  assert.equal(makeRegExp("a.b", {}).test("axb"), false);
  assert.equal(makeRegExp("A", { caseSensitive: true }).test("a"), false);
  assert.equal(makeRegExp("A", { caseSensitive: false }).test("a"), true);
});

test("regex search and replacement capture groups", () => {
  assert.equal(countInText("foo=1 foo=2", "foo=(\\d)", { regex: true }), 2);
  const r = replaceInText("foo=1 foo=2", "foo=(\\d)", { regex: true }, "bar=$1");
  assert.equal(r.count, 2);
  assert.equal(r.text, "bar=1 bar=2");
});

test("rg JSON stream becomes groups plus all candidate paths", () => {
  const stream = [
    '{"type":"begin","data":{"path":{"text":"./src/a.js"}}}',
    '{"type":"match","data":{"path":{"text":"./src/a.js"},"lines":{"text":"const alpha = 1;\\n"},"line_number":12,"submatches":[{"match":{"text":"alpha"},"start":6,"end":11}]}}',
    '{"type":"match","data":{"path":{"text":"./src/b.js"},"lines":{"text":"let alpha = 2, alpha = 3;\\n"},"line_number":4,"submatches":[{"match":{"text":"alpha"},"start":4,"end":9},{"match":{"text":"alpha"},"start":15,"end":20}]}}',
    '{"type":"summary","data":{"stats":{"matches":3}}}',
  ].join("\n");
  const r = parseRgJson(stream, "alpha", {}, 1);
  assert.deepEqual(r.files, ["src/a.js", "src/b.js"]);
  assert.equal(r.totalMatches, 3);
  assert.equal(r.totalFiles, 2);
  assert.equal(r.shown, 1);
  assert.equal(r.truncated, true);
  assert.equal(r.groups[0].matches[0].line, 12);
  assert.equal(r.groups[0].matches[0].column, 7);
});

test("grep fallback parses path:line:text", () => {
  const r = parseGrepOutput("./src/a.js:12:let foo = 1;\nsrc/b.js:2:foo foo\n", "foo", {});
  assert.equal(r.totalMatches, 3);
  assert.equal(r.totalFiles, 2);
  assert.deepEqual(r.groups.map((g) => g.path), ["src/a.js", "src/b.js"]);
  assert.equal(r.groups[1].matches[0].ranges.length, 2);
});

test("search command arguments keep the query as one argument", () => {
  const args = rgArgs("-weird --pattern", { regex: false });
  assert.equal(args.at(-2), "-weird --pattern");
  assert.ok(args.includes("--fixed-strings"));
  assert.ok(grepArgs("x", { regex: true }).includes("-E"));
});

test("Markdown splitting leaves fenced and inline code alone", () => {
  const blocks = splitMarkdownBlocks([
    "# Title\n",
    "before ![alt](images/pic.png) after\n",
    "```md\n",
    "![not an image](x.png)\n",
    "```\n",
    "`![also code](y.png)`\n",
  ].join(""));
  assert.equal(blocks.filter((b) => b.type === "image").length, 1);
  assert.equal(blocks.find((b) => b.type === "image").src, "images/pic.png");
  assert.ok(blocks.some((b) => b.type === "text" && b.text.includes("```md")));
});

test("CSV parser handles quotes and delimiter detection", () => {
  const text = 'name,note\nAda,"hello, world"\nBob,"say ""hi"""\n';
  assert.equal(delimiterOf("csv", text), ",");
  const { rows } = parseDelimited(text, ",");
  assert.deepEqual(rows[1], ["Ada", "hello, world"]);
  assert.deepEqual(rows[2], ["Bob", 'say "hi"']);
  assert.deepEqual(delimiterOf("csv", "a;b;c\n1;2;3\n"), ";");
  assert.equal(columnWidths(rows).length, 2);
});

test("JSON tree opens and closes branches", () => {
  const value = { a: [1, { b: 2 }], c: true };
  const open = jsonContainers(value, 1);
  assert.ok(open.has(""));
  assert.ok(open.has("/a"));
  const rows = flattenJson(value, open);
  assert.equal(rows[0].kind, "object");
  const more = toggleJsonDeep(value, open, "/a/1");
  assert.ok(more.has("/a/1"));
  assert.ok(flattenJson(value, more).some((r) => r.key === "b"));
});

test("fixed-string replacement is literal and matches stay on one line", () => {
  assert.deepEqual(replaceInText("foo bar foo", "foo", {}, "$&X"), { text: "$&X bar $&X", count: 2 });
  assert.deepEqual(replaceInText("foo foo", "foo", {}, "$$"), { text: "$$ $$", count: 2 });
  // A JS \s+ regex could eat a newline; rg/grep search per line, so replace must too.
  assert.deepEqual(replaceInText("a \n b", "\\s+", { regex: true }, "X"), { text: "aX\nXb", count: 2 });
  assert.deepEqual(replaceInText("abc\nxyz", "\\s+", { regex: true }, "X"), { text: "abc\nxyz", count: 0 });
  assert.equal(replaceInText("a\r\nb\r\n", "^", { regex: false }, "x").count, 0);
});

test("rg submatches use UTF-8 byte offsets, converted back to UTF-16 ranges", () => {
  // "中文 alpha": 中文 = 6 UTF-8 bytes, space = 1; "alpha" starts at byte 7 and char 3.
  const line = "中文 alpha";
  const start = Buffer.byteLength("中文 ", "utf8"), end = start + 5;
  const stream = JSON.stringify({
    type: "match", data: {
      path: { text: "./note.md" }, lines: { text: line + "\n" }, line_number: 1,
      submatches: [{ match: { text: "alpha" }, start, end }],
    },
  });
  const r = parseRgJson(stream, "alpha", {});
  assert.deepEqual(r.groups[0].matches[0].ranges, [[3, 8]]);
  assert.equal(r.groups[0].matches[0].column, 4);
  assert.equal(r.groups[0].matches[0].length, 5);
});
