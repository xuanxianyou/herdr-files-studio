import test from "node:test";
import assert from "node:assert/strict";
import { downloadFileName, numberedDownloadName } from "../mods/files-studio/download-core.js";

test("download names strip paths and keep extension when numbering collisions", () => {
  assert.equal(downloadFileName("docs/report.pdf"), "report.pdf");
  assert.equal(downloadFileName("docs\\report.pdf"), "report.pdf");
  assert.equal(downloadFileName(""), "download");
  assert.equal(downloadFileName(".."), "download");
  assert.equal(numberedDownloadName("report.pdf", 1), "report.pdf");
  assert.equal(numberedDownloadName("report.pdf", 2), "report (2).pdf");
  assert.equal(numberedDownloadName("README", 2), "README (2)");
  assert.equal(numberedDownloadName(".bashrc", 2), ".bashrc (2)");
  assert.equal(numberedDownloadName("archive.tar.gz", 3), "archive.tar (3).gz");
});
