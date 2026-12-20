import { EGRESS_PORT, serveEgress, type EgressOptions } from "./net/egress";
import { createKernel, loadKernelModule, type DiskState, type Pty } from "unkernel";
import { formatAddons, MEMORY_MAX_MIB, type Addons, type Assets, type NodeRole, type NodeSpec } from "./config";
import { FrameSwitch } from "./net/switch";

/** A running guest: unkernel's kernel handle (a worker-backed kernel). */
export type Guest = Awaited<ReturnType<typeof createKernel>>;

export interface HttpResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  text: string;
}

/** booting: the VM is starting; starting: k3s is; ready: the node is Ready (the first node: the whole cluster). */
export type NodeState = "booting" | "starting" | "ready" | "failed";

export interface ClusterNode {
  name: string;
  role: NodeRole;
  cpus: number;
  /** What the launcher asked for. */
  requestedMiB: number;
  /** What the guest got (smaller if the browser refused the request). */
  memoryMiB: number;
  /** The node's address on the cluster network. */
  ip: string;
  state: NodeState;
  /** Set once the VM is up. */
  guest?: Guest;
  /** Why the node has no data disk though one was asked for (the browser's storage is too small). */
  storeNotice?: string;
}

export interface Cluster {
  nodes: ClusterNode[];
  /** Resolves true once every node is Ready and the demo is deployed, false if k3s failed. */
  ready: Promise<boolean>;
  /** The switch between the nodes (frame counts, for the curious). */
  network: FrameSwitch;
  /** A login shell on its own pty on `node`, as root. Waits for the node's VM. */
  spawnShell(node: ClusterNode, cols: number, rows: number): Promise<Pty>;
  /** An HTTP GET from inside the first control-plane node, so Pod and Service IPs work. */
  httpGet(url: string, timeoutMs?: number): Promise<HttpResult>;
}

export interface BootEvents {
  /** Progress before the nodes exist (downloading the kernel). */
  onStatus(text: string): void;
  /** A node's state or memory changed. */
  onNode(node: ClusterNode): void;
}

/** The vsock port the guest's tapbridge connects to (k8s-boot's K8S_PORT). */
const BRIDGE_PORT = 5555;
const NETWORK = "10.99.0";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Names and addresses: control-plane nodes first, the first at 10.99.0.1. */
export function planNodes(specs: NodeSpec[]): ClusterNode[] {
  const ordered = [...specs.filter((n) => n.role === "server"), ...specs.filter((n) => n.role === "agent")];
  let cp = 0;
  let wk = 0;
  return ordered.map((n, i) => ({
    name: n.role === "server" ? `control-plane-${++cp}` : `worker-${++wk}`,
    role: n.role,
    cpus: n.cpus,
    requestedMiB: n.memoryMiB,
    memoryMiB: n.memoryMiB,
    ip: `${NETWORK}.${i + 1}`,
    state: "booting",
  }));
}

/**
 * Boot the cluster: one unkernel instance per node, all in this tab.
 *
 * unkernel runs a real Linux kernel compiled to WebAssembly. Each node gets
 * the bundled SMP kernel (k3s needs the cpuset cgroup controller, which only
 * the SMP kernel has), Debian as its read-only root, and the k8s disk with k3s
 * and the offline images. Both images are read lazily over HTTP (Range
 * requests), and the browser's cache shares them between the nodes.
 *
 * The nodes' network is the page: in each guest, tapbridge connects a tap0
 * device to the page over vsock, and a FrameSwitch here forwards Ethernet
 * frames between them. Nothing leaves the tab.
 *
 * Resolves once every VM is up and k3s is starting in it; `ready` follows.
 */
export interface BootOptions {
  /** Deploy the nginx demo on the first node once the cluster is up (default true). */
  demo?: boolean;
  /** Optional components (config.ts); none by default. */
  addons?: Addons;
  /** Your images: files made by `browser-k8s images pack`, each for every node or the named ones. */
  images?: ImageDisk[];
  /**
   * Keep containerd's store (the images) on a data disk in the browser's
   * OPFS, on the user's disk, rather than in the node's RAM (default true).
   * Where OPFS isn't available (a private window, a second tab) unkernel
   * gives the disk in memory instead.
   */
  store?: boolean;
  /**
   * The nodes' way out (default true): their HTTP and HTTPS requests are made
   * by the page with fetch(), so they reach the sites that allow it (CORS).
   */
  egress?: boolean;
  /**
   * A static registry's URL (browser-k8s images registry): the nodes pull
   * images from it when a Pod needs one they don't have.
   */
  registry?: string;
  /**
   * A relay's URL (browser-k8s relay): it makes the nodes' requests instead
   * of the page, so they reach every site, and images not in the static
   * registry are pulled live from their real registries.
   */
  relay?: string;
}

