// Pure helpers for naming a saved copy of a remote file in the user's Downloads.

/** Strip path separators and dangerous names; keep the real basename. */
export function downloadFileName(name) {
  let base = String(name ?? "").split(/[\\/]/).pop() ?? "";
  base = base.replace(/\0/g, "").trim();
  if (!base || base === "." || base === "..") return "download";
  return base;
}

/** `report.pdf`, 2 -> `report (2).pdf`; extensionless files get `name (2)`. */
export function numberedDownloadName(name, n) {
  const base = downloadFileName(name);
  if (!Number.isInteger(n) || n <= 1) return base;
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) return `${base.slice(0, dot)} (${n})${base.slice(dot)}`;
  return `${base} (${n})`;
}
