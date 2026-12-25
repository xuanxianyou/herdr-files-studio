// Reproducible performance baseline for Files Studio / project search.
// Run: node scripts/perf-bench.mjs
import { performance } from "node:perf_hooks";
import { flattenJsonLimited, jsonContainers } from "../mods/files-studio/preview-core.js";
import { splitMarkdownBlocks } from "../mods/files-studio/preview-core.js";
import { splitFencedCode, splitFencedCodeLimited, splitMarkdownHeadings, splitMarkdownHeadingsLimited, fenceHeight } from "../mods/files-studio/design-core.js";
import {
  parseRgJson, parseGrepOutput, rgArgs, grepArgs, MAX_MATCHES_PER_FILE,
} from "../mods/files-studio/search-core.js";
import { tokenizeLogLine } from "../mods/files-studio/log-core.js";
import { parseMarkdownMath, mayContainMath } from "../mods/files-studio/math-core.js";
import { MAX_MARKDOWN_PARTS, MAX_MARKDOWN_IMAGES, markdownBudget } from "../mods/files-studio/perf-core.js";

const ms = (fn) => {
  const t0 = performance.now();
  const value = fn();
  return { ms: +(performance.now() - t0).toFixed(2), value };
};
const report = {};

// 1) ~5–10MB JSON: unbounded walk vs bounded 1500 rows.
{
  const items = Array.from({ length: 32000 }, (_, i) => ({
    id: i, name: `item-${i}`, path: `/workspace/project/src/module-${i % 97}/file-${i}.ts`,
    state: i % 3 === 0 ? "active" : "idle", score: i * 1.5, tags: ["alpha", "beta", "gamma"],
  }));
  const text = JSON.stringify({ items });
  const mb = +(Buffer.byteLength(text) / (1024 * 1024)).toFixed(2);
  const parsed = JSON.parse(text);
  const expandedAll = new Set([""]); // only root open; expand all via jsonContainers bound
  const bounded = ms(() => flattenJsonLimited(parsed, new Set(["", "/items", "/items/0"]), { limit: 1500 }));
  const full = ms(() => flattenJsonLimited(parsed, jsonContainers(parsed, 2, 100000), { limit: Infinity }));
  report.json = {
    mb, boundedMs: bounded.ms, boundedRows: bounded.value.rows.length, boundedTruncated: bounded.value.truncated,
    unboundedMs: full.ms, unboundedRows: full.value.rows.length,
  };
  void expandedAll;
}

// 2) 400k adversarial Markdown: raw split count vs capped parts.
{
  const unit = "## H\n```\ncode line\n```\n- list item\n";
  const text = unit.repeat(Math.ceil(400000 / unit.length)).slice(0, 400000);
  const raw = ms(() => {
    let parts = 0, fences = 0, blocks = 0;
    for (const block of splitMarkdownBlocks(text)) {
      blocks++;
      if (block.type === "image") { parts++; continue; }
      for (const piece of splitFencedCode(block.text)) {
        if (piece.type === "code") { parts++; fences++; fenceHeight(piece.code, 12, 360); continue; }
        for (const sub of splitMarkdownHeadings(piece.text)) {
          if (sub.type === "heading" || sub.text.trim()) parts++;
        }
      }
    }
    return { blocks, parts, fences };
  });
  const capped = ms(() => {
    let parts = 0, images = 0, fences = 0;
    const blocks = splitMarkdownBlocks(text);
    outer: for (const block of blocks) {
      if (!markdownBudget(parts, images).partsOk) break;
      if (block.type === "image") { if (!markdownBudget(parts, images).imagesOk) continue; images++; parts++; continue; }
      const fenced = splitFencedCodeLimited(block.text, Math.max(1, MAX_MARKDOWN_PARTS - parts + 2));
      for (const piece of fenced.blocks) {
        if (!markdownBudget(parts, images).partsOk) break outer;
        if (piece.type === "code") { parts++; fences++; fenceHeight(piece.code, 12, 360); continue; }
        const headings = splitMarkdownHeadingsLimited(piece.text, Math.max(1, MAX_MARKDOWN_PARTS - parts + 1));
        for (const sub of headings.blocks) {
          if (!markdownBudget(parts, images).partsOk) break outer;
          if (sub.type === "heading" || sub.text.trim()) parts++;
        }
      }
    }
    return { cappedParts: parts, cappedFences: fences, maxParts: MAX_MARKDOWN_PARTS, maxImages: MAX_MARKDOWN_IMAGES };
  });
  report.markdown = { rawMs: raw.ms, ...raw.value, cappedMs: capped.ms, ...capped.value };
}