/** An image disk: a URL (absolute, or relative to the page; another origin must allow CORS) and the nodes that get it. */
export interface ImageDisk {
  url: string;
  /** Node names (control-plane-1, worker-2, ...); default every node. */
  nodes?: string[];
}

/** The data disk's format: a new version starts every node's store over. */
const DATA_DISK_VERSION = "v1";

export async function bootCluster(specs: NodeSpec[], files: Assets, events: BootEvents, options: BootOptions = {}): Promise<Cluster> {
  const nodes = planNodes(specs);
  const network = new FrameSwitch();
  const servers = nodes.filter((n) => n.role === "server");
  const first = nodes[0];

  for (const disk of options.images ?? []) {
    const unknown = (disk.nodes ?? []).filter((name) => !nodes.some((n) => n.name === name));
    if (unknown.length) throw new Error(`images: ${disk.url} names ${unknown.join(", ")}, not in this cluster (${nodes.map((n) => n.name).join(", ")})`);
  }
  let template = options.store === false ? undefined : await dataTemplate(files.dataTemplateUrl);
  if (template) {
    // A write the browser refuses (over its quota) is an I/O error in the
    // guest, and ext4 goes read-only under containerd: if the stores might
    // not fit, keep them in RAM. Private windows get a small quota (Chromium:
    // a share of the computer's memory).
    const short = await storageShortfall(nodes, options.images ?? []);
    if (short) {
      template = undefined;
      for (const n of nodes) n.storeNotice = short;
      console.warn(`browser-k8s: ${short}; the nodes keep their images in memory`);
    }
  }

  events.onStatus("downloading kernel…");
  const kernel = await loadKernel(files, nodes, events);

  events.onStatus(nodes.length === 1 ? "booting Linux…" : `booting ${nodes.length} nodes…`);
  const guestUp = new Map<ClusterNode, Promise<Guest>>();
  for (const [i, node] of nodes.entries()) {
    guestUp.set(
      node,
      (async () => {
        const guest = await createKernel({
          kernel: kernel.module,
          worker: true,
          cpus: node.cpus,
          memoryMiB: Math.min(node.requestedMiB, kernel.maxMiB),
          memoryFallbackMiB: memoryFallbacks(Math.min(node.requestedMiB, kernel.maxMiB)),
          // GitHub Pages' edge nodes disagree on ETags, so check ranges by size
          // only; the URLs carry a content hash instead (config.ts).
          distro: { kind: "http", url: files.distroUrl, readOnly: true, ignoreValidator: true },
          disks: [
            { kind: "http", url: files.diskUrl, readOnly: true, ignoreValidator: true, prefetch: false },
            // k8s-boot finds image disks by their first member's name, so their order doesn't matter.
            ...(options.images ?? [])
              .filter((d) => !d.nodes || d.nodes.includes(node.name))
              .map((d) => ({ kind: "http" as const, url: new URL(d.url, location.href).href, readOnly: true, ignoreValidator: true, prefetch: false as const })),
            ...(template ? [{ kind: "data" as const, backend: "opfs" as const, template, name: `browser-k8s-${node.name}`, version: DATA_DISK_VERSION }] : []),
          ],
          log: (msg) => console.debug(`[${node.name}]`, msg),
        });
        // The guest's console carries the kernel log and init's output; keep it
        // in devtools rather than the terminal, which gets its own login shell.
        guest.onOutput((bytes) => console.debug(`[${node.name}]`, new TextDecoder().decode(bytes).trimEnd()));
        node.guest = guest;
        node.memoryMiB = guest.memoryMiB;
        if (!guest.vsock) throw new Error(`${node.name}: no vsock`);
        guest.vsock.listen(BRIDGE_PORT, (conn) => void network.attach(node.name, conn));
        if (options.egress !== false) {
          const egress: EgressOptions = {
            registry: options.registry && new URL(options.registry, location.href).href,
            relay: options.relay && new URL(options.relay, location.href).href,
            upgradeHttp: location.protocol === "https:",
            log: (msg) => console.debug(`[${node.name}]`, msg),
          };
          guest.vsock.listen(EGRESS_PORT, (conn) => void serveEgress(conn, egress));
        }

        // A joining control-plane node waits for the one before it (etcd adds
        // one member at a time).
        const prev = node.role === "server" && i > 0 ? nodes[i - 1].ip : first.ip;
        const env: Record<string, string> = {
          K8S_NODE: node.name,
          K8S_ROLE: node.role,
          K8S_IP: node.ip,
          K8S_SERVER: first.ip,
          K8S_AFTER: prev,
          K8S_NODES: String(nodes.length),
          K8S_ETCD: servers.length > 1 ? "1" : "0",
          K8S_PORT: String(BRIDGE_PORT),
          K8S_EGRESS: options.egress === false ? "0" : "1",
          K8S_EGRESS_PORT: String(EGRESS_PORT),
          ...(options.demo === false ? { K8S_DEMO: "0" } : {}),
          ...(options.addons ? { K8S_ADDONS: formatAddons(options.addons) } : {}),
        };
        // exec() waits for the guest's terminal server, so this also waits for init.
        const boot = await guest.exec(
          "sh",
          ["-c", "mkdir -p /mnt/k8s && { mountpoint -q /mnt/k8s || mount -o ro -L k8sdisk /mnt/k8s; } && exec /mnt/k8s/bin/k8s-boot"],
          { user: "root", env },
        );
        if (boot.exitCode !== 0) {
          throw new Error(`${node.name}: k8s-boot failed (exit ${boot.exitCode}):\n${boot.stdout}${boot.stderr}`);
        }
        node.state = "starting";
        events.onNode(node);
        return guest;
      })(),
    );
  }
  await Promise.all(guestUp.values());

  const firstGuest = first.guest as Guest;
  const workers = nodes.filter((n) => n.role === "agent");
  if (workers.length) void shareKubeconfig(firstGuest, first.ip, workers);

  const ready = watchNodes(nodes, events).then(() => first.state === "ready");
  return {
    nodes,
    ready,
    network,
    spawnShell: async (node, cols, rows) => {
      const guest = await (guestUp.get(node) as Promise<Guest>);
      return guest.spawn("bash", ["-l"], { user: "root", cwd: "/root", cols, rows, env: { TERM: "xterm-256color" } });
    },
    httpGet: (url, timeoutMs = 5000) => httpGet(firstGuest, url, timeoutMs),
  };
}

