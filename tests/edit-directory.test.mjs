import test from "node:test";
import assert from "node:assert/strict";

import {
  BOM, splitBom, composeBom, isEditDirty, editState, canStartEmptyEdit, isConflictMessage,
  DirectoryJumpTracker, validDraft, decodeDrafts, encodeDrafts,
  AUTO_SAVE_DELAY_MS, canAutoSave, dirtyTabFlags,
  normalizeDirPath, resolveDirectoryPath, sameDir, watchHitsFile,
} from "../mods/files-studio/edit-core.js";

test("BOM helpers preserve and strip leading UTF-8 BOM", () => {
  assert.deepEqual(splitBom(`${BOM}# hi`), { bom: BOM, text: "# hi" });
  assert.deepEqual(splitBom("plain"), { bom: "", text: "plain" });
  assert.equal(composeBom(BOM, "x"), `${BOM}x`);
  assert.equal(composeBom("", "x"), "x");
  assert.equal(composeBom(null, ""), "");
});

test("dirty compare and narrow CAS conflict message detection", () => {
  assert.equal(isEditDirty("a", "a"), false);
  assert.equal(isEditDirty("a ", "a"), true);
  assert.equal(isEditDirty("", ""), false);
  assert.equal(isConflictMessage("File changed on disk — reload to see latest"), true);
  assert.equal(isConflictMessage("File changed on disk since draft was saved — reload to see latest"), true);
  assert.equal(isConflictMessage("the file changed on disk since it was read"), true);
  assert.equal(isConflictMessage("stale snapshot"), true);
  assert.equal(isConflictMessage("snapshot is stale"), true);
  assert.equal(isConflictMessage("compare-and-swap failed with code 1"), true);
  // Ordinary IO/permission/path errors must stay plain save failures.
  assert.equal(isConflictMessage("permission denied"), false);
  assert.equal(isConflictMessage("EACCES: cannot change mode of /repo/changes/file.js"), false);
  assert.equal(isConflictMessage("cannot modify /repo/modified/index.js"), false);
  assert.equal(isConflictMessage("rename conflict in /repo/differs/rebuild"), false);
  assert.equal(isConflictMessage("hc exited with code 1"), false);
  assert.equal(isConflictMessage(""), false);
});

test("directory jump tracker drops stale concurrent requests", () => {
  const tracker = new DirectoryJumpTracker();
  const first = tracker.start();
  const second = tracker.start();
  assert.equal(tracker.isCurrent(first), false);
  assert.equal(tracker.isCurrent(second), true);
  tracker.invalidate(); // e.g. context switch/close while a check is in flight
  assert.equal(tracker.isCurrent(second), false);
  const third = tracker.start();
  assert.equal(tracker.isCurrent(third), true);
});

test("draft persistence validates, preserves BOM and bounds stored drafts", () => {
  const clean = { value: "same", baseline: "same", baselineRaw: "same", bom: "", savedAt: 1 };
  assert.equal(validDraft(clean), false);
  assert.equal(validDraft({ value: "new", baseline: "old", baselineRaw: "old", bom: BOM }), true);
  assert.equal(validDraft({ value: "new", baseline: "old", baselineRaw: "old", bom: "bad" }), false);
  assert.equal(validDraft({ value: 1, baseline: "old", baselineRaw: "old", bom: "" }), false);

  const drafts = new Map([
    ["k-bom", { value: "new\n", baseline: "old\n", baselineRaw: `${BOM}old\n`, bom: BOM, savedAt: 20 }],
    ["k-clean", clean],
    ["k-1", { value: "v1", baseline: "b1", baselineRaw: "b1", bom: "", savedAt: 10 }],
    ["k-2", { value: "v2", baseline: "b2", baselineRaw: "b2", bom: "", savedAt: 30 }],
  ]);
  const encoded = encodeDrafts(drafts);
  const decoded = decodeDrafts(encoded);
  assert.deepEqual(Object.keys(decoded).sort(), ["k-1", "k-2", "k-bom"]);
  assert.equal(decoded["k-bom"].bom, BOM);
  assert.equal(decoded["k-bom"].savedAt, 20);
  // Newest-first count cap keeps k-2 and k-bom, dropping k-1.
  const capped = decodeDrafts(encodeDrafts(drafts, { maxEntries: 2 }));
  assert.deepEqual(Object.keys(capped).sort(), ["k-2", "k-bom"]);
  // Corrupt storage and non-dirty drafts are ignored; empty means remove key.
  assert.deepEqual(decodeDrafts("{not json"), {});
  assert.deepEqual(decodeDrafts("[]"), {});
  assert.deepEqual(decodeDrafts("null"), {});
  assert.deepEqual(decodeDrafts(encodeDrafts(new Map([["k", clean]]))), {});
  assert.equal(encodeDrafts(new Map()), "");
  assert.equal(encodeDrafts(new Map([["k", clean]])), "");
});

