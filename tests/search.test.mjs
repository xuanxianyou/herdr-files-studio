import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  validateQuery, replaceInText, countInText, replacePlan, joinRoot,
  snippetSegments, describeRgError, MAX_REPLACE_CHARS, parseRgJson,
} from "../mods/project-search/search-core.js";

test("project-search keeps an identical mirror of files-studio/search-core.js", async () => {
  const canonical = await readFile(new URL("../mods/files-studio/search-core.js", import.meta.url), "utf8");
  const mirror = await readFile(new URL("../mods/project-search/search-core.js", import.meta.url), "utf8");
  assert.ok(mirror.endsWith(canonical), "mods/project-search/search-core.js must end with the canonical file");
});

test("validateQuery accepts good queries and explains bad regexes", () => {
  assert.equal(validateQuery("a.b (x)", {}).ok, true);
  const bad = validateQuery("foo(", { regex: true });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /^Invalid regular expression/);
  assert.match(validateQuery("a*", { regex: true }).message, /empty text/);
  assert.match(validateQuery("^", { regex: true }).message, /empty text/);
  assert.equal(validateQuery("foo(bar)?", { regex: true }).ok, true);
  assert.equal(validateQuery("", {}).ok, false);
});

test("replaceInText ignores zero-width matches", () => {
  assert.deepEqual(replaceInText("bbb", "a*", { regex: true }, "X"), { text: "bbb", count: 0 });
  assert.deepEqual(replaceInText("aba", "a*", { regex: true }, "X"), { text: "aba", count: 0 });
  assert.equal(countInText("bbb", "a*", { regex: true }), 0);
  const fixed = replaceInText("a.b axb", "a.b", {}, "Z");
  assert.deepEqual(fixed, { text: "Z axb", count: 1 });
});

test("regex anchors match at line boundaries like rg/grep", () => {
  const text = "foo 1\nbar foo\nfoo 2\n";
  assert.deepEqual(replaceInText(text, "^foo", { regex: true }, "baz"), { text: "baz 1\nbar foo\nbaz 2\n", count: 2 });
  assert.deepEqual(replaceInText(text, "foo$", { regex: true }, "baz"), { text: "foo 1\nbar baz\nfoo 2\n", count: 1 });
  assert.equal(countInText("x\nx\n", "^x$", { regex: true }), 2);
});

test("replacePlan classifies skips and replacements", () => {
  assert.equal(MAX_REPLACE_CHARS, 400_000);
  assert.equal(replacePlan(null, "x", {}, "y").skip, "unreadable");
  assert.equal(replacePlan("a\0b", "x", {}, "y").skip, "binary");
  assert.equal(replacePlan("x".repeat(MAX_REPLACE_CHARS + 1), "x", {}, "y").skip, "too large");
  assert.equal(replacePlan("hello", "zzz", {}, "y").skip, "no matches");
  assert.equal(replacePlan("foo foo", "foo", {}, "foo").skip, "unchanged");
  assert.deepEqual(replacePlan("foo foo", "foo", {}, "bar"), { text: "bar bar", count: 2 });
});

test("joinRoot handles absolute, trailing-slash, root and Windows roots", () => {
  assert.equal(joinRoot("/repo", "src/a.js"), "/repo/src/a.js");
  assert.equal(joinRoot("/repo/", "./src/a.js"), "/repo/src/a.js");
  assert.equal(joinRoot("/", "a.txt"), "/a.txt");
  assert.equal(joinRoot("C:\\repo", "src/a.js"), "C:\\repo\\src\\a.js");
});

test("snippetSegments highlights ranges and clips long lines around the first match", () => {
  assert.deepEqual(snippetSegments("let alpha = 1;", [[4, 9]], 120), [
    { text: "let ", match: false },
    { text: "alpha", match: true },
    { text: " = 1;", match: false },
  ]);
  assert.deepEqual(snippetSegments("", [[0, 1]]), []);
  const long = "a".repeat(250) + "TARGET" + "b".repeat(80);
  const ranges = [[250, 256]];
  const segs = snippetSegments(long, ranges, 80);
  const hit = segs.find((s) => s.match);
  assert.equal(hit.text, "TARGET");
  const joined = segs.map((s) => s.text).join("");
  assert.ok(joined.startsWith("…"));
  assert.ok(joined.endsWith("…"));
  assert.ok(joined.length <= 82);
  // Multiple matches inside the window stay separate segments.
  const two = snippetSegments("x foo y foo z", [[2, 5], [10, 13]], 120);
  assert.equal(two.filter((s) => s.match).length, 2);
});

test("describeRgError turns rg stderr into a short message", () => {
  const regexErr = [
    "regex parse error:",
    "    (?<=a)b",
    "    ^^^^",
    "error: look-around, including look-ahead and look-behind, is not supported",
  ].join("\n");
  assert.equal(
    describeRgError(regexErr, 2),
    "Invalid regular expression: look-around, including look-ahead and look-behind, is not supported",
  );
  assert.equal(describeRgError("rg: ./secret: Permission denied (os error 13)\n", 2), "ripgrep: ./secret: Permission denied (os error 13)");
  assert.equal(describeRgError("", 2), "ripgrep failed (exit code 2)");
});

test("truncated rg lines still count as matches", () => {
  const stream = [
    '{"type":"match","data":{"path":{"text":"./big.txt"},"lines":{"text":"something very long…\\n"},"line_number":3,"submatches":[]}}',
    '{"type":"summary","data":{"stats":{"matches":1}}}',
  ].join("\n");
  const r = parseRgJson(stream, "missing", {}, 500);
  assert.equal(r.totalMatches, 1);
  assert.equal(r.groups[0].matches[0].ranges.length, 0);
  assert.equal(r.groups[0].matches[0].column, 1);
});
