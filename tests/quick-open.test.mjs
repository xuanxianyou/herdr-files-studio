import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  QUICK_FIRST_PAGE, MAX_QUICK_FILES, MAX_QUICK_RESULTS, MAX_RECENT_PER_ROOT, MAX_RECENT_ROOTS,
  rgFilesArgs, findFilesArgs, normalizeQuickFiles, parseQuickQuery,
  quickRecentKey, parseQuickRecent, recordQuickRecent, recentPathsFor,
  matchQuickTerm, rankQuickFiles, cycleQuickIndex,
} from "../mods/files-studio/quick-open-core.js";

test("parseQuickQuery extracts :line / :line:column only when positive", () => {
  assert.deepEqual(parseQuickQuery("  src/app.ts:12  "), { raw: "src/app.ts:12", text: "src/app.ts", line: 12, column: null });
  assert.deepEqual(parseQuickQuery("src/app.ts:12:4"), { raw: "src/app.ts:12:4", text: "src/app.ts", line: 12, column: 4 });
  assert.deepEqual(parseQuickQuery("C:\\repo\\a.ts:7"), { raw: "C:\\repo\\a.ts:7", text: "C:\\repo\\a.ts", line: 7, column: null });
  assert.deepEqual(parseQuickQuery("src/app.ts"), { raw: "src/app.ts", text: "src/app.ts", line: null, column: null });
  assert.deepEqual(parseQuickQuery("foo:0"), { raw: "foo:0", text: "foo:0", line: null, column: null });
  assert.deepEqual(parseQuickQuery("foo:2:0"), { raw: "foo:2:0", text: "foo:2:0", line: null, column: null });
  assert.deepEqual(parseQuickQuery(""), { raw: "", text: "", line: null, column: null });
  assert.deepEqual(parseQuickQuery(":12"), { raw: ":12", text: ":12", line: null, column: null });
});

test("file listing args and normalization include dotfiles, skip VCS dirs, cap output", () => {
  const rg = rgFilesArgs();
  assert.ok(rg.includes("--files"));
  assert.ok(rg.includes("--hidden"));
  assert.ok(rg.includes("!.git/**"));
  assert.ok(rg.includes("!.git"));
  const find = findFilesArgs();
  assert.ok(find.includes("-prune"));
  assert.ok(find.includes(".git"));

  const out = normalizeQuickFiles([
    "./src/app.ts", "README.md", "./.env", ".github/workflows/ci.yml",
    "./.git/HEAD", ".git", "nested/.git/config", "./.hg/store", "./.svn/entries",
    "src\\win.txt", "src/app.ts", "  ./docs/a b.md  ", "",
  ].join("\r\n"), 10);
  assert.deepEqual(out.files, [
    "src/app.ts", "README.md", ".env", ".github/workflows/ci.yml",
    "src/win.txt", "docs/a b.md",
  ]);
  assert.equal(out.truncated, false);
  assert.equal(out.total, 6);

  const capped = normalizeQuickFiles("a\nb\nc\nd\nunused", 3);
  assert.deepEqual(capped.files, ["a", "b", "c"]);
  assert.equal(capped.truncated, true);
  assert.equal(capped.total, 5);
  assert.equal(QUICK_FIRST_PAGE, 4000);
  assert.equal(MAX_QUICK_FILES, 100000);
});

test("recent store is per root+machine, bounded and tolerant of bad json", () => {
  assert.equal(quickRecentKey("/repo", null), quickRecentKey("/repo", null));
  assert.notEqual(quickRecentKey("/repo", null), quickRecentKey("/repo", "devspace"));
  assert.notEqual(quickRecentKey("/repo", null), quickRecentKey("/other", null));
  assert.deepEqual(parseQuickRecent("{bad"), {});
  assert.deepEqual(parseQuickRecent('{"roots":[]}'), {});
  assert.deepEqual(parseQuickRecent(`{"roots":${JSON.stringify({
    [quickRecentKey("/repo", null)]: [{ path: "a.js", ts: 5 }, { path: "a.js", ts: 9 }, "b.js", { path: 4 }],
  })}}`), { [quickRecentKey("/repo", null)]: [{ path: "a.js", ts: 5 }, { path: "b.js", ts: 0 }] });

  let store = {};
  store = recordQuickRecent(store, "/repo", null, "a.js", 100);
  store = recordQuickRecent(store, "/repo", null, "b.js", 200);
  store = recordQuickRecent(store, "/repo", null, "a.js", 300);
  assert.deepEqual(recentPathsFor(store, "/repo", null), ["a.js", "b.js"]);
  assert.deepEqual(recentPathsFor(store, "/repo", "devspace"), []);

  let many = {};
  for (let i = 0; i < MAX_RECENT_PER_ROOT + 5; i++) many = recordQuickRecent(many, "/repo", null, `f${i}.js`, 100 + i);
  assert.equal(many[quickRecentKey("/repo", null)].length, MAX_RECENT_PER_ROOT);
  assert.equal(many[quickRecentKey("/repo", null)][0].path, "f34.js");
  for (let i = 0; i < MAX_RECENT_ROOTS + 3; i++) many = recordQuickRecent(many, `/r${i}`, null, "x.js", 1000 + i);
  assert.equal(Object.keys(many).length, MAX_RECENT_ROOTS);
  assert.ok(!many[quickRecentKey("/r0", null)]);
  assert.ok(many[quickRecentKey(`/r${MAX_RECENT_ROOTS + 2}`, null)]);
});

