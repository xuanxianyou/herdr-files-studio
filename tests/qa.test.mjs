import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

import { grepArgs } from "../mods/files-studio/search-core.js";
import {
  formatCount, invalidUtf8Count, truncationNotice, encodingWarningText,
} from "../mods/files-studio/design-core.js";
import {
  isLogPath, logLevelKind, logTokenThemeKey, tokenizeLogLine,
} from "../mods/files-studio/log-core.js";

test("Q1: grep fallback keeps nested directories (no broad --exclude patterns)", () => {
  const args = grepArgs("QA_MARKER", { regex: false, caseSensitive: true });
  assert.ok(!args.includes("--exclude-dir=.*"), "must not exclude every directory");
  assert.ok(!args.includes("--exclude=.*"), "must not exclude every file");
  assert.ok(args.includes("--exclude-dir=.git"));
  assert.ok(args.includes("--exclude-dir=node_modules"));
  assert.ok(args.includes("-F"));
  assert.equal(args[args.length - 1], ".");
});

test("Q1: real grep finds a marker in a nested folder with grepArgs", (t) => {
  const binary = "/usr/bin/grep";
  if (!existsSync(binary)) return t.skip("no /usr/bin/grep on this machine");
  const args = grepArgs("export function tokenizeLogLine", { regex: false, caseSensitive: true });
  const result = spawnSync(binary, args, { cwd: new URL("..", import.meta.url), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || "grep found nothing");
  assert.match(result.stdout, /mods\/files-studio\/log-core\.js:\d+:/);
});

test("Q2: log tokenizer colors timestamps, levels, paths, URLs and stack frames", () => {
  assert.equal(isLogPath("logs/qa.LOG"), true);
  assert.equal(isLogPath("src/main.ts"), false);
  const info = tokenizeLogLine("2026-12-25T08:15:42.123Z INFO [worker-7] starting job pid=4242");
  assert.deepEqual(info.slice(0, 3), [
    { kind: "timestamp", text: "2026-12-25T08:15:42.123Z" },
    { kind: "text", text: " " },
    { kind: "info", text: "INFO" },
  ]);
  assert.equal(tokenizeLogLine("2026-12-25 08:15:43,001 WARN retry").find((x) => x.kind === "warn").text, "WARN");
  assert.equal(tokenizeLogLine("08:15:44 ERROR failed").find((x) => x.kind === "error").text, "ERROR");
  assert.equal(tokenizeLogLine("08:15:44 DEBUG fetch").find((x) => x.kind === "debug").text, "DEBUG");
  assert.equal(tokenizeLogLine("08:15:44 TRACE step").find((x) => x.kind === "trace").text, "TRACE");
  const urlTokens = tokenizeLogLine("GET https://example.com/api/v1/items?x=1");
  assert.ok(urlTokens.some((x) => x.kind === "url" && x.text.includes("https://example.com")));
  const pathTokens = tokenizeLogLine("opened /srv/app/worker.js:118:15");
  assert.ok(pathTokens.some((x) => x.kind === "path" && x.text === "/srv/app/worker.js:118:15"));
  const stack = tokenizeLogLine("    at readDataset (/srv/app/worker.js:118:15)");
  assert.ok(stack.some((x) => x.kind === "stack"));
  assert.equal(logLevelKind("fatal"), "error");
  assert.equal(logLevelKind("warning"), "warn");
});

test("Q2: log token colors come from distinct theme token keys", () => {
  assert.equal(logTokenThemeKey("timestamp"), "muted");
  assert.equal(logTokenThemeKey("info"), "ansi2");
  assert.equal(logTokenThemeKey("warn"), "ansi3");
  assert.equal(logTokenThemeKey("error"), "ansi1");
  assert.equal(logTokenThemeKey("debug"), "ansi6");
  assert.equal(logTokenThemeKey("path"), "ansi4");
  assert.equal(logTokenThemeKey("stack"), "accent");
  assert.equal(logTokenThemeKey("text"), "foreground");
});

test("Q3: truncation notice uses real totals and grouped digits", () => {
  assert.equal(formatCount(997913), "997,913");
  assert.equal(formatCount(9001), "9,001");
  assert.equal(
    truncationNotice(997913, 9001, 400000),
    "Showing the first 400,000 of 997,913 chars · 9,001 lines in file",
  );
  assert.equal(
    truncationNotice(500000, 1, 400000),
    "Showing the first 400,000 of 500,000 chars · 1 line in file",
  );
});

test("Q4: invalid UTF-8 replacement characters are counted and explained", () => {
  assert.equal(invalidUtf8Count("normal text"), 0);
  assert.equal(invalidUtf8Count("bad bytes: \uFFFD\uFFFD\uFFFD\uFFFD and then normal text"), 4);
  assert.equal(encodingWarningText(0), "");
  const warning = encodingWarningText(4);
  assert.match(warning, /^Invalid UTF-8/);
  assert.match(warning, /4 replacement characters/);
  assert.match(warning, /\uFFFD/);
});
