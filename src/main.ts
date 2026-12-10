import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

import "./style.css";
import { loadConfig } from "./config";
import { bootCluster, type Cluster } from "./k8s";
import { detectSupport } from "./support";

const statusEl = document.getElementById("status") as HTMLSpanElement;
const setStatus = (text: string): void => {
  statusEl.textContent = text;
};

// --- Terminal -------------------------------------------------------------

const term = new Terminal({
  cursorBlink: true,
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

const say = (text: string): void => term.write(text.replace(/\n/g, "\r\n"));

// --- Unsupported browsers ---------------------------------------------------

function showUnsupported(title: string, detail: string, problems: string[]): void {
  const banner = document.getElementById("unsupported") as HTMLDivElement;
  (banner.querySelector(".title") as HTMLElement).textContent = title;
  (banner.querySelector(".detail") as HTMLElement).textContent = detail;
  (banner.querySelector(".problems") as HTMLElement).textContent = problems.length
    ? `Details: ${problems.join("; ")}.`
    : "";
  banner.hidden = false;
  document.getElementById("httppanel")?.setAttribute("hidden", "");
  setStatus("unsupported browser");
  say(`\x1b[33m${title}.\x1b[0m\n${detail}\n`);
}

// --- Shell ------------------------------------------------------------------
// A login shell on its own pty in the guest. The pty carries the window size,
// so resizing the page resizes the shell (SIGWINCH) like a real terminal.

let typeInto: ((data: string) => void) | null = null;
let resizeTo: ((cols: number, rows: number) => void) | null = null;
term.onData((data) => typeInto?.(data));
term.onResize(({ cols, rows }) => resizeTo?.(cols, rows));

async function runShell(cluster: Cluster): Promise<void> {
  for (;;) {
    const pty = await cluster.spawnShell(term.cols, term.rows);
    typeInto = (data) => void pty.write(data);
    resizeTo = (cols, rows) => pty.resize(cols, rows);
    term.focus();
    const reader = pty.output.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      term.write(value);
    }
    await pty.ended.catch(() => undefined);
    typeInto = null;
    resizeTo = null;
    say("\n\x1b[90m[shell exited — press any key for a new one]\x1b[0m\n");
    await new Promise<void>((resolve) => {
      typeInto = () => resolve();
    });
  }
}

// --- Pod preview --------------------------------------------------------------
// GETs a URL from inside the guest (with curl on the node), so Pod IPs,
// Service ClusterIPs and NodePorts on localhost all work, and shows the
// response. Polls until the server answers, since the Pod may still be starting.

const httpForm = document.getElementById("http-form") as HTMLFormElement;
const httpUrl = document.getElementById("http-url") as HTMLInputElement;
const httpGo = document.getElementById("http-go") as HTMLButtonElement;
const httpCancel = document.getElementById("http-cancel") as HTMLButtonElement;
const httpStatus = document.getElementById("http-status") as HTMLDivElement;
const httpFrame = document.getElementById("http-frame") as HTMLIFrameElement;

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Each poll run bumps the token; a loop bails as soon as a newer run (or a
// cancel, or an edit to the URL) supersedes it, so only one is ever live.
let pollToken = 0;
let cluster: Cluster | null = null;

function setPolling(active: boolean): void {
  httpGo.disabled = active || !cluster;
  httpCancel.disabled = !active;
}

function stopPolling(): void {
  pollToken++;
  setPolling(false);
}

async function startPolling(url: string): Promise<void> {
  if (!url || !cluster) return;
  const token = ++pollToken;
  setPolling(true);
  httpFrame.removeAttribute("srcdoc");
  let attempt = 0;
  while (token === pollToken) {
    attempt++;
    httpStatus.textContent = attempt === 1 ? `→ GET ${url}…` : `waiting for ${url}… (attempt ${attempt})`;
    try {
      const res = await cluster.httpGet(url, 5000);
      if (token !== pollToken) return;
      httpStatus.textContent = `HTTP ${res.status} ${res.statusText}`.trim();
      const looksHtml = (res.headers["content-type"] ?? "").includes("html") || /^\s*<(?:!doctype|html)/i.test(res.text);
      // srcdoc renders in an opaque-origin sandboxed frame (no
      // allow-same-origin), so the Pod's page cannot reach this document.
      httpFrame.srcdoc = looksHtml
        ? res.text
        : `<pre style="margin:0;padding:8px;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word">${escapeHtml(res.text)}</pre>`;
      break;
    } catch (err) {
      if (token !== pollToken) return;
      if (err instanceof Error && /only http/.test(err.message)) {
        httpStatus.textContent = err.message;
        break;
      }
      await sleep(2000);
    }
  }
  if (token === pollToken) setPolling(false);
}

httpForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void startPolling(httpUrl.value.trim());
});
httpCancel.addEventListener("click", () => {
  stopPolling();
  httpStatus.textContent = "Stopped.";
});
httpUrl.addEventListener("input", () => stopPolling());

// --- Boot -------------------------------------------------------------------

async function main(): Promise<void> {
  setPolling(false);
  setStatus("checking browser…");
  const support = await detectSupport();
  if (!support.ok) {
    showUnsupported(support.title, support.detail, support.problems);
    return;
  }

  const cfg = loadConfig();
  say(`\x1b[90mbrowser-k8s: booting Linux (unkernel, ${cfg.cpus} CPUs, ${cfg.memoryMiB} MiB) — about a minute to a running cluster.\x1b[0m\n`);
  try {
    cluster = await bootCluster(cfg, setStatus);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus("error");
    say(`\n\x1b[31mFailed to start:\x1b[0m\n${message}\n`);
    throw err;
  }
  if (cluster.memoryMiB < cfg.memoryMiB) {
    say(`\x1b[33mThe browser could not reserve ${cfg.memoryMiB} MiB; running with ${cluster.memoryMiB} MiB.\x1b[0m\n`);
  }
  // Handy from the devtools console: `await k8s.guest.exec("kubectl", ["get", "pods"])`.
  (window as unknown as { k8s: Cluster }).k8s = cluster;
  setStatus("starting Kubernetes…");
  void runShell(cluster);
  setPolling(false);
  if (await cluster.ready) {
    setStatus(`ready · ${cluster.memoryMiB} MiB`);
    void startPolling(httpUrl.value.trim());
  } else {
    setStatus("Kubernetes failed to start (see the terminal)");
  }
}

void main();