test("editState blocks truncated/large/invalid/log/non-source previews", () => {
  const base = { kind: "code", logFile: false, largeFile: false, emptyFile: false, fileTruncated: false, encodingWarning: 0, mode: "source" };
  assert.deepEqual(editState(base), { editable: true, reason: "" });
  assert.equal(editState({ ...base, logFile: true }).editable, false);
  assert.match(editState({ ...base, largeFile: true }).reason, /large file/);
  assert.match(editState({ ...base, fileTruncated: true }).reason, /truncated preview/);
  assert.match(editState({ ...base, encodingWarning: 2 }).reason, /invalid UTF-8/);
  assert.match(editState({ ...base, emptyFile: true }).reason, /empty file/);
  assert.equal(editState({ ...base, emptyFile: true, emptyEditing: true }).editable, true);
  assert.equal(editState({ kind: "image", mode: "image", emptyFile: false, fileTruncated: false, encodingWarning: 0 }).editable, false);
  assert.equal(editState({ kind: "markdown", mode: "preview", emptyFile: false, fileTruncated: false, encodingWarning: 0 }).editable, false);
  assert.equal(editState({ kind: "markdown", mode: "source", emptyFile: false, fileTruncated: false, encodingWarning: 0 }).editable, true);
  assert.equal(editState({ kind: "markdown", mode: "source", emptyFile: false, emptyEditing: true, fileTruncated: false, encodingWarning: 0 }).editable, true);
  assert.equal(editState({ kind: "csv", mode: "source", emptyFile: false, fileTruncated: false, encodingWarning: 0 }).editable, true);
  assert.equal(editState({ kind: "json", mode: "source", emptyFile: false, fileTruncated: false, encodingWarning: 0 }).editable, true);
});

test("empty Markdown/CSV/JSON/code files open as an editable Source frame", () => {
  for (const kind of ["code", "markdown", "csv", "json"]) {
    assert.equal(canStartEmptyEdit(kind), true, kind);
  }
  assert.equal(canStartEmptyEdit("image"), false);
  assert.equal(canStartEmptyEdit("pdf"), false);
  assert.equal(canStartEmptyEdit("code", { logFile: true }), false);
  assert.equal(canStartEmptyEdit("markdown", { logFile: true }), false);
  assert.equal(canStartEmptyEdit(""), false);
});