/**
 * Where a node keeps containerd's store: persistent (the user's disk, OPFS)
 * or not (in memory: a private window, or another tab has the disk), with
 * unkernel's reason. Undefined when the node has no data disk.
 */
export function storeState(node: ClusterNode): { persistent: boolean; notice?: string } | undefined {
  if (node.storeNotice) return { persistent: false, notice: node.storeNotice };
  const guest = node.guest;
  if (!guest || !("disks" in guest)) return undefined;
  const d = (guest.disks as readonly DiskState[]).find((x) => x.kind === "data" || x.store !== undefined);
  return d && { persistent: d.persistent, notice: d.notice };
}

/**
 * What a node's store may take on the data disk: k3s's binaries (about 250
 * MiB), the built-in images unpacked, containers' files, and each image file
 * three times (unpacked, in containerd's content store, and as snapshots).
 */
export function storeBudget(imageBytes: number): number {
  return 1536 * 2 ** 20 + 3 * imageBytes;
}

/** Why the browser's storage can't hold every node's store, or "" if it can (or doesn't say). */
async function storageShortfall(nodes: ClusterNode[], images: ImageDisk[]): Promise<string> {
  let quota: number | undefined;
  try {
    quota = (await navigator.storage.estimate()).quota;
  } catch {
    return "";
  }
  if (!quota) return "";
  const sizes = await Promise.all(images.map((d) => imageSize(new URL(d.url, location.href).href)));
  const need = nodes.reduce((sum, n) => sum + storeBudget(images.reduce((s, d, i) => s + (!d.nodes || d.nodes.includes(n.name) ? sizes[i] : 0), 0)), 0);
  if (quota >= need) return "";
  const gib = (b: number) => `${(b / 2 ** 30).toFixed(1)} GiB`;
  return `the browser gives this site ${gib(quota)} of storage and ${nodes.length === 1 ? "the node needs" : `${nodes.length} nodes need`} about ${gib(need)}`;
}

/** An image file's size (a HEAD request), or 0 if the server doesn't say. */
async function imageSize(url: string): Promise<number> {
  try {
    const r = await fetch(url, { method: "HEAD" });
    return Number(r.headers.get("content-length")) || 0;
  } catch {
    return 0;
  }
}

/** The data disk's template, or nothing (then containerd's store stays in RAM, as k8s-boot falls back to). */
async function dataTemplate(url: string): Promise<Uint8Array | undefined> {
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  } catch (err) {
    console.warn(`browser-k8s: no data disk template (${url}); images stay in the nodes' memory`, err);
    return undefined;
  }
}

/**
 * What a node falls back to when the browser won't reserve its memory:
 * halving down from a large node, then the small sizes. unkernel tries them
 * in order.
 */
export function memoryFallbacks(requestedMiB: number): number[] {
  return [8192, 4096, 1536, 1024].filter((m) => m < requestedMiB);
}

