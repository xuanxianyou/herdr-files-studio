// Pure File-navigation helpers: path parts, breadcrumb compaction, sibling
// ordering and the visible tree row order. No Herdr or DOM imports, so
// node --test covers them directly.

/** Path split into clean segments; accepts "/" and "\" separators. */
export function pathSegments(path) {
  return String(path ?? "").replaceAll("\\", "/").split("/").filter((part) => part && part !== ".");
}

/** Root-relative parent directory of a file/folder path ("" at the root). */
export function parentDir(path) {
  const parts = pathSegments(path);
  parts.pop();
  return parts.join("/");
}

/** Final path segment (file or folder name), or "". */
export function baseName(path) {
  const parts = pathSegments(path);
  return parts.pop() ?? "";
}

/** Join a root-relative folder and a child name. */
export function joinRelative(dir, name) {
  const clean = String(dir ?? "").replace(/^\/+|\/+$/g, "");
  return clean ? `${clean}/${name}` : String(name ?? "");
}

/** Human label for the Files root (last folder name; "/" or "Files" fallback). */
export function rootLabel(root) {
  const raw = String(root ?? "");
  return baseName(raw) || raw || "Files";
}

/**
 * Directory prefixes needed to reveal a folder, including the folder itself.
 * "a/b/c" -> ["a", "a/b", "a/b/c"]; "" -> [].
 */
export function ancestorsOf(folder) {
  const parts = pathSegments(folder);
  const out = [];
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    out.push(current);
  }
  return out;
}

/** Same comparator the Files tree applies to a folder's entries. */
export function compareEntries(a, b) {
  return Number(Boolean(b?.dir)) - Number(Boolean(a?.dir)) || String(a?.name ?? "").localeCompare(String(b?.name ?? ""));
}

/**
 * Immediate sibling file names in the tree's order. The tree puts directories
 * first and then sorts by localeCompare, so files-only is the same name order.
 */
export function siblingFiles(entries, limit = Infinity) {
  const files = (entries ?? [])
    .filter((entry) => entry && !entry.dir)
    .slice()
    .sort(compareEntries)
    .map((entry) => entry.name);
  return Number.isFinite(limit) ? files.slice(0, Math.max(0, limit)) : files;
}

/**
 * Move through sibling file names. Returns the next name or null when there
 * are fewer than two files or the current file is not in the list.
 * `wrap` (default) cycles around; without it, stepping past either end is null.
 */
export function stepSibling(files, currentName, delta, { wrap = true } = {}) {
  if (!files || files.length < 2) return null;
  const at = files.indexOf(currentName);
  if (at < 0) return null;
  let next = at + delta;
  if (wrap) next = ((next % files.length) + files.length) % files.length;
  else if (next < 0 || next >= files.length) return null;
  return files[next] ?? null;
}

/** Root + directory segments + filename descriptors for the breadcrumb. */
export function breadcrumbSegments(rootName, filePath) {
  const parts = pathSegments(filePath);
  const out = [{ kind: "root", label: rootName || "Files", path: "" }];
  let current = "";
  parts.forEach((part, i) => {
    current = current ? `${current}/${part}` : part;
    const last = i === parts.length - 1;
    out.push({ kind: last ? "file" : "dir", label: part, path: current });
  });
  return out;
}

/** Shorten a long label from the middle, keeping head and tail. */
export function middleEllipsis(text, max) {
  const source = String(text ?? "");
  const limit = Math.max(0, Math.floor(max));
  if (source.length <= limit) return source;
  if (limit <= 0) return "";
  if (limit <= 2) return "…".slice(0, limit);
  const keep = limit - 1;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return source.slice(0, head) + "…" + (tail > 0 ? source.slice(source.length - tail) : "");
}

/**
 * Fit a breadcrumb into roughly `maxChars` characters. The root and filename
 * always stay (middle-ellipsized if needed); middle directories collapse into
 * a single ellipsis token, keeping as many trailing (nearest) directories as fit.
 * Returns `{ items, hidden }` where hidden counts collapsed directories.
 */
export function compactBreadcrumb(items, maxChars = 48) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { items: [], hidden: 0 };
  const limit = Math.max(12, Math.floor(Number(maxChars) || 12));
  if (list.length === 1) {
    return { items: [{ ...list[0], label: middleEllipsis(list[0].label, limit) }], hidden: 0 };
  }
  const joined = list.map((item) => String(item.label)).join(" / ");
  if (joined.length <= limit) return { items: list.map((item) => ({ ...item })), hidden: 0 };
  const first = list[0];
  const file = list[list.length - 1];
  const dirs = list.slice(1, -1);
  const rootMax = Math.max(4, Math.min(20, Math.floor(limit * 0.45)));
  const rootText = middleEllipsis(first.label, rootMax);
  const fileMax = Math.max(6, limit - rootText.length - (dirs.length > 0 ? 7 : 3));
  const fileText = middleEllipsis(file.label, fileMax);

  const total = (kept) => {
    const hidden = dirs.length - kept.length;
    const dirChars = kept.reduce((n, d) => n + String(d.label).length + 3, 0);
    return rootText.length + (hidden > 0 ? 4 : 0) + dirChars + fileText.length + 3;
  };
  let kept = [];
  for (let i = dirs.length - 1; i >= 0; i--) {
    const trial = [dirs[i], ...kept];
    if (total(trial) > limit) break;
    kept = trial;
  }
  const hidden = dirs.length - kept.length;
  const out = [{ ...first, label: rootText }];
  if (hidden > 0) out.push({ kind: "ellipsis", label: "…", hidden });
  out.push(...kept.map((dir) => ({ ...dir, label: String(dir.label) })));
  out.push({ ...file, label: fileText });
  return { items: out, hidden };
}

/**
 * Resolve a tree row key (root-relative path) back to its directory entry in
 * the loaded folder map. Used by the virtual-list click handler.
 */
export function treeEntryForPath(entries, path) {
  const target = String(path ?? "");
  if (!target) return null;
  const parent = parentDir(target), name = baseName(target);
  const list = typeof entries?.get === "function" ? entries.get(parent) : entries?.[parent];
  if (!Array.isArray(list)) return null;
  return list.find((entry) => entry && entry.name === name) ?? null;
}

/**
 * Paths of the rows the Files tree renders, in order, mirroring `rows()`:
 * depth-first through open folders, capped by `limit` rows and `maxDepth`.
 * `entries` is a Map/object from folder prefix to sorted entry arrays.
 */
export function visibleTreeRows(entries, folders, { limit = Infinity, maxDepth = 40 } = {}) {
  const out = [];
  const lookup = (prefix) => (typeof entries?.get === "function" ? entries.get(prefix) : entries?.[prefix]);
  const walk = (prefix, depth) => {
    if (out.length >= limit || depth > maxDepth) return;
    for (const entry of lookup(prefix) ?? []) {
      if (out.length >= limit) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const open = Boolean(entry.dir && folders?.has(path));
      out.push({ path, parent: prefix, name: entry.name, dir: Boolean(entry.dir), depth, open });
      if (open) walk(path, depth + 1);
    }
  };
  walk("", 0);
  return out;
}

export function visibleRows(entries, folders, opts = {}) {
  return visibleTreeRows(entries, folders, opts).map((row) => row.path);
}
