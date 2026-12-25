// Pure performance / large-file budget helpers for Files Studio.

export const MAX_AUTO_TEXT_BYTES = 2 * 1024 * 1024; // gate text files above 2 MiB
// Keep the chunk path strictly below readTextFile's ~1 MB (1,000,000 byte)
// limit so files in the 1.00–1.05 MB band never fall through to a failed read.
export const READ_CHUNK_BYTES = 1_000_000;
export const MAX_MARKDOWN_PARTS = 500;
export const MAX_MARKDOWN_IMAGES = 24;
export const CSV_PAGE_ROWS = 150;

/** Whether a text file should show the large-file gate instead of auto-preview. */
export function shouldGateLargeFile(bytes, limit = MAX_AUTO_TEXT_BYTES) {
  const size = Number(bytes);
  return Number.isFinite(size) && size > limit;
}

/** Whether a text file's stats say it must use the chunked head read. */
export function shouldChunkRead(stats, limit = READ_CHUNK_BYTES) {
  const bytes = Number(stats?.bytes);
  return Number.isFinite(bytes) && bytes > limit;
}

export const IMAGE_LOAD_CONCURRENCY = 4;
export const MARKDOWN_CACHE_MAX = 8;

/**
 * Run async worker over items with at most `limit` in flight; results keep
 * input order. Used for Markdown image staging.
 */
export async function runBounded(items, limit, worker) {
  const list = Array.from(items ?? []);
  const results = new Array(list.length);
  if (!list.length) return results;
  const width = Math.max(1, Math.min(list.length, Math.floor(Number(limit) || 1)));
  let next = 0;
  const run = async () => {
    for (;;) {
      const index = next++;
      if (index >= list.length) return;
      results[index] = await worker(list[index], index);
    }
  };
  await Promise.all(Array.from({ length: width }, run));
  return results;
}

/** Human-readable byte size (e.g. "1.4 MiB", "512 KiB", "12 B"). */
export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

/** Budget check for Markdown preview parts/images. */
export function markdownBudget(partCount, imageCount, limits = {}) {
  const maxParts = limits.maxParts ?? MAX_MARKDOWN_PARTS;
  const maxImages = limits.maxImages ?? MAX_MARKDOWN_IMAGES;
  return { partsOk: partCount < maxParts, imagesOk: imageCount < maxImages };
}

/** Next CSV visible row count when "Show more" is pressed. */
export function nextCsvPage(current, total, page = CSV_PAGE_ROWS) {
  return Math.min(Math.max(0, Number(total) || 0), Math.max(0, Number(current) || 0) + (Number(page) || 0));
}
