import test from "node:test";
import assert from "node:assert/strict";

import {
  decodeFileUri, stripLocationSuffix, resolveLinkPath, linkTarget,
  relativeIfInside, filesLayoutTarget, linkNeedsHome, buildLinkRequest, chooseLinkRequest,
  isFreshLinkRequest, LINK_REQUEST_TTL, linkAncestorPaths,
  splitLinkCandidates, parseLinkTextLocation,
} from "../mods/files-studio/link-core.js";
import { treeEntryForPath } from "../mods/files-studio/nav-core.js";

const studioLayout = {
  id: "root", type: "column", children: [
    { id: "work", type: "row", children: [
      { id: "panel", type: "column", hidden: true, children: [
        { id: "panel-body", type: "stack", active: "changes", children: [
          { id: "files", type: "block", content: { mod: "files-studio", props: { bare: true } } },
          { id: "changes", type: "block", content: { mod: "changes", props: { bare: true } } },
        ] },
      ] },
    ] },
  ],
};

test("link raw parsing decodes file URIs and strips location suffixes", () => {
  assert.equal(decodeFileUri("file:///tmp/a%20b.md"), "/tmp/a b.md");
  assert.equal(decodeFileUri("file://localhost/tmp/x.md"), "/tmp/x.md");
  assert.equal(decodeFileUri("file:///C:/repo/x.md"), "C:/repo/x.md");
  assert.equal(decodeFileUri("file://remotehost/tmp/x.md"), null);
  assert.equal(decodeFileUri("/tmp/plain"), null);

  assert.equal(stripLocationSuffix("/a/b.md:12", true), "/a/b.md");
  assert.equal(stripLocationSuffix("/a/b.md:12:4", true), "/a/b.md");
  assert.equal(stripLocationSuffix("/a/b.md:12-20", true), "/a/b.md");
  assert.equal(stripLocationSuffix("/a/b.md#L12-L20", true), "/a/b.md");
  assert.equal(stripLocationSuffix("/a/b.md#L12", true), "/a/b.md");
  // Without a location from Herdr a colon is left alone.
  assert.equal(stripLocationSuffix("a:b.md", false), "a:b.md");
  assert.equal(stripLocationSuffix("  ", true), "");
});

test("link paths resolve relative to cwd, ~ and file URIs", () => {
  assert.equal(resolveLinkPath("src/app.js:12", "/repo", "/home/me"), "/repo/src/app.js:12");
  assert.equal(resolveLinkPath("src/../app.js", "/repo", "/home/me"), "/repo/app.js");
  assert.equal(resolveLinkPath("~/docs/a.md", "/repo", "/home/me"), "/home/me/docs/a.md");
  assert.equal(resolveLinkPath("~", "/repo", "/home/me"), "/home/me");
  assert.equal(resolveLinkPath("/abs/a.md", "/repo", "/home/me"), "/abs/a.md");
  assert.equal(resolveLinkPath("file:///tmp/a%20b.md", "/repo", "/home/me"), "/tmp/a b.md");
  assert.equal(resolveLinkPath("rel.md", null, "/home/me"), null);
  assert.equal(resolveLinkPath("~/x", "/repo", null), null);
  assert.equal(resolveLinkPath("", "/repo", "/home/me"), null);
});

test("link target splits root-relative file paths and directories", () => {
  assert.deepEqual(linkTarget("/repo/docs/a.md", false), { root: "/repo/docs", path: "a.md", dir: false });
  assert.deepEqual(linkTarget("/a", false), { root: "/", path: "a", dir: false });
  assert.deepEqual(linkTarget("/repo/docs/", true), { root: "/repo/docs", path: "", dir: true });
  assert.deepEqual(linkTarget("C:/repo/a.md", false), { root: "C:/repo", path: "a.md", dir: false });
  assert.deepEqual(linkTarget("C:/a.md", false), { root: "C:/", path: "a.md", dir: false });
  assert.equal(linkTarget("/", false), null);
  assert.equal(linkTarget("relative.md", false), null);
  assert.equal(linkTarget("", true), null);
});