/**
 * The kernel for this cluster: the bundled one (lowered to 32-bit memory, at
 * most 4 GiB a node), or, if a node asks for more and the deploy has it, the
 * wasm64 one (build/kernel/), with the same initramfs. One kernel serves
 * every node. If the wasm64 kernel won't load, nodes get 4 GiB instead.
 */
async function loadKernel(
  files: Assets,
  nodes: ClusterNode[],
  events: BootEvents,
): Promise<{ module: WebAssembly.Module; maxMiB: number }> {
  const onProgress = (p: { loaded: number; total?: number }) => {
    if (p.total) events.onStatus(`downloading kernel ${Math.floor((p.loaded / p.total) * 100)}%`);
  };
  if (files.kernel64Url && nodes.some((n) => n.requestedMiB > MEMORY_MAX_MIB)) {
    try {
      return { module: await loadKernelModule(files.kernel64Url, { smp: true, onProgress }), maxMiB: Infinity };
    } catch (err) {
      console.warn("browser-k8s: the wasm64 kernel did not load; nodes get at most 4 GiB", err);
    }
  }
  return { module: await loadKernelModule(files.kernelUrl, { smp: true, onProgress }), maxMiB: MEMORY_MAX_MIB };
}

/**
 * Workers have no admin kubeconfig (k3s agents only get the kubelet's), so
 * copy the first control-plane node's to them once it exists, pointed at its
 * cluster address: kubectl then works in every node's shell, and k8s-boot on
 * a worker uses it to see when its node is Ready.
 */
async function shareKubeconfig(first: Guest, firstIp: string, workers: ClusterNode[]): Promise<void> {
  let kubeconfig = "";
  while (!/server:/.test(kubeconfig)) {
    const r = await first.exec("cat", ["/etc/rancher/k3s/k3s.yaml"], { user: "root" }).catch(() => undefined);
    kubeconfig = r?.exitCode === 0 ? r.stdout : "";
    if (!/server:/.test(kubeconfig)) await sleep(2000);
  }
  const copy = kubeconfig.replace("https://127.0.0.1:6443", `https://${firstIp}:6443`);
  await Promise.all(
    workers.map((n) =>
      n.guest?.exec("sh", ["-c", "mkdir -p /etc/rancher/k3s && cat > /etc/rancher/k3s/k3s.yaml && chmod 644 /etc/rancher/k3s/k3s.yaml"], {
        user: "root",
        input: copy,
      }),
    ),
  );
}

/**
 * Poll every node for k8s-boot's sentinels (/run/k8s-ready, /run/k8s-failed)
 * until the first control-plane node, which waits for all the others and then
 * deploys the demo, is done.
 */
async function watchNodes(nodes: ClusterNode[], events: BootEvents): Promise<void> {
  const first = nodes[0];
  for (;;) {
    await Promise.all(
      nodes
        .filter((n) => n.state === "starting" && n.guest)
        .map(async (n) => {
          const r = await (n.guest as Guest)
            .exec("sh", ["-c", "test -e /run/k8s-ready && exit 0; test -e /run/k8s-failed && exit 3; exit 1"], { user: "root" })
            .catch(() => undefined);
          if (r?.exitCode === 0) n.state = "ready";
          else if (r?.exitCode === 3) n.state = "failed";
          else return;
          events.onNode(n);
        }),
    );
    if (first.state === "ready" || first.state === "failed") return;
    await sleep(3000);
  }
}

/** GET a URL with curl in the guest and parse the response. Rejects if curl fails. */
async function httpGet(guest: Guest, url: string, timeoutMs: number): Promise<HttpResult> {
  if (!/^https?:\/\//i.test(url)) throw new Error("only http:// and https:// URLs");
  const r = await guest.exec("curl", ["-sS", "-i", "-m", String(Math.max(1, Math.round(timeoutMs / 1000))), "--", url], {
    user: "root",
    maxBuffer: 8 << 20,
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `curl exited ${r.exitCode}`);
  // -i puts the status line and headers first; skip interim 1xx blocks.
  let rest = r.stdout;
  for (;;) {
    const end = rest.search(/\r?\n\r?\n/);
    const head = end < 0 ? rest : rest.slice(0, end);
    const body = end < 0 ? "" : rest.slice(end).replace(/^\r?\n\r?\n/, "");
    const [statusLine, ...lines] = head.split(/\r?\n/);
    const m = /^HTTP\/[\d.]+ (\d{3}) ?(.*)$/.exec(statusLine ?? "");
    if (!m) throw new Error("not an HTTP response");
    const status = Number(m[1]);
    if (status >= 100 && status < 200 && end >= 0) {
      rest = body;
      continue;
    }
    const headers: Record<string, string> = {};
    for (const line of lines) {
      const i = line.indexOf(":");
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    return { status, statusText: m[2] ?? "", headers, text: body };
  }
}
