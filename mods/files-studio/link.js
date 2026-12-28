// Cmd/Ctrl-click on a terminal file/folder link: show it in the Files Studio
// panel on the right. The click may come from another root or another machine,
// so Files receives an absolute request and jumps its root when needed.
import { layout, home, exec, run, setShared, terminalRows } from "herdr";
import {
  filesLayoutTarget, linkNeedsHome, chooseLinkRequest,
} from "./link-core.js";

const LINK_TIMEOUT = 4000;

async function resolveHome(machine) {
  if (!machine) {
    try { return home() || null; } catch { return null; }
  }
  try {
    const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine, timeout: LINK_TIMEOUT });
    if (r.code !== 0) return null;
    return String(r.stdout ?? "").trim().split("\n").filter(Boolean).pop() || null;
  } catch { return null; }
}

async function pathKind(path, machine) {
  if (!path) return "missing";
  const script = 'if [ -d "$1" ]; then printf dir; elif [ -e "$1" ] || [ -L "$1" ]; then printf file; else printf missing; fi';
  try {
    const r = await exec("sh", ["-c", script, "files-link", path], { on: machine, timeout: LINK_TIMEOUT });
    if (r.code !== 0) return "unknown";
    const kind = String(r.stdout ?? "").trim();
    return kind === "dir" || kind === "file" ? kind : "missing";
  } catch { return "unknown"; }
}

function revealTarget(target) {
  if (!target) return;
  for (const id of target.hiddenIds ?? []) {
    try { run("layout.show", { id }); } catch { /* layout may not have that block */ }
  }
  if (target.stackId && target.childId) {
    try { run("layout.select", { stack: target.stackId, child: target.childId }); } catch { /* not a stack layout */ }
  } else if (target.id) {
    try { run("layout.show", { id: target.id }); } catch { /* no matching block */ }
  }
}

function readTerminalLines(click) {
  const terminal = click?.source?.terminal;
  if (!terminal) return null;
  const machine = click.source.machine;
  const ids = [terminal];
  if (machine && !String(terminal).includes("/")) ids.unshift(`${machine}/${terminal}`);
  for (const id of ids) {
    try {
      const head = terminalRows(id, 0, 0);
      const total = Number(head?.total) || 0;
      if (total <= 0) continue;
      const from = Math.max(0, total - 128);
      const tail = terminalRows(id, from, Math.min(128, total - from));
      const rows = (tail?.rows ?? []).map((row) => row.cells.map((cell) => cell.text).join(""));
      if (rows.length) return rows;
    } catch { /* terminal may be gone */ }
  }
  return null;
}

export async function handleLink(click) {
  if (!click?.link || click.link.kind !== "file" || !click.source) return "pass";
  // Only take over when the current layout actually mounts Files Studio.
  const panel = filesLayoutTarget(layout());
  if (!panel) return "pass";

  const now = Date.now();
  const nonce = `link-${now}-${Math.random().toString(36).slice(2, 10)}`;
  let homeDir = null;
  if (linkNeedsHome(click)) homeDir = await resolveHome(click.source.machine || null);

  const terminalLines = readTerminalLines(click);
  const built = await chooseLinkRequest(click, panel, {
    homeDir, now, nonce, probe: pathKind, terminalLines,
  });
  if (!built) return "pass";

  // Reveal the panel first; if Files mounts from this, it still sees our new
  // shared request (init only treats an old non-link request as consumed).
  revealTarget(built.reveal);
  setShared("files-studio.open", built.request);
  return "handled";
}