test("relativeIfInside reuses the current root only for paths inside it", () => {
  assert.equal(relativeIfInside("/repo", "/repo/docs/a.md"), "docs/a.md");
  assert.equal(relativeIfInside("/repo/", "/repo/a.md"), "a.md");
  assert.equal(relativeIfInside("/", "/a/b.md"), "a/b.md");
  assert.equal(relativeIfInside("C:/repo", "c:/repo/a.md"), "a.md");
  assert.equal(relativeIfInside("/repo", "/repo2/a.md"), null);
  assert.equal(relativeIfInside("/repo", "/repo"), null);
  assert.equal(relativeIfInside("/repo", "/other/a.md"), null);
});

test("layout lookup finds the Files block and reveal actions", () => {
  assert.deepEqual(filesLayoutTarget(studioLayout), {
    id: "files", hiddenIds: ["panel"], stackId: "panel-body", childId: "files",
  });
  const visible = JSON.parse(JSON.stringify(studioLayout));
  visible.children[0].children[0].hidden = false;
  assert.deepEqual(filesLayoutTarget(visible).hiddenIds, []);
  assert.equal(filesLayoutTarget({ id: "root", type: "column", children: [] }), null);
  assert.equal(filesLayoutTarget(null), null);
});

test("link request freshness and home detection", () => {
  const now = 100000;
  assert.equal(isFreshLinkRequest({ fromLink: true, createdAt: now - 1000 }, now), true);
  assert.equal(isFreshLinkRequest({ fromLink: true, createdAt: now + 1000 }, now), true);
  assert.equal(isFreshLinkRequest({ fromLink: true, createdAt: now - LINK_REQUEST_TTL - 1 }, now), false);
  assert.equal(isFreshLinkRequest({ fromLink: true, createdAt: now + 10000 }, now), false);
  assert.equal(isFreshLinkRequest({ createdAt: now }, now), false);
  assert.equal(isFreshLinkRequest({ fromLink: true }, now), false);
  assert.equal(linkNeedsHome({ link: { kind: "file", raw: "~/a.md", path: null } }), true);
  assert.equal(linkNeedsHome({ link: { kind: "file", raw: "x.md", path: null } }), false);
  assert.equal(linkNeedsHome({ link: { kind: "file", raw: "x", path: "~/a.md" } }), true);
});

test("buildLinkRequest handles local/remote, line suffixes, inside/outside and directories", () => {
  const panel = filesLayoutTarget(studioLayout);
  // Local raw path with line:col suffix, outside the current root.
  let built = buildLinkRequest({
    link: { kind: "file", raw: "/repo/docs/a.md:12:4", path: null, line: 12, column: 4 },
    source: { machine: null, cwd: "/workspace", terminal: "t1" },
  }, panel, { now: 50, nonce: "n1" });
  assert.deepEqual(built.request, {
    fromLink: true, source: "link", nonce: "n1", createdAt: 50,
    root: "/repo/docs", on: null, path: "a.md", absolutePath: "/repo/docs/a.md",
    dir: false, line: 12, column: 4, length: 1,
  });
  assert.equal(built.reveal.id, "files");

  // link.path wins over raw and resolves relative paths against source.cwd.
  built = buildLinkRequest({
    link: { kind: "file", raw: "src/app.js", path: "src/app.js", line: 7 },
    source: { machine: null, cwd: "/repo", terminal: "t1" },
  }, panel, { now: 51, nonce: "n2" });
  assert.equal(built.request.absolutePath, "/repo/src/app.js");
  assert.equal(built.request.root, "/repo/src");
  assert.equal(built.request.path, "app.js");
  assert.equal(built.request.length, 1);

  // Remote link: machine is carried in `on`; path is resolved on that machine.
  built = buildLinkRequest({
    link: { kind: "file", raw: "/home/tester/docs/demo-project/a.md#L3-L9", path: null, line: 3 },
    source: { machine: "build-host", cwd: "/home/tester/work", terminal: "t2" },
  }, panel, { now: 52, nonce: "n3" });
  assert.equal(built.request.on, "build-host");
  assert.equal(built.request.absolutePath, "/home/tester/docs/demo-project/a.md");
  assert.equal(built.request.root, "/home/tester/docs/demo-project");
  assert.equal(built.request.line, 3);
  assert.equal(built.request.length, 1);

  built = buildLinkRequest({
    link: { kind: "file", raw: "docs/a.md", path: null },
    source: { machine: "build-host", cwd: "/home/tester/work", terminal: "t2" },
  }, panel, { now: 53, nonce: "n4" });
  assert.equal(built.request.absolutePath, "/home/tester/work/docs/a.md");
  assert.equal(built.request.on, "build-host");

  // Directory link: root becomes the directory and no file is opened.
  built = buildLinkRequest({
    link: { kind: "file", raw: "~/docs/", path: null },
    source: { machine: null, cwd: "/repo", terminal: "t1" },
  }, panel, { now: 54, nonce: "n5", isDir: true, homeDir: "/Users/me" });
  assert.equal(built.request.absolutePath, "/Users/me/docs");
  assert.equal(built.request.root, "/Users/me/docs");
  assert.equal(built.request.path, "");
  assert.equal(built.request.dir, true);
  assert.equal(built.request.length, 0);

  // Unusable inputs return null (link handler then passes to OS fallback).
  assert.equal(buildLinkRequest({ link: { kind: "url", raw: "https://x" }, source: {} }, panel), null);
  assert.equal(buildLinkRequest({ link: { kind: "file", raw: "rel.md", path: null }, source: { machine: null, cwd: null } }, panel), null);
  assert.equal(buildLinkRequest({ link: { kind: "file", raw: "", path: null }, source: { cwd: "/repo" } }, panel), null);
  assert.equal(buildLinkRequest({ link: { kind: "file", raw: "/a.md", path: null }, source: { cwd: "/repo" } }, null), null);
});

