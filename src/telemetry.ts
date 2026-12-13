// Live cluster state for the page in the preview frame.
//
// The demo page (build/guest/web-demo.html) draws how the cluster runs: the
// VMs, their CPUs, the kernel, the JIT, the disks, vsock, the switch and the
// request that fetched it. Only this page knows most of that, so a page in the
// preview can ask for it: it posts { type: "browser-k8s/hello" } to its parent,
// and from then on gets a TelemetryState message about once a second, until
// the preview loads something else. The frame is sandboxed with an opaque
// origin, so messages go to "*"; they carry nothing the page's own shell
// can't already see.

import type { Assets } from "./config";
import type { Cluster } from "./k8s";
import type { PortStats, SwitchStats } from "./net/switch";

export interface FetchInfo {
  url: string;
  /** The node curl ran in. */
  node: string;
  status: number;
  bytes: number;
  ms: number;
  /** Tries before the server answered (the Pod may still have been starting). */
  attempts: number;
}

export interface TelemetryNode {
  name: string;
  role: string;
  ip: string;
  state: string;
  cpus: number;
  memoryMiB: number;
  uptimeMs?: number;
  /** Kernel task switches. */
  switches?: number;
  jit?: { enabled: boolean; compiled: number; live: number; bytes: number; compileMs: number };
  block?: { reads: number; bytesRead: number };
  vsock?: { open: number; bytesIn: number; bytesOut: number };
}

/** What `kubectl` says, refreshed every few seconds. */
export interface TelemetryK8s {
  nodes: { name: string; podCIDR: string; kernel: string; kubelet: string; os: string }[];
  pods: { namespace: string; name: string; node: string; ip: string; phase: string }[];
  services: { namespace: string; name: string; clusterIP: string; ports: string }[];
  at: number;
}

export interface TelemetryState {
  type: "browser-k8s/state";
  page: { origin: string; isolated: boolean; jspi: boolean; cores: number; userAgent: string };
  files: { kernel: string; distro: string; disk: string };
  nodes: TelemetryNode[];
  switch: SwitchStats & { ports: PortStats[] };
  fetch: FetchInfo | null;
  k8s: TelemetryK8s | null;
}

const fileName = (url: string): string => new URL(url, location.href).pathname.split("/").pop() ?? url;

export class Telemetry {
  private subscribed = false;
  private lastFetch: FetchInfo | null = null;
  private k8s: TelemetryK8s | null = null;
  private k8sBusy = false;
  private timer = 0;

  constructor(
    private frame: HTMLIFrameElement,
    private cluster: () => Cluster | null,
    private files: Assets,
  ) {
    window.addEventListener("message", (e) => {
      if (e.source !== frame.contentWindow) return;
      if ((e.data as { type?: string } | null)?.type !== "browser-k8s/hello") return;
      this.subscribed = true;
      this.send();
      void this.refreshK8s();
      if (!this.timer) this.timer = window.setInterval(() => this.tick(), 1000);
    });
  }

  /** The preview is about to show something new: stop until it says hello. */
  reset(): void {
    this.subscribed = false;
  }

  fetched(info: FetchInfo): void {
    this.lastFetch = info;
  }

  private tick(): void {
    if (!this.subscribed) return;
    this.send();
    if (!this.k8s || Date.now() - this.k8s.at > 8000) void this.refreshK8s();
  }

  private send(): void {
    const c = this.cluster();
    const win = this.frame.contentWindow;
    if (!c || !win || !this.subscribed) return;
    const state: TelemetryState = {
      type: "browser-k8s/state",
      page: {
        origin: location.origin,
        isolated: crossOriginIsolated,
        jspi: typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function",
        cores: navigator.hardwareConcurrency,
        userAgent: navigator.userAgent,
      },
      files: { kernel: fileName(this.files.kernelUrl), distro: fileName(this.files.distroUrl), disk: fileName(this.files.diskUrl) },
      nodes: c.nodes.map((n) => {
        const s = n.guest?.stats();
        return {
          name: n.name,
          role: n.role,
          ip: n.ip,
          state: n.state,
          cpus: s?.cpus ?? n.cpus,
          memoryMiB: n.memoryMiB,
          uptimeMs: s?.uptimeMs,
          switches: s?.switches,
          jit: s && { enabled: s.jit.enabled, compiled: s.jit.compiled, live: s.jit.live, bytes: s.jit.bytes, compileMs: s.jit.compileMs },
          block: s && { reads: s.block.reads, bytesRead: s.block.bytesRead },
          vsock: s?.vsock && { open: s.vsock.open, bytesIn: s.vsock.bytesIn, bytesOut: s.vsock.bytesOut },
        };
      }),
      switch: { ...c.network.stats, ports: c.network.portStats() },
      fetch: this.lastFetch,
      k8s: this.k8s,
    };
    win.postMessage(state, "*");
  }

  /** Nodes, Pods and Services, from kubectl on the first node (one exec, a second or two of guest CPU). */
  private async refreshK8s(): Promise<void> {
    const guest = this.cluster()?.nodes[0]?.guest;
    if (!guest || this.k8sBusy) return;
    this.k8sBusy = true;
    try {
      const r = await guest.exec(
        "sh",
        [
          "-c",
          "kubectl get nodes --no-headers -o custom-columns=N:.metadata.name,C:.spec.podCIDR,K:.status.nodeInfo.kernelVersion,V:.status.nodeInfo.kubeletVersion,O:.status.nodeInfo.osImage;" +
            "echo ---;" +
            "kubectl get pods -A --no-headers -o custom-columns=NS:.metadata.namespace,N:.metadata.name,NODE:.spec.nodeName,IP:.status.podIP,P:.status.phase;" +
            "echo ---;" +
            "kubectl get svc -A --no-headers -o custom-columns=NS:.metadata.namespace,N:.metadata.name,IP:.spec.clusterIP,P:.spec.ports[*].port,NP:.spec.ports[*].nodePort",
        ],
        { user: "root" },
      );
      if (r.exitCode !== 0) return;
      this.k8s = parseK8s(r.stdout, Date.now());
      this.send();
    } catch {
      // The node is busy or restarting; try again next tick.
    } finally {
      this.k8sBusy = false;
    }
  }
}

/**
 * Parse refreshK8s's kubectl output: custom columns for nodes, Pods and
 * Services, separated by lines of "---".
 */
export function parseK8s(stdout: string, at: number): TelemetryK8s {
  const [nodes = "", pods = "", svcs = ""] = stdout.split("---\n");
  const rows = (text: string) =>
    text
      .split("\n")
      .map((l) => l.trim().split(/\s+/))
      .filter((f) => f.length > 1);
  return {
    nodes: rows(nodes).map(([name, podCIDR, kernel, kubelet, ...os]) => ({ name, podCIDR, kernel, kubelet, os: os.join(" ") })),
    pods: rows(pods).map(([namespace, name, node, ip, phase]) => ({ namespace, name, node, ip, phase })),
    services: rows(svcs).map(([namespace, name, clusterIP, port, nodePort]) => ({
      namespace,
      name,
      clusterIP,
      ports: nodePort && nodePort !== "<none>" ? `${port}:${nodePort}` : port,
    })),
    at,
  };
}
