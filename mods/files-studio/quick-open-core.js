// Pure Quick Open helpers: query parsing, fuzzy ranking/highlight ranges,
// file-list normalization and persisted recent-file bookkeeping.
// No Herdr/DOM imports, so node --test covers them directly.

export const QUICK_FIRST_PAGE = 4000;
export const MAX_QUICK_FILES = 100000;
export const MAX_QUICK_RESULTS = 40;
export const MAX_RECENT_PER_ROOT = 30;
export const MAX_RECENT_ROOTS = 40;

const VCS_DIRS = new Set([".git", ".hg", ".svn"]);

/** Local gitignore-aware file listing args (dotfiles included, VCS dirs excluded). */
export function rgFilesArgs() {
  return [
    "--files", "--hidden",
    "--glob", "!.git", "--glob", "!.git/**",
    "--glob", "!.hg", "--glob", "!.hg/**",
    "--glob", "!.svn", "--glob", "!.svn/**",
  ];
}

/** Fallback listing args when rg is unavailable (dotfiles included, VCS pruned). */
export function findFilesArgs() {
  return [
    ".", "-type", "d", "(", "-name", ".git", "-o", "-name", ".hg", "-o", "-name", ".svn", ")",
    "-prune", "-o", "-type", "f", "-print",
  ];
}

