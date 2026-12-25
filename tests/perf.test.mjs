import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_AUTO_TEXT_BYTES, READ_CHUNK_BYTES, MAX_MARKDOWN_PARTS, MAX_MARKDOWN_IMAGES,
  CSV_PAGE_ROWS, shouldGateLargeFile, shouldChunkRead, formatBytes, markdownBudget, nextCsvPage,
  IMAGE_LOAD_CONCURRENCY, MARKDOWN_CACHE_MAX, runBounded,
} from "../mods/files-studio/perf-core.js";
import { flattenJsonLimited, jsonContainers, JSON_MAX_DEPTH } from "../mods/files-studio/preview-core.js";
import { visibleTreeRows } from "../mods/files-studio/nav-core.js";
import {
  rgArgs, grepArgs, parseRgJson, parseGrepOutput, MAX_MATCHES_PER_FILE,
} from "../mods/files-studio/search-core.js";

test("large-file gate decision and byte formatting", () => {
  assert.equal(MAX_AUTO_TEXT_BYTES, 2 * 1024 * 1024);
  // Chunk threshold must sit at/below readTextFile's 1,000,000-byte limit.
  assert.equal(READ_CHUNK_BYTES, 1_000_000);
  assert.ok(READ_CHUNK_BYTES <= 1_000_000);
  assert.equal(shouldChunkRead({ bytes: READ_CHUNK_BYTES }), false);
  assert.equal(shouldChunkRead({ bytes: READ_CHUNK_BYTES + 1 }), true);
  assert.equal(shouldChunkRead({ bytes: 1_048_576 }), true);
  assert.equal(shouldChunkRead(null), false);
  assert.equal(shouldChunkRead({}), false);
  assert.equal(shouldGateLargeFile(0), false);
  assert.equal(shouldGateLargeFile(MAX_AUTO_TEXT_BYTES), false);
  assert.equal(shouldGateLargeFile(MAX_AUTO_TEXT_BYTES + 1), true);
  assert.equal(shouldGateLargeFile(50 * 1024 * 1024), true);
  assert.equal(shouldGateLargeFile(null), false);
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KiB");
  assert.equal(formatBytes(1473872), "1.4 MiB");
});

test("markdown and CSV budgets cap preview work", () => {
  assert.equal(MAX_MARKDOWN_PARTS, 500);
  assert.equal(MAX_MARKDOWN_IMAGES, 24);
  assert.deepEqual(markdownBudget(0, 0), { partsOk: true, imagesOk: true });
  assert.deepEqual(markdownBudget(499, 23), { partsOk: true, imagesOk: true });
  assert.deepEqual(markdownBudget(500, 24), { partsOk: false, imagesOk: false });
  assert.deepEqual(markdownBudget(500, 24, { maxParts: 10, maxImages: 2 }), { partsOk: false, imagesOk: false });
  assert.equal(CSV_PAGE_ROWS, 150);
  assert.equal(nextCsvPage(150, 499), 300);
  assert.equal(nextCsvPage(450, 499), 499);
  assert.equal(nextCsvPage(0, 10), 10);
});

test("JSON flatten stops at the row limit instead of walking everything", () => {
  const big = { items: Array.from({ length: 5000 }, (_, i) => ({ id: i, name: `n${i}`, nested: { a: i, b: [i, i + 1] } })) };
  const expanded = new Set(["", "/items"]);
  // Only root + items are expanded; cap still stops after limit rows.
  let result = flattenJsonLimited(big, expanded, { limit: 1500 });
  assert.equal(result.rows.length, 1500);
  assert.equal(result.truncated, true);
  result = flattenJsonLimited(big, new Set(), { limit: 1500 });
  assert.equal(result.rows.length, 1);
  assert.equal(result.truncated, false);
  // Nested unbounded depth stops at maxDepth.
  let deep = { leaf: true };
  for (let i = 0; i < 100; i++) deep = { next: deep };
  const deepPaths = new Set([""]);
  let deepPath = "";
  for (let i = 0; i < 100; i++) { deepPath += "/next"; deepPaths.add(deepPath); }
  const walked = flattenJsonLimited(deep, deepPaths, { limit: 1000, maxDepth: 10 });
  assert.ok(walked.rows.length <= 12);
  assert.equal(walked.truncated, true);
  assert.ok(JSON_MAX_DEPTH >= 16);
});

