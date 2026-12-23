import { bundledKernelUrl } from "unkernel";

// Vite injects BASE_URL (always ends with "/"): "/" locally, "/<repo>/" on
// GitHub Project Pages. Asset URLs are prefixed with it so they resolve
// wherever the app is mounted, and made absolute because the kernel runs in a
// worker, which resolves relative URLs against its own (blob) location.
const asset = (path: string): string =>
  new URL(import.meta.env.BASE_URL + path.replace(/^\//, ""), window.location.href).href;

// The guest images have stable names, so a browser or CDN could keep serving
// an old copy after a deploy, and the guest reads them in ranges: mixing two
// versions corrupts the disk. CI sets VITE_ASSET_VERSION to a hash of the
// images, and each URL carries it. Unset locally.
const version = import.meta.env.VITE_ASSET_VERSION as string | undefined;
const versioned = (url: string): string => (version ? `${url}?v=${encodeURIComponent(version)}` : url);

export interface Assets {
  /** The unkernel bundle: kernel, base initramfs and the patch to the SMP kernel. */
  kernelUrl: string;
  /**
   * The SMP kernel built for 64-bit memory (build/kernel/), with the same
   * initramfs: nodes past 4 GiB. Only when the deploy has it (npm run setup
   * downloads it); see largeMemoryAvailable().
   */
  kernel64Url?: string;
  /** Debian (unkernel's image): each node's read-only root, under an in-memory overlay. */
  distroUrl: string;
  /** The k8s disk (build/build-k8s-disk.sh): k3s, offline images, boot scripts. */
  diskUrl: string;
  /**
   * The template of each node's data disk (build/make-data-template.mjs): an
   * empty ext4 that unkernel seeds the node's disk in the browser's OPFS
   * from, where containerd keeps its images instead of RAM.
   */
  dataTemplateUrl: string;
}

export function assets(): Assets {
  return {
    // Vite copies the package's kernel into assets/ under a content hash.
    kernelUrl: bundledKernelUrl.href,
    kernel64Url: import.meta.env.VITE_KERNEL64 ? versioned(asset("/images/unkernel64.wasm")) : undefined,
    distroUrl: versioned(asset("/images/debian.erofs")),
    diskUrl: versioned(asset("/images/k8s.ext4")),
    dataTemplateUrl: versioned(asset("/images/k8sdata.kws.gz")),
  };
}

// --- The cluster ----------------------------------------------------------------
// Every node is its own unkernel instance (its own Linux kernel, CPUs and
// memory) in this tab; src/k8s.ts boots them and joins them over a switch.

/** server: a control-plane node (k3s server; it runs Pods too). agent: a worker. */
export type NodeRole = "server" | "agent";

export interface NodeSpec {
  role: NodeRole;
  /** k3s needs the SMP kernel (cpuset cgroup controller), so at least 2. */
  cpus: number;
  memoryMiB: number;
}

export const MAX_NODES = 6;

/**
 * Optional cluster components, off by default.
 *
 * - loadBalancer: a small controller on the first node
 *   (build/guest/lb-controller) gives LoadBalancer Services an external IP:
 *   the nodes' addresses.
 * - ingress: Traefik as the Ingress controller.
 * - gateway: the Gateway API (its CRDs) with Traefik as the Gateway controller.
 *   Traefik sits behind a LoadBalancer Service, so ingress and gateway turn
 *   loadBalancer on too.
 * - metrics: metrics-server (`kubectl top`, HorizontalPodAutoscalers).
 * - storage: local-path-provisioner, the default StorageClass: a
 *   PersistentVolumeClaim gets a directory on the node its Pod runs on.
 */
export interface Addons {
  loadBalancer: boolean;
  ingress: boolean;
  gateway: boolean;
  metrics: boolean;
  storage: boolean;
}

export type AddonKey = keyof Addons;

export const NO_ADDONS: Addons = { loadBalancer: false, ingress: false, gateway: false, metrics: false, storage: false };

/** Each add-on: its name in `?addons=` and an exercise's `addons:`, and the launcher's wording. In URL order. */
export const ADDONS: { key: AddonKey; name: string; title: string; detail: string }[] = [
  {
    key: "loadBalancer",
    name: "loadbalancer",
    title: "LoadBalancer Services",
    detail: "Each LoadBalancer Service gets an external IP: the nodes' own addresses, as with k3s's servicelb.",
  },
  {
    key: "ingress",
    name: "ingress",
    title: "Ingress",
    detail: "Traefik as the Ingress controller, on port 80 of every node. Needs LoadBalancer Services.",
  },
  {
    key: "gateway",
    name: "gateway",
    title: "Gateway API",
    detail: "The Gateway API, with Traefik as its controller and a Gateway on port 80 of every node. Needs LoadBalancer Services.",
  },
  {
    key: "metrics",
    name: "metrics",
    title: "Metrics",
    detail: "metrics-server, for kubectl top and HorizontalPodAutoscalers.",
  },
  {
    key: "storage",
    name: "storage",
    title: "Persistent volumes",
    detail: "local-path-provisioner as the default StorageClass: each claim is a directory on its node, in memory.",
  },
];

/** Ingress and the Gateway API need a load balancer in front of Traefik. */
export function normalizeAddons(a: Addons): Addons {
  return { ...a, loadBalancer: a.loadBalancer || a.ingress || a.gateway };
}

/** `loadbalancer,ingress`; empty for none. */
export function formatAddons(a: Addons): string {
  const n = normalizeAddons(a);
  return ADDONS.filter((d) => n[d.key])
    .map((d) => d.name)
    .join(",");
}

/** The add-ons named in `names`, or the first unknown name. */
export function parseAddons(names: string[]): { addons: Addons; unknown?: string } {
  const addons = { ...NO_ADDONS };
  for (const raw of names) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    const def = ADDONS.find((d) => d.name === name);
    if (!def) return { addons: normalizeAddons(addons), unknown: raw.trim() };
    addons[def.key] = true;
  }
  return { addons: normalizeAddons(addons) };
}

export const CPU_CHOICES = [2, 3, 4, 6, 8];
/** The bundled kernel is lowered to 32-bit memory, so it addresses at most 4 GiB. */
export const MEMORY_MAX_MIB = 4096;
/** The wasm64 kernel (Assets.kernel64Url) goes to the browsers' memory64 ceiling, 16 GiB. */
export const LARGE_MEMORY_MAX_MIB = 16384;

/** Every size the launcher offers; a control-plane node needs more than a worker. */
const MEMORY_SIZES: Record<NodeRole, number[]> = {
  server: [1536, 2048, 3072, 4096, 6144, 8192, 12288, 16384],
  agent: [1024, 1536, 2048, 3072, 4096, 6144, 8192, 12288, 16384],
};

/** The sizes for a node of `role`, up to `maxMiB` (MEMORY_MAX_MIB, or LARGE_MEMORY_MAX_MIB where the wasm64 kernel runs). */
export function memoryChoices(role: NodeRole, maxMiB = MEMORY_MAX_MIB): number[] {
  return MEMORY_SIZES[role].filter((m) => m <= maxMiB);
}

/** What the browser says about the device (deviceMemory: Chromium only, rounded, at most 8). */
export function hostInfo(): { cores?: number; memoryGiB?: number } {
  const nav = navigator as Navigator & { deviceMemory?: number };
  return { cores: navigator.hardwareConcurrency || undefined, memoryGiB: nav.deviceMemory };
}

/** CPUs for a node of a cluster of `nodes`: 4 helps a lone node boot faster (and 8 adds little), if the device has cores to spare. */
function defaultCpus(nodes: number): number {
  const cores = hostInfo().cores ?? 4;
  return nodes === 1 && cores >= 8 ? 4 : 2;
}

export interface Preset {
  id: string;
  label: string;
  detail: string;
  nodes: () => NodeSpec[];
}

export const PRESETS: Preset[] = [
  {
    id: "single",
    label: "Single node",
    detail: "One node runs the control plane and your Pods. Lightest and fastest.",
    nodes: () => [{ role: "server", cpus: defaultCpus(1), memoryMiB: 2048 }],
  },
  {
    id: "workers",
    label: "Control plane + 2 workers",
    detail: "Watch the scheduler spread Pods, and drain or lose a worker.",
    nodes: () => [
      { role: "server", cpus: 2, memoryMiB: 2048 },
      { role: "agent", cpus: 2, memoryMiB: 1024 },
      { role: "agent", cpus: 2, memoryMiB: 1024 },
    ],
  },
  {
    id: "ha",
    label: "HA: 3 control planes + 1 worker",
    detail: "Embedded etcd across three control-plane nodes; survives losing one.",
    nodes: () => [
      { role: "server", cpus: 2, memoryMiB: 2048 },
      { role: "server", cpus: 2, memoryMiB: 2048 },
      { role: "server", cpus: 2, memoryMiB: 2048 },
      { role: "agent", cpus: 2, memoryMiB: 1024 },
    ],
  },
];

const nearest = (choices: number[], n: number): number =>
  choices.reduce((best, c) => (Math.abs(c - n) < Math.abs(best - n) ? c : best), choices[0]);

/** Snap a node to the choices the launcher offers (memory up to `maxMiB`). */
export function normalizeNode(node: NodeSpec, maxMiB = MEMORY_MAX_MIB): NodeSpec {
  return {
    role: node.role,
    cpus: nearest(CPU_CHOICES, node.cpus),
    memoryMiB: nearest(memoryChoices(node.role, maxMiB), node.memoryMiB),
  };
}

/** Control-plane nodes first: the first one starts the cluster, and the order names them. */
export function orderNodes(nodes: NodeSpec[]): NodeSpec[] {
  return [...nodes.filter((n) => n.role === "server"), ...nodes.filter((n) => n.role === "agent")];
}

/** `?nodes=cp:2:2048,w:2:1024`: each node ROLE:CPUS:MiB, ROLE cp (control plane) or w (worker). */
export function formatNodes(nodes: NodeSpec[]): string {
  return nodes.map((n) => `${n.role === "server" ? "cp" : "w"}:${n.cpus}:${n.memoryMiB}`).join(",");
}

export function parseNodes(text: string, maxMiB = MEMORY_MAX_MIB): NodeSpec[] | null {
  const nodes: NodeSpec[] = [];
  for (const part of text.split(",")) {
    const m = /^(cp|w):(\d+):(\d+)$/.exec(part.trim());
    if (!m) return null;
    nodes.push(normalizeNode({ role: m[1] === "cp" ? "server" : "agent", cpus: Number(m[2]), memoryMiB: Number(m[3]) }, maxMiB));
  }
  return nodes.length ? orderNodes(nodes).slice(0, MAX_NODES) : null;
}

function int(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isInteger(n) ? n : undefined;
}

/**
 * The cluster the launcher starts with, from the URL: `?nodes=` (as
 * formatNodes writes it), or a single node sized by `?mem=` (MiB) and
 * `?cpus=`, or VITE_MEMORY_MB; `?addons=` (as formatAddons writes it; unknown
 * names are ignored). `?launch=1` skips the launcher. Memory is capped at
 * `maxMiB`, what this browser and deploy can give a node.
 */
export function initialCluster(maxMiB = MEMORY_MAX_MIB): { nodes: NodeSpec[]; addons: Addons; launch: boolean } {
  const params = new URLSearchParams(window.location.search);
  const launch = params.get("launch") === "1";
  const addons = parseAddons((params.get("addons") ?? "").split(",").filter((n) => !parseAddons([n]).unknown)).addons;
  const fromUrl = parseNodes(params.get("nodes") ?? "", maxMiB);
  if (fromUrl) return { nodes: fromUrl, addons, launch };
  const single = PRESETS[0].nodes()[0];
  const mem = int(params.get("mem")) ?? int(import.meta.env.VITE_MEMORY_MB);
  const cpus = int(params.get("cpus"));
  return {
    nodes: [normalizeNode({ role: "server", cpus: cpus ?? single.cpus, memoryMiB: mem ?? single.memoryMiB }, maxMiB)],
    addons,
    launch,
  };
}

/**
 * Image files for every node (made by `browser-k8s images pack`), from
 * `?images=URL,URL` (relative to the page; another origin must allow CORS),
 * and whether containerd keeps its store on the data disk (`?store=memory`:
 * in RAM, as before). Not set in the launcher: kept in its links as given.
 */
export function imageOptions(search = window.location.search): { images: string[]; store: boolean; registry?: string; relay?: string; egress: boolean } {
  const params = new URLSearchParams(search);
  return {
    registry: params.get("registry") || undefined,
    relay: params.get("relay") || undefined,
    egress: params.get("egress") !== "off",
    images: (params.get("images") ?? "").split(",").map((u) => u.trim()).filter(Boolean),
    store: params.get("store") !== "memory",
  };
}

export interface Check {
  errors: string[];
  warnings: string[];
}

/** What stops a cluster from launching (errors), and what may make it a poor experience (warnings). */
export function checkCluster(nodes: NodeSpec[]): Check {
  const errors: string[] = [];
  const warnings: string[] = [];
  const servers = nodes.filter((n) => n.role === "server").length;
  const cpus = nodes.reduce((s, n) => s + n.cpus, 0);
  const mib = nodes.reduce((s, n) => s + n.memoryMiB, 0);
  const host = hostInfo();

  if (!servers) errors.push("A cluster needs at least one control-plane node.");
  if (nodes.length > MAX_NODES) errors.push(`At most ${MAX_NODES} nodes.`);
  if (servers === 2) {
    warnings.push("etcd needs a majority of control-plane nodes: with 2, losing either one stops the cluster. Use 1 or 3.");
  } else if (servers > 3 && servers % 2 === 0) {
    warnings.push(`${servers} control-plane nodes survive no more failures than ${servers - 1}; an odd number is better.`);
  }
  if (host.cores && cpus > host.cores) {
    warnings.push(`${cpus} virtual CPUs on a device with ${host.cores} cores: the nodes will compete for CPU, and booting takes longer.`);
  }
  if (host.memoryGiB && host.memoryGiB < 8 && mib > host.memoryGiB * 1024 * 0.6) {
    warnings.push(`The nodes may use up to ${fmtMiB(mib)} on a device with about ${host.memoryGiB} GB of memory.`);
  } else if (mib > 8192) {
    warnings.push(`The nodes may use up to ${fmtMiB(mib)} of your device's memory.`);
  }
  return { errors, warnings };
}

export const fmtMiB = (mib: number): string => (mib % 1024 === 0 ? `${mib / 1024} GiB` : `${(mib / 1024).toFixed(1)} GiB`);
