import { createKernel, loadKernelModule, type Pty } from "unkernel";
import type { BootConfig } from "./config";

/** The running guest: unkernel's kernel handle (a worker-backed kernel). */
export type Guest = Awaited<ReturnType<typeof createKernel>>;

export interface HttpResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  text: string;
}

export interface Cluster {
  guest: Guest;
  /** The memory the guest actually got (smaller if the browser refused the request). */
  memoryMiB: number;
  /** Resolves true once the node is Ready and the demo is deployed, false if k3s failed. */
  ready: Promise<boolean>;
  /** A login shell on its own pty, as root. */
  spawnShell(cols: number, rows: number): Promise<Pty>;
  /** An HTTP GET from inside the guest (the node), so Pod and Service IPs work. */
  httpGet(url: string, timeoutMs?: number): Promise<HttpResult>;
}

/**
 * Boot the guest and start Kubernetes in it.
 *
 * unkernel runs a real Linux kernel compiled to WebAssembly. We give it the
 * bundled SMP kernel (k3s needs the cpuset cgroup controller, which only the
 * SMP kernel has), Debian as the read-only root, and the k8s disk with k3s and
 * the offline images. There is no network device: nothing leaves the tab.
 * Both images are read lazily over HTTP (Range requests), so only the blocks
 * the guest touches are downloaded.
 *
 * Resolves once k3s is starting (build/guest/k8s-boot runs in the background
 * and drops /run/k8s-ready when the node is Ready and the demo is deployed).
 */
export async function bootCluster(cfg: BootConfig, onStatus: (text: string) => void): Promise<Cluster> {
  onStatus("downloading kernel…");
  const kernel = await loadKernelModule(cfg.kernelUrl, {
    smp: true,
    onProgress: (p) => {
      if (p.total) onStatus(`downloading kernel ${Math.floor((p.loaded / p.total) * 100)}%`);
    },
  });

  onStatus("booting Linux…");
  const guest = await createKernel({
    kernel,
    worker: true,
    cpus: cfg.cpus,
    memoryMiB: cfg.memoryMiB,
    memoryFallbackMiB: cfg.memoryFallbackMiB,
    // GitHub Pages' edge nodes disagree on ETags, so check ranges by size only;
    // the URLs carry a content hash instead (config.ts).
    distro: { kind: "http", url: cfg.distroUrl, readOnly: true, ignoreValidator: true },
    disks: [{ kind: "http", url: cfg.diskUrl, readOnly: true, ignoreValidator: true, prefetch: false }],
    log: (msg) => console.debug(msg),
  });
  // The guest's console carries the kernel log and init's output; keep it in
  // devtools rather than the terminal, which gets its own login shell.
  guest.onOutput((bytes) => console.debug("[guest]", new TextDecoder().decode(bytes).trimEnd()));

  onStatus("starting Kubernetes…");
  // exec() waits for the guest's terminal server, so this also waits for init.
  const boot = await guest.exec(
    "sh",
    ["-c", "mkdir -p /mnt/k8s && { mountpoint -q /mnt/k8s || mount -o ro -L k8sdisk /mnt/k8s; } && exec /mnt/k8s/bin/k8s-boot"],
    { user: "root" },
  );
  if (boot.exitCode !== 0) {
    throw new Error(`k8s-boot failed (exit ${boot.exitCode}):\n${boot.stdout}${boot.stderr}`);
  }

  return {
    guest,
    memoryMiB: guest.memoryMiB,
    ready: waitReady(guest),
    spawnShell: (cols, rows) =>
      guest.spawn("bash", ["-l"], { user: "root", cwd: "/root", cols, rows, env: { TERM: "xterm-256color" } }),
    httpGet: (url, timeoutMs = 5000) => httpGet(guest, url, timeoutMs),
  };
}

/** Poll for k8s-boot's sentinels: /run/k8s-ready, or /run/k8s-failed. */
async function waitReady(guest: Guest): Promise<boolean> {
  for (;;) {
    const r = await guest.exec("sh", ["-c", "test -e /run/k8s-ready && exit 0; test -e /run/k8s-failed && exit 3; exit 1"], {
      user: "root",
    });
    if (r.exitCode === 0) return true;
    if (r.exitCode === 3) return false;
    await new Promise((resolve) => setTimeout(resolve, 3000));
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
