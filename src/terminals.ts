// One terminal per node, behind a tab each; a node's login shell starts the
// first time its tab is shown. The pty carries the window size, so resizing
// the terminal resizes the shell (SIGWINCH) like a real terminal. Used by the
// app (main.ts) and the exercise page (exercise/main.ts).

import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { fmtMiB } from "./config";
import type { Cluster, ClusterNode } from "./k8s";

export interface Pane {
  node: ClusterNode;
  tab: HTMLButtonElement;
  el: HTMLDivElement;
  term: Terminal;
  fit: FitAddon;
  started: boolean;
}

/** Write text to a terminal, with "\n" as a new line. */
export const say = (term: Terminal, text: string): void => term.write(text.replace(/\n/g, "\r\n"));

export class TerminalPanes {
  readonly panes: Pane[] = [];
  active: Pane | null = null;

  /** `tabs` holds a button per node (hidden for a single node); `host` the terminals. */
  constructor(
    private tabs: HTMLElement,
    private host: HTMLElement,
    private options: { fontSize?: number } = {},
  ) {
    // Fit the terminal whenever its box changes: window resize, a splitter, Expand.
    new ResizeObserver(() => this.active?.fit.fit()).observe(host);
  }

  create(nodes: ClusterNode[]): void {
    for (const node of nodes) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "nodetab";
      tab.innerHTML = `<span class="dot"></span><span class="name"></span><span class="role"></span><span class="detail"></span>`;
      (tab.querySelector(".name") as HTMLElement).textContent = node.name;
      (tab.querySelector(".role") as HTMLElement).textContent = node.role === "server" ? "control plane" : "worker";
      this.tabs.append(tab);

      const el = document.createElement("div");
      el.className = "term-pane";
      el.hidden = true;
      this.host.append(el);
      const term = new Terminal({
        cursorBlink: true,
        fontFamily: "ui-monospace, Menlo, Consolas, monospace",
        // Smaller on a phone, for more columns.
        fontSize: Math.min(this.options.fontSize ?? 14, matchMedia("(max-width: 640px)").matches ? 12 : Infinity),
        theme: { background: "#000000" },
        scrollback: 5000,
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(el);
      const pane: Pane = { node, tab, el, term, fit, started: false };
      this.panes.push(pane);
      this.update(pane);
    }
    this.tabs.hidden = nodes.length === 1;
  }

  /** Show the first pane before the cluster exists (for boot messages). */
  showFirst(): Pane {
    const first = this.panes[0];
    first.el.hidden = false;
    this.active = first;
    first.fit.fit();
    return first;
  }

  /** The node's state changed (or the VM replaced the planned node). */
  update(pane: Pane, node: ClusterNode = pane.node): void {
    pane.node = node;
    const { tab } = pane;
    tab.dataset.state = node.state;
    (tab.querySelector(".detail") as HTMLElement).textContent = `${node.cpus} CPU · ${fmtMiB(node.memoryMiB)}`;
    tab.title = `${node.name} (${node.role === "server" ? "control plane" : "worker"}, ${node.ip}): ${node.state}`;
  }

  /** Wire the tabs to the running cluster. */
  attach(cluster: Cluster): void {
    for (const [i, pane] of this.panes.entries()) {
      this.update(pane, cluster.nodes[i]);
      pane.tab.onclick = () => this.select(cluster, pane);
    }
  }

  select(cluster: Cluster, pane: Pane): void {
    for (const p of this.panes) {
      p.el.hidden = p !== pane;
      p.el.classList.toggle("active", p === pane);
      p.tab.classList.toggle("active", p === pane);
      p.tab.setAttribute("aria-pressed", String(p === pane));
    }
    this.active = pane;
    pane.fit.fit();
    pane.term.focus();
    if (!pane.started) {
      pane.started = true;
      void this.runShell(cluster, pane);
    }
  }

  private async runShell(cluster: Cluster, pane: Pane): Promise<void> {
    const { term, node } = pane;
    for (;;) {
      const pty = await cluster.spawnShell(node, term.cols, term.rows);
      const input = term.onData((data) => void pty.write(data));
      const resize = term.onResize(({ cols, rows }) => pty.resize(cols, rows));
      if (this.active === pane) term.focus();
      const reader = pty.output.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        term.write(value);
      }
      await pty.ended.catch(() => undefined);
      input.dispose();
      resize.dispose();
      say(term, "\n\x1b[90m[shell exited — press any key for a new one]\x1b[0m\n");
      await new Promise<void>((resolve) => {
        const key = term.onData(() => {
          key.dispose();
          resolve();
        });
      });
    }
  }
}
