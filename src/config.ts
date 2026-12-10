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

/** Guest memory: default, and the range `?mem=` may pick from. */
export const MEMORY_DEFAULT_MIB = 2048;
export const MEMORY_MIN_MIB = 1024;
/** The bundled (lowered) kernel addresses at most 4 GiB. */
export const MEMORY_MAX_MIB = 4096;

export interface BootConfig {
  /** The unkernel bundle: kernel, base initramfs and the patch to the SMP kernel. */
  kernelUrl: string;
  /** Debian (unkernel's image): the guest's read-only root, under an in-memory overlay. */
  distroUrl: string;
  /** The k8s disk (build/build-k8s-disk.sh): k3s, offline images, boot scripts. */
  diskUrl: string;
  memoryMiB: number;
  /** Smaller sizes to try if the browser cannot reserve memoryMiB. */
  memoryFallbackMiB: number[];
  /** k3s needs the SMP kernel (cpuset cgroup controller), so at least 2. */
  cpus: number;
}

function int(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isInteger(n) ? n : undefined;
}

/**
 * Read from Vite env vars (VITE_*), with query-string overrides for quick
 * experiments: `?mem=4096` (MiB, 1024–4096) and `?cpus=4` (2–4).
 */
export function loadConfig(): BootConfig {
  const params = new URLSearchParams(window.location.search);
  const requested = int(params.get("mem")) ?? int(import.meta.env.VITE_MEMORY_MB) ?? MEMORY_DEFAULT_MIB;
  const memoryMiB = Math.min(MEMORY_MAX_MIB, Math.max(MEMORY_MIN_MIB, requested));
  const cpus = Math.min(4, Math.max(2, int(params.get("cpus")) ?? 2));
  return {
    // Vite copies the package's kernel into assets/ under a content hash.
    kernelUrl: bundledKernelUrl.href,
    distroUrl: versioned(asset("/images/debian.erofs")),
    diskUrl: versioned(asset("/images/k8s.ext4")),
    memoryMiB,
    memoryFallbackMiB: [1536, 1024].filter((m) => m < memoryMiB),
    cpus,
  };
}