/** Split a file listing into normalized root-relative paths, capped in size. */
export function normalizeQuickFiles(stdout, limit = MAX_QUICK_FILES) {
  const cap = Math.max(1, Math.floor(Number(limit) || MAX_QUICK_FILES));
  const files = [];
  const seen = new Set();
  let total = 0;
  for (const raw of String(stdout ?? "").split(/\r?\n/)) {
    let path = raw.trim().replaceAll("\\", "/");
    if (!path) continue;
    while (path.startsWith("./")) path = path.slice(2);
    if (!path || path.startsWith("/") || /^[A-Za-z]:\//.test(path)) continue;
    const parts = path.split("/");
    if (parts.some((part) => !part || VCS_DIRS.has(part))) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    total++;
    if (files.length >= cap) continue;
    files.push(path);
  }
  return { files, truncated: total > files.length, total };
}

/**
 * Parse `path:line` / `path:line:column`. A non-positive line/column is not a
 * target, so the whole input stays a normal file query.
 */
export function parseQuickQuery(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { raw: "", text: "", line: null, column: null };
  const lc = /^(.*):(\d+):(\d+)$/.exec(trimmed);
  if (lc && lc[1].trim()) {
    const line = Number(lc[2]), column = Number(lc[3]);
    if (Number.isInteger(line) && line > 0 && Number.isInteger(column) && column > 0) {
      return { raw: trimmed, text: lc[1].trim(), line, column };
    }
  }
  const l = /^(.*):(\d+)$/.exec(trimmed);
  if (l && l[1].trim()) {
    const line = Number(l[2]);
    if (Number.isInteger(line) && line > 0) {
      return { raw: trimmed, text: l[1].trim(), line, column: null };
    }
  }
  return { raw: trimmed, text: trimmed, line: null, column: null };
}

export function quickRecentKey(root, on) {
  return JSON.stringify([on ?? null, String(root ?? "")]);
}

/** Validate/cap persisted recent-file state; corrupt data falls back to {}. */
export function parseQuickRecent(raw) {
  let parsed;
  try { parsed = JSON.parse(String(raw ?? "")); } catch { return {}; }
  const roots = parsed && typeof parsed === "object" && parsed.roots && typeof parsed.roots === "object"
    ? parsed.roots : null;
  if (!roots || Array.isArray(roots)) return {};
  const out = {};
  const keys = Object.keys(roots).filter((key) => key && Array.isArray(roots[key])).slice(0, MAX_RECENT_ROOTS);
  for (const key of keys) {
    const seen = new Set();
    const list = [];
    for (const item of roots[key]) {
      const path = typeof item === "string" ? item : (item && typeof item.path === "string" ? item.path : "");
      if (!path || seen.has(path)) continue;
      const ts = item && typeof item === "object" && Number.isFinite(Number(item.ts)) ? Number(item.ts) : 0;
      seen.add(path);
      list.push({ path, ts });
      if (list.length >= MAX_RECENT_PER_ROOT) break;
    }
    if (list.length) out[key] = list;
  }
  return out;
}

/** Add/open a recent path for one root+machine and return a new bounded store. */
export function recordQuickRecent(store, root, on, path, now = Date.now()) {
  if (!path) return store ?? {};
  const key = quickRecentKey(root, on);
  const existing = store && typeof store === "object" ? store[key] ?? [] : [];
  const next = [{ path: String(path), ts: Number(now) || Date.now() }]
    .concat(existing.filter((item) => item && item.path !== path))
    .slice(0, MAX_RECENT_PER_ROOT);
  const out = { ...(store ?? {}), [key]: next };
  const keys = Object.keys(out).sort((a, b) => {
    const at = out[a]?.[0]?.ts ?? 0, bt = out[b]?.[0]?.ts ?? 0;
    return bt - at;
  });
  for (const stale of keys.slice(MAX_RECENT_ROOTS)) delete out[stale];
  return out;
}

export function recentPathsFor(store, root, on) {
  const list = store?.[quickRecentKey(root, on)] ?? [];
  return list.slice().sort((a, b) => b.ts - a.ts).map((item) => item.path);
}

function mergeRanges(ranges) {
  if (!ranges?.length) return [];
  const sorted = ranges.map(([a, b]) => [a, b]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [a, b] of sorted) {
    if (b <= a) continue;
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function indicesToRanges(indices) {
  const out = [];
  for (const i of indices) {
    const last = out[out.length - 1];
    if (last && i === last[1]) last[1] = i + 1;
    else out.push([i, i + 1]);
  }
  return out;
}

/** Case-insensitive term match in text: exact/prefix/substring first, then subsequence. */
export function matchQuickTerm(term, text) {
  const needle = String(term ?? "").toLowerCase();
  const source = String(text ?? "");
  const lower = source.toLowerCase();
  if (!needle) return null;
  if (lower === needle) return { kind: "exact", score: 0, ranges: [[0, source.length]] };
  const idx = lower.indexOf(needle);
  if (idx === 0) return { kind: "prefix", score: 1, ranges: [[0, needle.length]] };
  if (idx > 0) {
    const prev = source[idx - 1] ?? "";
    const cur = source[idx] ?? "";
    const boundary = /[^A-Za-z0-9]/.test(prev) || (/[a-z]/.test(prev) && /[A-Z]/.test(cur));
    return {
      kind: "substring",
      score: 2 + (boundary ? 0 : 0.25) + Math.min(idx, 60) / 200,
      ranges: [[idx, idx + needle.length]],
    };
  }
  const indices = [];
  let pos = 0;
  for (const ch of needle) {
    const found = lower.indexOf(ch, pos);
    if (found < 0) return null;
    indices.push(found);
    pos = found + 1;
  }
  const span = indices[indices.length - 1] - indices[0] + 1;
  return {
    kind: "fuzzy",
    score: 6 + Math.max(0, span - needle.length) * 0.05 + indices[0] * 0.002,
    ranges: indicesToRanges(indices),
  };
}

function pathParts(path) {
  const text = String(path ?? "");
  const slash = text.lastIndexOf("/");
  return {
    path: text,
    name: slash >= 0 ? text.slice(slash + 1) : text,
    dir: slash >= 0 ? text.slice(0, slash) : "",
  };
}

function rankEntry(path, terms, recentRank) {
  const { name, dir } = pathParts(path);
  const lowerName = name.toLowerCase();
  const lowerStem = lowerName.replace(/\.[^.]*$/, "");
  const nameRanges = [], pathRanges = [];
  let allName = true, allNameStrong = true, allStrong = true;
  let score = 0;
  const kinds = [];
  for (const term of terms) {
    let matched = matchQuickTerm(term, name);
    if (matched) {
      nameRanges.push(...matched.ranges);
      kinds.push(matched.kind);
      if (matched.kind === "fuzzy") allNameStrong = false;
      if (matched.kind === "fuzzy") allStrong = false;
    } else {
      allName = false;
      allNameStrong = false;
      matched = matchQuickTerm(term, path);
      if (!matched) return null;
      pathRanges.push(...matched.ranges);
      kinds.push(matched.kind);
      if (matched.kind === "fuzzy") allStrong = false;
    }
    score += matched.score;
  }
  let tier;
  if (allName) {
    const single = terms.length === 1;
    const exact = single && (lowerName === terms[0] || lowerStem === terms[0]);
    if (exact) tier = 0;
    else if (allNameStrong) tier = 1;
    else tier = 2;
  } else if (allStrong) tier = 3;
  else tier = 4;
  score += Math.min(name.length, 80) / 1000 + Math.min(path.length, 200) / 10000;
  return {
    path, name, dir, tier, score, recentRank,
    nameRanges: mergeRanges(nameRanges),
    pathRanges: mergeRanges(pathRanges),
  };
}

/**
 * Rank files for a Quick Open query. Empty text returns recent paths in
 * recency order. Non-empty: recent matches first (most recent first), then
 * basename exact/stem -> basename token/substring -> basename fuzzy -> path
 * substring -> path fuzzy; ties break by score, path length and path.
 */
export function rankQuickFiles(files, rawQuery, { recent = [], limit = MAX_QUICK_RESULTS } = {}) {
  const parsed = parseQuickQuery(rawQuery);
  const cap = Math.max(1, Math.floor(Number(limit) || MAX_QUICK_RESULTS));
  const recentList = Array.isArray(recent) ? recent.filter((p) => typeof p === "string" && p) : [];
  const recentRank = new Map();
  recentList.forEach((path, index) => { if (!recentRank.has(path)) recentRank.set(path, index); });
  if (!parsed.text) {
    const rows = recentList.map((path, index) => {
      const { name, dir } = pathParts(path);
      return {
        path, name, dir, tier: 0, score: index, recentRank: index,
        nameRanges: [], pathRanges: [],
      };
    });
    return { parsed, results: rows.slice(0, cap), total: rows.length };
  }
  const terms = parsed.text.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = [];
  const seen = new Set();
  for (const path of files ?? []) {
    if (typeof path !== "string" || !path || seen.has(path)) continue;
    seen.add(path);
    const row = rankEntry(path, terms, recentRank.has(path) ? recentRank.get(path) : -1);
    if (row) rows.push(row);
  }
  rows.sort((a, b) => {
    if (a.recentRank >= 0 || b.recentRank >= 0) {
      if (a.recentRank >= 0 && b.recentRank < 0) return -1;
      if (a.recentRank < 0 && b.recentRank >= 0) return 1;
      if (a.recentRank !== b.recentRank) return a.recentRank - b.recentRank;
    }
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.score !== b.score) return a.score - b.score;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.localeCompare(b.path);
  });
  return { parsed, results: rows.slice(0, cap), total: rows.length };
}

/** Move a Quick Open selection with wrap-around at both ends. */
export function cycleQuickIndex(current, delta, count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n === 0) return 0;
  const at = Number.isInteger(current) ? current : 0;
  const step = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 0;
  return ((at + step) % n + n) % n;
}
