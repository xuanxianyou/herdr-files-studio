// A lazy file browser for the focused pane's folder, with multi-format read-only previews.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, InputState, Input, ScrollHandle, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, props, appHome, checking, openOverlay, shared, home, run, agents, notify, pickFolder } from "herdr";
import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import {
  splitMarkdownBlocks, delimiterOf, parseDelimited, columnWidths,
  flattenJson, flattenJsonLimited, jsonContainers, toggleJsonDeep,
  fileKind, extOf, hashString, resolveMarkdownImage, parseSvgSize, parseSipsSize,
  fitImageSize, clampTable, pdfOsascriptArgs,
} from "./preview-core.js";
import { PDF_JXA } from "./pdf-kit.js";
import {
  parentDir, baseName, joinRelative, rootLabel, ancestorsOf,
  siblingFiles, stepSibling, breadcrumbSegments, compactBreadcrumb, visibleRows, visibleTreeRows,
  treeEntryForPath,
} from "./nav-core.js";
import { downloadFileName, numberedDownloadName } from "./download-core.js";
import {
  MAX_OPEN_TABS, fileAccentToken, syntaxPalette, splitFencedCode, splitFencedCodeLimited, fenceHeight,
  lineCount, closeTabTarget, trimOpenFiles,
  formatCount, invalidUtf8Count, truncationNotice, encodingWarningText,
  headingThemeKey, splitMarkdownHeadingsLimited, markdownInlineToHtml, isSimpleMarkdownParagraph,
  markdownInlineRuns, inlineMathFallbackHtml, VIEW_MODES, defaultViewMode, modeChoices,
} from "./design-core.js";
import { isLogPath, tokenizeLogLine, logTokenThemeKey } from "./log-core.js";
import {
  MAX_AUTO_TEXT_BYTES, READ_CHUNK_BYTES, MAX_MARKDOWN_PARTS, MAX_MARKDOWN_IMAGES,
  CSV_PAGE_ROWS, shouldGateLargeFile, shouldChunkRead, formatBytes, markdownBudget, nextCsvPage,
  IMAGE_LOAD_CONCURRENCY, MARKDOWN_CACHE_MAX, runBounded,
} from "./perf-core.js";
import {
  parseMarkdownMath, replaceMathWithUnicode, sanitizeTex, mathCacheKey, mayContainMath,
  MAX_MATH_TEX_CHARS, MATH_DPI, MATH_FONT_SIZE, inlineMathDisplaySize,
  MATH_DISK_KEEP, MATH_MANIFEST_NAME, mathDiskName, indexMathDiskFiles, mathEntryFromPng,
  findDiskMathEntry, parseMathManifest, trimMathManifest, planStagedCleanup,
} from "./math-core.js";
import { MATH_PY } from "./math-kit.js";
import {
  selectionFromRange, selectionLineCount, buildSelectionPrompt, buildPathPrompt, pickAgentTarget, clipboardRestore,
} from "./selection-core.js";
import {
  BOM, splitBom, composeBom, isEditDirty, editState, canStartEmptyEdit, isConflictMessage,
  DirectoryJumpTracker, decodeDrafts, encodeDrafts,
  AUTO_SAVE_DELAY_MS, canAutoSave, dirtyTabFlags,
  normalizeDirPath, resolveDirectoryPath, sameDir, watchHitsFile,
} from "./edit-core.js";
import {
  readingFontName, readingFontCacheKey, markdownBodyTypography, markdownHeadingTypography,
  markdownBlockRenders, buildMarkdownOutline, findOutlineEntry, fenceCopyKey,
} from "./reading-core.js";
import {
  isFreshLinkRequest, linkTarget, relativeIfInside,
} from "./link-core.js";
import { parseQuickRecent, recordQuickRecent, recentPathsFor } from "./quick-open-core.js";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;

const MAX_TEXT = 400000;
const MAX_REMOTE_IMAGE_BYTES = 4 * 1024 * 1024;
// Remote images in this panel are displayed at pane size, so transferring a
// 3000px+ source as base64 is both slow and pointless. Prefer a downscaled
// WebP when Pillow exists on the remote machine; fall back to the old full
// transfer if not. This only applies to remote static raster images.
const REMOTE_IMAGE_PREVIEW_PY = `
import base64, io, os, sys
from PIL import Image
p = sys.argv[1]
limit = int(sys.argv[2])
maxdim = int(sys.argv[3])
size = os.path.getsize(p)
if size == 0:
    raise SystemExit("Image is empty")
if size > limit:
    raise SystemExit("Image is too large for remote preview")
im = Image.open(p)
im.load()
w, h = im.size
if max(w, h) > maxdim:
    scale = maxdim / max(w, h)
    try:
        resample = Image.Resampling.LANCZOS
    except AttributeError:
        resample = Image.LANCZOS
    im = im.resize((max(1, round(w * scale)), max(1, round(h * scale))), resample)
if im.mode == "P":
    im = im.convert("RGBA")
elif im.mode not in ("RGB", "RGBA", "L", "LA"):
    has_alpha = "A" in im.getbands() or "transparency" in im.info
    im = im.convert("RGBA" if has_alpha else "RGB")
out = io.BytesIO()
im.save(out, format="WEBP", quality=85, method=4)
sys.stdout.buffer.write(base64.b64encode(out.getvalue()))
`;
const MAX_REMOTE_PDF_BYTES = 5 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_DIR_KEY = "files-studio.download-dir.v1";
const MD_MAX_WIDTH = 760, MD_PAD_X = 18;
// Reading font follows the Herdr UI font (settings().ui_font, else Geist).
// Cache is keyed by font + theme so changing either never reuses an old family.
let mdReadingFontCache = null;
function markdownReadingFont(font, themeTokens = null) {
  const key = readingFontCacheKey(font, themeTokens);
  if (mdReadingFontCache?.key === key) return mdReadingFontCache.name;
  const name = readingFontName(font);
  mdReadingFontCache = { key, name };
  return name;
}
const MAX_FENCE_EDITORS = 20, MAX_FENCE_LINES = 600;
const STAGE_REL = "data/files-studio";
const DRAFT_STORE_KEY = "files-studio.drafts.v1";
const AUTOSAVE_KEY = "files-studio.autosave.v1";
const SOFT_WRAP_KEY = "files-studio.soft-wrap.v1";
const OUTLINE_KEY = "files-studio.outline.v2";
const QUICK_RECENT_KEY = "files-studio.quick-recent.v1";
const STAGE_KEEP = 80;
const CSV_ROWS = 500, CSV_COLS = 30, JSON_ROWS = 1500;
const PDF_FIRST = 6, PDF_BATCH = 6, PDF_WIDTH = 900;
const stageDir = () => `${appHome()}/${STAGE_REL}`;
const clipText = (text) => text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "\n… (file truncated)" : text;
const errText = (error, fallback) => {
  const text = String(error?.message ?? error ?? "").trim();
  return text && text !== "[object Object]" ? text : fallback;
};

function parsePdfOutput(result) {
  const stdout = String(result?.stdout ?? "").trim();
  let out = null;
  for (const line of stdout.split("\n").reverse()) {
    if (!line.trim()) continue;
    try { out = JSON.parse(line.trim()); break; } catch { /* keep looking */ }
  }
  if (out && out.ok) return out;
  return { ok: false, error: (out && out.error) || String(result?.stderr ?? "").trim() || stdout || "PDF rendering failed" };
}

