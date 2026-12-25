import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  searchRunToken, searchPidFile, searchWrapArgs, searchCancelArgs,
  SEARCH_PID_DIR,
} from "../mods/files-studio/search-core.js";

const sh = (args, opts = {}) => spawnSync("sh", args, { encoding: "utf8", ...opts });

test("search run ids and pid files are unique per run and machine", () => {
  const a = searchRunToken(1, 1000, () => 0.123);
  const b = searchRunToken(2, 1000, () => 0.123);
  const c = searchRunToken(1, 1001, () => 0.123);
  assert.equal(new Set([a, b, c]).size, 3);
  assert.match(a, /^[0-9a-z]+-[0-9a-z]+-[0-9a-z]+$/);
  assert.equal(searchPidFile("r1", null, "/home/me"), `/home/me/${SEARCH_PID_DIR}/search-r1.pid`);
  assert.equal(searchPidFile("r1", "devspace", "/home/me"), "/tmp/search-r1.pid");
  assert.match(searchPidFile("r1", null, "/home/me/"), /\/home\/me\/data\/project-search\/search-r1\.pid$/);
});

test("wrapper preserves stdout/stderr/exit code and missing-command 127", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fs-search-"));
  try {
    const pid1 = path.join(dir, "r1.pid");
    let r = sh(searchWrapArgs(pid1, "/bin/sh", ["-c", "printf out; printf err >&2; exit 7"]));
    assert.equal(r.status, 7);
    assert.equal(r.stdout, "out");
    assert.equal(r.stderr, "err");
    await assert.rejects(readFile(pid1, "utf8"));

    const pid2 = path.join(dir, "r2.pid");
    r = sh(searchWrapArgs(pid2, "definitely-not-a-real-search-command-xyz", ["--query", "a b"]));
    assert.equal(r.status, 127);

    // Query/args travel as argv, never shell-interpolated.
    const pid3 = path.join(dir, "r3.pid");
    r = sh(searchWrapArgs(pid3, "/bin/sh", ["-c", 'printf "%s" "$1"', "files", "$(echo injected); `id`"]));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "$(echo injected); `id`");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancel script kills the wrapped command and removes its pid file", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fs-search-"));
  const pidfile = path.join(dir, "sleep.pid");
  const child = spawn("sh", searchWrapArgs(pidfile, "/bin/sleep", ["30"]), { stdio: "ignore" });
  let exited = null;
  const exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => { exited = { code, signal }; resolve(exited); });
  });
  try {
    // Wait for the wrapper to record both PIDs.
    let pids = [];
    for (let i = 0; i < 100; i++) {
      try { pids = (await readFile(pidfile, "utf8")).trim().split("\n").filter(Boolean); } catch { pids = []; }
      if (pids.length >= 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(pids.length, 2, "wrapper should record shell + child PIDs");
    const started = Date.now();
    const cancel = sh(searchCancelArgs(pidfile));
    assert.equal(cancel.status, 0);
    let timeoutId;
    const result = await Promise.race([
      exitPromise,
      new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("wrapped process did not exit")), 2000); }),
    ]).finally(() => clearTimeout(timeoutId));
    assert.ok(exited, "wrapped process must settle");
    assert.ok(Date.now() - started < 2000, "cancel should be prompt, not wait for sleep 30");
    assert.notEqual(result.code, 0);
    await assert.rejects(readFile(pidfile, "utf8"));
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    await rm(dir, { recursive: true, force: true });
  }
});