test("relative link fallback retries workspace-root paths from cwd ancestors", () => {
  const click = {
    link: { kind: "file", raw: "mission-control/DESIGN.md", path: null },
    source: { machine: null, cwd: "/Users/tester/workspace/mission-control", terminal: "t1" },
  };
  assert.deepEqual(linkAncestorPaths(click).slice(0, 2), [
    "/Users/tester/workspace/mission-control/DESIGN.md",
    "/Users/tester/mission-control/DESIGN.md",
  ]);
  assert.deepEqual(linkAncestorPaths({ ...click, link: { kind: "file", raw: "/abs/DESIGN.md" } }), []);
  assert.deepEqual(linkAncestorPaths({ ...click, source: { cwd: null } }), []);
  const panel = filesLayoutTarget(studioLayout);
  const built = buildLinkRequest(click, panel, {
    absolutePath: linkAncestorPaths(click)[0], now: 60, nonce: "ancestor",
  });
  assert.equal(built.request.absolutePath, "/Users/tester/workspace/mission-control/DESIGN.md");
  assert.equal(built.request.root, "/Users/tester/workspace/mission-control");
  assert.equal(built.request.path, "DESIGN.md");
  assert.equal(built.request.dir, false);
});

test("chooseLinkRequest probes the literal path and selects the first existing ancestor fallback", async () => {
  const click = {
    link: { kind: "file", raw: "mission-control/DESIGN.md", path: null },
    source: { machine: null, cwd: "/Users/tester/workspace/mission-control", terminal: "t1" },
  };
  const panel = filesLayoutTarget(studioLayout);
  const tried = [];
  const probe = async (path) => {
    tried.push(path);
    return path === "/Users/tester/workspace/mission-control/DESIGN.md" ? "file" : "missing";
  };
  const built = await chooseLinkRequest(click, panel, { now: 70, nonce: "fallback", probe });
  assert.equal(built.request.absolutePath, "/Users/tester/workspace/mission-control/DESIGN.md");
  assert.deepEqual(tried.slice(0, 2), [
    "/Users/tester/workspace/mission-control/mission-control/DESIGN.md",
    "/Users/tester/workspace/mission-control/DESIGN.md",
  ]);
  // A directory fallback is flagged as a directory, not opened as a file.
  const dirProbe = async (path) => path === "/Users/tester/workspace/mission-control/notes" ? "dir" : "missing";
  const dirClick = { ...click, link: { kind: "file", raw: "mission-control/notes", path: null } };
  const dirBuilt = await chooseLinkRequest(dirClick, panel, { now: 71, nonce: "dir", probe: dirProbe });
  assert.equal(dirBuilt.request.dir, true);
  assert.equal(dirBuilt.request.root, "/Users/tester/workspace/mission-control/notes");
  assert.equal(dirBuilt.request.path, "");
});