function pdfPages(out) {
  const pages = [];
  for (const p of out.pages || []) {
    if (!p.file) continue;
    const page = Number(p.page) || (Number(p.index) + 1) || pages.length + 1;
    pages.push({
      page,
      rel: `${STAGE_REL}/${p.file}`,
      width: Number(p.width) || 0,
      height: Number(p.height) || 0,
    });
  }
  return pages;
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.loadToken = 0; this.size = null; this.mode = null; this.fileKind = null; this.doc = null;
    this.loadingFile = false; this.fileError = null;
    this.treeScroll = VirtualListScrollHandle.new();
    this.mdScroll = ScrollHandle.new();
    this.tabsScroll = ScrollHandle.new(); this.tabsScrolledKey = null;
    this.outlineOpen = this.readPref(OUTLINE_KEY, true); this.outlineActive = null; this.outlineJump = null;
    this.outlineQuery = "";
    this.copiedFence = null; this.copiedFenceGen = 0;
    this.logScroll = VirtualListScrollHandle.new(); this.logSelected = null; this.logScrolledDoc = null;
    this.openFiles = []; this.tabUse = new Map(); this.tabClock = 0;
    this.fenceEditors = [];
    this.fileTruncated = false; this.fileTotalChars = 0; this.fileTotalLines = 0;
    this.fileKnownBytes = 0; this.fileKnownLines = 0;
    this.largeFile = null; this.approvedLargePath = null;
    this.encodingWarning = 0; this.emptyFile = false; this.logFile = false;
    this.mathCache = new Map(); this.mathPython = null;
    this.mathDiskIndex = null; this.mathManifest = null; this.mathManifestDirty = false;
    this.stageCleanup = null;
    this.markdownCache = new Map();
    this.downloadBusy = false; this.downloadStage = null; this.downloadNotice = null; this.downloadDialog = null;
    this.imageStageCache = new Map();
    this.pdfCache = new Map();
    this.selection = null; this.selectionGen = 0; this.selectionBusy = false;
    this.agentSeq = 0; this.agentBusy = false; this.agentClipboard = null;
    this.selectionNotice = null; this.selectionKey = null; this.lastAgentAddress = null;
    this.highlightPath = null; this.revealRow = null; this.revealNonce = 0; this.revealedNonce = 0;
    this.siblingCache = null; this.navError = null;
    this.editEditable = false; this.editDirty = false; this.editBaseline = ""; this.editBaselineRaw = "";
    this.editBom = ""; this.editValue = ""; this.saving = false; this.saveNotice = null;
    this.pendingAction = null; this.drafts = new Map(); this.hcPath = null;
    this.draftPersistTask = null;
    this.autoSave = this.readPref(AUTOSAVE_KEY, false);
    this.autoSaveTimer = null; this.autoSaveBlocked = false;
    this.themeStamp = null; this.themeRefreshScheduled = false;
    this.softWrap = this.readPref(SOFT_WRAP_KEY, false);
    this.docStale = false;
    this.fileSignature = "";
    this.autoReloadToken = 0; this.autoReloading = false;
    this.markdownAsyncMeta = null;
    this.quickRecent = this.loadQuickRecent();
    this.loadedRaw = null; this.loadedClean = null; this.loadedBom = ""; this.emptyEditing = false;
    this.customRoot = null; this.baseRoot = null; this.dirNotice = null; this.dirFocused = false;
    this.dirSyncing = false;
    this.jumpTracker = new DirectoryJumpTracker();
    this.drafts = this.loadPersistedDrafts();
    this.handle = cx.focus_handle();
    this.dirInput = InputState.new({ placeholder: "Jump to directory…" });
    this.dirInput.on("change", (_e, cx) => {
      if (this.dirNotice) { this.dirNotice = null; cx.notify(); }
    });
    this.dirInput.on("submit", (_e, cx) => {
      if (!this.dirSyncing) this.jumpToDirectory(this.dirInput.value(), cx);
    });
    this.dirInput.on("focus", (_e, cx) => {
      if (!this.dirFocused) { this.dirFocused = true; cx.notify(); }
    });
    this.dirInput.on("blur", (_e, cx) => {
      if (!this.dirFocused) return;
      this.dirFocused = false;
      // Keep the typed path visible while an unsaved guard waits on a jump.
      if (!this.isPendingDirJump()) this.syncDirInput();
      cx.notify();
    });
    this.outlineInput = InputState.new({ placeholder: "Filter sections…" });
    this.outlineInput.on("change", (_e, cx) => {
      this.outlineQuery = this.outlineInput.value();
      cx.notify();
    });
    this.downloadInput = InputState.new({ placeholder: "File name" });
    this.downloadInput.on("change", (_e, cx) => {
      if (!this.downloadDialog) return;
      this.downloadDialog.name = this.downloadInput.value();
      this.downloadDialog.conflict = false;
      this.downloadDialog.error = null;
      cx.notify();
    });
    this.downloadInput.on("submit", (_e, cx) => { if (this.downloadDialog) this.confirmDownload(cx); });
    const pendingOpen = shared("files-studio.open");
    // A fresh link request set just before layout.show/select mounts this view
    // must be consumed; an older project-search request stays ignored as before.
    this.lastOpenNonce = isFreshLinkRequest(pendingOpen) ? null : (pendingOpen?.nonce ?? null);
    if (!checking()) this.stageCleanup = this.cleanStaged();
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
    cx.timer.every(250, cx => this.pollTextSelection(cx));
    // Optional: a layout can open a file straight away (used by tests and by
    // callers that mount Files next to another surface). Path is root-relative.
    const initial = props()?.initialFile;
    if (typeof initial === "string" && initial) {
      this.show(initial, cx, {
        line: props()?.initialLine, column: props()?.initialColumn, length: props()?.initialLength,
      });
      if (typeof props()?.initialMode === "string") this.setMode(props().initialMode, cx);
    }
    this.consumeOpenRequest(cx);
  }

  async close(cx) {
    this.loadToken = (this.loadToken || 0) + 1;
    this.autoReloadToken = (this.autoReloadToken || 0) + 1;
    this.autoReloading = false;
    this.jumpTracker?.invalidate();
    // Persist an unsaved draft before releasing the editor so pane close,
    // layout switch, hot reload and app quit can restore it.
    if (this.code && this.editEditable) {
      if (this.editDirty) this.storeDraft();
      else if (this.file) this.clearDraft();
    }
    this.cancelDraftPersist();
    // Cancel an in-flight Ask agent run and put the user's clipboard back.
    this.agentSeq = (this.agentSeq || 0) + 1;
    if (this.agentBusy) {
      const pending = this.agentClipboard;
      this.agentBusy = false;
      this.selectionBusy = false;
      this.agentClipboard = null;
      if (pending) {
        try {
          const current = cx?.read_from_clipboard?.();
          const restore = clipboardRestore(pending.previous, current, pending.prompt);
          if (restore !== null) cx?.write_to_clipboard?.(restore);
        } catch { /* best effort on close */ }
      }
    }
    this.releaseEditor();
    this.releaseFenceEditors();
    this.cleanupDocTemp();
    for (const entry of this.pdfCache?.values?.() ?? []) {
      if (entry.doc?.remoteSource) fs.unlink(entry.doc.remoteSource).catch(() => {});
    }
    this.pdfCache?.clear();
    try { this.treeScroll?.release(); } catch { /* already released */ }
    try { this.mdScroll?.release(); } catch { /* already released */ }
    try { this.tabsScroll?.release(); } catch { /* already released */ }
    try { this.logScroll?.release(); } catch { /* already released */ }
    try { this.outlineInput?.release(); } catch { /* already released */ }
    try { this.downloadInput?.release(); } catch { /* already released */ }
    this.clearSelectionState();
    this.selectionKey = null;
    try { this.dirInput?.release(); } catch { /* already released */ }
    const watch = this.context?.watch;
    if (watch?.pending) watch.pending.cancel?.();
    this.context = null;
    this.markdownAsyncMeta = null;
    this.markdownCache?.clear?.();
    try { await localStorage.flush?.(); } catch { /* storage unavailable */ }
  }

  refreshIfDue(cx) {
    this.consumeOpenRequest(cx);
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) {
      context.catchUp = true;
      context.fileDirtyAt = Date.now() + 1;
    }
    if (!active) return;
    const now = Date.now();
    if (context.fileDirtyAt || now >= (context.fileCheckAt || 0)) {
      this.checkOpenFile(context, cx, Boolean(context.fileDirtyAt));
    }
    if (this.loading) return;
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            if (this.file && watchHitsFile(root, this.file, paths)) {
              context.fileDirtyAt = Date.now() + 1;
            }
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  // project-search is a separate overlay mod; it leaves a request here when a
  // result is activated. Shared changes also re-render every mod, and the 500ms
  // timer catches it when the Files pane was hidden while the overlay was open.
  consumeOpenRequest(cx) {
    const req = shared("files-studio.open");
    if (!req || req.nonce === this.lastOpenNonce) return;
    if (req.fromLink === true) { this.consumeLinkRequest(req, cx); return; }
    // project-search overlay protocol: root-relative path, only consumed once
    // it applies to this pane's root so changing context does not lose nonce.
    if (!this.root || req.root !== this.root || (req.on ?? null) !== (this.on ?? null)) return;
    if (typeof req.path !== "string" || !req.path) return;
    this.lastOpenNonce = req.nonce;
    this.show(req.path, cx, { line: req.line, column: req.column, length: req.length });
  }

  // Terminal link protocol: absolute path + machine, allowed to change root
  // (and machine) automatically and guarded by the unsaved-changes bar.
  consumeLinkRequest(req, cx) {
    if (!isFreshLinkRequest(req)) { this.lastOpenNonce = req.nonce; return; }
    // Wait until the pane has a real context/root instead of dropping the link.
    if (!this.root || !this.context) return;
    const abs = typeof req.absolutePath === "string" ? normalizeDirPath(req.absolutePath) : "";
    const isDir = req.dir === true;
    const target = abs ? linkTarget(abs, isDir) : null;
    if (!target) { this.lastOpenNonce = req.nonce; return; }
    const root = typeof req.root === "string" && req.root ? normalizeDirPath(req.root) : target.root;
    const path = typeof req.path === "string" ? req.path : target.path;
    this.lastOpenNonce = req.nonce;
    const targetReq = {
      abs, root, path, dir: isDir, on: req.on ?? null,
      line: req.line, column: req.column, length: req.length,
    };
    const label = isDir ? `jump to ${baseName(root) || root}` : `open ${baseName(abs)}`;
    this.guardNavigation(label, (ncx) => this.applyLinkRequest(targetReq, ncx), cx);
  }

  applyLinkRequest(req, cx) {
    if (!cx || !this.context) return;
    const { abs, root, dir } = req;
    const targetRoot = root || (dir ? abs : linkTarget(abs, false)?.root);
    if (!targetRoot) return;
    const targetOn = req.on ?? null;
    const open = () => {
      if (dir) {
        if (this.file) this._goToFolder("", cx);
        else { this.highlightPath = null; this.dirNotice = null; this.syncDirInput(this.root); cx.notify(); }
        return;
      }
      const rel = req.path || linkTarget(abs, false)?.path || baseName(abs);
      this._show(rel, cx, { line: req.line, column: req.column, length: req.length });
      cx.notify();
    };
    const sameMachine = (this.on ?? null) === targetOn;
    if (sameMachine) {
      // A file already inside the current root opens root-relative without
      // changing the tree root or dropping open tabs.
      if (!dir) {
        const inside = relativeIfInside(this.root, abs);
        if (inside) {
          this.dirNotice = null;
          this.highlightPath = null;
          this._show(inside, cx, { line: req.line, column: req.column, length: req.length });
          cx.notify();
          return;
        }
      }
      if (sameDir(targetRoot, this.root)) {
        this.dirNotice = null;
        if (dir) { if (this.file) this._goToFolder("", cx); else { this.highlightPath = null; this.syncDirInput(this.root); cx.notify(); } }
        else open();
        return;
      }
    }
    const token = this.jumpTracker.start();
    this._jumpToDirectory(targetRoot, cx, token, { on: targetOn, link: true, after: open });
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd: taskCwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.jumpTracker?.invalidate();
      if (this.context) {
        if (this.editDirty) this.storeDraft();
        this.saved.set(this.context.key, {
          folders: this.folders, file: this.file, activeFile: this.file, mode: this.mode,
          openFiles: [...this.openFiles], tabUse: [...this.tabUse], tabClock: this.tabClock,
          customRoot: this.customRoot ?? null,
        });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      const customRoot = saved?.customRoot || null;
      const effectiveRoot = customRoot || taskCwd;
      this.baseRoot = taskCwd;
      this.customRoot = customRoot;
      this.root = effectiveRoot;
      this.on = on;
      this.context = {
        key: next, cwd: effectiveRoot, baseCwd: taskCwd, customRoot, on,
        dirtyAt: 0, fileDirtyAt: 0, fileCheckAt: 0,
      };
      this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.openFiles = [...(saved?.openFiles ?? [])];
      this.tabUse = new Map(saved?.tabUse ?? []);
      this.tabClock = saved?.tabClock ?? 0;
      this.tabsScrolledKey = null;
      this.pending = new Set(); this.marks = {}; this.siblingCache = null; this.navError = null;
      this.dirNotice = null; this.dirFocused = false;
      this.syncDirInput();
      // The dirty draft was stashed above; bypass the leave guard while
      // swapping contexts, otherwise the new context loads behind the old editor.
      this._show(null, cx); this.error = null; this.limited = false;
      this.loading = false;
      const active = saved?.activeFile !== undefined ? saved.activeFile : saved?.file;
      if (active) this._show(active, cx, saved?.mode ? { mode: saved.mode } : undefined);
    }
    const context = this.context;
    const cwd = context.cwd;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const machine = context.on ?? null;
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on: machine }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, machine, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // --- Folder / sibling navigation -----------------------------------------

  // Sibling list for the current file's immediate folder. Uses the tree's
  // cached entries when present; otherwise loads directory() once per folder
  // (remote-safe with the same `on` option). Races are ignored through the
  // cache key (context) and each show's existing load token.
  loadSiblings(path, root, on, context, token, cx) {
    const dir = parentDir(path);
    if (this.entries.has(dir)) return;
    const contextKey = context?.key;
    let cache = this.siblingCache;
    if (!cache || cache.dir !== dir || cache.key !== contextKey) {
      cache = { dir, key: contextKey, pending: true, entries: null, error: null, resolvers: [] };
      this.siblingCache = cache;
      cx.spawn(async (cx) => {
        await cx.sleep(0); // never start a listing synchronously during the render that opened the file
        try {
          cache.entries = await directory(dir ? under(root, dir) : root, on);
        } catch (e) {
          cache.entries = [];
          cache.error = errText(e, "Cannot list this folder");
        } finally {
          cache.pending = false;
          const resolvers = cache.resolvers;
          cache.resolvers = [];
          for (const resolve of resolvers) resolve();
          if (this.siblingCache === cache) cx.notify();
        }
      });
    }
    if (cache.pending) {
      const wait = new Promise((resolve) => cache.resolvers.push(resolve));
      cx.spawn(async (cx) => {
        await wait;
        if (this.siblingCache === cache && this.context) cx.notify();
      });
    }
  }

  siblingInfo() {
    if (!this.file || !this.root) return { files: [], index: -1, pending: false };
    const dir = parentDir(this.file);
    let entries = this.entries.get(dir);
    let pending = false;
    if (!entries) {
      const cache = this.siblingCache;
      if (cache && cache.dir === dir && cache.key === this.context?.key) {
        pending = cache.pending;
        entries = cache.entries ?? [];
      } else {
        entries = [];
      }
    }
    const files = siblingFiles(entries).slice(0, PER_FOLDER);
    return { files, index: files.indexOf(baseName(this.file)), pending };
  }

  stepFile(delta, cx) {
    if (!this.file || !this.root || !cx) return;
    const info = this.siblingInfo();
    const next = stepSibling(info.files, baseName(this.file), delta, { wrap: true });
    if (!next) return;
    this.show(joinRelative(parentDir(this.file), next), cx);
  }

  treeRowIndex(target) {
    return visibleRows(this.entries, this.folders, { limit: TOTAL, maxDepth: 40 }).indexOf(target);
  }

  // Clears the preview and reveals a root-relative folder in the tree by
  // expanding/loading every missing ancestor, without changing this.root or
  // collapsing anything already open. `folder` "" returns to the tree root.
  goToFolder(folder, cx) {
    if (!cx) return;
    if (this.hasUnsaved()) {
      this.guardNavigation(`reveal ${folder ? baseName(folder) : "root"} in tree`, (ncx) => this._goToFolder(folder, ncx), cx);
      return;
    }
    this._goToFolder(folder, cx);
  }

  _goToFolder(folder, cx) {
    if (!cx) return;
    const target = ancestorsOf(folder).pop() ?? "";
    this._show(null, cx);
    this.highlightPath = target || null;
    this.navError = null;
    this.error = null;
    cx.notify(); // show the tree immediately; the rows arrive after the listing
    if (!this.root || !this.context) return;
    const context = this.context, token = this.loadToken;
    const dirs = target ? ancestorsOf(target) : [];
    for (const dir of dirs) this.folders.add(dir);
    const loadList = ["", ...dirs].filter((p) => !this.entries.has(p));
    const finish = (notifyCx) => {
      if (this.context !== context || this.loadToken !== token) return;
      const row = target ? this.treeRowIndex(target) : ((this.entries.get("")?.length ?? 0) > 0 ? 0 : -1);
      this.revealRow = row >= 0 ? row : null;
      this.revealNonce++;
      notifyCx.notify();
    };
    if (!loadList.length) { finish(cx); return; }
    for (const p of loadList) this.pending.add(p);
    cx.spawn(async (cx) => {
      try {
        for (const p of loadList) {
          if (this.context !== context || this.loadToken !== token) return;
          await this.loadFolder(p, context);
        }
      } catch (e) {
        if (this.context === context && this.loadToken === token) this.navError = errText(e, "Cannot open folder");
      } finally {
        // A newer navigation changed the token and shares some pending paths with
        // this task; leave its markers for that newer task to clear.
        if (this.context === context && this.loadToken === token) for (const p of loadList) this.pending.delete(p);
        finish(cx);
      }
    });
  }

  // --- Tabs / working set ----------------------------------------------------

  touchTab(path) {
    this.tabClock = (this.tabClock || 0) + 1;
    this.tabUse.set(path, this.tabClock);
  }

  rememberTab(path) {
    if (!path) return;
    if (!this.openFiles.includes(path)) {
      this.openFiles.push(path);
      const trimmed = trimOpenFiles(this.openFiles, this.tabUse, path, MAX_OPEN_TABS);
      this.openFiles = trimmed.openFiles;
      for (const removed of trimmed.removed) this.tabUse.delete(removed);
    }
    this.touchTab(path);
  }

  closeTab(path, cx) {
    if (!this.openFiles.includes(path)) return;
    if (this.file === path && this.hasUnsaved()) {
      this.guardNavigation(`close ${baseName(path)}`, (ncx) => this._closeTab(path, ncx), cx);
      return;
    }
    this._closeTab(path, cx);
  }

  _closeTab(path, cx) {
    if (!this.openFiles.includes(path)) return;
    const wasActive = this.file === path;
    const result = closeTabTarget(this.openFiles, path, this.file);
    this.openFiles = result.openFiles;
    this.tabUse.delete(path);
    this.tabsScrolledKey = null;
    if (!wasActive) { cx.notify(); return; }
    if (result.next) { this._show(result.next, cx); cx.notify(); return; }
    this._show(null, cx);
    this.highlightPath = null;
    cx.notify();
  }

  // --- Viewer lifecycle -----------------------------------------------------

  isCurrent(token, path, context) {
    return this.loadToken === token && this.file === path && this.current(context);
  }

  releaseEditor() {
    this.cancelDraftPersist();
    this.cancelAutoSave();
    if (this.code) {
      try { this.code.release(); } catch { /* already released */ }
      this.code = null;
    }
    this.editEditable = false;
    this.editDirty = false;
  }

  releaseFenceEditors() {
    for (const state of this.fenceEditors ?? []) {
      try { state.release(); } catch { /* already released */ }
    }
    this.fenceEditors = [];
    for (const block of this.doc?.blocks ?? []) {
      if (block && block.type === "fence") block.editor = null;
    }
  }

  buildFenceEditors(doc) {
    this.releaseFenceEditors();
    if (!doc || doc.kind !== "markdown" || !doc.blocks) return;
    const palette = syntaxPalette(theme(), "code");
    let built = 0, lines = 0;
    for (const block of doc.blocks) {
      if (!block || block.type !== "fence" || block.editor) continue;
      const n = (block.code || "").split("\n").length;
      // Bounded editor-state budget: many tiny fences must not freeze the panel.
      // Later fences fall back to the plain code card from renderFence.
      if (built >= MAX_FENCE_EDITORS || lines + n > MAX_FENCE_LINES) continue;
      try {
        const state = EditorState.new({
          language: block.language || "txt",
          value: block.code || " ",
          readonly: true,
          line_numbers: false,
          folding: false,
          syntax: palette,
        });
        block.editor = state;
        this.fenceEditors.push(state);
        built++; lines += n;
      } catch { /* this fence stays in the plain fallback; the rest still load */ }
    }
  }

  editingAllowed(info) {
    return editState(info).editable;
  }

  editDisabledReason() {
    if (this.editEditable && this.code) return "";
    if (!this.file) return "";
    const state = editState({
      kind: this.fileKind, logFile: this.fileKind === "code" && this.logFile,
      largeFile: Boolean(this.largeFile), emptyFile: this.emptyFile, emptyEditing: this.emptyEditing,
      fileTruncated: this.fileTruncated, encodingWarning: this.encodingWarning, mode: this.mode,
    });
    return state.editable ? "" : state.reason;
  }

  draftKey(path) {
    return `${this.context?.key ?? ""}\u0000${this.context?.cwd ?? this.root ?? ""}\u0000${path}`;
  }

  loadPersistedDrafts() {
    let raw = null;
    try { raw = localStorage.getItem(DRAFT_STORE_KEY); } catch { raw = null; }
    return new Map(Object.entries(decodeDrafts(raw)));
  }

  mergeStoredDrafts() {
    let raw = null;
    try { raw = localStorage.getItem(DRAFT_STORE_KEY); } catch { return; }
    for (const [key, draft] of Object.entries(decodeDrafts(raw))) {
      if (!this.drafts.has(key)) this.drafts.set(key, draft);
    }
  }

  persistDrafts() {
    try {
      const encoded = encodeDrafts(this.drafts);
      if (encoded) localStorage.setItem(DRAFT_STORE_KEY, encoded);
      else localStorage.removeItem(DRAFT_STORE_KEY);
      // Keep the in-memory copy in sync with the bounded persisted set.
      this.drafts = new Map(Object.entries(decodeDrafts(encoded)));
    } catch { /* quota/unavailable storage: keep the in-memory draft */ }
  }

  cancelDraftPersist() {
    try { this.draftPersistTask?.cancel?.(); } catch { /* already done */ }
    this.draftPersistTask = null;
  }

  scheduleDraftPersist(cx) {
    this.cancelDraftPersist();
    if (!cx?.timer?.after) return;
    this.draftPersistTask = cx.timer.after(600, () => {
      this.draftPersistTask = null;
      if (!this.code || !this.editEditable || !this.editDirty) return;
      this.storeDraft();
    });
  }

  readPref(key, fallback = false) {
    try {
      const value = localStorage.getItem(key);
      return value === null ? fallback : value === "1";
    } catch { return fallback; }
  }

  writePref(key, value) {
    try { localStorage.setItem(key, value ? "1" : "0"); } catch { /* storage unavailable */ }
  }

  cancelAutoSave() {
    try { this.autoSaveTimer?.cancel?.(); } catch { /* already done */ }
    this.autoSaveTimer = null;
  }

  canAutoSaveNow() {
    return canAutoSave({
      enabled: this.autoSave,
      editable: Boolean(this.code && this.editEditable),
      dirty: this.editDirty,
      saving: this.saving,
      conflict: Boolean(this.autoSaveBlocked || this.saveNotice?.conflict),
      pending: Boolean(this.pendingAction),
      truncated: this.fileTruncated,
      invalidEncoding: this.encodingWarning > 0,
    });
  }

  scheduleAutoSave(cx) {
    this.cancelAutoSave();
    if (!cx?.timer?.after || !this.autoSave) return;
    this.autoSaveTimer = cx.timer.after(AUTO_SAVE_DELAY_MS, (ncx) => {
      this.autoSaveTimer = null;
      if (!this.canAutoSaveNow()) return;
      this.saveFile(ncx, { auto: true });
    });
  }

  toggleAutoSave(cx) {
    this.autoSave = !this.autoSave;
    this.writePref(AUTOSAVE_KEY, this.autoSave);
    if (!this.autoSave) this.cancelAutoSave();
    else if (!this.saveNotice?.conflict) this.autoSaveBlocked = false;
    if (this.autoSave && this.canAutoSaveNow()) this.scheduleAutoSave(cx);
    cx.notify();
  }

  toggleSoftWrap(cx) {
    this.softWrap = !this.softWrap;
    this.writePref(SOFT_WRAP_KEY, this.softWrap);
    if (this.code) {
      try { this.code.set_soft_wrap(this.softWrap); } catch { /* editor may be read-only or gone */ }
    }
    cx.notify();
  }

  hasDraft(path) {
    const draft = this.drafts.get(this.draftKey(path));
    return Boolean(draft && isEditDirty(draft.value, draft.baseline));
  }

  storeDraft() {
    if (!this.code || !this.editEditable || !this.editDirty || !this.file) return;
    let value = this.editValue;
    try { value = this.code.value(); } catch { /* keep last known value */ }
    if (!isEditDirty(value, this.editBaseline)) return;
    const key = this.draftKey(this.file);
    this.drafts.set(key, {
      value, baseline: this.editBaseline, baselineRaw: this.editBaselineRaw, bom: this.editBom,
      savedAt: Date.now(),
    });
    this.persistDrafts();
  }

  peekDraft(path) {
    const key = this.draftKey(path);
    if (!this.drafts.has(key)) this.mergeStoredDrafts();
    return this.drafts.get(key) ?? null;
  }

  clearDraftKey(key) {
    if (!key) return;
    this.mergeStoredDrafts();
    this.drafts.delete(key);
    this.persistDrafts();
  }

  clearDraft(path = this.file) {
    if (!path) return;
    this.clearDraftKey(this.draftKey(path));
  }

  makeEditor(language, value, kind, opts = {}, cx = null) {
    this.releaseEditor();
    const editable = opts.editable === true;
    const state = EditorState.new({
      language: language || "txt", readonly: !editable, value, soft_wrap: this.softWrap,
      syntax: syntaxPalette(theme(), kind),
    });
    try { state.set_soft_wrap(this.softWrap); } catch { /* option already applied where supported */ }
    this.code = state;
    this.editEditable = editable;
    this.editBaseline = opts.baseline !== undefined ? opts.baseline : value;
    this.editBom = opts.bom ?? "";
    this.editBaselineRaw = opts.baselineRaw !== undefined ? opts.baselineRaw : composeBom(this.editBom, value);
    this.editValue = value;
    this.editDirty = opts.restoredDirty === true || isEditDirty(value, this.editBaseline);
    this.saving = false;
    if (opts.keepNotice !== true) this.saveNotice = null;
    if (editable) {
      state.on("change", (_e, notifyCx) => {
        if (this.code !== state) return;
        let next;
        try { next = state.value(); } catch { return; }
        this.editValue = next;
        const dirty = isEditDirty(next, this.editBaseline);
        if (dirty !== this.editDirty) {
          this.editDirty = dirty;
          if (!dirty) { this.autoSaveBlocked = false; this.cancelAutoSave(); }
          notifyCx.notify();
        }
        if (dirty) {
          this.scheduleDraftPersist(notifyCx);
          this.scheduleAutoSave(notifyCx);
        } else {
          this.cancelDraftPersist();
          this.cancelAutoSave();
          if (this.file) this.clearDraft();
        }
      });
    }
  }

  hasUnsaved() {
    return Boolean(this.code && this.editEditable && this.editDirty);
  }

  sha256Hex(text) {
    return createHash("sha256").update(text).digest("hex");
  }

  async findHc() {
    if (this.hcPath) return this.hcPath;
    let found = null;
    try {
      const r = await exec("sh", ["-c", "command -v hc || which hc"], { timeout: 5000 });
      if (r.code === 0) found = r.stdout.trim().split("\n").find((line) => line.startsWith("/")) ?? null;
    } catch { /* fall through to known locations */ }
    if (!found) {
      let userHome = "";
      try { userHome = home() || ""; } catch { userHome = ""; }
      const candidates = [userHome ? `${userHome}/.local/bin/hc` : null, "/opt/homebrew/bin/hc", "/usr/local/bin/hc"].filter(Boolean);
      for (const candidate of candidates) {
        try { if (await fs.readFile(candidate).then(() => true, () => false)) { found = candidate; break; } } catch { /* try next */ }
      }
    }
    if (found) this.hcPath = found;
    return found;
  }

  // Remote CAS: write new text to a remote temp file via hc stdin, then verify
  // the existing file still has the baseline sha256 before os.replace/mv.
  async writeRemoteCas(absPath, text, before, onMachine = this.on) {
    const hc = await this.findHc();
    if (!hc) throw new Error("hc not found on PATH (also checked ~/.local/bin/hc); cannot write on " + onMachine);
    const dir = stageDir();
    await fs.mkdir(dir, { recursive: true }).catch(() => {});
    const temp = `${dir}/write-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    const remoteTmp = `${absPath}.files-studio-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    await fs.writeFile(temp, text);
    let swapped = false;
    try {
      const w = await exec("sh", [
        "-c", '"$1" file write --on "$2" "$3" < "$4"', "files-studio", hc, onMachine, remoteTmp, temp,
      ], { timeout: 30000 });
      if (w.code !== 0) throw new Error((w.stderr || w.stdout || `hc exited with code ${w.code}`).trim());
      const expected = this.sha256Hex(before);
      const PY = [
        "import hashlib,os,stat,sys",
        "expected,path,tmp=sys.argv[1:4]",
        "h=hashlib.sha256(open(path,'rb').read()).hexdigest()",
        "if h!=expected:",
        "    os.unlink(tmp) if os.path.exists(tmp) else None",
        "    sys.stderr.write('the file changed on disk since it was read')",
        "    sys.exit(1)",
        "try: os.chmod(tmp, stat.S_IMODE(os.stat(path).st_mode))",
        "except OSError: pass",
        "os.replace(tmp,path)",
      ].join("\n");
      let cas;
      try {
        cas = await exec("python3", ["-c", PY, expected, absPath, remoteTmp], { on: onMachine, timeout: 30000 });
      } catch {
        const SH = 'set -e; f=$1; e=$2; t=$3; if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum "$f" | cut -d" " -f1); elif command -v shasum >/dev/null 2>&1; then h=$(shasum -a 256 "$f" | cut -d" " -f1); else echo "no sha256 tool on this machine" >&2; exit 4; fi; if [ "$h" != "$e" ]; then rm -f "$t"; echo "the file changed on disk since it was read" >&2; exit 1; fi; chmod --reference="$f" "$t" 2>/dev/null || true; mv -f "$t" "$f"';
        cas = await exec("sh", ["-c", SH, "cas", absPath, expected, remoteTmp], { on: onMachine, timeout: 30000 });
      }
      if (cas.code !== 0) {
        const message = (cas.stderr || cas.stdout || `compare-and-swap failed with code ${cas.code}`).trim();
        if (isConflictMessage(message)) throw new Error("File changed on disk — reload to see latest");
        throw new Error(message);
      }
      swapped = true;
    } finally {
      if (!swapped) await exec("rm", ["-f", remoteTmp], { on: onMachine }).catch(() => {});
      await fs.unlink(temp).catch(() => {});
    }
  }

  async saveFile(cx, { continueAfter = false, auto = false } = {}) {
    if (!this.code || !this.editEditable || this.saving) return;
    if (auto && !this.canAutoSaveNow()) return;
    this.cancelAutoSave();
    if (!this.editDirty) {
      const pending = this.pendingAction;
      if (pending) { this.pendingAction = null; cx.notify(); pending.run(cx); }
      return;
    }
    const path = this.file, root = this.root, on = this.on, context = this.context;
    let value;
    try { value = this.code.value(); } catch { return; }
    const diskText = composeBom(this.editBom, value);
    const expectedRaw = this.editBaselineRaw;
    const saveDraftKey = this.draftKey(path);
    this.saving = true;
    this.saveNotice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const abs = under(root, path);
        if (on) {
          await this.writeRemoteCas(abs, diskText, expectedRaw, on);
          const after = await readTextFile(abs, { on }).catch(() => null);
          if (after !== null && after !== diskText) throw new Error("File changed on disk — reload to see latest");
        } else {
          let current = null, readFailed = false;
          try { current = await readTextFile(abs); } catch { readFailed = true; }
          if (readFailed || typeof current !== "string") throw new Error("Cannot read file to verify it before saving");
          if (current !== expectedRaw) throw new Error("File changed on disk — reload to see latest");
          await writeTextFile(abs, diskText, expectedRaw);
        }
        if (this.context !== context || this.file !== path) return;
        this.saving = false;
        let latest = value;
        try { if (this.code) latest = this.code.value(); } catch { latest = value; }
        this.editValue = latest;
        this.editBaseline = value;
        this.editBaselineRaw = diskText;
        this.editDirty = isEditDirty(latest, value);
        this.autoSaveBlocked = false;
        if (this.editDirty) {
          this.drafts.set(saveDraftKey, {
            value: latest, baseline: value, baselineRaw: diskText, bom: this.editBom, savedAt: Date.now(),
          });
          this.persistDrafts();
        } else {
          this.clearDraftKey(saveDraftKey);
        }
        const pending = this.pendingAction;
        if (pending && !this.editDirty) {
          this.pendingAction = null;
          cx.notify();
          pending.run(cx);
          return;
        }
        if (pending) { cx.notify(); return; }
        if (!this.editDirty) {
          // Keep the live editor for both manual and auto-save. Re-reading via
          // _show here rebuilds EditorState and loses caret/scroll/undo — save
          // must only persist bytes and update the baseline/status. Preview
          // data is marked stale and reloads when the user switches to it.
          this.loadedRaw = diskText;
          this.loadedClean = latest;
          this.loadedBom = this.editBom;
          this.fileKnownBytes = Buffer.byteLength(diskText, "utf8");
          this.fileKnownLines = lineCount(latest);
          this.fileTotalChars = Math.max(latest.length, this.fileKnownBytes);
          this.fileTotalLines = this.fileKnownLines;
          this.docStale = this.fileKind !== "code";
          this.saveNotice = { text: auto ? "Auto-saved" : "Saved", ok: true };
          const notice = this.saveNotice;
          cx.timer.after(auto ? 1800 : 2500, (ncx) => {
            if (this.saveNotice === notice) { this.saveNotice = null; ncx.notify(); }
          });
        } else {
          this.saveNotice = null;
          if (this.autoSave) this.scheduleAutoSave(cx);
        }
        cx.notify();
      } catch (e) {
        if (this.context !== context || this.file !== path) return;
        this.saving = false;
        const message = errText(e, "Save failed");
        const conflict = isConflictMessage(message);
        if (conflict || auto) this.autoSaveBlocked = true;
        this.cancelAutoSave();
        if (this.editDirty) this.storeDraft();
        this.saveNotice = {
          text: conflict
            ? "File changed on disk — reload to see latest"
            : `${auto ? "Auto-save" : "Save"} failed: ${message}`,
          conflict, error: true,
        };
        cx.notify();
      }
    });
  }

  discardEdits(cx) {
    const pending = this.pendingAction;
    this.pendingAction = null;
    this.saveNotice = null;
    this.autoSaveBlocked = false;
    this.cancelAutoSave();
    this.cancelDraftPersist();
    if (this.file) this.clearDraft();
    this.editValue = this.editBaseline;
    this.editDirty = false;
    if (this.code) { try { this.code.set_value(this.editBaseline); } catch { /* editor may be gone */ } }
    this.editDirty = false;
    cx.notify();
    if (pending) pending.run(cx);
  }

  confirmReloadAfterConflict(cx) {
    if (!this.file) return;
    const notice = this.saveNotice;
    if (!notice || !notice.conflict) return;
    if (!notice.confirmReload) {
      this.saveNotice = {
        ...notice,
        originalText: notice.originalText ?? notice.text,
        text: "Reload discards your unsaved draft — confirm to discard it and load the disk version",
        confirmReload: true, conflict: true, error: true,
      };
      cx.notify();
      return;
    }
    this.reloadAfterConflict(cx);
  }

  cancelConflictReload(cx) {
    const notice = this.saveNotice;
    if (!notice || !notice.conflict || !notice.confirmReload) return;
    this.saveNotice = {
      ...notice,
      text: notice.originalText ?? "File changed on disk — reload to see latest",
      confirmReload: false,
    };
    cx.notify();
  }

  reloadAfterConflict(cx) {
    if (!this.file) return;
    const notice = this.saveNotice;
    // Never discard a dirty draft on a single click: require confirmation.
    if (this.editDirty && notice?.conflict && !notice.confirmReload) {
      this.confirmReloadAfterConflict(cx);
      return;
    }
    this.cancelDraftPersist();
    this.cancelAutoSave();
    this.clearDraft();
    this.pendingAction = null;
    this.saveNotice = null;
    this.autoSaveBlocked = false;
    this.editDirty = false;
    this._reload(cx);
  }

  guardNavigation(label, run, cx, kind = null) {
    if (!this.hasUnsaved()) { run(cx); return false; }
    if (this.code) { try { this.editValue = this.code.value(); } catch { /* keep old */ } }
    this.pendingAction = { label, run, kind };
    this.saveNotice = null;
    cx.notify();
    return true;
  }

  cancelPendingAction(cx) {
    const pending = this.pendingAction;
    this.pendingAction = null;
    if (pending?.kind === "jump") {
      this.dirNotice = null;
      this.syncDirInput(this.root);
    }
    cx.notify();
  }

  async loadMathManifest() {
    if (this.mathManifest) return this.mathManifest;
    let raw = null;
    try { raw = await fs.readFile(`${stageDir()}/${MATH_MANIFEST_NAME}`, "utf8"); } catch { raw = null; }
    this.mathManifest = parseMathManifest(raw);
    return this.mathManifest;
  }

  async saveMathManifest() {
    if (!this.mathManifestDirty) return;
    try {
      const dir = stageDir();
      await fs.mkdir(dir, { recursive: true }).catch(() => {});
      this.mathManifest = trimMathManifest(this.mathManifest);
      await fs.writeFile(`${dir}/${MATH_MANIFEST_NAME}`, JSON.stringify({ version: 1, entries: this.mathManifest }));
      this.mathManifestDirty = false;
    } catch { /* manifest is only a cache hint */ }
  }

  async ensureMathDiskIndex(force = false) {
    if (this.mathDiskIndex && !force) return this.mathDiskIndex;
    if (this.stageCleanup) {
      try { await this.stageCleanup; } catch { /* best effort */ }
      this.stageCleanup = null;
    }
    const names = await fs.readdir(stageDir()).catch(() => []);
    this.mathDiskIndex = indexMathDiskFiles(names);
    return this.mathDiskIndex;
  }

  async cleanStaged() {
    if (checking()) return;
    try {
      const dir = stageDir();
      const names = await fs.readdir(dir).catch(() => []);
      const manifest = await this.loadMathManifest();
      // Formula PNGs have their own (larger) retention ordered by last-used
      // manifest time, so ordinary image staging cannot evict a reused cache.
      const remove = planStagedCleanup(names, {
        keepStaged: STAGE_KEEP, keepMath: MATH_DISK_KEEP, lastUsed: manifest,
      });
      for (const name of remove) await fs.unlink(`${dir}/${name}`).catch(() => {});
    } catch { /* cache cleanup is best-effort */ }
  }

  cleanupDocTemp() {
    const temp = this.doc?.remoteSource;
    if (!temp) return;
    // A cached PDF still needs its local source for later page batches.
    for (const entry of this.pdfCache?.values?.() ?? []) {
      if (entry.doc?.remoteSource === temp) return;
    }
    fs.unlink(temp).catch(() => {});
  }

  async fetchRemoteFile(absPath, on, ext, maxBytes, prefix, label) {
    const sizeResult = await exec("sh", ["-c", 'wc -c < "$1"', "files", absPath], { on, timeout: 15000 });
    if (sizeResult.code !== 0) throw new Error(errText(sizeResult.stderr, `Cannot check remote ${label.toLowerCase()} size`));
    const size = Number(String(sizeResult.stdout ?? "").trim());
    if (!Number.isFinite(size) || size < 0) throw new Error(`Cannot check remote ${label.toLowerCase()} size`);
    if (size === 0) throw new Error(`${label} is empty`);
    if (size > maxBytes) {
      throw new Error(`${label} is too large for remote preview (${formatCount(size)} bytes; limit ${Math.round(maxBytes / (1024 * 1024))} MiB)`);
    }
    const fetched = await exec("sh", ["-c", 'base64 < "$1"', "files", absPath], { on, timeout: 30000 });
    if (fetched.code !== 0) throw new Error(errText(fetched.stderr, `Cannot read remote ${label.toLowerCase()}`));
    const bytes = Buffer.from(String(fetched.stdout ?? "").replace(/\s+/g, ""), "base64");
    if (bytes.length !== size) throw new Error(`Remote ${label.toLowerCase()} transfer was incomplete`);
    const dir = stageDir();
    await fs.mkdir(dir, { recursive: true }).catch(() => {});
    const safeExt = /^[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : "img";
    const name = `${prefix}-${hashString(`${on}:${absPath}`)}-${Date.now()}.${safeExt}`;
    const local = `${dir}/${name}`;
    try { await fs.writeFile(local, bytes); }
    catch (e) { await fs.unlink(local).catch(() => {}); throw e; }
    return { local, rel: `${STAGE_REL}/${name}`, size };
  }

  async imageSize(path, ext) {
    if (ext === "svg") {
      const text = await readTextFile(path).catch(() => null);
      return text ? parseSvgSize(text) : null;
    }
    const r = await exec("sips", ["-g", "pixelWidth", "-g", "pixelHeight", path]).catch(() => null);
    return r?.code === 0 ? parseSipsSize(r.stdout) : null;
  }

  async fetchRemoteImagePreview(absPath, on, maxDim) {
    const r = await exec("python3", [
      "-c", REMOTE_IMAGE_PREVIEW_PY, absPath, String(MAX_REMOTE_IMAGE_BYTES), String(maxDim),
    ], { on, timeout: 30000 });
    if (r.code !== 0) throw new Error(errText(r.stderr, "Remote image thumbnail failed"));
    const b64 = String(r.stdout ?? "").replace(/\s+/g, "");
    if (!b64) throw new Error("Remote image thumbnail is empty");
    const bytes = Buffer.from(b64, "base64");
    if (!bytes.length) throw new Error("Remote image thumbnail is empty");
    const dir = stageDir();
    await fs.mkdir(dir, { recursive: true }).catch(() => {});
    const name = `img-${hashString(`${on}:${absPath}`)}-${Date.now()}.webp`;
    const local = `${dir}/${name}`;
    await fs.writeFile(local, bytes);
    return { local, rel: `${STAGE_REL}/${name}`, size: bytes.length };
  }

  async sourceSignature(absPath, on = null) {
    try {
      if (!on) {
        const st = await fs.stat(absPath);
        return `${Math.floor(st.mtimeMs)}:${st.size}`;
      }
      const r = await exec("sh", ["-c", 'stat -c "%Y %s" "$1" 2>/dev/null || stat -f "%m %z" "$1" 2>/dev/null', "files", absPath], { on, timeout: 5000 });
      if (r.code === 0) return String(r.stdout ?? "").trim();
    } catch { /* cache unavailable */ }
    return "";
  }

  async stageImage(absPath, relHint, on = null) {
    const dir = stageDir();
    await fs.mkdir(dir, { recursive: true }).catch(() => {});
    const ext = extOf(absPath) || extOf(relHint) || "img";
    const safeExt = /^[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : "img";
    const cacheKey = `${on ?? ""}\u0000${absPath}`;
    const signature = await this.sourceSignature(absPath, on);
    if (signature) {
      const hit = this.imageStageCache.get(cacheKey);
      if (hit && hit.signature === signature) {
        try { await fs.stat(`${appHome()}/${hit.rel}`); return { rel: hit.rel, width: hit.width, height: hit.height }; }
        catch { this.imageStageCache.delete(cacheKey); }
      }
    }
    let local, rel;
    if (on) {
      let fetched = null;
      const canThumb = !["svg", "gif", "webp"].includes(safeExt);
      if (canThumb) {
        // 900px is the sweet spot for this panel: much larger thumbnails still make
        // Herdr's image paint noticeably late even though transfer is faster.
        const maxDim = 900;
        try { fetched = await this.fetchRemoteImagePreview(absPath, on, maxDim); }
        catch { fetched = null; }
      }
      if (!fetched) fetched = await this.fetchRemoteFile(absPath, on, safeExt, MAX_REMOTE_IMAGE_BYTES, "img", "Image");
      local = fetched.local;
      rel = fetched.rel;
    } else {
      const name = `img-${hashString(absPath)}-${Date.now()}.${safeExt}`;
      local = `${dir}/${name}`;
      rel = `${STAGE_REL}/${name}`;
      const r = await exec("cp", [absPath, local]);
      if (r.code !== 0) throw new Error(errText(r.stderr, "Cannot copy image"));
    }
    let info = null;
    try { info = await this.imageSize(local, safeExt); } catch { info = null; }
    const result = { rel, width: info?.width ?? null, height: info?.height ?? null };
    if (signature) {
      this.imageStageCache.set(cacheKey, { signature, ...result });
      if (this.imageStageCache.size > 120) this.imageStageCache.delete(this.imageStageCache.keys().next().value);
    }
    return result;
  }

  async textFileStats(absPath, on) {
    try {
      const r = await exec("sh", ["-c", 'wc -l -c < "$1"', "files", absPath], { on, timeout: 5000 });
      if (r.code !== 0) return null;
      const m = /^\s*(\d+)\s+(\d+)/.exec(r.stdout);
      if (!m) return null;
      return { lines: Number(m[1]), bytes: Number(m[2]) };
    } catch { return null; }
  }

  async readTextChunk(absPath, on) {
    const r = await exec("sh", ["-c", `head -c ${READ_CHUNK_BYTES} "$1"`, "files", absPath], { on, timeout: 15000 }).catch(() => null);
    return r?.code === 0 && typeof r.stdout === "string" ? r.stdout : null;
  }

  // Returns {text, chunked, truncated} or null. Chunked head is used whenever
  // stats exceed READ_CHUNK_BYTES and as a fallback when stats are unavailable
  // or readTextFile fails near its ~1 MB limit.
  async readApprovedText(absPath, on, useChunk) {
    if (useChunk) {
      const chunk = await this.readTextChunk(absPath, on);
      if (chunk !== null) return { text: chunk, chunked: true, truncated: true };
    }
    let text = null;
    try { text = await readTextFile(absPath, { on }); } catch { text = null; }
    if (typeof text === "string") return { text, chunked: false, truncated: false };
    const chunk = await this.readTextChunk(absPath, on);
    if (chunk !== null) {
      return { text: chunk, chunked: true, truncated: Buffer.byteLength(chunk, "utf8") >= READ_CHUNK_BYTES };
    }
    return null;
  }

  approveLarge(cx) {
    if (!this.file || !cx) return;
    this.approvedLargePath = this.file;
    this.largeFile = null;
    this._show(this.file, cx, { keepMode: true, approvedLarge: true });
    cx.notify();
  }

  show(path, cx, opts = {}) {
    if (!cx) { this._show(path, null, opts); return; }
    if (this.hasUnsaved() && !opts.skipGuard) {
      this.guardNavigation(!path ? "leave file" : this.file === path ? "reload this file" : `open ${baseName(path)}`,
        (ncx) => this._show(path, ncx, opts), cx);
      return;
    }
    this._show(path, cx, opts);
  }

  async _show(path, cx, opts = {}) {
    const token = (this.loadToken = (this.loadToken || 0) + 1);
    this.autoReloadToken = (this.autoReloadToken || 0) + 1;
    this.autoReloading = false;
    this.fileSignature = "";
    if (this.context) {
      this.context.fileDirtyAt = 0;
      this.context.fileCheckAt = Date.now() + 10000;
    }
    const prevMode = this.mode;
    this.autoSaveBlocked = false;
    this.docStale = false;
    this.markdownAsyncMeta = null;
    this.quickRecent = this.loadQuickRecent();
    this.releaseEditor();
    this.releaseFenceEditors();
    this.cleanupDocTemp();
    if (opts.keepPending !== true) {
      if (this.isPendingDirJump()) { this.dirNotice = null; this.syncDirInput(this.root); }
      this.pendingAction = null;
    }
    if (opts.keepNotice !== true) this.saveNotice = null;
    this.file = path; this.fileError = null; this.doc = null; this.fileKind = null;
    this.downloadNotice = null; this.downloadDialog = null;
    this.loadingFile = false; this.mode = null;
    this.highlightPath = null; this.revealRow = null; this.navError = null;
    this.outlineActive = null; this.outlineJump = null; this.outlineQuery = "";
    try { this.outlineInput?.set_value(""); } catch { /* gone */ }
    this.copiedFence = null; this.copiedFenceGen = (this.copiedFenceGen || 0) + 1;
    this.fileTruncated = false; this.fileTotalChars = 0; this.fileTotalLines = 0;
    this.fileKnownBytes = 0; this.fileKnownLines = 0;
    this.loadedRaw = null; this.loadedClean = null; this.loadedBom = ""; this.emptyEditing = false;
    this.saving = false;
    this.largeFile = null;
    if (!path || !cx) { this.approvedLargePath = null; return; }
    if (this.approvedLargePath && this.approvedLargePath !== path) this.approvedLargePath = null;
    const approvedLarge = opts.approvedLarge === true || this.approvedLargePath === path;
    if (opts.approvedLarge === true) this.approvedLargePath = path;
    this.encodingWarning = 0; this.emptyFile = false; this.logFile = false;
    this.logSelected = null; this.logScrolledDoc = null;
    this.clearSelectionState(); this.selectionKey = null;
    this.rememberTab(path);
    const context = this.context, root = this.root, on = this.on;
    this.noteQuickRecent(path, root, on);
    const kind = fileKind(path), ext = extOf(path), modes = VIEW_MODES[kind] || ["source"];
    this.fileKind = kind;
    this.logFile = isLogPath(path);
    this.mode = opts.keepMode && modes.includes(prevMode) ? prevMode : defaultViewMode(kind);
    if (typeof opts.mode === "string" && modes.includes(opts.mode)) this.mode = opts.mode;
    const target = opts.line != null && Number.isFinite(Number(opts.line))
      ? { line: Number(opts.line), column: Number(opts.column) || 1, length: Number(opts.length) || 0 }
      : null;
    if (target && modes.includes("source")) this.mode = "source";
    this.loadingFile = true;
    this.loadSiblings(path, root, on, context, token, cx);
    if (kind === "image") { this.loadImage(path, root, on, context, token, ext, cx); return; }
    if (kind === "pdf") { this.loadPdf(path, root, on, context, token, cx); return; }
    cx.spawn(async (cx) => {
      try {
        const abs = under(root, path);
        // Read first: small files need no `wc` process/SSH roundtrip. Only files
        // over readTextFile's ~1 MB cap fall through to wc + gate/chunk read.
        let first = null, stats = null, read = null;
        try { first = await readTextFile(abs, { on }); } catch { first = null; }
        if (!this.isCurrent(token, path, context)) return;
        if (typeof first === "string") {
          const bytes = Buffer.byteLength(first, "utf8");
          if (!approvedLarge && shouldGateLargeFile(bytes)) {
            this.fileKnownBytes = bytes;
            this.fileKnownLines = lineCount(first);
            this.largeFile = { bytes, lines: this.fileKnownLines };
            return;
          }
          this.fileKnownBytes = bytes;
          this.fileKnownLines = lineCount(first);
          read = { text: first, chunked: false, truncated: false };
        } else {
          stats = await this.textFileStats(abs, on);
          if (!this.isCurrent(token, path, context)) return;
          if (stats) { this.fileKnownBytes = stats.bytes; this.fileKnownLines = stats.lines; }
          if (!approvedLarge && stats && shouldGateLargeFile(stats.bytes)) {
            this.largeFile = { bytes: stats.bytes, lines: stats.lines };
            return;
          }
          if (stats) {
            if (shouldChunkRead(stats)) {
              const chunk = await this.readTextChunk(abs, on);
              if (chunk !== null) read = { text: chunk, chunked: true, truncated: true };
            }
          } else {
            // Stats unavailable and readTextFile failed: keep the head fallback.
            const chunk = await this.readTextChunk(abs, on);
            if (chunk !== null) {
              read = { text: chunk, chunked: true, truncated: Buffer.byteLength(chunk, "utf8") >= READ_CHUNK_BYTES };
            }
          }
        }
        if (!this.isCurrent(token, path, context)) return;
        if (!read) { this.fileError = "This file is no longer available"; return; }
        const text = read.text;
        const signature = await this.sourceSignature(abs, on);
        if (!this.isCurrent(token, path, context)) return;
        this.fileSignature = signature;
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const clean = text.replace(/^\uFEFF/, "");
        this.loadedRaw = text;
        this.loadedClean = clean;
        this.loadedBom = text.startsWith(BOM) ? BOM : "";
        this.fileTotalChars = Math.max(clean.length, stats?.bytes ?? this.fileKnownBytes ?? 0);
        this.fileTotalLines = stats && (read.chunked || stats.bytes > 1_000_000) ? stats.lines : lineCount(clean);
        this.fileTruncated = clean.length > MAX_TEXT || read.chunked || read.truncated;
        this.encodingWarning = invalidUtf8Count(clean);
        const editableBase = !this.fileTruncated && this.encodingWarning === 0;
        const draft = (kind === "code" && this.logFile) ? null : this.peekDraft(path);
        const dirtyDraft = draft && isEditDirty(draft.value, draft.baseline) ? draft : null;
        if (draft && !dirtyDraft) this.clearDraft(path);
        const conflictNotice = { text: "File changed on disk since draft was saved — reload to see latest", conflict: true, error: true };
        if (clean.length === 0) {
          if (dirtyDraft && kind === "code" && !this.logFile) {
            this.emptyFile = false; this.mode = "source"; this.emptyEditing = true;
            this.makeEditor(LANG[ext] ?? (ext || "txt"), dirtyDraft.value, "code", {
              editable: true, baseline: dirtyDraft.baseline, baselineRaw: dirtyDraft.baselineRaw,
              bom: dirtyDraft.bom, restoredDirty: true, keepNotice: true,
            }, cx);
            if (dirtyDraft.baselineRaw !== text) this.saveNotice = conflictNotice;
          } else {
            this.emptyFile = true;
          }
          return;
        }
        this.emptyEditing = false;
        if (kind === "code" && this.logFile) {
          this.doc = this.prepareLog(clean, target ? target.line : null);
        } else if (kind === "code") {
          const active = editableBase ? dirtyDraft : null;
          this.makeEditor(LANG[ext] ?? (ext || "txt"), active ? active.value : clipText(clean), "code", {
            editable: editableBase, baseline: active ? active.baseline : clipText(clean),
            baselineRaw: active ? active.baselineRaw : text, bom: active ? active.bom : this.loadedBom,
            restoredDirty: Boolean(active), keepNotice: true,
          }, cx);
          if (active && active.baselineRaw !== text) this.saveNotice = conflictNotice;
        } else if (kind === "markdown") {
          const active = editableBase ? dirtyDraft : null;
          if (active && this.mode !== "source") this.mode = "source";
          const cacheId = !active && editableBase ? this.markdownCacheId(path, root, on, clean) : null;
          let prepared = cacheId ? (this.markdownCache?.get(cacheId) ?? null) : null;
          const cached = Boolean(prepared && prepared.ready);
          if (cached) {
            this.markdownCache.delete(cacheId);
            this.markdownCache.set(cacheId, prepared);
            prepared.asyncStarted = true;
          } else {
            prepared = this.prepareMarkdown(clean, path, root, on);
            if (prepared && cacheId && prepared._cacheable) prepared._cacheId = cacheId;
          }
          if (!prepared || !this.isCurrent(token, path, context)) return;
          this.doc = prepared;
          this.markdownAsyncMeta = cached ? null : {
            doc: prepared, root, on, context, token, path, cacheId: prepared._cacheId ?? null,
          };
          if (this.mode === "source") {
            this.makeEditor("markdown", active ? active.value : (editableBase ? clean : prepared.text), "markdown", {
              editable: editableBase, baseline: active ? active.baseline : clean,
              baselineRaw: active ? active.baselineRaw : text, bom: active ? active.bom : this.loadedBom,
              restoredDirty: Boolean(active), keepNotice: true,
            }, cx);
            if (active && active.baselineRaw !== text) this.saveNotice = conflictNotice;
          } else this.buildFenceEditors(prepared);
          // Markdown defaults to Source; preview-only async work (formula PNGs,
          // image staging) starts only when the user actually views Preview.
          if (!cached && this.mode !== "source") {
            this.startMarkdownAsync(prepared, this.markdownAsyncMeta, cx);
          }
        } else if (kind === "csv") {
          const active = editableBase ? dirtyDraft : null;
          if (active && this.mode !== "source") this.mode = "source";
          this.doc = this.prepareCsv(clean, ext);
          if (!this.isCurrent(token, path, context)) return;
          if (this.mode === "source") {
            this.makeEditor("txt", active ? active.value : (editableBase ? clean : this.doc.text), "csv", {
              editable: editableBase, baseline: active ? active.baseline : clean,
              baselineRaw: active ? active.baselineRaw : text, bom: active ? active.bom : this.loadedBom,
              restoredDirty: Boolean(active), keepNotice: true,
            }, cx);
            if (active && active.baselineRaw !== text) this.saveNotice = conflictNotice;
          }
        } else if (kind === "json") {
          const active = editableBase ? dirtyDraft : null;
          if (active && this.mode !== "source") this.mode = "source";
          const prepared = this.prepareJson(clean, opts.keepMode);
          if (!this.isCurrent(token, path, context)) return;
          this.doc = prepared;
          if (this.mode === "source") {
            this.makeEditor("json", active ? active.value : (editableBase ? clean : prepared.text), "json", {
              editable: editableBase, baseline: active ? active.baseline : clean,
              baselineRaw: active ? active.baselineRaw : text, bom: active ? active.bom : this.loadedBom,
              restoredDirty: Boolean(active), keepNotice: true,
            }, cx);
            if (active && active.baselineRaw !== text) this.saveNotice = conflictNotice;
          }
        }
        if (target && this.code) this.selectTarget(target);
      } catch {
        if (this.isCurrent(token, path, context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)";
      } finally {
        if (this.isCurrent(token, path, context)) { this.loadingFile = false; cx.notify(); }
      }
    });
  }

  loadImage(path, root, on, context, token, ext, cx) {
    cx.spawn(async (cx) => {
      await cx.sleep(0); // never notify/commit state synchronously during the render that asked for this
      try {
        const abs = under(root, path);
        const signature = await this.sourceSignature(abs, on);
        if (!this.isCurrent(token, path, context)) return;
        this.fileSignature = signature;
        const staged = await this.stageImage(abs, path, on);
        if (!this.isCurrent(token, path, context)) return;
        this.doc = { kind: "image", ext, rel: staged.rel, width: staged.width, height: staged.height, error: null };
      } catch (e) {
        if (this.isCurrent(token, path, context)) this.doc = { kind: "image", ext, error: errText(e, "Cannot preview this image") };
      } finally {
        if (this.isCurrent(token, path, context)) { this.loadingFile = false; cx.notify(); }
      }
      // The image element decodes asynchronously after this frame. Without a
      // follow-up notify the JPEG/WebP/PNG stays blank (showing the old doc)
      // until some unrelated event re-renders the view.
      if (this.isCurrent(token, path, context)) {
        for (const delay of [80, 250, 600]) {
          cx.timer.after(delay, () => {
            if (this.isCurrent(token, path, context) && this.doc?.kind === "image") cx.notify();
          });
        }
      }
    });
  }

  loadPdf(path, root, on, context, token, cx) {
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      let sourceTemp = null;
      try {
        if (window()?.platform && window().platform !== "macos") {
          if (this.isCurrent(token, path, context)) this.doc = { kind: "pdf", error: "PDF preview needs macOS PDFKit.", pages: [], total: 0 };
          return;
        }
        const sourceAbs = under(root, path);
        const signature = await this.sourceSignature(sourceAbs, on);
        if (this.isCurrent(token, path, context)) this.fileSignature = signature;
        const cacheKey = JSON.stringify([on ?? null, root, path]);
        if (signature) {
          const hit = this.pdfCache.get(cacheKey);
          if (hit && hit.signature === signature && hit.doc && !hit.doc.error) {
            try {
              await fs.stat(`${appHome()}/${hit.doc.pages[0]?.rel ?? ""}`);
              if (this.isCurrent(token, path, context)) {
                this.doc = hit.doc;
                this.doc.loadingMore = false;
                this.doc.nextError = null;
                cx.notify();
                return;
              }
            } catch { this.pdfCache.delete(cacheKey); }
          }
        }
        const dir = stageDir();
        let abs;
        if (on) {
          const fetched = await this.fetchRemoteFile(sourceAbs, on, "pdf", MAX_REMOTE_PDF_BYTES, "pdfsrc", "PDF");
          sourceTemp = fetched.local;
          abs = fetched.local;
        } else {
          abs = sourceAbs;
        }
        await fs.mkdir(dir, { recursive: true }).catch(() => {});
        const keyId = `${hashString(on ? `${on}:${path}` : abs)}-${Date.now()}`;
        const r = await exec("osascript", pdfOsascriptArgs(PDF_JXA, abs, dir, keyId, 0, PDF_FIRST, PDF_WIDTH), { timeout: 30000 });
        if (!this.isCurrent(token, path, context)) return;
        const out = parsePdfOutput(r);
        if (!out.ok) throw new Error(out.error || "PDF rendering failed");
        const total = Number(out.total) || 0;
        const pages = pdfPages(out);
        const nextIndex = pages.reduce((n, p) => Math.max(n, p.page), 0);
        this.doc = { kind: "pdf", total, key: keyId, abs, dir, pages, nextIndex, error: null, nextError: null, loadingMore: false, remoteSource: sourceTemp };
        sourceTemp = null;
        if (signature) {
          this.pdfCache.set(cacheKey, { signature, doc: this.doc });
          if (this.pdfCache.size > 8) this.pdfCache.delete(this.pdfCache.keys().next().value);
        }
      } catch (e) {
        if (this.isCurrent(token, path, context)) this.doc = { kind: "pdf", error: errText(e, "PDF rendering failed"), pages: [], total: 0 };
      } finally {
        if (sourceTemp) await fs.unlink(sourceTemp).catch(() => {});
        if (this.isCurrent(token, path, context)) { this.loadingFile = false; cx.notify(); }
      }
      if (this.isCurrent(token, path, context) && this.doc?.kind === "pdf" && !this.doc.error) {
        for (const delay of [80, 250, 600]) {
          cx.timer.after(delay, () => {
            if (this.isCurrent(token, path, context) && this.doc?.kind === "pdf") cx.notify();
          });
        }
      }
    });
  }

  loadMorePdf(cx) {
    const doc = this.doc, token = this.loadToken, path = this.file, context = this.context;
    if (!doc || doc.kind !== "pdf" || doc.loadingMore || doc.error || (doc.nextIndex ?? doc.pages.length) >= doc.total) return;
    doc.loadingMore = true; doc.nextError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const from = doc.nextIndex ?? doc.pages.reduce((n, p) => Math.max(n, p.page), 0);
        const to = Math.min(doc.total, from + PDF_BATCH);
        const r = await exec("osascript", pdfOsascriptArgs(PDF_JXA, doc.abs, doc.dir, doc.key, from, to, PDF_WIDTH), { timeout: 30000 });
        if (!this.isCurrent(token, path, context) || this.doc !== doc) return;
        const out = parsePdfOutput(r);
        if (!out.ok) throw new Error(out.error || "PDF rendering failed");
        for (const page of pdfPages(out)) if (!doc.pages.some((p) => p.page === page.page)) doc.pages.push(page);
        doc.total = Number(out.total) || doc.total;
        doc.nextIndex = doc.pages.reduce((n, p) => Math.max(n, p.page), 0);
      } catch (e) {
        if (this.doc === doc) doc.nextError = errText(e, "PDF rendering failed");
      } finally {
        doc.loadingMore = false;
        if (this.isCurrent(token, path, context)) cx.notify();
      }
      if (this.isCurrent(token, path, context) && this.doc === doc) {
        for (const delay of [80, 250, 600]) {
          cx.timer.after(delay, () => {
            if (this.isCurrent(token, path, context) && this.doc === doc) cx.notify();
          });
        }
      }
    });
  }

  prepareLog(text, targetLine) {
    const clipped = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
    const lines = clipped.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    let maxColumns = 0;
    for (const line of lines) if (line.length > maxColumns) maxColumns = line.length;
    return { kind: "log", text: clipped, lines, maxColumns, targetLine: targetLine ?? null };
  }

  async renderDisplayMath(blocks) {
    const tone = settings()?.appearance === "light" ? "light" : "dark";
    const fg = String(theme()?.foreground ?? "");
    const color = /^#[0-9a-fA-F]{6}/.test(fg) ? fg.slice(0, 7) : (tone === "light" ? "#111111" : "#ffffff");
    const dpi = MATH_DPI;
    const shortErr = (value) => {
      const line = String(value ?? "").split("\n").map((part) => part.trim()).find(Boolean) || "";
      return line.slice(0, 160) || "formula unavailable";
    };
    const unique = new Map();
    const dir = stageDir();
    const manifest = await this.loadMathManifest();
    let manifestDirty = false;
    // Update last-used at most once a minute per formula; cleanup reads this so
    // recently reused old-timestamp PNGs stay out of eviction.
    const rememberDiskKey = (key) => {
      const now = Date.now();
      if (!(manifest[key] >= now - 60000)) { manifest[key] = now; manifestDirty = true; }
    };
    // Disk cache lookup: reuse an existing valid PNG for this formula key
    // across restarts/reloads without starting Python. Corrupt/stale files are
    // skipped (and removed) so a missing runtime can never produce a broken image.
    const diskEntry = async (key) => {
      const index = await this.ensureMathDiskIndex();
      const info = await findDiskMathEntry(
        index, key,
        (name) => fs.readFile(`${dir}/${name}`),
        async (name) => {
          await fs.unlink(`${dir}/${name}`).catch(() => {});
          this.mathDiskIndex = null;
        },
      );
      if (!info) return null;
      const entry = { name: info.name, rel: `${STAGE_REL}/${info.name}`, width: info.width, height: info.height };
      if (this.mathCache) {
        if (this.mathCache.size >= 200) this.mathCache.delete(this.mathCache.keys().next().value);
        this.mathCache.set(key, entry);
      }
      rememberDiskKey(key);
      return entry;
    };
    for (const block of blocks) {
      if ((block.tex ?? "").length > MAX_MATH_TEX_CHARS) { block.error = `formula too long (${formatCount(block.tex.length)} chars)`; continue; }
      const clean = sanitizeTex(block.tex);
      if (!clean) { block.error = "empty formula"; continue; }
      const key = mathCacheKey(clean, color, dpi);
      const cached = this.mathCache?.get(key);
      if (cached && await fs.readFile(`${dir}/${cached.name}`).then(() => true, () => false)) {
        block.rel = cached.rel; block.width = cached.width; block.height = cached.height;
        rememberDiskKey(key);
        continue;
      }
      if (cached) this.mathCache.delete(key);
      const disk = await diskEntry(key);
      if (disk) {
        block.rel = disk.rel; block.width = disk.width; block.height = disk.height;
        continue;
      }
      block._clean = clean;
      if (!unique.has(key)) unique.set(key, { key, clean, blocks: [] });
      unique.get(key).blocks.push(block);
    }
    if (!unique.size) {
      if (manifestDirty) await this.saveMathManifest();
      return;
    }
    const list = [...unique.values()];
    await fs.mkdir(dir, { recursive: true }).catch(() => {});
    const ts = Date.now();
    const items = list.map((entry, index) => {
      const name = mathDiskName(entry.key, tone, ts, index);
      entry.name = name;
      return { index, name, tex: entry.clean, color, dpi, fontsize: MATH_FONT_SIZE };
    });
    const specPath = `${dir}/mathspec-${ts}-${Math.random().toString(36).slice(2, 8)}.json`;
    try {
      await fs.writeFile(specPath, JSON.stringify({ items }));
      const candidates = this.mathPython ? [this.mathPython] : (() => {
        let userHome = "";
        try { userHome = home() || ""; } catch { userHome = ""; }
        return [userHome ? `${userHome}/miniconda3/bin/python3` : null, "python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"]
          .filter(Boolean).filter((value, index, all) => all.indexOf(value) === index);
      })();
      let parsed = null, lastError = null;
      for (const python of candidates) {
        let result;
        try { result = await exec(python, ["-c", MATH_PY, specPath, dir], { timeout: 30000 }); }
        catch (e) { lastError = shortErr(e); continue; }
        const lines = String(result.stdout ?? "").trim().split("\n");
        let out = null;
        for (let i = lines.length - 1; i >= 0; i--) {
          try { out = JSON.parse(lines[i]); break; } catch { /* keep looking */ }
        }
        if (out && out.ok) { parsed = out; this.mathPython = python; break; }
        lastError = shortErr(out?.fatal || out?.error || result.stderr || `python exited ${result.code}`);
        if (out && !out.fatal) break;
      }
      if (!parsed) {
        for (const entry of list) for (const block of entry.blocks) block.error = `math runtime unavailable (${lastError || "python/matplotlib"})`;
        return;
      }
      const results = new Map((parsed.results ?? []).map((r) => [Number(r.index), r]));
      for (let index = 0; index < list.length; index++) {
        const entry = list[index], res = results.get(index);
        if (!res || !res.ok) {
          const reason = shortErr(res?.error || "formula unavailable");
          for (const block of entry.blocks) block.error = reason;
          continue;
        }
        try {
          const bytes = await fs.readFile(`${dir}/${entry.name}`);
          const info = mathEntryFromPng(entry.name, bytes);
          if (!info) throw new Error("cannot read PNG dimensions");
          const rel = `${STAGE_REL}/${entry.name}`;
          const { width, height } = info;
          if (this.mathCache) {
            if (this.mathCache.size >= 200) this.mathCache.delete(this.mathCache.keys().next().value);
            this.mathCache.set(entry.key, { name: entry.name, rel, width, height });
          }
          rememberDiskKey(entry.key);
          this.mathDiskIndex = null;
          for (const block of entry.blocks) { block.rel = rel; block.width = width; block.height = height; block.error = null; }
        } catch (e) {
          const reason = shortErr(e);
          for (const block of entry.blocks) block.error = reason;
        }
      }
    } catch (e) {
      const reason = shortErr(e);
      for (const entry of list) for (const block of entry.blocks) block.error = reason;
    } finally {
      await fs.unlink(specPath).catch(() => {});
      if (manifestDirty) await this.saveMathManifest();
    }
  }

  markdownCacheId(path, root, on, text) {
    const font = settings() ?? {};
    const t = theme();
    const tone = font.appearance === "light" ? "light" : "dark";
    const fg = String(t?.foreground ?? "");
    const color = /^#[0-9a-fA-F]{6}/.test(fg) ? fg.slice(0, 7) : (tone === "light" ? "#111111" : "#ffffff");
    // Typography follows the UI font; include font/ui_font fields in the
    // cache signature so a font or theme change never serves old layout data.
    return [
      on ?? "", root ?? "", path ?? "", color, tone,
      readingFontName(font), readingFontCacheKey(font, t), text.length, hashString(text),
    ].join("\u0000");
  }

  cacheMarkdownDoc(id, doc) {
    if (!id || !this.markdownCache) return;
    if (this.markdownCache.has(id)) this.markdownCache.delete(id);
    this.markdownCache.set(id, doc);
    while (this.markdownCache.size > MARKDOWN_CACHE_MAX) {
      this.markdownCache.delete(this.markdownCache.keys().next().value);
    }
  }

  maybeFinishMarkdown(doc, cacheId) {
    if (!doc) return;
    if (!doc.ready) {
      if (doc.mathPending || (doc.imagesPending ?? 0) > 0) return;
      doc.ready = true;
      doc.imagesDone = true;
    }
    if (!cacheId || doc._cacheable !== true) return;
    if ((doc.mathBlocks ?? []).some((block) => !block.rel)) return;
    if (!this.markdownCache?.has(cacheId)) this.cacheMarkdownDoc(cacheId, doc);
  }

  // Start progressive Markdown work after the doc is already painted:
  // bounded-concurrency image staging and background formula rendering.
  startMarkdownAsync(doc, meta, cx) {
    if (!doc || doc.asyncStarted) return;
    doc.asyncStarted = true;
    const { root, on, context, token, path, cacheId } = meta;
    const current = () => this.isCurrent(token, path, context) && this.doc === doc;
    if (doc.imageTasks?.length) {
      const tasks = doc.imageTasks;
      doc.imageTasks = null;
      cx.spawn(async (cx) => {
        try {
          await runBounded(tasks, IMAGE_LOAD_CONCURRENCY, async (task) => {
            if (!current()) return;
            try {
              const staged = await this.stageImage(task.abs, task.relPath, on);
              if (!current()) return;
              task.entry.status = "ok";
              task.entry.rel = staged.rel;
              task.entry.width = staged.width;
              task.entry.height = staged.height;
              task.entry.error = null;
            } catch (e) {
              if (!current()) return;
              task.entry.status = "error";
              task.entry.error = errText(e, "Cannot load image");
            }
            doc.imagesPending = Math.max(0, (doc.imagesPending ?? 0) - 1);
            if (current()) cx.notify();
          });
        } finally {
          doc.imagesPending = 0;
          doc.imagesDone = true;
          this.maybeFinishMarkdown(doc, cacheId);
          if (current()) cx.notify();
        }
      });
    }
    if (doc.mathBlocks?.length) {
      cx.spawn(async (cx) => {
        try {
          await this.renderDisplayMath(doc.mathBlocks);
        } catch (e) {
          for (const block of doc.mathBlocks) {
            if (!block.rel && !block.error) block.error = errText(e, "formula unavailable");
          }
        }
        if (!current()) return;
        doc.mathPending = false;
        doc.mathDone = true;
        doc.inlineFallback = (doc.inlineBlocks ?? []).filter((block) => !block.rel).length;
        this.maybeFinishMarkdown(doc, cacheId);
        cx.notify();
      });
    }
    this.maybeFinishMarkdown(doc, cacheId);
  }

  // Called when switching an already-loaded Markdown doc from Source to
  // Preview (or back): starts pending preview work once, never duplicates it.
  startPreviewWork(doc, cx) {
    if (!doc || doc.asyncStarted) return;
    const meta = this.markdownAsyncMeta;
    if (!meta || meta.doc !== doc) return;
    this.startMarkdownAsync(doc, meta, cx);
  }

  prepareMarkdown(text, path, root, on) {
    const truncated = text.length > MAX_TEXT, display = clipText(text);
    const blocks = splitMarkdownBlocks(display), images = [], parts = [], imageTasks = [], imageEntries = new Map();
    const hasMath = mayContainMath(display);
    let limited = false, limitedImages = false, imageCount = 0;
    for (let i = 0; i < blocks.length; i++) {
      if (!markdownBudget(parts.length, imageCount).partsOk) { limited = true; break; }
      const block = blocks[i];
      if (block.type === "image") {
        if (!markdownBudget(parts.length, imageCount).imagesOk) { limited = true; limitedImages = true; continue; }
        imageCount++;
        const entry = { status: "error", alt: block.alt, src: block.src, link: block.link, error: "Image not available" };
        const resolved = resolveMarkdownImage(block.src, path);
        if (!resolved) entry.error = "Empty image path";
        else if (resolved.kind === "external") { entry.status = "remote"; entry.error = "External image not loaded"; }
        else if (resolved.kind === "data") { entry.status = "remote"; entry.error = "Embedded image not shown"; }
        else {
          const abs = under(root, resolved.path);
          const existing = imageEntries.get(abs);
          if (existing) {
            images[i] = existing;
            parts.push({ type: "image", block, entryIndex: i });
            continue;
          }
          entry.status = "loading";
          entry.error = null;
          imageEntries.set(abs, entry);
          imageTasks.push({ abs, relPath: resolved.path, entry });
        }
        images[i] = entry;
        parts.push({ type: "image", block, entryIndex: i });
        continue;
      }
      const fenced = splitFencedCodeLimited(block.text, Math.max(1, MAX_MARKDOWN_PARTS - parts.length + 2));
      if (fenced.truncated) limited = true;
      for (const piece of fenced.blocks) {
        if (!markdownBudget(parts.length, imageCount).partsOk) { limited = true; break; }
        if (piece.type === "code") {
          parts.push({ type: "fence", lang: piece.lang, language: piece.language, code: piece.code });
          continue;
        }
        const headings = splitMarkdownHeadingsLimited(piece.text, Math.max(1, MAX_MARKDOWN_PARTS - parts.length + 1));
        if (headings.truncated) limited = true;
        for (const sub of headings.blocks) {
          if (!markdownBudget(parts.length, imageCount).partsOk) { limited = true; break; }
          if (sub.type === "heading") {
            parts.push({ type: "heading", level: sub.level, text: sub.text, raw: replaceMathWithUnicode(sub.raw) });
            continue;
          }
          if (!sub.text.trim()) continue;
          if (!hasMath || !mayContainMath(sub.text)) {
            parts.push({ type: "text", text: sub.text });
            continue;
          }
          let run = "";
          const flushRun = () => {
            if (!run.trim()) { run = ""; return true; }
            if (!markdownBudget(parts.length, imageCount).partsOk) { limited = true; return false; }
            parts.push({ type: "text", text: run });
            run = "";
            return true;
          };
          for (const token of parseMarkdownMath(sub.text)) {
            if (token.type === "display") {
              if (!flushRun()) break;
              if (!markdownBudget(parts.length, imageCount).partsOk) { limited = true; break; }
              parts.push({ type: "math-display", tex: token.tex, raw: token.raw, rel: null, width: 0, height: 0, error: null });
            } else {
              run += token.type === "inline" ? token.raw : token.text;
            }
          }
          if (!limited) flushRun();
          if (limited) break;
        }
        if (limited) break;
      }
    }
    const inlineBlocks = [], mathBlocks = [];
    if (hasMath) {
      // Simple paragraphs get real inline formula images via flex-wrap runs;
      // complex blocks/headings keep the Unicode fallback path.
      for (const part of parts) {
        if (part.type !== "text" || !mayContainMath(part.text) || !isSimpleMarkdownParagraph(part.text)) continue;
        const tokens = parseMarkdownMath(part.text);
        if (!tokens.some((token) => token.type === "inline")) continue;
        const segments = [];
        let textBuf = "";
        const pushText = () => {
          if (textBuf) { segments.push({ type: "text", text: textBuf }); textBuf = ""; }
        };
        for (const token of tokens) {
          if (token.type === "inline") {
            pushText();
            const math = { type: "math-inline", tex: token.tex, raw: token.raw, rel: null, width: 0, height: 0, error: null };
            inlineBlocks.push(math);
            segments.push({ type: "math", math });
          } else if (token.type === "display") {
            textBuf += token.raw;
          } else {
            textBuf += token.text;
          }
        }
        pushText();
        part.segments = segments;
      }
      for (const part of parts) if (part.type === "math-display") mathBlocks.push(part);
      for (const block of inlineBlocks) mathBlocks.push(block);
    }
    const mathPending = mathBlocks.length > 0;
    return {
      kind: "markdown", text: display, blocks: parts, images, truncated, limited, limitedImages,
      inlineFallback: 0, inlineBlocks, mathBlocks,
      mathPending, mathDone: !mathPending,
      imagesPending: imageTasks.length, imagesDone: imageTasks.length === 0,
      imageTasks, ready: !mathPending && imageTasks.length === 0,
      asyncStarted: false, _cacheable: imageTasks.length === 0,
    };
  }

  prepareCsv(text, ext) {
    const textTruncated = text.length > MAX_TEXT;
    const clipped = textTruncated ? text.slice(0, MAX_TEXT) : text;
    const delimiter = delimiterOf(ext, clipped);
    const parsed = parseDelimited(clipped, delimiter, CSV_ROWS + 1);
    const rowsTruncated = parsed.truncated || parsed.rows.length > CSV_ROWS || textTruncated;
    const table = clampTable(parsed.rows.slice(0, CSV_ROWS), CSV_COLS);
    return {
      kind: "csv", rows: table.rows, cols: table.cols,
      widths: columnWidths(table.rows, { sample: 200, char: 7.4, min: 56, max: 320 }),
      rowsTruncated, colsTruncated: table.truncated, textTruncated, delimiter, text: clipText(text),
      visibleRows: Math.min(CSV_PAGE_ROWS, Math.max(0, table.rows.length - 1)),
    };
  }

  prepareJson(text, keepMode) {
    const truncated = text.length > MAX_TEXT, display = clipText(text);
    try {
      const value = JSON.parse(text);
      return { kind: "json", value, expanded: jsonContainers(value, 1), error: null, text: display, truncated };
    } catch (e) {
      if (!keepMode) this.mode = "source";
      return { kind: "json", value: undefined, expanded: new Set(), error: errText(e, "Invalid JSON"), text: display, truncated };
    }
  }

  selectTarget(target) {
    if (!this.code || !target || !Number.isFinite(target.line)) return;
    const lines = this.code.value().split("\n");
    const index = Math.max(0, Math.min(lines.length - 1, target.line - 1));
    let start = 0;
    for (let i = 0; i < index; i++) start += lines[i].length + 1;
    const column = Math.max(0, Math.min(lines[index].length, target.column - 1));
    const from = start + column;
    const end = Math.min(start + lines[index].length, from + Math.max(0, target.length));
    try {
      this.code.set_selected_range({ start: from, end });
      this.code.focus();
    } catch { /* a selection is a nicety; never fail opening the file for it */ }
  }

  reload(cx) {
    if (!this.file) return;
    if (this.hasUnsaved()) {
      this.guardNavigation("reload file", (ncx) => this._reload(ncx), cx);
      return;
    }
    this._reload(cx);
  }

  _reload(cx) {
    if (!this.file) return;
    this.siblingCache = null;
    if (cx) this._show(this.file, cx, { keepMode: true, approvedLarge: this.approvedLargePath === this.file });
  }

  // Re-read only the open file after the folder watch reports a relevant
  // change. Clean files refresh automatically; an editor with unsaved text is
  // never replaced. Source editors update in place so their caret survives.
  checkOpenFile(context, cx, force = false) {
    context.fileDirtyAt = 0;
    context.fileCheckAt = Date.now() + 10000;
    const kind = this.fileKind;
    if (!this.file || this.loadingFile || this.saving || this.hasUnsaved() || this.pendingAction || this.autoReloading) return;
    if (!["code", "markdown", "csv", "json", "image", "pdf"].includes(kind)) return;
    const path = this.file, root = this.root, on = this.on, abs = under(root, path);
    const token = (this.autoReloadToken = (this.autoReloadToken || 0) + 1);
    this.autoReloading = true;
    cx.spawn(async cx => {
      try {
        const signature = await this.sourceSignature(abs, on);
        if (token !== this.autoReloadToken || !this.current(context) || this.file !== path) return;
        if (kind === "image" || kind === "pdf") {
          if (!signature || signature === this.fileSignature) return;
          this._reload(cx);
          return;
        }
        if (!force && signature && signature === this.fileSignature) return;
        const text = await readTextFile(abs, { on }).catch(() => null);
        if (token !== this.autoReloadToken || !this.current(context) || this.file !== path) return;
        if (typeof text !== "string") {
          if (signature && signature !== this.fileSignature) this._reload(cx);
          return;
        }
        if (text === this.loadedRaw) {
          this.fileSignature = signature;
          return;
        }
        if (this.hasUnsaved() || this.saving || this.pendingAction) return;
        this.fileSignature = signature;
        if (!this.applyReloadedText(text, cx)) {
          this.fileSignature = "";
          this._reload(cx);
          return;
        }
        cx.notify();
      } finally {
        if (token === this.autoReloadToken) this.autoReloading = false;
      }
    });
  }

  applyReloadedText(text, cx) {
    if (!this.file || !this.code || this.mode !== "source" || !this.editEditable) return false;
    if (!["code", "markdown", "csv", "json"].includes(this.fileKind)) return false;
    if (this.fileKind === "code" && this.logFile) return false;
    if (this.hasUnsaved() || this.saving || this.pendingAction) return false;
    const clean = text.replace(/^\uFEFF/, "");
    if (!clean || clean.length > MAX_TEXT || invalidUtf8Count(clean) > 0) return false;
    let selection = null;
    try { selection = this.code.selected_range(); } catch { /* keep the editor */ }
    this.cancelDraftPersist();
    this.cancelAutoSave();
    this.editBaseline = clean;
    this.editBaselineRaw = text;
    this.editBom = text.startsWith(BOM) ? BOM : "";
    this.editValue = clean;
    this.editDirty = false;
    try { this.code.set_value(clean); } catch { return false; }
    if (selection) {
      const start = Math.max(0, Math.min(clean.length, Number(selection.start) || 0));
      const end = Math.max(start, Math.min(clean.length, Number(selection.end) || 0));
      try { this.code.set_selected_range({ start, end }); } catch { /* keep loaded text */ }
    }
    this.loadedRaw = text;
    this.loadedClean = clean;
    this.loadedBom = this.editBom;
    const bytes = Buffer.byteLength(text, "utf8");
    this.fileKnownBytes = bytes;
    this.fileKnownLines = lineCount(clean);
    this.fileTotalChars = Math.max(clean.length, bytes);
    this.fileTotalLines = this.fileKnownLines;
    this.fileTruncated = false;
    this.encodingWarning = 0;
    this.emptyFile = false;
    this.emptyEditing = false;
    this.largeFile = null;
    this.autoSaveBlocked = false;
    this.saveNotice = null;
    this.clearDraft(this.file);
    if (this.fileKind === "markdown") {
      this.doc = this.prepareMarkdown(clean, this.file, this.root, this.on);
      this.markdownAsyncMeta = null;
      this.docStale = true;
    } else if (this.fileKind === "csv") {
      this.doc = this.prepareCsv(clean, extOf(this.file));
      this.docStale = true;
    } else if (this.fileKind === "json") {
      this.doc = this.prepareJson(clean, false);
      this.docStale = true;
    } else {
      this.docStale = false;
    }
    return true;
  }

  setMode(mode, cx) {
    if (!this.mode || this.mode === mode) return;
    if (this.hasUnsaved()) {
      this.guardNavigation(`switch to ${mode} view`, (ncx) => this._show(this.file, ncx, {
        keepMode: true, mode, approvedLarge: this.approvedLargePath === this.file,
      }), cx);
      return;
    }
    if (this.docStale && mode !== "source") {
      // Auto-save kept the live source editor; reload fresh preview data.
      this._show(this.file, cx, {
        mode, approvedLarge: this.approvedLargePath === this.file, keepNotice: true, skipGuard: true,
      });
      return;
    }
    this.applyMode(mode, cx);
  }

  applyMode(mode, cx) {
    this.clearSelectionState(); this.selectionKey = null;
    const kind = this.fileKind, doc = this.doc;
    if (kind !== "markdown" || mode !== "preview") {
      this.outlineActive = null; this.outlineJump = null;
    }
    if (mode !== "preview") this.copiedFence = null;
    if (doc && kind === "markdown") {
      if (mode === "source") this.releaseFenceEditors();
      else this.buildFenceEditors(doc);
    }
    if (doc && (kind === "markdown" || kind === "csv" || kind === "json")) {
      if (mode === "source") {
        const editable = editState({
          kind, logFile: false, largeFile: Boolean(this.largeFile), emptyFile: this.emptyFile,
          fileTruncated: this.fileTruncated, encodingWarning: this.encodingWarning, mode: "source",
        }).editable;
        const raw = this.loadedClean ?? doc.text;
        const rawDisk = this.loadedRaw ?? composeBom(this.loadedBom, raw);
        this.makeEditor(kind === "markdown" ? "markdown" : kind === "json" ? "json" : "txt",
          editable ? raw : doc.text, kind, {
            editable, baseline: editable ? raw : doc.text, baselineRaw: editable ? rawDisk : rawDisk,
            bom: this.loadedBom,
          }, cx);
      } else {
        this.releaseEditor();
      }
    }
    this.mode = mode;
    if (kind === "markdown" && mode !== "source" && doc) this.startPreviewWork(doc, cx);
    cx.notify();
  }

  syncDirInput(value = this.root) {
    if (!this.dirInput || !value) return;
    this.dirSyncing = true;
    try {
      if (this.dirInput.value() !== value) this.dirInput.set_value(value);
    } catch { /* input may be released */ }
    this.dirSyncing = false;
  }

  isPendingDirJump() {
    return this.pendingAction?.kind === "jump";
  }

  jumpToDirectory(input, cx) {
    if (!cx) return;
    // Capture the typed path now: the unsaved guard may blur/reset the input
    // before Save/Discard runs the pending action.
    const raw = String(input ?? "").trim();
    const token = this.jumpTracker.start();
    if (this.hasUnsaved()) {
      this.guardNavigation(raw ? `jump to ${raw}` : "jump to task folder",
        (ncx) => this._jumpToDirectory(raw, ncx, token), cx, "jump");
      return;
    }
    this._jumpToDirectory(raw, cx, token);
  }

  reportDirError(text, cx, opts = {}) {
    this.dirNotice = { text, error: true };
    if (opts.link === true) {
      // The explorer notice is hidden while a file preview is open.
      if (this.file) this.saveNotice = { text, error: true };
      try { notify({ title: "Files Studio", body: text, level: "error" }); } catch { /* toast unavailable */ }
    }
    this.syncDirInput(this.root);
    cx.notify();
  }

  async _jumpToDirectory(input, cx, token = this.jumpTracker.start(), opts = {}) {
    if (!cx) return;
    const current = () => this.jumpTracker.isCurrent(token);
    const machine = opts.on !== undefined ? (opts.on ?? null) : (this.on ?? null);
    const targetInput = String(input ?? "").trim() || this.baseRoot || "";
    if (!targetInput) {
      if (!current()) return;
      this.reportDirError("Enter a directory path", cx, opts);
      return;
    }
    let homeDir = null;
    if (targetInput === "~" || targetInput.startsWith("~/")) {
      if (machine) {
        try {
          const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine, timeout: 5000 });
          homeDir = r.code === 0 ? String(r.stdout ?? "").trim().split("\n").filter(Boolean).pop() ?? "" : null;
        } catch { homeDir = null; }
        if (!current()) return;
        if (!homeDir) {
          this.reportDirError("Cannot resolve ~ on this machine — use an absolute path", cx, opts);
          return;
        }
      } else {
        try { homeDir = home(); } catch { homeDir = null; }
      }
    }
    const resolved = resolveDirectoryPath(targetInput, this.root, homeDir);
    if (!resolved) {
      if (!current()) return;
      this.reportDirError(`Invalid directory: ${targetInput}`, cx, opts);
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const check = await exec("sh", ["-c", 'cd "$1" && pwd -P', "files", resolved], { on: machine, timeout: 10000 });
        if (!current()) return;
        if (check.code !== 0) {
          const detail = String(check.stderr ?? "").trim().split("\n").filter(Boolean).pop() || "not a directory";
          this.reportDirError(`Cannot open ${targetInput}: ${detail}`, cx, opts);
          return;
        }
        const canonical = String(check.stdout ?? "").trim().split("\n").filter(Boolean).pop() || resolved;
        this.applyDirectoryJump(canonical, cx, opts);
      } catch (e) {
        if (!current()) return;
        this.reportDirError(`Cannot open ${targetInput}: ${errText(e, "not a directory")}`, cx, opts);
      }
    });
  }

  applyDirectoryJump(canonical, cx, opts = {}) {
    if (!this.context) return;
    // A jump that lands is the latest state change; invalidate any older check.
    this.jumpTracker.invalidate();
    const machine = opts.on !== undefined ? (opts.on ?? null) : (this.on ?? null);
    const after = typeof opts.after === "function" ? opts.after : null;
    if (sameDir(canonical, this.root) && machine === (this.on ?? null)) {
      this.dirNotice = null;
      this.syncDirInput(this.root);
      if (after) after(cx);
      cx.notify();
      return;
    }
    const oldContext = this.context;
    oldContext.watch?.pending?.cancel();
    oldContext.watch = null;
    // A cross-machine link has no task folder on that machine; use its target
    // root as the reset point while this override lasts.
    if (machine !== (this.on ?? null)) this.baseRoot = canonical;
    const customRoot = this.baseRoot && sameDir(canonical, this.baseRoot) ? null : canonical;
    this.on = machine;
    const now = Date.now();
    this.context = {
      key: oldContext.key, cwd: canonical, baseCwd: this.baseRoot, customRoot, on: machine,
      dirtyAt: now + 1, fileDirtyAt: 0, fileCheckAt: 0, catchUp: true,
      lastStatus: -1, pollAt: 0, watchAt: 0, watch: null,
    };
    this.customRoot = customRoot;
    this.root = canonical;
    this._show(null, cx);
    this.openFiles = []; this.tabUse = new Map(); this.tabClock = 0; this.tabsScrolledKey = null;
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.siblingCache = null; this.navError = null; this.highlightPath = null;
    this.error = null; this.limited = false; this.approvedLargePath = null;
    this.loading = false; this.dirNotice = null; this.dirFocused = false;
    this.syncDirInput(canonical);
    try { this.dirInput.blur(); } catch { /* already blurred */ }
    if (after) after(cx);
    this.refresh(cx);
    cx.notify();
  }

  startEmptyEdit(cx) {
    if (!this.file || !canStartEmptyEdit(this.fileKind, { logFile: this.logFile })) return;
    const kind = this.fileKind;
    this.emptyFile = false;
    this.emptyEditing = true;
    this.mode = "source";
    const ext = extOf(this.file);
    const language = kind === "markdown" ? "markdown"
      : kind === "json" ? "json"
        : kind === "csv" ? "txt" : (LANG[ext] ?? (ext || "txt"));
    this.makeEditor(language, "", kind, {
      editable: true, baseline: "", baselineRaw: this.loadedRaw ?? "", bom: this.loadedBom ?? "", keepNotice: true,
    }, cx);
    this.docStale = kind !== "code";
    cx.notify();
  }

  actionButton(t, id, label, enabled = true, handler, primary = false) {
    return div().id(id).h(24).px(8).flex_none().flex().items_center().justify_center().rounded(5)
      .text_size(11.5).font_medium()
      .text_color(!enabled ? t.dim : primary ? t.accent_foreground : t.foreground)
      .bg(!enabled ? t.raised : primary ? t.accent : t.raised)
      .border_1().border_color(!enabled ? t.border : primary ? t.accent : t.border)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.9)).on_click(handler))
      .child(label);
  }

  onRootKey(e, cx) {
    const ks = String(e.keystroke ?? "");
    const key = e.key;
    if (this.downloadDialog) {
      if (key === "escape" || ks === "escape") {
        cx.stop_propagation();
        this.closeDownloadDialog(cx);
      }
      return;
    }
    if ((ks === "cmd-o" || ks === "ctrl-o") && this.root) {
      cx.stop_propagation();
      this.openQuickOpen(cx);
      return;
    }
    if ((ks === "cmd-s" || ks === "ctrl-s") && this.code && this.editEditable) {
      cx.stop_propagation();
      if (this.hasUnsaved()) this.saveFile(cx);
      return;
    }
    if ((e.key === "escape" || ks === "escape") && this.dirFocused) {
      this.dirFocused = false;
      this.syncDirInput();
      try { this.dirInput.blur(); } catch { /* already blurred */ }
      cx.stop_propagation();
      cx.notify();
      return;
    }
  }

  // --- Quick Open (Cmd/Ctrl+O, centered dialog) -----------------------------

  loadQuickRecent() {
    let raw = null;
    try { raw = localStorage.getItem(QUICK_RECENT_KEY); } catch { raw = null; }
    return parseQuickRecent(raw);
  }

  saveQuickRecent() {
    if (checking()) return;
    try {
      localStorage.setItem(QUICK_RECENT_KEY, JSON.stringify({ version: 1, roots: this.quickRecent }));
    } catch { /* storage unavailable */ }
  }

  noteQuickRecent(path, root, on) {
    if (checking() || !path || !root) return;
    this.quickRecent = recordQuickRecent(this.quickRecent, root, on, path, Date.now());
    this.saveQuickRecent();
  }

  openQuickOpen(cx) {
    if (!cx || !this.root) return;
    // localStorage is scoped to the mod copy, so hand the recent paths to the
    // dialog explicitly (same root+machine list that Files already persists).
    const recentFiles = recentPathsFor(this.quickRecent, this.root, this.on ?? null).slice(0, 30);
    openOverlay({
      mod: "files-quick-open", kind: "dialog", width: 980, height: 700,
      props: { root: this.root, on: this.on ?? null, recentFiles },
    });
  }

  openLink(url, cx) {
    const target = String(url ?? "");
    if (/^https?:\/\//i.test(target)) cx.open_url(target);
    else if (/^mailto:/i.test(target)) exec("open", [target]).catch(() => {});
  }

  openProjectSearch() {
    if (!this.root) return;
    openOverlay({
      mod: "project-search", kind: "dialog", width: 980, height: 700,
      props: { root: this.root, on: this.on ?? null },
    });
  }

  // --- Viewer rendering -----------------------------------------------------

  navButton(t, id, label, { enabled = true, tip = "", onClick, labelText } = {}) {
    return div().id(id).h(24).min_w(24).px(4).flex_none().flex().items_center().justify_center().rounded(6)
      .text_size(13).text_color(enabled ? t.muted : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .when(Boolean(tip || labelText), (el) => el.accessibility_label(labelText || tip))
      .child(label);
  }

  emptyNote(t, title, detail = "", error = false) {
    return v_flex().flex_1().min_h(0).p(16).gap(4).items_start()
      .child(div().text_size(12.5).text_color(error ? t.blocked : t.muted).child(title))
      .when(Boolean(detail), (el) => el.child(div().w_full().min_w(0).text_size(11.5).text_color(error ? t.muted : t.dim).child(detail)));
  }

  treeEmptyState(t) {
    if (this.error) return this.emptyNote(t, "Cannot list this folder", String(this.error), true);
    if (!this.root) return this.emptyNote(t, "No folder open", "Focus a terminal in a folder and Files will show it here.");
    if (this.loading) return this.emptyNote(t, "Loading files…", rootLabel(this.root));
    return this.emptyNote(t, "This folder is empty", rootLabel(this.root));
  }

  breadcrumbNodes(t, maxChars) {
    const full = breadcrumbSegments(rootLabel(this.root), this.file);
    const { items } = compactBreadcrumb(full, maxChars);
    const parts = [];
    items.forEach((item, i) => {
      if (i > 0) parts.push(div().flex_none().text_size(11).text_color(t.dim).child("›"));
      if (item.kind === "file") {
        parts.push(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(item.label));
      } else if (item.kind === "ellipsis") {
        parts.push(div().id("files-crumb-more").flex_none().px(2).text_size(11.5).text_color(t.dim).child(item.label));
      } else {
        parts.push(div().id(item.kind === "root" ? "files-crumb-root" : `files-crumb-dir-${item.path}`)
          .flex_none().px(3).py(2).rounded(4).cursor_pointer().text_size(11.5).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(item.kind === "root" ? "Files root" : `Open ${item.path} in the tree`)
          .accessibility_label(item.kind === "root" ? `Open ${rootLabel(this.root)} in the tree` : `Open ${item.path} in the tree`)
          .on_click((_e, cx) => this.goToFolder(item.path, cx))
          .child(item.label));
      }
    });
    return parts;
  }

  titleBar(t, bare) {
    const root = this.root ? rootLabel(this.root) : "";
    const width = this.size?.width ?? 420;
    const maxChars = Math.max(14, Math.floor((width - 210) / 7.0));
    let path;
    if (this.file) {
      path = h_flex().id("files-breadcrumb").flex_1().min_w(0).gap(1).items_center().overflow_hidden()
        .children(this.breadcrumbNodes(t, maxChars));
    } else if (root) {
      path = div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(root);
    } else {
      path = div().flex_1();
    }
    return h_flex().id("files-titlebar").h(32).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .when(Boolean(this.file), (el) => el.child(this.navButton(t, "files-back", "←", {
        tip: "Back to folder",
        labelText: "Back to folder",
        onClick: (_e, cx) => this.goToFolder(parentDir(this.file ?? ""), cx),
      })))
      .child(div().flex_none().text_size(12.5).font_semibold().text_color(t.foreground).child("Files"))
      .child(path)
      .when(Boolean(this.file) && this.fileKind === "markdown" && this.mode === "preview" && this.markdownOutline().length > 1 && (this.size?.width ?? 0) >= 560,
        (el) => el.child(div().id("files-outline-toggle").h(24).w(24).flex_none().flex().items_center().justify_center().rounded(6)
          .cursor_pointer().text_color(this.outlineOpen ? t.foreground : t.muted)
          .when(this.outlineOpen, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(this.outlineOpen ? "Hide outline" : "Show outline")
          .accessibility_label(this.outlineOpen ? "Hide outline" : "Show outline")
          .on_click((_e, cx) => this.toggleOutline(cx))
          .child(svg("mods/files-studio/outline.svg").size(14).flex_none())))
      .when(Boolean(this.root), (el) => el.child(div().id("files-quick-open-button").h(24).flex_none().flex().items_center().gap(4).px(6).rounded(6)
        .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Quick open file (Cmd/Ctrl+O)").accessibility_label("Quick open file")
        .on_click((_e, cx) => { cx.stop_propagation(); this.openQuickOpen(cx); })
        .child(div().text_size(11.5).child("Open"))))
      .when(Boolean(this.root), (el) => el.child(div().id("files-search-open").h(24).flex_none().flex().items_center().gap(4).px(7).rounded(6)
        .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Search and replace across this folder").accessibility_label("Search project")
        .on_click(() => this.openProjectSearch())
        .child(svg("mods/files-studio/search.svg").size(13).flex_none())
        .child(div().text_size(11.5).child("Search"))));
  }

  tabsStrip(t) {
    if (!this.openFiles.length) return null;
    const items = [];
    items.push(h_flex().id("files-tab-explorer").h(26).flex_none().px(7).gap(5).items_center().rounded(5).cursor_pointer()
      .text_color(this.file ? t.muted : t.foreground)
      .when(!this.file, (el) => el.bg(t.selected))
      .when(Boolean(this.file), (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .tooltip("Files tree").accessibility_label("Explorer")
      .on_click((_e, cx) => this.goToFolder("", cx))
      .child(svg("mods/files-studio/folder.svg").size(13).flex_none().text_color(this.file ? t.muted : t.accent))
      .child(div().text_size(11.5).child("Explorer")));
    const activeDirty = this.hasUnsaved();
    const draftPaths = this.openFiles.filter((path) => this.hasDraft(path));
    const dirtyFlags = dirtyTabFlags(this.openFiles, this.file, activeDirty, draftPaths);
    this.openFiles.forEach((path, tabIndex) => {
      const active = this.file === path;
      const dirty = dirtyFlags[tabIndex];
      const accent = t[fileAccentToken(path)] ?? t.muted;
      items.push(h_flex().id(`files-tab-${path}`).h(26).flex_none().max_w(136).min_w(0).pl(7).pr(3).gap(5).items_center().rounded(5).cursor_pointer()
        .text_color(active ? t.foreground : t.muted)
        .when(active, (el) => el.bg(t.selected).border_b_2().border_color(accent))
        .when(!active, (el) => el.hover((s) => s.bg(t.hover)))
        .tooltip(dirty ? `${path} · Unsaved changes` : path)
        .accessibility_label(`${baseName(path)}${dirty ? " (unsaved)" : ""}`)
        .on_click((_e, cx) => { if (this.file !== path) this.show(path, cx); })
        .child(div().id(dirty ? `files-tab-dirty-${path}` : `files-tab-dot-${path}`).w(6).h(6).flex_none().rounded(3)
          .bg(dirty ? t.ansi3 : accent).when(dirty, (el) => el.tooltip("Unsaved changes")))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).when(active, (el) => el.font_medium()).child(baseName(path)))
        .child(div().id(`files-tab-close-${path}`).w(16).h(16).flex_none().flex().items_center().justify_center().rounded(4)
          .cursor_pointer().text_size(11).text_color(active ? t.muted : t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .accessibility_label(`Close ${baseName(path)}`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.closeTab(path, cx); })
          .child("×")));
    });
    return h_flex().id("files-tabs").h(30).flex_none().flex_nowrap().px(6).gap(3).items_center()
      .overflow_x_scrollbar().track_scroll(this.tabsScroll).border_b(1).border_color(t.border).children(items);
  }

  toolbarToggle(t, id, label, active, enabled, tip, handler) {
    return div().id(id).h(22).px(6).flex_none().flex().items_center().justify_center().rounded(4)
      .text_size(11)
      .when(active, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!active, (el) => el.text_color(enabled ? t.muted : t.dim).when(enabled, (x) => x.hover((s) => s.bg(t.hover).text_color(t.foreground))))
      .when(enabled, (el) => el.cursor_pointer().on_click(handler))
      .tooltip(tip).accessibility_label(`${label}${active ? " on" : " off"}`)
      .child(label);
  }

  modeButton(t, mode, label) {
    const active = this.mode === mode;
    return div().id(`files-mode-${mode}`).h(22).px(6).flex_none().flex().items_center().justify_center().rounded(4)
      .cursor_pointer().text_size(11.5).text_color(active ? t.foreground : t.muted)
      .when(active, (el) => el.bg(t.selected).font_medium())
      .when(!active, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .accessibility_label(`${label} view`)
      .on_click((_e, cx) => this.setMode(mode, cx))
      .child(label);
  }

  sendPathButton(t) {
    if (!this.file) return null;
    const busy = this.agentBusy || this.selectionBusy || this.saving;
    const dirty = this.hasUnsaved();
    return div().id("files-send-path").h(20).flex_none().px(6).flex().items_center().justify_center().rounded(4)
      .text_size(11).font_medium().text_color(busy ? t.dim : dirty ? t.ansi3 : t.accent)
      .when(!busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.sendFilePath(cx)))
      .tooltip(busy ? "Filling agent terminal…" : dirty
        ? "Save changes, then send this file path to the agent"
        : "Insert this file path into the agent terminal in this tab (no Enter)")
      .accessibility_label(dirty ? "Save and send file path to agent" : "Send file path to agent")
      .child(busy ? "Sending…" : dirty ? "Save & send →" : "Send path →");
  }

  downloadBanner(t, cx) {
    const n = this.downloadNotice;
    if (!n) return null;
    return h_flex().id("files-download-notice").h(30).flex_none().px(10).gap(8).items_center()
      .border_b(1).border_color(t.border).bg(t.raised)
      .child(div().flex_none().text_size(11).font_medium().text_color(n.ok ? t.ansi2 : t.blocked).child(n.title))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).tooltip(n.detail).child(n.detail))
      .when(Boolean(n.ok && n.path), (el) => el.child(div().id("files-download-reveal").h(20).flex_none().px(6)
        .flex().items_center().justify_center().rounded(4).cursor_pointer().text_size(10.5).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Show the downloaded file in Finder")
        .accessibility_label("Show downloaded file in Finder")
        .on_click(() => { try { exec("open", ["-R", n.path]).catch(() => {}); } catch { /* ignored */ } })
        .child("Show in Finder")))
      .child(div().id("files-download-notice-dismiss").h(20).flex_none().px(6).flex().items_center().justify_center()
        .rounded(4).cursor_pointer().text_size(10.5).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .accessibility_label("Dismiss download notification")
        .on_click((_e, cx) => { this.downloadNotice = null; cx.notify(); }).child("Dismiss"));
  }

  downloadButton(t) {
    if (!this.on || !this.file) return null;
    const busy = this.downloadBusy;
    return this.navButton(t, "files-download", svg("mods/files-studio/download.svg").size(14).flex_none(), {
      enabled: !busy,
      tip: busy ? "Downloading…" : "Download to local…",
      labelText: busy ? "Downloading file to computer" : "Download file to computer",
      onClick: (_e, cx) => this.openDownloadDialog(cx),
    });
  }

  downloadStartDirectory() {
    try {
      const saved = localStorage.getItem(DOWNLOAD_DIR_KEY);
      if (saved) return saved;
    } catch { /* storage unavailable */ }
    try {
      const h = String(home() || "").replace(/\/+$/, "");
      return h ? `${h}/Downloads` : "";
    } catch { return ""; }
  }

  openDownloadDialog(cx) {
    if (!this.file || !this.on || this.downloadDialog || this.downloadBusy) return;
    const name = downloadFileName(baseName(this.file) || "download");
    this.downloadDialog = {
      path: this.file, root: this.root, on: this.on, doc: this.doc,
      name, directory: this.downloadStartDirectory(), conflict: false, checking: false, checkingAt: 0, error: null,
    };
    try { this.downloadInput.set_value(name); } catch { /* gone */ }
    try { this.downloadInput.focus(); } catch { /* best effort */ }
    cx.notify();
    cx.timer.after(20, () => {
      if (this.downloadDialog) try { this.downloadInput.focus(); } catch { /* gone */ }
    });
  }

  closeDownloadDialog(cx) {
    if (!this.downloadDialog) return;
    this.downloadDialog = null;
    try { this.downloadInput.blur(); } catch { /* gone */ }
    try { this.handle.focus(); } catch { /* best effort */ }
    cx?.notify?.();
  }

  pickDownloadFolder(cx) {
    const dialog = this.downloadDialog;
    if (!dialog || this.downloadBusy) return;
    cx.spawn(async (cx) => {
      try {
        const dir = await pickFolder({ prompt: "Choose download folder" });
        if (!dir || this.downloadDialog !== dialog) return;
        dialog.directory = String(dir).replace(/\/+$/, "") || String(dir);
        dialog.conflict = false;
        dialog.error = null;
        try { localStorage.setItem(DOWNLOAD_DIR_KEY, dialog.directory); } catch { /* storage unavailable */ }
        cx.notify();
        cx.timer.after(20, () => { if (this.downloadDialog === dialog) try { this.downloadInput.focus(); } catch { /* gone */ } });
      } catch (e) {
        if (this.downloadDialog === dialog) {
          dialog.error = errText(e, "Could not open the folder picker");
          cx.notify();
        }
      }
    });
  }

  confirmDownload(cx) {
    const dialog = this.downloadDialog;
    if (!dialog || this.downloadBusy || (dialog.checking && Date.now() - (dialog.checkingAt || 0) < 1500)) return;
    const name = String(this.downloadInput.value() ?? "").trim();
    if (!name || name === "." || name === "..") {
      dialog.error = "Enter a file name.";
      cx.notify();
      return;
    }
    if (/[\\/]/.test(name)) {
      dialog.error = "File name cannot contain / or \\.";
      cx.notify();
      return;
    }
    if (!dialog.directory) {
      dialog.error = "Choose a download folder first.";
      cx.notify();
      return;
    }
    dialog.name = name;
    dialog.error = null;
    dialog.checking = true;
    dialog.checkingAt = Date.now();
    const target = `${dialog.directory.replace(/\/+$/, "")}/${name}`;
    // Do not carry the click event's cx across awaits: continuing async work on
    // the context from a click that unmounted the dialog can leave the last
    // rendered frame stuck on "Downloading…". A spawned task owns a valid cx.
    cx.spawn(async (cx) => {
      try {
        let exists = false;
        try {
          const r = await exec("sh", ["-c", 'test -e "$1"', "files", target], { timeout: 5000 });
          exists = r.code === 0;
        } catch { /* checked again by the copy below */ }
        if (this.downloadDialog !== dialog) return;
        dialog.checking = false;
        dialog.checkingAt = 0;
        if (exists && !dialog.conflict) {
          dialog.conflict = true;
          cx.notify();
          return;
        }
        this.downloadDialog = null;
        try { this.downloadInput.blur(); this.handle.focus(); } catch { /* best effort */ }
        await this.beginDownload(dialog, target, cx);
      } finally {
        dialog.checking = false;
        dialog.checkingAt = 0;
      }
    });
  }

  async beginDownload(dialog, target, cx) {
    const { path, root, on } = dialog;
    const doc = dialog.doc && dialog.doc.kind === "pdf" ? dialog.doc : (this.file === path ? this.doc : null);
    this.downloadBusy = true;
    this.downloadStage = "save";
    this.downloadNotice = null;
    cx.notify();
    try {
      let bytes = null;
      // PDF preview already fetched the untouched source PDF for PDFKit. Reuse
      // that exact file instead of transferring it a second time.
      if (doc?.kind === "pdf" && doc.remoteSource) {
        try { bytes = await fs.readFile(doc.remoteSource); } catch { bytes = null; }
      }
      if (!bytes && dialog.path === this.file && !this.fileTruncated && this.encodingWarning === 0 && typeof this.loadedRaw === "string") {
        // The preview already holds the exact complete UTF-8 disk text. Use it
        // instead of a second remote wc/base64 roundtrip for Markdown/text.
        bytes = Buffer.from(this.loadedRaw, "utf8");
      }
      if (!bytes) {
        const abs = under(root, path);
        const sr = await exec("sh", ["-c", 'wc -c < "$1"', "files", abs], { on, timeout: 15000 });
        if (sr.code !== 0) throw new Error(errText(sr.stderr, "Cannot check file size"));
        const size = Number(String(sr.stdout ?? "").trim());
        if (!Number.isFinite(size) || size < 0) throw new Error("Cannot check file size");
        if (size === 0) throw new Error("File is empty");
        if (size > MAX_DOWNLOAD_BYTES) throw new Error(`File is too large to download (${formatCount(size)} bytes; limit 64 MiB)`);
        const r = await exec("sh", ["-c", 'base64 < "$1"', "files", abs], { on, timeout: 120000 });
        if (r.code !== 0) throw new Error(errText(r.stderr, "Cannot read remote file"));
        bytes = Buffer.from(String(r.stdout ?? "").replace(/\s+/g, ""), "base64");
        if (bytes.length !== size) throw new Error("Download transfer was incomplete");
      }
      // Herdr's fs module only writes inside appHome (mods cannot grant
      // themselves other roots); local process execution is unrestricted,
      // so use it for the final copy into the user's chosen destination.
      const temp = `${stageDir()}/download-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
      await fs.writeFile(temp, bytes);
      try {
        const cp = await exec("cp", [temp, target], { timeout: 30000 });
        if (cp.code !== 0) throw new Error(errText(cp.stderr, "Cannot save file"));
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
      try { localStorage.setItem(DOWNLOAD_DIR_KEY, String(dialog.directory)); } catch { /* storage unavailable */ }
      this.downloadBusy = false; this.downloadStage = null;
      this.downloadNotice = { ok: true, title: "Downloaded", detail: target, path: target };
      cx.notify();
      notify({ title: "Downloaded", body: target });
    } catch (e) {
      const detail = errText(e, "Could not download this file");
      this.downloadBusy = false; this.downloadStage = null;
      this.downloadNotice = { ok: false, title: "Download failed", detail };
      cx.notify();
      notify({ title: "Download failed", body: detail, level: "error" });
    }
  }

  downloadDialogOverlay(t, cx) {
    const d = this.downloadDialog;
    if (!d) return null;
    const name = String(this.downloadInput.value() ?? "");
    const confirmLabel = d.conflict ? "Replace" : "Download";
    return v_flex().id("files-download-backdrop").absolute().inset_0().items_center().justify_center().px(14).bg(t.canvas)
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.closeDownloadDialog(cx); })
      .child(v_flex().id("files-download-dialog").w_full().max_w(480).rounded(10).overflow_hidden()
        .bg(t.popover).border_1().border_color(t.border).shadow_lg()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(h_flex().id("files-download-head").h(38).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
          .child(div().flex_none().text_size(12.5).font_medium().text_color(t.foreground).child("Download to local"))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(baseName(d.path)))
          .child(div().id("files-download-dialog-close").w(20).h(20).flex_none().flex().items_center().justify_center().rounded(4)
            .cursor_pointer().text_size(13).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .accessibility_label("Cancel download").on_click((_e, cx) => this.closeDownloadDialog(cx)).child("×")))
        .child(v_flex().p(12).gap(8)
          .child(div().text_size(11).text_color(t.muted).child("File name"))
          .child(h_flex().id("files-download-name").h(30).px(8).flex_none().items_center().rounded(6)
            .border_1().border_color(t.input).bg(t.background)
            .child(Input.new(this.downloadInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
          .child(div().text_size(11).text_color(t.muted).child("Save in"))
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).tooltip(d.directory).child(d.directory))
            .child(this.actionButton(t, "files-download-folder", "Change…", true, (_e, ecx) => this.pickDownloadFolder(ecx))))
          .when(Boolean(d.conflict), (el) => el.child(div().id("files-download-conflict").rounded(5).px(8).py(5)
            .border_1().border_color(t.ansi3).text_size(11).text_color(t.ansi3)
            .child(`A file named “${name}” already exists. Choose Replace to overwrite it.`)))
          .when(Boolean(d.error), (el) => el.child(div().id("files-download-error").text_size(11).text_color(t.blocked).child(d.error))))
        .child(h_flex().flex_none().px(12).py(8).gap(6).justify_end().border_t(1).border_color(t.border)
          .child(this.actionButton(t, "files-download-cancel", "Cancel", true, (_e, ecx) => this.closeDownloadDialog(ecx)))
          .child(this.actionButton(t, "files-download-confirm", confirmLabel, true, (_e, ecx) => this.confirmDownload(ecx), true))));
  }

  toolbar(t) {
    const kind = this.fileKind || fileKind(this.file), doc = this.doc;
    const siblings = this.siblingInfo();
    const parent = parentDir(this.file ?? "");
    const upEnabled = Boolean(parent);
    const canStep = siblings.index >= 0 && siblings.files.length > 1;
    const count = siblings.index >= 0
      ? `${siblings.index + 1} / ${siblings.files.length}`
      : siblings.pending ? "…" : siblings.files.length ? `– / ${siblings.files.length}` : "";
    const modes = this.emptyFile || this.largeFile ? null : modeChoices(kind);
    let info = "";
    if (kind === "image" && doc && !doc.error) {
      const ext = (doc.ext || extOf(this.file)).toUpperCase();
      info = doc.width && doc.height ? `${doc.width} × ${doc.height} px · ${ext}` : ext;
    } else if (kind === "pdf" && doc && !doc.error && doc.total) {
      info = doc.pages.length > 0 && doc.pages.length < doc.total ? `${doc.pages.length} of ${doc.total} pages` : `${doc.total} page${doc.total === 1 ? "" : "s"}`;
    } else if (kind === "code") {
      info = (extOf(this.file) || "txt").toUpperCase();
    } else if (kind === "csv" && doc) {
      const parts = [];
      if (doc.rowsTruncated) parts.push(`first ${Math.max(0, doc.rows.length - 1)} rows`);
      if (doc.colsTruncated) parts.push(`first ${doc.cols} columns`);
      info = parts.join(" · ");
    } else if (kind === "markdown" && doc) {
      info = this.fileStatus();
    }
    const sep = () => div().w(1).h(14).flex_none().bg(t.border).mx(1);
    const jsonActions = kind === "json" && this.mode === "tree" && doc && !doc.error;
    let bar = h_flex().id("files-toolbar").h(30).flex_none().flex_nowrap().overflow_hidden().px(6).gap(2).items_center()
      .border_b(1).border_color(t.border)
      .child(h_flex().flex_none().gap(1).items_center()
        .child(this.navButton(t, "files-up", "↑", {
          enabled: upEnabled,
          tip: upEnabled ? `Up to ${baseName(parent) || rootLabel(this.root)}` : "Already at the Files root",
          onClick: (_e, cx) => this.goToFolder(parent, cx),
        }))
        .child(this.navButton(t, "files-prev-file", "‹", { enabled: canStep, tip: "Previous file", onClick: (_e, cx) => this.stepFile(-1, cx) }))
        .when(Boolean(count), (el) => el.child(div().id("files-sibling-count").h(24).min_w(30).max_w(50).px(2).flex_none().flex().items_center().justify_center()
          .truncate().text_size(10.5).text_color(t.dim).child(count)))
        .child(this.navButton(t, "files-next-file", "›", { enabled: canStep, tip: "Next file", onClick: (_e, cx) => this.stepFile(1, cx) })));
    if (modes) {
      bar = bar.child(sep()).child(h_flex().h(24).flex_none().p(1).gap(1).rounded(6).border_1().border_color(t.border).bg(t.raised)
        .children(modes.map(([mode, label]) => this.modeButton(t, mode, label))));
    }
    if (jsonActions) {
      if (!modes) bar = bar.child(sep());
      bar = bar
        .child(this.navButton(t, "files-json-expand", "+", { tip: "Expand all", onClick: (_e, cx) => { if (this.doc) { this.doc.expanded = jsonContainers(this.doc.value); cx.notify(); } } }))
        .child(this.navButton(t, "files-json-collapse", "−", { tip: "Collapse all", onClick: (_e, cx) => { if (this.doc) { this.doc.expanded = new Set(); cx.notify(); } } }));
    }
    const infoColor = this.file ? (t[fileAccentToken(this.file)] ?? t.dim) : t.dim;
    const fileInfo = this.fileStatus();
    if (fileInfo) info = fileInfo;
    if (info) bar = bar.child(sep()).child(div().flex_none().min_w(0).max_w(240).truncate().text_size(11).text_color(infoColor).child(info));
    bar = bar.child(div().flex_1());
    if (this.file) bar = bar.child(this.sendPathButton(t));
    if (this.file && this.on) bar = bar.child(this.downloadButton(t));
    // Save is a state, not a permanent button: it appears only while there is
    // something to save. Auto/Wrap are editing preferences and live in the
    // status strip below instead of crowding this action row.
    bar = bar
      .when(Boolean(this.editEditable) && (this.editDirty || this.saving), (el) => el.child(this.navButton(t, "files-save",
        this.saving ? "Saving…" : "Save ●",
        {
          enabled: this.editDirty && !this.saving,
          tip: "Save changes (Cmd/Ctrl+S)",
          onClick: (_e, cx) => this.saveFile(cx),
        })))
      .child(this.navButton(t, "files-reload", svg("mods/files-studio/reload.svg").size(14).flex_none(), {
        tip: "Reload file",
        onClick: (_e, cx) => this.reload(cx),
      }));
    return bar;
  }

  explorerHead(t) {
    const showReset = Boolean(this.customRoot && this.baseRoot && !sameDir(this.customRoot, this.baseRoot));
    const notice = this.dirNotice;
    return v_flex().flex_none()
      .child(h_flex().id("files-explorer-head").h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().id("files-dir-input").flex_1().min_w(0).h(24).px(7).flex().items_center().gap(5).rounded(6)
          .border_1().border_color(this.dirFocused ? t.accent : t.border).bg(t.background).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(svg("mods/files-studio/folder.svg").size(13).flex_none().text_color(this.dirFocused ? t.accent : t.muted))
          .child(Input.new(this.dirInput).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground)))
        .when(showReset, (el) => el.child(this.actionButton(t, "files-dir-reset", "↺ task", true,
          (_e, cx) => this.jumpToDirectory(this.baseRoot, cx))
          .tooltip(`Back to task folder: ${this.baseRoot}`).accessibility_label("Back to task folder"))))
      .when(Boolean(notice), (el) => el.child(div().px(10).py(4).flex_none().text_size(11)
        .text_color(notice.error ? t.blocked : t.muted).child(notice.text)));
  }

  editGuardBar(t) {
    const pending = this.pendingAction;
    return h_flex().id("files-edit-guard").min_h(32).flex_none().px(10).py(4).gap(8).items_center()
      .border_b(1).border_color(t.border).bg(t.raised)
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.ansi3)
        .child(`Unsaved changes — save or discard before ${pending.label}`))
      .child(this.actionButton(t, "files-guard-save", "Save", !this.saving, (_e, cx) => this.saveFile(cx, { continueAfter: true }), true))
      .child(this.actionButton(t, "files-guard-discard", "Discard", !this.saving, (_e, cx) => this.discardEdits(cx)))
      .child(this.actionButton(t, "files-guard-cancel", "Cancel", true, (_e, cx) => this.cancelPendingAction(cx)));
  }

  saveNoticeBar(t) {
    const notice = this.saveNotice;
    return h_flex().id("files-save-notice").min_h(30).flex_none().px(10).py(4).gap(8).items_center()
      .border_b(1).border_color(t.border).bg(t.raised)
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(notice.confirmReload ? t.blocked : notice.conflict ? t.ansi3 : t.blocked).child(notice.text))
      .when(notice.conflict && !notice.confirmReload, (el) => el.child(this.actionButton(t, "files-conflict-reload", "Reload", !this.saving,
        (_e, cx) => this.confirmReloadAfterConflict(cx))))
      .when(notice.conflict && notice.confirmReload, (el) => el
        .child(this.actionButton(t, "files-conflict-reload-confirm", "Confirm reload", !this.saving,
          (_e, cx) => this.reloadAfterConflict(cx)))
        .child(this.actionButton(t, "files-conflict-reload-cancel", "Keep draft", true,
          (_e, cx) => this.cancelConflictReload(cx))))
      .child(div().id("files-save-dismiss").w(20).h(20).flex_none().flex().items_center().justify_center().rounded(4)
        .cursor_pointer().text_size(12).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { this.saveNotice = null; cx.notify(); })
        .child("×"));
  }

  banner(t, text, tone = "info") {
    const color = tone === "error" ? t.blocked : tone === "warn" ? t.ansi3 : t.muted;
    return div().flex_none().px(10).py(5).text_size(11.5).border_b(1).border_color(t.border).bg(t.raised)
      .text_color(color).child(text);
  }

  fileView(t, font, cx) {
    const parts = [this.toolbar(t)];
    if (this.downloadNotice) parts.push(this.downloadBanner(t, cx));
    if (this.pendingAction) parts.push(this.editGuardBar(t));
    if (this.saveNotice && (this.saveNotice.conflict || this.saveNotice.error)) parts.push(this.saveNoticeBar(t));
    if (this.fileTruncated) {
      parts.push(this.banner(t, `Truncated preview — ${truncationNotice(this.fileTotalChars, this.fileTotalLines, MAX_TEXT)}`, "warn"));
    }
    if (this.doc?.kind === "markdown" && this.doc.limited && this.mode !== "source") {
      const imageNote = this.doc.limitedImages ? ` and ${MAX_MARKDOWN_IMAGES} images` : "";
      parts.push(this.banner(t, `Preview limited — showing ${this.doc.blocks.length} blocks${imageNote}; switch to Source for the full Markdown`, "warn"));
    }
    if (this.doc?.kind === "markdown" && this.doc.inlineFallback > 0 && this.mode !== "source") {
      parts.push(this.banner(t, `Inline math fallback — ${this.doc.inlineFallback} formula${this.doc.inlineFallback === 1 ? "" : "s"} shown as Unicode`, "warn"));
    }
    if (this.encodingWarning > 0) {
      parts.push(this.banner(t, encodingWarningText(this.encodingWarning), "warn"));
    }
    parts.push(this.body(t, font));
    const selection = this.activeSelection();
    if (selection) parts.push(this.selectionBar(t, selection));
    const status = this.statusStrip(t, cx);
    if (status) parts.push(status);
    return v_flex().id("files-viewer").flex_1().min_h(0).children(parts);
  }

  contentHeight() {
    const total = this.size?.height ?? 520;
    const chrome = 32 + (this.openFiles?.length ? 30 : 0) + 30 + 24 + (this.downloadNotice ? 30 : 0);
    return Math.max(100, total - chrome - 24);
  }

  fileStatus() {
    if (!this.file || this.loadingFile || this.fileError || this.emptyFile || this.largeFile) return "";
    const kind = this.fileKind, doc = this.doc;
    const lines = (count) => `${formatCount(count)} ${count === 1 ? "line" : "lines"}`;
    const totalLines = this.fileTotalLines || lineCount(doc?.text ?? this.code?.value() ?? "");
    if (kind === "code" && this.logFile) {
      return `LOG · ${lines(totalLines)}`;
    }
    if (kind === "code") {
      if (!this.code) return "";
      const lang = (extOf(this.file) || "txt").toUpperCase();
      return `${lang} · ${lines(totalLines)}`;
    }
    if (!doc || doc.error) return "";
    if (kind === "markdown") return `Markdown · ${lines(totalLines)}`;
    if (kind === "json") return `JSON · ${lines(totalLines)}`;
    if (kind === "csv") {
      const ext = (extOf(this.file) || "csv").toUpperCase();
      return `${ext} · ${formatCount(Math.max(0, doc.rows.length - 1))} rows × ${doc.cols} cols`;
    }
    if (kind === "image") {
      const ext = (doc.ext || extOf(this.file) || "image").toUpperCase();
      return doc.width && doc.height ? `${ext} · ${doc.width} × ${doc.height}` : ext;
    }
    if (kind === "pdf") return `PDF · ${doc.total} page${doc.total === 1 ? "" : "s"}`;
    return "";
  }

  statusStrip(t, cx) {
    const text = this.fileStatus();
    if (!text) return null;
    const isLog = this.fileKind === "code" && this.logFile && this.doc?.kind === "log";
    const editable = Boolean(this.code && this.editEditable);
    const reason = editable ? "" : this.editDisabledReason();
    let right = "READ-ONLY", rightColor = t.dim;
    if (editable) {
      if (this.saving) right = "Saving…";
      else if (this.saveNotice?.ok) {
        right = this.saveNotice.text === "Auto-saved" ? "Auto-saved" : "Saved";
        rightColor = t.ansi2;
      } else if (this.editDirty) {
        right = this.autoSave
          ? (this.autoSaveBlocked ? "● Modified · auto-save paused" : "● Modified · auto-save")
          : "● Modified";
        rightColor = t.ansi3;
      } else right = this.autoSave ? "Editable · auto-save" : "Editable";
    } else if (reason) {
      right = reason;
      if (!reason.startsWith("Read-only")) rightColor = t.ansi3;
    }
    return h_flex().id("files-status").h(24).flex_none().px(10).gap(6).items_center().border_t(1).border_color(t.border)
      .child(div().flex_1())
      .when(isLog, (el) => el.child(div().id("files-log-copy").h(18).px(7).flex_none().flex().items_center().rounded(4)
        .cursor_pointer().text_size(10.5).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(this.logSelected !== null ? "Copy selected line" : "Copy previewed log text")
        .accessibility_label(this.logSelected !== null ? "Copy selected log line" : "Copy log text")
        .on_click((_e, cx) => {
          if (!this.doc || this.doc.kind !== "log") return;
          const line = this.logSelected !== null ? this.doc.lines[this.logSelected] : undefined;
          cx.write_to_clipboard(line !== undefined ? line : this.doc.text);
        })
        .child(this.logSelected !== null ? "Copy line" : "Copy")))
      .when(editable && this.editDirty && !this.saving, (el) => el.child(div().id("files-discard").h(18).px(6)
        .flex_none().flex().items_center().rounded(4).cursor_pointer().text_size(10.5).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Discard edits and restore disk content")
        .on_click((_e, cx) => this.discardEdits(cx)).child("Discard")))
      .when(editable, (el) => el.child(this.toolbarToggle(t, "files-autosave", "Auto",
        this.autoSave, true,
        this.autoSave
          ? (this.autoSaveBlocked ? "Auto-save paused — resolve conflict or save manually" : "Auto-save after 1s idle is on")
          : "Auto-save is off",
        (_e, cx) => this.toggleAutoSave(cx))))
      .when(Boolean(this.code), (el) => el.child(this.toolbarToggle(t, "files-wrap", "Wrap",
        this.softWrap, true,
        this.softWrap ? "Soft wrap is on" : "Soft wrap is off",
        (_e, cx) => this.toggleSoftWrap(cx))))
      .child(div().flex_none().text_size(9.5).text_color(rightColor).child(right));
  }

  clearSelectionState() {
    this.selection = null;
    this.selectionNotice = null;
    // An in-flight Ask agent run owns the busy flag until it finishes close().
    this.selectionBusy = Boolean(this.agentBusy);
    this.selectionGen = (this.selectionGen || 0) + 1;
  }

  setSelection(selection, cx) {
    if (!selection || !selection.text || !selection.text.trim()) return;
    this.selection = selection;
    this.selectionNotice = null;
    this.selectionBusy = Boolean(this.agentBusy);
    this.selectionGen = (this.selectionGen || 0) + 1;
    cx.notify();
  }

  scheduleSelectionClear(cx) {
    if (!this.selection) return;
    const gen = ++this.selectionGen;
    cx.timer.after(300, (cx) => {
      if (this.selectionGen !== gen || this.selectionBusy) return;
      if (this.selection) {
        this.selection = null;
        this.selectionNotice = null;
        cx.notify();
      }
    });
  }

  onTextSelection(id, sourceText, filePath, blockRelative, sel, cx) {
    if (this.file !== filePath) return;
    if (!sel || !sel.text || !sel.text.trim()) {
      if (this.selection?.kind === "markdown" && this.selection.id === id) this.scheduleSelectionClear(cx);
      return;
    }
    let meta = { startLine: null, endLine: null, startColumn: null, endColumn: null };
    const range = sel.range;
    let hasRange = false;
    if (range && Number.isFinite(Number(range.start)) && Number.isFinite(Number(range.end)) && Number(range.end) > Number(range.start)) {
      meta = selectionFromRange(sourceText, Number(range.start), Number(range.end));
      hasRange = true;
    }
    this.setSelection({
      kind: "markdown", id, path: filePath, text: sel.text,
      startLine: meta.startLine, endLine: meta.endLine, startColumn: meta.startColumn, endColumn: meta.endColumn,
      blockRelative: hasRange || blockRelative,
    }, cx);
  }

  pollTextSelection(cx) {
    if (checking() || !this.file || !this.code) {
      if (!this.code && this.selection?.kind === "editor") this.scheduleSelectionClear(cx);
      return;
    }
    if (window()?.visible === false) return;
    let range;
    try { range = this.code.selected_range(); } catch { return; }
    const start = Number(range?.start) || 0, end = Number(range?.end) || 0;
    const key = `${this.file}|${start}|${end}`;
    if (key === this.selectionKey) return;
    this.selectionKey = key;
    if (end <= start) {
      if (this.selection?.kind === "editor") this.scheduleSelectionClear(cx);
      return;
    }
    let value = "";
    try { value = this.code.value(); } catch { return; }
    const text = value.slice(start, end);
    if (!text.trim()) {
      if (this.selection?.kind === "editor") this.scheduleSelectionClear(cx);
      return;
    }
    const meta = selectionFromRange(value, start, end);
    this.setSelection({
      kind: "editor", path: this.file, text,
      startLine: meta.startLine, endLine: meta.endLine, startColumn: meta.startColumn, endColumn: meta.endColumn,
      blockRelative: false,
    }, cx);
  }

  activeSelection() {
    if (!this.file) return null;
    if (this.doc?.kind === "log" && this.logSelected !== null && this.doc.lines?.[this.logSelected] !== undefined) {
      const line = this.doc.lines[this.logSelected];
      return {
        kind: "log", path: this.file, text: line || " ",
        startLine: this.logSelected + 1, endLine: this.logSelected + 1,
        startColumn: 1, endColumn: (line?.length ?? 0) + 1, blockRelative: false,
      };
    }
    if (this.selection && this.selection.path === this.file && this.selection.text) return this.selection;
    return null;
  }

  dismissSelection(cx) {
    this.clearSelectionState();
    this.logSelected = null;
    cx.notify();
  }

  selectionBar(t, selection) {
    const lines = selectionLineCount(selection);
    const summary = `${lines} line${lines === 1 ? "" : "s"} selected`;
    const notice = this.selectionNotice;
    const label = notice ? notice.text : summary;
    const labelColor = notice ? (notice.error ? t.ansi1 : t.muted) : t.muted;
    const busy = Boolean(this.selectionBusy || this.agentBusy);
    return h_flex().id("files-selection-bar").h(30).flex_none().px(8).gap(8).items_center().border_t(1).border_color(t.border).bg(t.surface)
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(labelColor).child(label))
      .child(div().id("files-ask-agent").h(22).px(8).flex_none().flex().items_center().justify_center().rounded(5)
        .text_size(11.5).font_medium().text_color(busy ? t.dim : t.accent_foreground).bg(busy ? t.raised : t.accent)
        .when(!busy, (el) => el.cursor_pointer().hover((s) => s.opacity(0.9)).on_click((_e, cx) => this.askAgent(cx)))
        .tooltip(busy ? "Filling agent terminal…" : "Insert selection context into an agent terminal in this tab (no Enter)")
        .accessibility_label("Ask agent with selection context")
        .child(busy ? "Filling…" : "Ask agent →"))
      .child(div().id("files-selection-dismiss").w(20).h(20).flex_none().flex().items_center().justify_center().rounded(4)
        .cursor_pointer().text_size(12).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .accessibility_label("Dismiss selection")
        .on_click((_e, cx) => this.dismissSelection(cx))
        .child("×"));
  }

  askAgent(cx) {
    // One paste run at a time: a second click must not capture the first
    // run's prompt as "previous" or paste twice.
    if (this.agentBusy || this.selectionBusy) return;
    const selection = this.activeSelection();
    if (!selection) return;
    const target = pickAgentTarget(agents(), focused(), spaces(), this.lastAgentAddress);
    if (!target) {
      this.selectionNotice = { text: "No agent terminal in this tab", error: true };
      notify({ title: "Ask agent", body: "No agent terminal found in this tab", level: "warning" });
      cx.notify();
      return;
    }
    const prompt = buildSelectionPrompt({ ...selection, root: this.root });
    this.deliverAgentPrompt(prompt, target, cx, { kind: "selection" });
  }

  // A path-only handoff for "read this file", without requiring a selection.
  // With unsaved text the normal save flow runs first, so the agent never
  // receives a path that would resolve to stale disk contents.
  sendFilePath(cx) {
    if (!this.file || this.agentBusy || this.selectionBusy || this.saving) return;
    if (this.hasUnsaved()) {
      this.saveNotice = null;
      this.pendingAction = {
        label: "sending this file path",
        run: (ncx) => this.sendFilePathNow(ncx),
        kind: "send-path",
      };
      this.saveFile(cx);
      return;
    }
    this.sendFilePathNow(cx);
  }

  sendFilePathNow(cx) {
    if (!this.file || this.agentBusy || this.selectionBusy) return;
    const target = pickAgentTarget(agents(), focused(), spaces(), this.lastAgentAddress);
    if (!target) {
      notify({ title: "Send path", body: "No agent terminal found in this tab", level: "warning" });
      cx.notify();
      return;
    }
    // this.on is the machine where the file lives; the same tab's agent is there.
    const prompt = buildPathPrompt({ path: this.file, root: this.root, machine: this.on });
    this.deliverAgentPrompt(prompt, target, cx, { kind: "path" });
  }

  deliverAgentPrompt(prompt, target, cx, { kind = "selection" } = {}) {
    if (this.agentBusy || this.selectionBusy) return;
    const isSelection = kind === "selection";
    const name = target.title || target.program?.name || target.app || target.address;
    let previous;
    try { previous = cx.read_from_clipboard?.(); } catch { previous = undefined; }
    const runId = ++this.agentSeq;
    this.agentBusy = true;
    this.selectionBusy = true;
    this.agentClipboard = { previous, prompt };
    if (isSelection) {
      this.selectionGen = (this.selectionGen || 0) + 1;
      this.selectionNotice = { text: `Filling ${name}…`, error: false };
    }
    cx.notify();
    cx.spawn(async (cx) => {
      let failure = null, wrote = false;
      try {
        cx.write_to_clipboard(prompt);
        wrote = true;
        run("pane.focus", { terminal: target.address });
        await cx.sleep(60);
        if (this.agentSeq !== runId || !this.agentBusy) return;
        run("terminal.paste", {});
        await cx.sleep(200);
      } catch (e) { failure = e; }
      // close() (or a newer run) already cleaned up and restored the clipboard.
      if (this.agentSeq !== runId) return;
      this.agentBusy = false;
      this.selectionBusy = false;
      this.agentClipboard = null;
      let current;
      try { current = cx.read_from_clipboard?.(); } catch { current = undefined; }
      const restoreText = wrote ? clipboardRestore(previous, current, prompt) : null;
      if (restoreText !== null) {
        try { cx.write_to_clipboard(restoreText); } catch { /* best effort */ }
      }
      if (failure) {
        const reason = errText(failure, "unknown error");
        const title = isSelection ? "Ask agent failed" : "Send path failed";
        if (isSelection) this.selectionNotice = { text: `${title}: ${reason}`, error: true };
        notify({ title, body: reason, level: "error" });
        cx.notify();
        return;
      }
      if (isSelection) {
        this.clearSelectionState();
        this.logSelected = null;
      } else {
        this.selectionNotice = null;
      }
      const suffix = restoreText === null && current === prompt ? " Context is on the clipboard." : "";
      notify({
        title: "Files Studio",
        body: `${isSelection ? "Selection context" : "File path"} pasted into ${name}. Add your instruction there (not submitted).${suffix}`,
        level: "success",
      });
      cx.notify();
    });
  }

  loadingMsg(t) {
    const title = this.fileKind === "pdf" ? "Rendering pages…" : this.fileKind === "image" ? "Loading image…" : "Opening file…";
    return this.emptyNote(t, title, baseName(this.file ?? ""));
  }

  emptyFileEditCard(t) {
    return v_flex().id("files-empty-edit").flex_1().min_h(0).p(16).gap(8).items_start()
      .child(div().text_size(12.5).text_color(t.muted).child("Empty file — nothing to show"))
      .child(div().text_size(11.5).text_color(t.dim).child(baseName(this.file ?? "")))
      .child(this.actionButton(t, "files-edit-empty", "Create file content", true, (_e, cx) => this.startEmptyEdit(cx), true));
  }

  renderLargeFileGate(t) {
    const info = this.largeFile;
    const name = baseName(this.file ?? "");
    const button = (id, label, handler, primary = false) => div().id(id).h(28).px(12).flex_none().flex().items_center().justify_center()
      .rounded(6).cursor_pointer().text_size(11.5)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .bg(primary ? t.solid : t.raised).border_1().border_color(primary ? t.solid : t.border)
      .hover((s) => s.opacity(0.9)).on_click(handler).child(label);
    return v_flex().id("files-large-gate").flex_1().min_h(0).items_center().justify_center().p(16)
      .child(v_flex().w_full().max_w(440).p(16).gap(8).rounded(10).bg(t.surface).border_1().border_color(t.border)
        .child(h_flex().gap(7).items_center()
          .child(svg("mods/files-studio/file.svg").size(16).flex_none().text_color(t.ansi3))
          .child(div().text_size(13).font_semibold().text_color(t.foreground).child("Large file")))
        .child(div().text_size(11.5).text_color(t.muted).child(`${name} · ${formatBytes(info.bytes)} · ${formatCount(info.lines)} lines`))
        .child(div().text_size(11.5).text_color(t.dim).child("Preview paused to protect memory and performance."))
        .child(h_flex().gap(8).items_center().pt(2)
          .child(button("files-large-show", "Show first 400,000 chars", (_e, cx) => this.approveLarge(cx), true))
          .when(Boolean(this.root), (el) => el.child(button("files-large-search", "Search", (_e, cx) => this.openProjectSearch())))
          .child(div().text_size(10.5).text_color(t.dim).child(`Auto-preview limit ${formatBytes(MAX_AUTO_TEXT_BYTES)}`))));
  }

  body(t, font) {
    if (this.fileError) return this.emptyNote(t, this.fileError, this.file ? baseName(this.file) : "", true);
    if (this.emptyFile) {
      if (canStartEmptyEdit(this.fileKind, { logFile: this.logFile })) return this.emptyFileEditCard(t);
      return this.emptyNote(t, "Empty file — nothing to show", this.file ? baseName(this.file) : "");
    }
    if (this.largeFile) return this.renderLargeFileGate(t);
    const kind = this.fileKind;
    if (kind === "code" && this.logFile) {
      if (this.doc?.kind === "log") return this.renderLog(t, font);
      if (this.loadingFile || !this.doc) return this.loadingMsg(t);
    }
    if (kind === "code" || this.mode === "source") {
      if (this.code) return Editor.new(this.code).font_family(font.font_family ?? "monospace").text_size(Number(font.font_size) || 13).flex_1().min_h(0);
      if (this.loadingFile || !this.doc) return this.loadingMsg(t);
      return this.emptyNote(t, "Source unavailable", baseName(this.file ?? ""));
    }
    if (!this.doc) return this.loadingMsg(t);
    if (kind === "markdown") return this.renderMarkdownView(t, font);
    if (kind === "csv") return this.renderTable(t, font);
    if (kind === "json") return this.renderJson(t, font);
    if (kind === "image") return this.renderImage(t);
    if (kind === "pdf") return this.renderPdf(t);
    return this.emptyNote(t, "Nothing to preview", baseName(this.file ?? ""));
  }

  markdownImage(t, block, entry, availW, availH, index) {
    if (entry && entry.status === "ok") {
      let dims = entry.width && entry.height ? fitImageSize(entry.width, entry.height, availW, availH) : null;
      if (!dims) { const w = Math.min(availW, 480); dims = { width: w, height: Math.round(w * 0.6) }; }
      let frame = div().rounded(6).overflow_hidden().border_1().border_color(t.border).child(image(entry.rel).w(dims.width).h(dims.height).flex_none());
      if (block.link && /^https?:\/\//i.test(block.link)) {
        frame = div().id(`files-md-img-${this.file}-${index}`).cursor_pointer().on_click((_e, cx) => cx.open_url(block.link)).child(frame);
      }
      return v_flex().flex_none().px(0).py(6).gap(3).items_start().child(frame)
        .when(Boolean(block.alt), (el) => el.child(div().text_size(11).text_color(t.dim).child(block.alt)));
    }
    const label = block.alt || block.src || "Image";
    const loading = entry?.status === "loading";
    const reason = loading ? "Loading image…" : (entry?.error || "Image not available");
    return v_flex().flex_none().px(0).py(6).child(v_flex().p(9).gap(2).rounded(7).bg(t.raised).border_1().border_color(t.border)
      .child(div().text_size(12).text_color(t.muted).child(label))
      .child(div().text_size(11).text_color(t.dim).child(reason)));
  }

  logColor(t, kind) {
    return t[logTokenThemeKey(kind)] ?? t.foreground;
  }

  logRow(line, index, t, gutter, rowHeight, fontSize) {
    const selected = this.logSelected !== null ? this.logSelected === index : this.doc?.targetLine === index + 1;
    const tokens = tokenizeLogLine(line);
    return h_flex().w_full().h(rowHeight).flex_none().items_center()
      .when(selected, (el) => el.bg(t.selected))
      .child(div().w(gutter).flex_none().pr(10).text_right().text_size(Math.max(9.5, fontSize - 2.5)).text_color(t.dim).child(String(index + 1)))
      .child(h_flex().flex_1().min_w(0).items_center().overflow_hidden()
        .when(tokens.length === 0, (el) => el.child(div().text_size(fontSize).text_color(t.foreground).child(" ")))
        .children(tokens.map((tok) => div().flex_none().whitespace_nowrap().text_size(fontSize)
          .text_color(this.logColor(t, tok.kind))
          .when(["info", "warn", "error", "debug", "trace"].includes(tok.kind), (el) => el.font_medium())
          .child(tok.text))));
  }

  renderLog(t, font) {
    const doc = this.doc;
    const fontSize = Math.max(11.5, Number(font.font_size) || 13);
    const mono = font.font_family ?? "monospace";
    const rowHeight = Math.max(16, Math.ceil(fontSize * 1.55));
    const gutter = Math.ceil(String(Math.max(1, doc.lines.length)).length * fontSize * 0.64) + 18;
    const width = Math.max(300, Math.ceil(Math.min(doc.maxColumns, 1200) * fontSize * 0.64 + gutter + 24));
    return div().id("files-log").flex_1().min_h(0).relative().font_family(mono).text_size(fontSize)
      .child(div().id("files-log-x").size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(width).h_full()
          .child(v_virtual_list("files-log-list", doc.lines.length, rowHeight, (i) => String(i),
            (range) => doc.lines.slice(range.start, range.end).map((line, k) => this.logRow(line, range.start + k, t, gutter, rowHeight, fontSize)))
            .size_full().track_scroll(this.logScroll)
            .on_item_click((key, cx) => {
              const index = Number(key);
              if (!Number.isInteger(index) || !this.doc || this.doc.kind !== "log") return;
              this.logSelected = this.logSelected === index ? null : index;
              this.selectionNotice = null;
              this.selection = null;
              this.selectionGen = (this.selectionGen || 0) + 1;
              cx.notify();
            }))))
      .child(Scrollbar.vertical("files-log-list").viewport_from_layout().absolute().inset_0());
  }

  copyFenceCode(block, index, cx) {
    const code = String(block?.code ?? "");
    try { cx.write_to_clipboard(code); } catch { /* clipboard may be unavailable */ }
    const key = fenceCopyKey(this.file, index);
    this.copiedFence = key;
    const gen = ++this.copiedFenceGen;
    cx.notify();
    cx.timer.after(1400, (ncx) => {
      if (this.copiedFenceGen !== gen || this.copiedFence !== key) return;
      this.copiedFence = null;
      ncx.notify();
    });
  }

  fenceHeader(t, block, index) {
    const lang = block.lang || "code";
    const copied = this.copiedFence === fenceCopyKey(this.file, index);
    return h_flex().id(`files-fence-head-${this.file}-${index}`).h(24).flex_none().px(10).gap(6).items_center()
      .bg(t.raised).border_b(1).border_color(t.border)
      .child(div().w(6).h(6).flex_none().rounded(3).bg(t.ansi2))
      .child(div().flex_none().text_size(10.5).text_color(t.muted).child(lang))
      .child(div().flex_1())
      .child(div().id(`files-fence-copy-${this.file}-${index}`).h(18).px(6).flex_none().flex().items_center().justify_center().rounded(4)
        .cursor_pointer().text_size(10.5).text_color(copied ? t.ansi2 : t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(copied ? "Copied to clipboard" : "Copy code")
        .accessibility_label(copied ? "Copied" : `Copy ${lang} block`)
        .on_click((_e, cx) => { cx.stop_propagation(); this.copyFenceCode(block, index, cx); })
        .child(copied ? "Copied" : "Copy"));
  }

  renderFence(t, font, block, index) {
    const size = Math.max(11.5, (Number(font.font_size) || 14) - 2.2);
    const mono = font.font_family ?? "monospace";
    const header = this.fenceHeader(t, block, index);
    if (!block.editor) {
      return v_flex().flex_none().mx(0).my(8).rounded(8).overflow_hidden().border_1().border_color(t.border).bg(t.surface)
        .child(header)
        .child(div().px(10).py(8).font_family(mono).text_size(size).text_color(t.foreground).child(block.code || ""));
    }
    const height = fenceHeight(block.code || "", size, 20000);
    return v_flex().id(`files-fence-${this.file}-${index}`).flex_none().mx(0).my(8).rounded(8).overflow_hidden()
      .border_1().border_color(t.border).bg(t.surface)
      .child(header)
      .child(Editor.new(block.editor).font_family(mono).text_size(size).h(height).w_full().flex_none());
  }

  markdownFontSize(_font) {
    return markdownBodyTypography().size;
  }

  // --- Markdown outline sidebar ---------------------------------------------

  markdownOutline() {
    if (this.fileKind !== "markdown" || this.mode !== "preview") return [];
    if (!this.doc || this.doc.kind !== "markdown") return [];
    return buildMarkdownOutline(this.doc.blocks, { maxLevel: 3 });
  }

  filteredOutline(outline) {
    const query = String(this.outlineQuery ?? "").trim().toLowerCase();
    if (!query) return outline;
    const words = query.split(/\s+/).filter(Boolean);
    return outline.filter((item) => {
      const text = String(item.text ?? "").toLowerCase();
      return words.every((word) => text.includes(word));
    });
  }

  toggleOutline(cx) {
    if (this.mode !== "preview" || this.markdownOutline().length < 2) return;
    this.outlineOpen = !this.outlineOpen;
    this.outlineJump = null;
    this.writePref(OUTLINE_KEY, this.outlineOpen);
    cx.notify();
  }

  // Called directly from the sidebar click: scroll the already-rendered
  // preview without changing Files view state. That keeps a heading jump
  // cheap—important for long documents and Herdr's 50 ms redraw budget.
  jumpToOutline(item) {
    const target = findOutlineEntry(this.markdownOutline(), item?.blockIndex);
    if (!target) return;
    try { this.mdScroll.scroll_to_item(target.childIndex); } catch { /* layout may still be settling */ }
  }

  outlineSidebar(t, outline, width) {
    const visible = this.filteredOutline(outline);
    const rows = visible.map((item) => h_flex().id(`files-outline-item-${item.blockIndex}`).h(27).w_full().flex_none()
      .pl(8 + Math.max(0, item.level - 1) * 13).pr(8).gap(6).items_center().rounded(5)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); this.jumpToOutline(item); })
      .child(div().flex_1().min_w(0).truncate().text_size(item.level === 1 ? 12.5 : 12)
        .when(item.level === 1, (el) => el.font_medium())
        .text_color(item.level === 1 ? t.foreground : t.muted).child(item.text)));
    return v_flex().id("files-outline").w(width).flex_none().h_full().min_h(0).border_r(1).border_color(t.border).bg(t.surface)
      .child(h_flex().id("files-outline-head").h(32).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().text_size(11.5).font_medium().text_color(t.foreground).child("Outline"))
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim)
          .child(`${outline.length} section${outline.length === 1 ? "" : "s"}`))
        .child(div().id("files-outline-hide").w(20).h(20).flex_none().flex().items_center().justify_center().rounded(4)
          .cursor_pointer().text_size(13).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Hide outline").accessibility_label("Hide outline")
          .on_click((_e, cx) => { cx.stop_propagation(); this.toggleOutline(cx); }).child("‹")))
      .child(h_flex().id("files-outline-filter").h(34).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/files-studio/search.svg").size(12).flex_none().text_color(t.dim))
        .child(Input.new(this.outlineInput).flex_1().min_w(0).h(26).text_size(11.5).text_color(t.foreground)))
      .when(visible.length > 0, (el) => el.child(v_flex().id("files-outline-list").flex_1().min_h(0).overflow_y_scrollbar()
        .py(6).px(4).gap(1).children(rows)))
      .when(visible.length === 0, (el) => el.child(div().px(10).py(12).text_size(11).text_color(t.dim).child("No matching sections")));
  }

  renderMarkdownView(t, font) {
    const outline = this.markdownOutline();
    const width = this.size?.width ?? 420;
    if (!this.outlineOpen || outline.length < 2 || width < 560) return this.renderMarkdown(t, font);
    const sidebarW = Math.max(168, Math.min(218, Math.floor(width * 0.27)));
    return h_flex().id("files-md-layout").flex_1().min_h(0).w_full()
      .child(this.outlineSidebar(t, outline, sidebarW))
      .child(this.renderMarkdown(t, font, Math.max(220, width - sidebarW)));
  }

  renderMathBlock(t, font, block, index) {
    if (block.rel && block.width && block.height) {
      const maxW = Math.max(120, Math.min(MD_MAX_WIDTH, this.size?.width ?? 400) - MD_PAD_X * 2);
      const dims = fitImageSize(block.width, block.height, maxW, 4000) ?? { width: maxW, height: 80 };
      return h_flex().id(`files-md-math-${this.file}-${index}`).flex_none().w_full().justify_center().my(8)
        .child(div().w(dims.width).h(dims.height).flex_none().overflow_hidden().child(image(block.rel).size_full()));
    }
    if (!block.rel && !block.error && this.doc?.mathPending) {
      return v_flex().id(`files-md-math-${this.file}-${index}`).flex_none().w_full().my(8).items_center()
        .child(v_flex().w_full().max_w(680).p(8).gap(2).rounded(7).bg(t.raised).border_1().border_color(t.border)
          .child(div().text_size(12).text_color(t.muted).child(replaceMathWithUnicode(block.raw || `$$${block.tex}$$`)))
          .child(div().text_size(10).text_color(t.dim).child("Rendering formula…")));
    }
    return v_flex().id(`files-md-math-${this.file}-${index}`).flex_none().w_full().my(8).items_center()
      .child(v_flex().w_full().max_w(680).p(10).gap(4).rounded(7).bg(t.raised).border_1().border_color(t.border)
        .child(div().text_size(10.5).text_color(t.ansi3).child("Formula unavailable"))
        .child(div().font_family(font.font_family ?? "monospace").text_size(12).text_color(t.muted).child(block.raw || `$$${block.tex}$$`))
        .when(Boolean(block.error), (el) => el.child(div().text_size(10).text_color(t.dim).child(String(block.error)))));
  }

  renderMarkdownInline(t, font, segments, id, colWidth) {
    const body = markdownBodyTypography();
    const size = body.size;
    const lineHeight = body.lineHeightCss;
    const maxChars = Math.max(14, Math.floor(Math.max(80, colWidth || MD_MAX_WIDTH) / Math.max(5, size * 0.52)));
    const spacePx = Math.max(3, Math.round(size * 0.28));
    const maxMathW = Math.max(40, Math.floor((colWidth || MD_MAX_WIDTH) - 2));
    const file = this.file;
    const onLink = (url, cx) => this.openLink(url, cx);
    const items = [];
    let pendingSpace = false, mathIndex = 0, textIndex = 0;

    const addText = (source, html, spaceBefore) => {
      const textId = `${id}-t${textIndex++}`;
      let node = TextView.html(textId, html).flex_none().max_w(colWidth || MD_MAX_WIDTH).selectable(true)
        .text_size(size).line_height(lineHeight).text_color(t.foreground)
        .on_link_click(onLink)
        .on_selection_change((sel, cx) => this.onTextSelection(textId, source, file, false, sel, cx));
      if (spaceBefore) node = node.ml(spacePx);
      items.push(node);
    };
    const addMath = (math, spaceBefore) => {
      if (math && math.rel && math.width && math.height) {
        const dims = inlineMathDisplaySize(math.width, math.height, size, maxMathW);
        let node = h_flex().id(`${id}-m${mathIndex++}`).flex_none().items_center();
        if (spaceBefore) node = node.ml(spacePx);
        items.push(node.child(div().w(dims.width).h(dims.height).flex_none().child(image(math.rel).size_full())));
      } else {
        const html = `<span>${inlineMathFallbackHtml(math?.tex ?? "")}</span>`;
        addText(math?.raw ?? math?.tex ?? "", html, spaceBefore);
      }
    };
    for (const seg of segments) {
      if (seg.type === "math") {
        addMath(seg.math, pendingSpace);
        pendingSpace = false;
      } else if (seg.type === "text") {
        const res = markdownInlineRuns(seg.text, { maxChars });
        let incoming = pendingSpace || res.leadingSpace;
        for (const run of res.runs) {
          const spaceBefore = incoming || run.spaceBefore;
          incoming = false;
          if (run.type === "math") addMath(run, spaceBefore);
          else addText(run.source, run.html, spaceBefore);
        }
        pendingSpace = res.runs.length ? Boolean(res.trailingSpace) : Boolean(incoming || res.trailingSpace);
      }
    }
    return h_flex().id(`${id}-row`).w_full().min_w(0).flex_wrap().items_center()
      .gap_y(Math.max(2, Math.round(size * 0.28))).py(1).children(items);
  }

  renderMarkdownProse(t, font, text, id, colWidth = MD_MAX_WIDTH, segments = null) {
    const body = markdownBodyTypography();
    const size = body.size;
    const lineHeight = body.lineHeightCss;
    const file = this.file;
    const onLink = (url, cx) => this.openLink(url, cx);
    const onSelection = (sel, cx) => this.onTextSelection(id, text, file, false, sel, cx);
    if (segments && segments.some((seg) => seg.type === "math")) {
      return this.renderMarkdownInline(t, font, segments, id, colWidth);
    }
    if (isSimpleMarkdownParagraph(text)) {
      const html = markdownInlineToHtml(text);
      if (/<(strong|em)>/.test(html)) {
        return v_flex().flex_none().w_full().min_w(0).py(1).child(
          TextView.html(id, html).flex_none().w_full().selectable(true).text_size(size).line_height(lineHeight)
            .text_color(t.foreground).on_link_click(onLink).on_selection_change(onSelection));
      }
    }
    const plain = replaceMathWithUnicode(text);
    const selectionSource = plain === text ? text : plain;
    return v_flex().flex_none().w_full().min_w(0).py(1).child(
      TextView.markdown(id, plain).flex_none().w_full().selectable(true).scrollable(false)
        .text_size(size).line_height(lineHeight).text_color(t.foreground).on_link_click(onLink)
        .on_selection_change((sel, cx) => this.onTextSelection(id, selectionSource, file, false, sel, cx)));
  }

  renderMarkdownHeading(t, font, block, index) {
    const typo = markdownHeadingTypography(block.level);
    const size = typo.size;
    const lineHeight = typo.lineHeightCss;
    const color = t[headingThemeKey(block.level)] ?? t.foreground;
    const topPad = typo.topPad;
    const bottomPad = typo.bottomPad;
    const file = this.file;
    const id = `files-md-${file}-${index}`;
    return v_flex().id(`files-md-head-${file}-${index}`).flex_none().w_full().min_w(0).pt(topPad).pb(bottomPad)
      .when(block.level <= 2, (el) => el.border_b(1).border_color(t.border))
      .child(TextView.markdown(id, block.raw).flex_none().w_full().selectable(true).scrollable(false)
        .text_size(size).line_height(lineHeight).text_color(color).font_semibold()
        .on_link_click((url, cx) => this.openLink(url, cx))
        .on_selection_change((sel, cx) => this.onTextSelection(id, block.raw, file, true, sel, cx)));
  }

  renderMarkdownBlock(t, font, doc, block, index, colWidth, availW, availH) {
    if (block.type === "text") {
      return this.renderMarkdownProse(t, font, block.text, `files-md-${this.file}-${index}`, colWidth, block.segments ?? null);
    }
    if (block.type === "heading") return this.renderMarkdownHeading(t, font, block, index);
    if (block.type === "image") return this.markdownImage(t, block.block, doc.images[block.entryIndex], availW, availH, index);
    if (block.type === "fence") return this.renderFence(t, font, block, index);
    if (block.type === "math-display") return this.renderMathBlock(t, font, block, index);
    return null;
  }

  renderMarkdown(t, font, widthOverride = null) {
    const doc = this.doc;
    const colWidth = Math.max(120, Math.min(MD_MAX_WIDTH, widthOverride ?? this.size?.width ?? 400) - MD_PAD_X * 2);
    const availW = colWidth;
    const availH = Math.max(100, this.contentHeight() - 16);
    const readingFont = markdownReadingFont(font, t);
    // Direct children of the scroll area are the rendered blocks (one wrapper
    // per renderable block) so the outline can scroll_to_item(childIndex).
    const children = [];
    doc.blocks.forEach((block, i) => {
      if (!markdownBlockRenders(block)) return;
      const node = this.renderMarkdownBlock(t, font, doc, block, i, colWidth, availW, availH);
      if (!node) return;
      children.push(v_flex().flex_none().w_full().max_w(MD_MAX_WIDTH).px(MD_PAD_X).child(node));
    });
    if (!children.length) {
      children.push(v_flex().flex_none().w_full().max_w(MD_MAX_WIDTH).px(MD_PAD_X)
        .child(this.emptyNote(t, "Empty Markdown file", "Nothing to preview yet.")));
    }
    return v_flex().id("files-markdown").flex_1().min_h(0).overflow_y_scrollbar().items_center().py(12).gap(8)
      .font_family(readingFont).track_scroll(this.mdScroll).children(children);
  }

  renderTable(t, font) {
    const doc = this.doc;
    if (!doc.rows.length) return this.emptyNote(t, "Empty file", baseName(this.file ?? ""));
    const gutter = 44, mono = font.font_family ?? "monospace", size = Math.max(11, (Number(font.font_size) || 14) - 2);
    const tableW = gutter + doc.widths.reduce((a, b) => a + b, 0);
    const totalData = Math.max(0, doc.rows.length - 1);
    const visible = Math.max(0, Math.min(totalData, doc.visibleRows ?? totalData));
    const cell = (value, i, color) => div().w(doc.widths[i] ?? 80).min_w(0).flex_none().px(8).py(3).truncate().text_color(color).child(value ?? "");
    const header = h_flex().w(tableW).h(26).flex_none().bg(t.raised).border_b(1).border_color(t.border)
      .child(div().w(gutter).flex_none().px(8).text_size(11).text_color(t.dim).child("#"))
      .children(Array.from({ length: doc.cols }, (_, i) => cell(doc.rows[0]?.[i] ?? "", i, t.foreground).font_medium()));
    const rows = doc.rows.slice(1, 1 + visible).map((row, r) => h_flex().id(`files-csv-r-${r}`).w(tableW).h(24).flex_none().border_b(1).border_color(t.border)
      .child(div().w(gutter).flex_none().px(8).text_size(11).text_color(t.dim).child(String(r + 1)))
      .children(Array.from({ length: doc.cols }, (_, i) => cell(row[i] ?? "", i, t.muted))));
    const notes = [];
    notes.push(visible < totalData ? `first ${formatCount(visible)} of ${formatCount(totalData)} data rows` : `${formatCount(totalData)} data rows`);
    if (doc.rowsTruncated) notes.push(`file parsing capped at ${formatCount(totalData)} rows`);
    if (doc.colsTruncated) notes.push(`first ${doc.cols} columns`);
    let footer = h_flex().flex_none().gap(8).items_center().p(8)
      .child(div().text_size(11).text_color(t.dim).child(`Showing ${notes.join(" · ")}`));
    if (visible < totalData) {
      const remaining = Math.min(CSV_PAGE_ROWS, totalData - visible);
      footer = footer.child(div().id("files-csv-more").px(8).py(3).rounded(5).flex_none().cursor_pointer().text_size(11)
        .text_color(t.foreground).bg(t.raised).border_1().border_color(t.border).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (!this.doc || this.doc.kind !== "csv") return;
          const total = Math.max(0, this.doc.rows.length - 1);
          this.doc.visibleRows = nextCsvPage(this.doc.visibleRows ?? total, total, CSV_PAGE_ROWS);
          cx.notify();
        })
        .child(`Show ${remaining} more rows`));
    }
    return v_flex().id("files-csv").flex_1().min_h(0).overflow_scrollbar().font_family(mono).text_size(size)
      .child(v_flex().w(tableW).flex_none().children([header, ...rows]))
      .child(footer);
  }

  renderJson(t, font) {
    const doc = this.doc;
    if (doc.error) {
      return v_flex().id("files-json-error").flex_1().min_h(0).p(16).gap(4).items_start()
        .child(div().text_size(12.5).text_color(t.blocked).child("Invalid JSON"))
        .child(div().w_full().min_w(0).text_size(11.5).text_color(t.muted).child(doc.error))
        .child(div().text_size(11).text_color(t.dim).child("Switch to Source to read the raw file."));
    }
    const mono = font.font_family ?? "monospace", size = Math.max(11, (Number(font.font_size) || 14) - 2);
    const walked = flattenJsonLimited(doc.value, doc.expanded, { limit: JSON_ROWS });
    const rows = walked.rows;
    const elements = rows.map((row) => {
      const container = row.kind === "object" || row.kind === "array";
      const valueColor = row.kind === "string" ? t.ansi2 : row.kind === "number" ? t.ansi1 : row.kind === "boolean" ? t.ansi6 : row.kind === "null" ? t.dim : t.dim;
      const children = [div().w(12).flex_none().text_size(10).text_color(t.dim).child(container ? (row.open ? "▾" : "▸") : "")];
      if (row.key !== null && row.key !== undefined) {
        children.push(div().max_w(180).truncate().text_color(row.depth === 0 ? t.foreground : t.ansi4).child(String(row.key)));
        children.push(div().text_color(t.dim).child(":"));
      }
      children.push(div().flex_1().min_w(0).truncate().text_color(valueColor).child(row.text));
      return h_flex().id(`files-json-${this.file}-${row.path || "/"}`).w_full().h(22).flex_none().items_center().gap(4)
        .pl(8 + row.depth * 14).pr(8)
        .when(container, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => {
          if (!this.doc) return;
          this.doc.expanded = toggleJsonDeep(this.doc.value, this.doc.expanded, row.path);
          cx.notify();
        }))
        .children(children);
    });
    if (walked.truncated) {
      elements.push(div().p(8).text_size(11).text_color(t.dim).child(`Showing first ${rows.length} nodes — collapse branches or open Source for the rest`));
    }
    return v_flex().id("files-json").flex_1().min_h(0).overflow_y_scrollbar().font_family(mono).text_size(size)
      .py(6).children(elements);
  }

  renderImage(t) {
    const doc = this.doc;
    if (doc.error) return this.emptyNote(t, doc.error, baseName(this.file ?? ""), true);
    const availW = Math.max(80, (this.size?.width ?? 400) - 24);
    const availH = Math.max(80, this.contentHeight() - 20);
    const dims = doc.width && doc.height ? fitImageSize(doc.width, doc.height, availW, availH)
      : { width: Math.min(availW, 480), height: Math.min(availH, 320) };
    // Explicit wrapper size + size_full image (same pattern proven in Theme Studio).
    // An auto-sized wrapper directly inside a centered scroll area did not paint
    // the standalone image; markdownImage's non-scroll flex wrapper did.
    return v_flex().id("files-image").flex_1().min_h(0).items_center().justify_center().p(10)
      .child(div().w(dims.width).h(dims.height).flex_none().rounded(6).overflow_hidden()
        .border_1().border_color(t.border)
        .child(image(doc.rel).size_full()));
  }

  renderPdf(t) {
    const doc = this.doc;
    if (doc.error) return this.emptyNote(t, doc.error, baseName(this.file ?? ""), true);
    const availW = Math.max(160, (this.size?.width ?? 400) - 28);
    const availH = Math.max(160, this.contentHeight() - 20);
    const items = doc.pages.map((p) => {
      const dims = p.width && p.height ? fitImageSize(p.width, p.height, availW, Math.max(availH, Math.round(availW * 1.5)))
        : { width: availW, height: Math.round(availW * 1.3) };
      return v_flex().id(`files-pdf-page-${p.page}`).flex_none().items_center().gap(3)
        .child(div().w(dims.width).h(dims.height).flex_none().rounded(4).overflow_hidden()
          .border_1().border_color(t.border).child(image(p.rel).size_full()))
        .child(div().text_size(11).text_color(t.dim).child(`Page ${p.page}`));
    });
    if (doc.loadingMore) items.push(div().py(8).text_size(11).text_color(t.dim).child("Rendering more pages…"));
    if (doc.nextError) items.push(div().p(6).text_size(11.5).text_color(t.blocked).child(doc.nextError));
    if (doc.pages.length > 0 && (doc.nextIndex ?? doc.pages.length) < doc.total && !doc.loadingMore) {
      items.push(div().id("files-pdf-more").px(12).py(5).rounded(6).bg(t.raised).border_1().border_color(t.border)
        .cursor_pointer().hover((s) => s.bg(t.hover)).text_size(12).text_color(t.foreground)
        .on_click((_e, cx) => this.loadMorePdf(cx))
        .child(`Load more pages (${doc.total - doc.pages.length} left)`));
    }
    if (!doc.pages.length) items.push(div().p(12).text_size(12).text_color(t.muted).child("No pages to show"));
    return v_flex().id("files-pdf").flex_1().min_h(0).overflow_y_scrollbar().p(10).gap(10).items_center().children(items);
  }

  treeRow(row, t) {
    const mark = this.marks[under(this.root, row.path)];
    const accent = row.dir ? t.muted : (t[fileAccentToken(row.path)] ?? t.muted);
    return h_flex().id(`file-${row.path}`).w_full().h(27).flex_none().pl(10 + row.depth * 15).pr(8).gap(6).items_center().rounded(6)
      .when(this.highlightPath === row.path, el => el.bg(t.selected))
      .cursor_pointer().hover(s => s.bg(t.hover))
      .accessibility_label(row.name)
      .child(row.dir ? svg(`mods/files-studio/chevron-${row.open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim) : div().w(11).flex_none())
      .child(svg(`mods/files-studio/${row.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(row.dir ? (row.open ? t.foreground : t.muted) : accent))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).when(row.dir, el => el.font_medium()).text_color(row.dir ? t.foreground : t.muted).child(row.name))
      .when(Boolean(mark), el => el.child(div().text_size(10.5).font_medium().text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)));
  }

  treeRowClick(path, cx) {
    const entry = treeEntryForPath(this.entries, path);
    if (!entry) return;
    this.highlightPath = null;
    this.navError = null;
    if (entry.dir) this.toggle(path, cx); else this.show(path, cx);
  }

  scheduleThemeRefresh(cx) {
    if (this.themeRefreshScheduled) return;
    mdReadingFontCache = null;
    this.themeRefreshScheduled = true;
    cx.timer.after(0, (ncx) => {
      this.themeRefreshScheduled = false;
      if (!this.file || !this.context) return;
      if (this.editDirty) this.storeDraft();
      const file = this.file;
      const mode = this.mode;
      // Rebuild theme-derived EditorState syntax colors and formula PNGs.
      // Stored draft is restored by _show, so unsaved keystrokes survive.
      this._show(file, ncx, {
        keepMode: true, approvedLarge: this.approvedLargePath === file,
        keepNotice: true, keepPending: true, skipGuard: true,
      });
      if (mode && this.mode !== mode) this.mode = mode;
    });
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const themeStamp = JSON.stringify(t);
    if (!this.themeStamp) this.themeStamp = themeStamp;
    else if (this.themeStamp !== themeStamp) {
      this.themeStamp = themeStamp;
      this.scheduleThemeRefresh(cx);
    }
    const font = settings() ?? {};
    const bare = props()?.bare === true;
    try {
      const live = focused();
      if (live?.terminal) {
        const active = agents().find((agent) => agent.address === live.terminal);
        if (active) this.lastAgentAddress = active.address;
      }
    } catch { /* live data can be briefly unavailable */ }
    if (!this.file && this.revealRow !== null && this.revealNonce !== this.revealedNonce) {
      const nonce = this.revealNonce, row = this.revealRow;
      this.revealedNonce = nonce;
      // ScrollHandle requests are laid out after a frame. Queue the reveal for
      // after the tree (and its new rows) has rendered, not in the middle of it.
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        if (this.file || this.revealNonce !== nonce || this.revealRow !== row) return;
        try { this.treeScroll.scroll_to_item(row); } catch { /* layout can still be settling */ }
      });
    }
    if (this.file && this.doc?.kind === "log" && this.logScrolledDoc !== this.doc) {
      const doc = this.doc;
      this.logScrolledDoc = doc;
      const target = doc.targetLine ? Math.max(0, Math.min(doc.lines.length - 1, doc.targetLine - 1)) : 0;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        if (this.doc !== doc) return;
        try { this.logScroll.scroll_to_item(target, doc.targetLine ? "center" : "top"); } catch { /* list may be settling */ }
      });
    }
    if (this.openFiles.length) {
      const tabKey = `${this.file ?? ""}\u0000${this.openFiles.join("\u0000")}`;
      if (this.tabsScrolledKey !== tabKey) {
        this.tabsScrolledKey = tabKey;
        const index = this.file ? this.openFiles.indexOf(this.file) + 1 : 0;
        cx.spawn(async (cx) => {
          await cx.sleep(0);
          try { this.tabsScroll.scroll_to_item(Math.max(0, index)); } catch { /* strip may be settling */ }
        });
      }
    }
    const treeRows = this.file ? [] : visibleTreeRows(this.entries, this.folders, { limit: TOTAL, maxDepth: 40 });
    return v_flex().id("files").size_full().min_h(0).overflow_hidden().relative().text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onRootKey(e, cx))
      .on_size_change((size, cx) => {
        const z = Number(settings()?.zoom) || 1;
        const width = size.width / z, height = size.height / z;
        if (!this.size || Math.abs(this.size.width - width) > 0.5 || Math.abs(this.size.height - height) > 0.5) {
          this.size = { width, height };
          cx.notify();
        }
      })
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(this.titleBar(t, bare))
      .when(this.openFiles.length > 0, el => el.child(this.tabsStrip(t)))
      .when(!this.file, el => el.child(v_flex().id("files-tree-wrap").flex_1().min_h(0)
        .child(this.explorerHead(t))
        .when(Boolean(this.navError), el => el.child(div().p(8).text_size(11.5).text_color(t.blocked).child(this.navError)))
        .when(Boolean(this.error) && treeRows.length > 0, el => el.child(div().p(8).text_size(11.5).text_color(t.blocked).child(String(this.error))))
        .when(treeRows.length > 0, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).relative()
          .child(v_virtual_list("files-tree-list", treeRows.length, 27, (i) => treeRows[i].path,
            (range) => treeRows.slice(range.start, range.end).map((row) => this.treeRow(row, t)))
            .size_full().track_scroll(this.treeScroll)
            .on_item_click((key, cx) => this.treeRowClick(key, cx)))
          .child(Scrollbar.vertical("files-tree-list").viewport_from_layout().absolute().inset_0())))
        .when(treeRows.length === 0, el => el.child(this.treeEmptyState(t)))
        .when(this.limited, el => el.child(div().px(10).py(6).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), el => el.child(this.fileView(t, font, cx)))
      .when(Boolean(this.downloadDialog), el => el.child(this.downloadDialogOverlay(t, cx)))
  }
}