test("term matching returns kinds and highlight ranges", () => {
  assert.deepEqual(matchQuickTerm("app", "app"), { kind: "exact", score: 0, ranges: [[0, 3]] });
  assert.deepEqual(matchQuickTerm("app", "app.ts"), { kind: "prefix", score: 1, ranges: [[0, 3]] });
  const sub = matchQuickTerm("test", "AppTest.ts");
  assert.equal(sub.kind, "substring");
  assert.deepEqual(sub.ranges, [[3, 7]]);
  const fuzzy = matchQuickTerm("at", "AppTest.ts");
  assert.equal(fuzzy.kind, "fuzzy");
  assert.ok(fuzzy.ranges.length >= 1);
  assert.equal(matchQuickTerm("zzz", "AppTest.ts"), null);
});

test("ranking: recent then basename exact/stem/tokens then path, with bounded results", () => {
  const files = [
    "src/components/app.tsx",
    "src/app.ts",
    "docs/apple-notes.md",
    "src/apple/test-utils.ts",
    "src/application.ts",
    "tests/my-application-test.ts",
    "src/other/README.md",
    "README.md",
  ];
  // Exact basename wins, stem exact next, then prefix/token and path.
  let ranked = rankQuickFiles(files, "app.ts", { recent: [] });
  assert.equal(ranked.results[0].path, "src/app.ts");
  assert.equal(ranked.results[0].tier, 0);
  assert.deepEqual(ranked.results[0].nameRanges, [[0, 6]]);
  assert.equal(ranked.parsed.line, null);

  ranked = rankQuickFiles(files, "README", { recent: [] });
  assert.equal(ranked.results[0].path, "README.md");
  assert.equal(ranked.results[0].tier, 0);
  assert.equal(ranked.results[1].path, "src/other/README.md");

  ranked = rankQuickFiles(files, "applic", { recent: [] });
  assert.equal(ranked.results[0].path, "src/application.ts");
  assert.equal(ranked.results[0].tier, 1);

  // Path matches rank below basename matches.
  ranked = rankQuickFiles(files, "src/components", { recent: [] });
  assert.equal(ranked.results[0].path, "src/components/app.tsx");
  assert.ok(ranked.results[0].tier >= 3);
  assert.ok(ranked.results[0].pathRanges.length > 0);
  assert.equal(ranked.results[0].nameRanges.length, 0);

  // Multi-term basename token match.
  ranked = rankQuickFiles(files, "test utils", { recent: [] });
  assert.ok(ranked.results.some((r) => r.path === "src/apple/test-utils.ts"));
  const tokenRow = ranked.results.find((r) => r.path === "src/apple/test-utils.ts");
  assert.equal(tokenRow.tier, 1);
  assert.ok(tokenRow.nameRanges.length > 0);
  assert.equal(tokenRow.pathRanges.length, 0);

  // Fuzzy basename match is above path-only matches.
  ranked = rankQuickFiles(files, "apts", { recent: [] });
  assert.ok(ranked.results.some((r) => r.path === "src/app.ts"));

  // `path:line:col` only changes parse metadata, not matching.
  ranked = rankQuickFiles(files, "src/app.ts:12:4", { recent: [] });
  assert.equal(ranked.results[0].path, "src/app.ts");
  assert.deepEqual({ line: ranked.parsed.line, column: ranked.parsed.column }, { line: 12, column: 4 });

  // Recent matches come first, sorted by recency.
  ranked = rankQuickFiles(files, "README", { recent: ["src/other/README.md", "README.md"] });
  assert.deepEqual(ranked.results.slice(0, 2).map((r) => r.path), ["src/other/README.md", "README.md"]);
  assert.ok(ranked.results[0].recentRank < ranked.results[1].recentRank);

  // Empty query lists recents in order; results/total are bounded.
  const many = Array.from({ length: MAX_QUICK_RESULTS + 5 }, (_, i) => `f${i}.js`);
  const recentMany = many.slice().reverse();
  ranked = rankQuickFiles(files, "", { recent: recentMany });
  assert.equal(ranked.total, recentMany.length);
  assert.equal(ranked.results.length, MAX_QUICK_RESULTS);
  assert.equal(ranked.results[0].path, recentMany[0]);
  ranked = rankQuickFiles(files, "src", { limit: 2 });
  assert.equal(ranked.results.length, 2);
  assert.ok(ranked.total >= 2);
  assert.equal(rankQuickFiles(files, "no-such-zzz").results.length, 0);
  assert.equal(rankQuickFiles([], "x").total, 0);
});


test("Quick Open overlay keeps the same pure helper copy as Files", () => {
  const a = readFileSync(new URL("../mods/files-studio/quick-open-core.js", import.meta.url), "utf8");
  const b = readFileSync(new URL("../mods/files-quick-open/quick-open-core.js", import.meta.url), "utf8");
  assert.equal(b, a);
});


test("Quick Open selection wraps in both directions at the ends", () => {
  assert.equal(cycleQuickIndex(0, -1, 4), 3);
  assert.equal(cycleQuickIndex(3, 1, 4), 0);
  assert.equal(cycleQuickIndex(1, 1, 4), 2);
  assert.equal(cycleQuickIndex(0, 1, 1), 0);
  assert.equal(cycleQuickIndex(0, 1, 0), 0);
});