test("directory path normalization and resolution", () => {
  assert.equal(normalizeDirPath("/a/b/../c/"), "/a/c");
  assert.equal(normalizeDirPath("/a//./b/"), "/a/b");
  assert.equal(normalizeDirPath("/"), "/");
  assert.equal(normalizeDirPath("a/../b"), "b");
  assert.equal(normalizeDirPath("../a"), "../a");
  assert.equal(normalizeDirPath("C:\\repo\\src\\.."), "C:/repo");
  assert.equal(resolveDirectoryPath("docs/../src", "/repo/project", "/home/me"), "/repo/project/src");
  assert.equal(resolveDirectoryPath("..", "/repo/project", "/home/me"), "/repo");
  assert.equal(resolveDirectoryPath("/etc", "/repo/project", "/home/me"), "/etc");
  assert.equal(resolveDirectoryPath("~/work/", "/repo/project", "/home/me"), "/home/me/work");
  assert.equal(resolveDirectoryPath("~", "/repo/project", "/home/me"), "/home/me");
  assert.equal(resolveDirectoryPath("~/x", "/repo", null), null);
  assert.equal(resolveDirectoryPath("", "/repo", "/home/me"), null);
  assert.equal(resolveDirectoryPath("sub", "", "/home/me"), null);
  assert.equal(resolveDirectoryPath("C:\\x\\..\\y", "/repo", "/home/me"), "C:/y");
  assert.equal(sameDir("/repo/project/", "/repo/project"), true);
  assert.equal(sameDir("/repo/a", "/repo/b"), false);
});

test("folder watch batches identify only changes that cover the open file", () => {
  const root = "/repo/project";
  assert.equal(watchHitsFile(root, "docs/guide.md", ["/repo/project/docs/guide.md"]), true);
  assert.equal(watchHitsFile(root, "docs/guide.md", ["/repo/project"]), true);
  assert.equal(watchHitsFile(root, "docs/guide.md", ["/repo/project/docs"]), true);
  assert.equal(watchHitsFile(root, "docs/guide.md", ["/repo/project/docs/guide.md.bak"]), false);
  assert.equal(watchHitsFile(root, "docs/guide.md", ["/repo/project/docs/other.md"]), false);
  assert.equal(watchHitsFile(root, "docs/guide.md", ["C:\\repo\\project\\docs\\guide.md"]), false);
  assert.equal(watchHitsFile(root, "docs\\guide.md", ["/repo/project/docs/guide.md"]), true);
  assert.equal(watchHitsFile("C:\\repo\\project", "docs\\guide.md", ["C:\\repo\\project\\docs\\guide.md"]), true);
  assert.equal(watchHitsFile(root, "docs/guide.md", []), false);
  assert.equal(watchHitsFile(root, "", ["/repo/project/docs/guide.md"]), false);
});

test("auto-save gating and tab dirty flags stay conservative", () => {
  assert.ok(AUTO_SAVE_DELAY_MS >= 800 && AUTO_SAVE_DELAY_MS <= 1200);
  const base = { enabled: true, editable: true, dirty: true, saving: false, conflict: false, pending: false, truncated: false, invalidEncoding: false };
  assert.equal(canAutoSave(base), true);
  assert.equal(canAutoSave({ ...base, enabled: false }), false);
  assert.equal(canAutoSave({ ...base, editable: false }), false);
  assert.equal(canAutoSave({ ...base, dirty: false }), false);
  assert.equal(canAutoSave({ ...base, saving: true }), false);
  assert.equal(canAutoSave({ ...base, conflict: true }), false);
  assert.equal(canAutoSave({ ...base, pending: true }), false);
  assert.equal(canAutoSave({ ...base, truncated: true }), false);
  assert.equal(canAutoSave({ ...base, invalidEncoding: true }), false);
  assert.equal(canAutoSave({}), false);
  const files = ["a.js", "b.js", "c.js"];
  assert.deepEqual(dirtyTabFlags(files, "a.js", true, []), [true, false, false]);
  assert.deepEqual(dirtyTabFlags(files, "a.js", false, ["b.js"]), [false, true, false]);
  assert.deepEqual(dirtyTabFlags(files, "b.js", true, ["b.js", "c.js"]), [false, true, true]);
  // Active clean file with an applicable stored draft still reads dirty.
  assert.deepEqual(dirtyTabFlags(files, "a.js", false, ["a.js"]), [true, false, false]);
  assert.deepEqual(dirtyTabFlags([], "a.js", true, ["a.js"]), []);
  assert.deepEqual(dirtyTabFlags(null, "a.js", true), []);
});
