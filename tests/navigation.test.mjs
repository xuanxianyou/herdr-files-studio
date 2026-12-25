import test from "node:test";
import assert from "node:assert/strict";

import {
  pathSegments, parentDir, baseName, joinRelative, rootLabel, ancestorsOf,
  compareEntries, siblingFiles, stepSibling, breadcrumbSegments,
  middleEllipsis, compactBreadcrumb, visibleRows,
} from "../mods/files-studio/nav-core.js";

test("path segments, parent, base name and root label", () => {
  assert.deepEqual(pathSegments("a/b/c.txt"), ["a", "b", "c.txt"]);
  assert.deepEqual(pathSegments("./a//b/"), ["a", "b"]);
  assert.equal(parentDir("a/b/c.txt"), "a/b");
  assert.equal(parentDir("c.txt"), "");
  assert.equal(parentDir("a"), "");
  assert.equal(baseName("a/b/c.txt"), "c.txt");
  assert.equal(joinRelative("a/b", "c.txt"), "a/b/c.txt");
  assert.equal(joinRelative("", "c.txt"), "c.txt");
  assert.equal(rootLabel("/Users/me/project"), "project");
  assert.equal(rootLabel("/"), "/");
  assert.equal(rootLabel(""), "Files");
  assert.equal(rootLabel("C:\\repo\\"), "repo");
});

test("ancestorsOf lists every folder prefix to reveal", () => {
  assert.deepEqual(ancestorsOf("a/b/c"), ["a", "a/b", "a/b/c"]);
  assert.deepEqual(ancestorsOf("a"), ["a"]);
  assert.deepEqual(ancestorsOf(""), []);
});

test("sibling files follow the tree order and exclude directories", () => {
  const entries = [
    { name: "zeta.txt", dir: false },
    { name: "afolder", dir: true },
    { name: "Alpha.md", dir: false },
    { name: "bfolder", dir: true },
    { name: "beta.txt", dir: false },
  ];
  const treeOrder = entries.slice().sort(compareEntries).filter((e) => !e.dir).map((e) => e.name);
  assert.deepEqual(siblingFiles(entries), treeOrder);
  assert.deepEqual(siblingFiles(entries), ["Alpha.md", "beta.txt", "zeta.txt"]);
  assert.deepEqual(siblingFiles(entries, 2), ["Alpha.md", "beta.txt"]);
  assert.deepEqual(siblingFiles([]), []);
});

test("stepSibling wraps by default, clamps without wrap, and disables singletons", () => {
  const files = ["a.txt", "b.txt", "c.txt"];
  assert.equal(stepSibling(files, "c.txt", 1), "a.txt");
  assert.equal(stepSibling(files, "a.txt", -1), "c.txt");
  assert.equal(stepSibling(files, "a.txt", 1), "b.txt");
  assert.equal(stepSibling(files, "c.txt", 1, { wrap: false }), null);
  assert.equal(stepSibling(files, "a.txt", -1, { wrap: false }), null);
  assert.equal(stepSibling(["only.txt"], "only.txt", 1), null);
  assert.equal(stepSibling(files, "missing.txt", 1), null);
  assert.equal(stepSibling([], "a.txt", 1), null);
});

test("breadcrumbSegments marks clickable directories and the final file", () => {
  const crumbs = breadcrumbSegments("project", "docs/guides/intro.md");
  assert.deepEqual(crumbs, [
    { kind: "root", label: "project", path: "" },
    { kind: "dir", label: "docs", path: "docs" },
    { kind: "dir", label: "guides", path: "docs/guides" },
    { kind: "file", label: "intro.md", path: "docs/guides/intro.md" },
  ]);
  assert.deepEqual(breadcrumbSegments("project", "README.md"), [
    { kind: "root", label: "project", path: "" },
    { kind: "file", label: "README.md", path: "README.md" },
  ]);
});

test("middleEllipsis keeps head and tail within the limit", () => {
  assert.equal(middleEllipsis("short", 10), "short");
  assert.equal(middleEllipsis("abcdefghij", 5), "ab…ij");
  assert.equal(middleEllipsis("abcdef", 2), "…");
  assert.equal(middleEllipsis("abcdef", 0), "");
});

test("compactBreadcrumb keeps root and file and collapses middle directories", () => {
  const full = breadcrumbSegments("my-project", "src/components/very/deeply/nested/path/FileWithLongName.tsx");
  const { items, hidden } = compactBreadcrumb(full, 44);
  assert.equal(items[0].kind, "root");
  assert.equal(items[0].label, "my-project");
  assert.equal(items[items.length - 1].kind, "file");
  assert.ok(items.some((item) => item.kind === "ellipsis"));
  assert.ok(hidden > 0);
  assert.ok(items.filter((i) => i.kind === "dir").every((d) => full.some((f) => f.path === d.path)));
  // Trailing directories survive before the filename.
  assert.equal(items[items.length - 2].kind, "dir");
  const rendered = items.map((i) => i.label).join(" / ");
  assert.ok(rendered.length <= 44, `rendered ${rendered.length} chars: ${rendered}`);
});

test("compactBreadcrumb keeps everything when it fits and truncates long names", () => {
  const short = breadcrumbSegments("root", "a/b.txt");
  assert.deepEqual(compactBreadcrumb(short, 60), { items: short, hidden: 0 });
  const longRoot = breadcrumbSegments("super-long-project-name", "a.md");
  assert.equal(compactBreadcrumb(longRoot, 48).items[0].label, "super-long-project-name");
  const longFile = breadcrumbSegments("root", `dir/${"a".repeat(60)}.md`);
  const compact = compactBreadcrumb(longFile, 32);
  const file = compact.items[compact.items.length - 1];
  assert.ok(file.label.includes("…"));
  assert.ok(file.label.length <= 21);
  assert.equal(compact.items[0].label, "root");
});

test("visibleRows mirrors the expanded tree order with limits", () => {
  const entries = new Map([
    ["", [{ name: "docs", dir: true }, { name: "readme.md", dir: false }]],
    ["docs", [{ name: "a.md", dir: false }, { name: "sub", dir: true }]],
    ["docs/sub", [{ name: "b.md", dir: false }]],
  ]);
  assert.deepEqual(visibleRows(entries, new Set()), ["docs", "readme.md"]);
  assert.deepEqual(visibleRows(entries, new Set(["docs"])), ["docs", "docs/a.md", "docs/sub", "readme.md"]);
  assert.deepEqual(visibleRows(entries, new Set(["docs", "docs/sub"])), ["docs", "docs/a.md", "docs/sub", "docs/sub/b.md", "readme.md"]);
  assert.deepEqual(visibleRows(entries, new Set(["docs", "docs/sub"]), { limit: 3 }), ["docs", "docs/a.md", "docs/sub"]);
  assert.deepEqual(visibleRows(entries, new Set(["docs"]), { maxDepth: 0 }), ["docs", "readme.md"]);
});