test("jsonContainers is bounded by count and depth", () => {
  const big = { items: Array.from({ length: 1000 }, (_, i) => ({ inner: { x: i } })) };
  const set = jsonContainers(big);
  assert.ok(set.size <= 2000);
  assert.ok(set.has(""));
  assert.ok(set.has("/items"));
  const small = jsonContainers(big, 2, 5);
  assert.equal(small.size, 5);
  let deep = { leaf: true };
  for (let i = 0; i < 100; i++) deep = { next: deep };
  const deepSet = jsonContainers(deep, Infinity, 10000);
  assert.ok(deepSet.size <= JSON_MAX_DEPTH + 1);
});

test("search args are per-file bounded and parsers mark capped results", () => {
  assert.equal(MAX_MATCHES_PER_FILE, 200);
  const rg = rgArgs("x", {});
  assert.ok(rg.includes("--max-count"));
  assert.equal(rg[rg.indexOf("--max-count") + 1], String(MAX_MATCHES_PER_FILE));
  const grep = grepArgs("x", {});
  assert.ok(grep.includes("-m"));
  assert.equal(grep[grep.indexOf("-m") + 1], String(MAX_MATCHES_PER_FILE));

  const rgLines = [];
  for (let i = 1; i <= 3; i++) {
    rgLines.push(JSON.stringify({
      type: "match",
      data: { path: { text: "./a.js" }, lines: { text: "foo line\n" }, line_number: i, submatches: [{ start: 0, end: 3 }] },
    }));
  }
  const capped = parseRgJson(rgLines.join("\n"), "foo", { perFileLimit: 2 });
  assert.equal(capped.perFileCapped, true);
  assert.equal(capped.truncated, true);
  assert.equal(capped.groups[0].matches.length, 3);
  const uncapped = parseRgJson(rgLines.slice(0, 1).join("\n"), "foo", { perFileLimit: 2 });
  assert.equal(uncapped.perFileCapped, false);
  assert.equal(uncapped.truncated, false);

  const grepOut = [
    "a.js:1:foo",
    "a.js:2:foo",
    "b.js:1:foo",
    "c.js:1:foo",
    "d.js:1:foo",
  ].join("\n");
  const global = parseGrepOutput(grepOut, "foo", {}, 2);
  assert.equal(global.truncated, true);
  assert.equal(global.shown, 2);
  assert.deepEqual(global.files, ["a.js", "b.js", "c.js", "d.js"], "all files stay available for replace-all");
  const perFile = parseGrepOutput(grepOut, "foo", { perFileLimit: 2 });
  assert.equal(perFile.perFileCapped, true);
  assert.equal(perFile.truncated, true);
});

test("visibleTreeRows returns descriptors in the same order as visibleRows", () => {
  const entries = new Map([
    ["", [{ name: "docs", dir: true }, { name: "a.txt", dir: false }]],
    ["docs", [{ name: "b.md", dir: false }]],
  ]);
  const rows = visibleTreeRows(entries, new Set(["docs"]));
  assert.deepEqual(rows.map((r) => r.path), ["docs", "docs/b.md", "a.txt"]);
  assert.deepEqual(rows[0], { path: "docs", parent: "", name: "docs", dir: true, depth: 0, open: true });
  assert.equal(rows[1].depth, 1);
  assert.equal(rows[2].open, false);
});

test("runBounded bounds image staging concurrency and preserves input order", async () => {
  assert.equal(IMAGE_LOAD_CONCURRENCY, 4);
  assert.equal(MARKDOWN_CACHE_MAX, 8);
  let active = 0, peak = 0;
  const items = [1, 2, 3, 4, 5, 6, 7];
  const out = await runBounded(items, 3, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, n % 2 ? 4 : 1));
    active--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70]);
  assert.equal(peak, 3);
  assert.deepEqual(await runBounded([], 4, () => 1), []);
  assert.deepEqual(await runBounded([1, 2], 99, async (n) => n + 1), [2, 3]);
});
