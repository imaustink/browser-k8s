import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

import "./style.css";
import { loadConfig } from "./config";
import { createEmulator, downloadBlob } from "./emulator";
import type { V86Instance } from "./v86";

const statusEl = document.getElementById("status") as HTMLSpanElement;
const saveBtn = document.getElementById("btn-save") as HTMLButtonElement;
const restoreBtn = document.getElementById("btn-restore") as HTMLButtonElement;
const resetBtn = document.getElementById("btn-reset") as HTMLButtonElement;
const restoreInput = document.getElementById("restore-file") as HTMLInputElement;

function setStatus(text: string): void {
  statusEl.textContent = text;
}

// --- Terminal -------------------------------------------------------------

const term = new Terminal({
  cursorBlink: true,
  convertEol: false,
  fontFamily: "ui-monospace, Menlo, Consolas, monospace",
  fontSize: 14,
  theme: { background: "#000000" },
  scrollback: 5000,
});
const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.open(document.getElementById("terminal") as HTMLDivElement);
fitAddon.fit();
window.addEventListener("resize", () => fitAddon.fit());

// --- Emulator -------------------------------------------------------------

let emulator: V86Instance;
try {
  emulator = createEmulator(loadConfig());
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  setStatus("error");
  term.write(`\r\n\x1b[31mFailed to start emulator:\x1b[0m\r\n${message}\r\n`);
  throw err;
}

// Buffer serial output and flush once per frame so we don't thrash xterm
// when the guest produces a burst of bytes (e.g. during boot).
let outBuffer: number[] = [];
let flushScheduled = false;
function flushOutput(): void {
  flushScheduled = false;
  if (outBuffer.length === 0) return;
  term.write(new Uint8Array(outBuffer));
  outBuffer = [];
}

// --- Guest tty size sync --------------------------------------------------
// A raw serial line carries no winsize/SIGWINCH channel, so the guest console
// defaults to 80 columns and long lines (notably pasted commands) wrap at
// column 80 even when the terminal is far wider. We push the real size to the
// guest with `stty` whenever it changes. Running `stty` would normally echo a
// visible command and a fresh prompt; since we own the xterm view we hide that
// round-trip from the display.
//
// We can't hide it by matching the reprinted prompt alone: busybox's line
// editor redraws the prompt as it ingests the injected bytes, so the prompt
// string shows up early and a naive matcher stops too soon. Instead we append
// `printf '\001\001'`, which the guest emits as the raw bytes 0x01 0x01 *only
// when the command executes*. The command's own echo contains the literal text
// "\001" (backslash, digits), never the raw control bytes, so the sentinel is
// unambiguous. We drop everything up to the sentinel (hides the echo + any
// redraw), then drop the single prompt the shell reprints after it.