test("terminal row breaks can be recombined into the real link path", () => {
  const rows = [
    "  • 雷达图：/work/proj/charts/",
    "    radar.png",
    "  • 文档：/work/proj/notes/2026-长文",
    "    规划.md:86",
  ];
  assert.ok(splitLinkCandidates("/work/proj/charts/", rows).includes("/work/proj/charts/radar.png"));
  assert.ok(splitLinkCandidates("/work/proj/notes/2026-长文", rows).includes("/work/proj/notes/2026-长文规划.md:86"));
  assert.ok(splitLinkCandidates("规划.md:86", rows).includes("/work/proj/notes/2026-长文规划.md:86"));
  assert.deepEqual(parseLinkTextLocation("/work/proj/notes/plan.md:86:4"), {
    text: "/work/proj/notes/plan.md", line: 86, column: 4,
  });
  assert.deepEqual(parseLinkTextLocation("/work/proj/notes/plan.md#L86"), {
    text: "/work/proj/notes/plan.md", line: 86, column: null,
  });
});

test("chooseLinkRequest prefers a completed row-split file over its directory prefix", async () => {
  const click = {
    link: { kind: "file", raw: "/work/proj/charts/", path: null },
    source: { machine: null, cwd: "/work/proj", terminal: "t1" },
  };
  const rows = ["  • image: /work/proj/charts/", "    radar.png"];
  const probe = async (path) => path === "/work/proj/charts/radar.png" ? "file" : "missing";
  const panel = filesLayoutTarget(studioLayout);
  const built = await chooseLinkRequest(click, panel, {
    now: 80, nonce: "split", probe, terminalLines: rows,
  });
  assert.equal(built.request.absolutePath, "/work/proj/charts/radar.png");
  assert.equal(built.request.root, "/work/proj/charts");
  assert.equal(built.request.path, "radar.png");
  assert.equal(built.request.dir, false);
});

test("chooseLinkRequest reconstructs a mid-name split document link with its line suffix", async () => {
  const click = {
    link: { kind: "file", raw: "/work/proj/notes/2026-长文", path: null },
    source: { machine: null, cwd: "/work/proj", terminal: "t1" },
  };
  const rows = ["  • doc: /work/proj/notes/2026-长文", "    规划.md:86"];
  const probe = async (path) => path === "/work/proj/notes/2026-长文规划.md" ? "file" : "missing";
  const built = await chooseLinkRequest(click, filesLayoutTarget(studioLayout), {
    now: 81, nonce: "split-doc", probe, terminalLines: rows,
  });
  assert.equal(built.request.absolutePath, "/work/proj/notes/2026-长文规划.md");
  assert.equal(built.request.line, 86);
});

test("tree click resolves virtual-list row keys back to loaded entries", () => {
  const entries = new Map([
    ["", [{ name: "docs", dir: true }, { name: "README.md", dir: false }]],
    ["docs", [{ name: "a.md", dir: false }, { name: "sub", dir: true }]],
  ]);
  assert.equal(treeEntryForPath(entries, "README.md")?.name, "README.md");
  assert.equal(treeEntryForPath(entries, "docs")?.dir, true);
  assert.equal(treeEntryForPath(entries, "docs/a.md")?.name, "a.md");
  assert.equal(treeEntryForPath(entries, "docs/sub")?.dir, true);
  assert.equal(treeEntryForPath(entries, "missing.md"), null);
  assert.equal(treeEntryForPath(entries, "docs/missing.md"), null);
  assert.equal(treeEntryForPath(entries, ""), null);
  assert.equal(treeEntryForPath(null, "a.md"), null);
});