// 3) Search parse: 500 visible matches + capped per-file flag.
{
  const lines = [];
  for (let i = 0; i < 600; i++) {
    const file = `src/file-${Math.floor(i / 3)}.ts`;
    lines.push(JSON.stringify({
      type: "match",
      data: { path: { text: `./${file}` }, lines: { text: `const alpha${i} = "alpha";\n` }, line_number: i + 1,
        submatches: [{ start: 6, end: 12 }] },
    }));
  }
  const stream = lines.join("\n");
  const rg = ms(() => parseRgJson(stream, "alpha", {}));
  report.rgParse = {
    inputBytes: Buffer.byteLength(stream), ms: rg.ms, shown: rg.value.shown, files: rg.value.files.length,
    truncated: rg.value.truncated, perFileCapped: rg.value.perFileCapped, totalMatches: rg.value.totalMatches,
  };
  const grepLines = [];
  for (let i = 0; i < 600; i++) grepLines.push(`src/file-${Math.floor(i / 3)}.ts:${i + 1}:const alpha${i} = "alpha";`);
  const grepStream = grepLines.join("\n");
  const grep = ms(() => parseGrepOutput(grepStream, "alpha", {}));
  report.grepParse = { inputBytes: Buffer.byteLength(grepStream), ms: grep.ms, shown: grep.value.shown, files: grep.value.files.length,
    truncated: grep.value.truncated, perFileCapped: grep.value.perFileCapped };
  report.searchArgs = {
    rgMaxCount: rgArgs("alpha", {})[rgArgs("alpha", {}).indexOf("--max-count") + 1],
    grepMaxCount: grepArgs("alpha", {})[grepArgs("alpha", {}).indexOf("-m") + 1],
    limit: MAX_MATCHES_PER_FILE,
  };
}

// 4) 3,500 log lines tokenization.
{
  const sample = "2026-12-25T08:15:42.123Z INFO [worker-7] starting job pid=4242 /srv/app/worker.js:118:15";
  const lines = Array.from({ length: 3500 }, (_, i) => sample.replace("4242", String(i)));
  const log = ms(() => { let n = 0; for (const line of lines) n += tokenizeLogLine(line).length; return n; });
  report.logTokenize = { lines: lines.length, ms: log.ms, tokens: log.value };
}

// 5) Markdown no-math fast path vs full math tokenizer.
{
  const para = "The quick brown fox jumps over the lazy dog while the team reviews the design document and checks the implementation details.\n\n";
  const plain = ("# Release notes\n\n" + para).repeat(80);
  const math = ("# Release notes\n\nEnergy $E = mc^2$ and $\\frac{a}{b}$ with $$x^2 + y^2 = z^2$$.\n\n" + para).repeat(40);
  const checkPlain = ms(() => mayContainMath(plain));
  const parsePlain = ms(() => parseMarkdownMath(plain));
  const checkMath = ms(() => mayContainMath(math));
  const parseMath = ms(() => parseMarkdownMath(math));
  report.markdownMath = {
    plainBytes: Buffer.byteLength(plain), checkPlainMs: checkPlain.ms, fullParsePlainMs: parsePlain.ms,
    mathBytes: Buffer.byteLength(math), checkMathMs: checkMath.ms, fullParseMathMs: parseMath.ms,
  };
}

console.log(JSON.stringify(report, null, 2));