const SENTINEL = "\x01\x01";
const PROMPT_RE = /[#$%>] $/;
const PROMPT_ENDS = new Set([0x23, 0x24, 0x25, 0x3e]); // # $ % >

let sentCols = 0;
let sentRows = 0;
// Latched true once the shell's first prompt appears, so we never inject into
// the boot stream and don't depend on the live line state being a clean prompt
// at the exact moment a sync is requested.
let shellUp = false;
// Text of the line currently on screen (reset at each newline).
let visibleLine = "";
// phase 0 = waiting for the execution sentinel; phase 1 = dropping the prompt.
let suppress: { phase: number; sIdx: number; prev: number; dropped: number } | null = null;
let resyncPending = false;

function appendByte(byte: number): void {
  outBuffer.push(byte);
  if (byte === 0x0a || byte === 0x0d) {
    visibleLine = "";
  } else if (byte >= 0x20 && byte < 0x7f) {
    visibleLine += String.fromCharCode(byte);
    if (!shellUp && PROMPT_RE.test(visibleLine)) shellUp = true;
  }
  if (!flushScheduled) {
    flushScheduled = true;
    requestAnimationFrame(flushOutput);
  }
}

emulator.add_listener("serial0-output-byte", (value) => {
  const byte = value as number;
  if (suppress) {
    suppress.dropped++;
    if (suppress.phase === 0) {
      // Drop the echoed command (and any line-editor redraw) until the guest
      // emits the raw sentinel bytes that only `printf` execution produces.
      if (byte === SENTINEL.charCodeAt(suppress.sIdx)) {
        if (++suppress.sIdx === SENTINEL.length) {
          suppress.phase = 1;
          suppress.prev = 0;
        }
      } else {
        suppress.sIdx = byte === SENTINEL.charCodeAt(0) ? 1 : 0;
      }
    } else {
      // Drop the reprinted prompt up to and including its trailing "<sigil> ".
      if (byte === 0x20 && PROMPT_ENDS.has(suppress.prev)) {
        suppress = null;
        if (resyncPending) {
          resyncPending = false;
          syncGuestTtySize();
        }
      } else {
        suppress.prev = byte;
      }
    }
    // Safety valve: never swallow output forever if the round-trip goes awry.
    if (suppress && suppress.dropped > 4096) suppress = null;
    return;
  }
  appendByte(byte);
});

function syncGuestTtySize(): void {
  // Wait until the shell is actually up so we never inject into the boot stream.
  if (!shellUp) return;
  if (term.cols === sentCols && term.rows === sentRows) return;
  // Don't start a second hidden round-trip while one is in flight; re-check the
  // size once it finishes.
  if (suppress) {
    resyncPending = true;
    return;
  }
  sentCols = term.cols;
  sentRows = term.rows;
  suppress = { phase: 0, sIdx: 0, prev: 0, dropped: 0 };
  emulator.serial0_send(`stty cols ${term.cols} rows ${term.rows};printf '\\001\\001'\n`);
}

term.onData((data) => {
  // The user is interacting, so the shell is at (or near) a prompt — sync the
  // size first so their input echoes and wraps at the real width.
  syncGuestTtySize();
  emulator.serial0_send(data);
});

// Re-sync live on window resize, debounced so a window drag doesn't fire a
// burst of syncs. Only when sitting at a clean prompt, so a resize never
// corrupts a half-typed command.
let resizeTimer: number | undefined;
term.onResize(() => {
  if (resizeTimer !== undefined) clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    if (PROMPT_RE.test(visibleLine)) syncGuestTtySize();
  }, 120);
});

// --- Status wiring --------------------------------------------------------

emulator.add_listener("download-progress", (data) => {
  const p = data as { file_name?: string; loaded?: number; total?: number };
  if (p.total) {
    const pct = Math.floor(((p.loaded ?? 0) / p.total) * 100);
    setStatus(`downloading ${p.file_name ?? "image"} ${pct}%`);
  } else {
    setStatus(`downloading ${p.file_name ?? "image"}…`);
  }
});

emulator.add_listener("download-error", (data) => {
  const p = data as { file_name?: string };
  setStatus(`download error: ${p.file_name ?? "image"}`);
});

emulator.add_listener("emulator-ready", () => setStatus("booting…"));
emulator.add_listener("emulator-started", () => {
  setStatus("running");
  enableControls(true);
  term.focus();
});

// --- Toolbar actions ------------------------------------------------------

function enableControls(enabled: boolean): void {
  saveBtn.disabled = !enabled;
  restoreBtn.disabled = !enabled;
  resetBtn.disabled = !enabled;
}
enableControls(false);

saveBtn.addEventListener("click", async () => {
  setStatus("saving snapshot…");
  try {
    const state = await emulator.save_state();
    downloadBlob(state, "preboot.bin");
    setStatus("snapshot saved");
  } catch (err) {
    setStatus(`snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
  }
});

restoreBtn.addEventListener("click", () => restoreInput.click());
restoreInput.addEventListener("change", async () => {
  const file = restoreInput.files?.[0];
  if (!file) return;
  setStatus("restoring snapshot…");
  try {
    const buffer = await file.arrayBuffer();
    await emulator.restore_state(buffer);
    setStatus("snapshot restored");
    term.focus();
  } catch (err) {
    setStatus(`restore failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    restoreInput.value = "";
  }
});

resetBtn.addEventListener("click", () => {
  emulator.restart();
  setStatus("rebooting…");
});
