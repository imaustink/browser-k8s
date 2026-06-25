import type { V86Options } from "./v86";

// Vite injects BASE_URL (always ends with "/"): "/" locally, "/<repo>/" on
// GitHub Project Pages. Default asset URLs must be prefixed with it so they
// resolve regardless of where the app is mounted.
const asset = (path: string): string => import.meta.env.BASE_URL + path.replace(/^\//, "");

// fs.json has a stable filename, so a browser/CDN can keep serving a stale copy
// after a new rootfs is deployed — which boots the OLD image (the content-
// addressed rootfs-flat/*.bin.zst blobs are immune, since their names are their
// hashes). Append a per-build cache-busting token (VITE_FS_VERSION, set by CI to
// a short hash of fs.json) so each deploy fetches the current manifest. No-op
// locally where the var is unset.
const fsVersion = import.meta.env.VITE_FS_VERSION as string | undefined;
const withFsVersion = (url: string): string =>
  fsVersion ? `${url}?v=${encodeURIComponent(fsVersion)}` : url;

/**
 * How the guest disk/kernel is supplied to v86.
 *
 * - `iso`        — a bootable CD-ROM image (`cdrom`)
 * - `hda`        — a raw hard disk image (`hda`)
 * - `bzimage`    — a Linux kernel (+ optional initrd) booted directly
 * - `filesystem` — a 9p flat filesystem tree (`baseurl` + `fs.json`)
 */
export type ImageType = "iso" | "hda" | "bzimage" | "filesystem";

export interface EmulatorConfig {
  memorySize: number;
  vgaMemorySize: number;
  imageType: ImageType;
  imageUrl?: string;
  /** For large images, stream via HTTP range requests instead of downloading whole. */
  imageAsync: boolean;
  /** Required by v86 when `imageAsync` is true: total image size in bytes. */
  imageSize?: number;
  initialStateUrl?: string;
  fsBaseUrl?: string;
  fsJsonUrl?: string;
  cmdline?: string;
}

function envBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === "true" || value === "1";
}

function envInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Configuration is read from Vite env vars (VITE_*) so the same build can
 * point at different guest images without code changes. A query string can
 * override the image URL for quick experiments, e.g. `?image=/images/foo.iso`.
 */
export function loadConfig(): EmulatorConfig {
  const params = new URLSearchParams(window.location.search);

  return {
    // The full real node (kine + kube-apiserver + controller-manager + scheduler
    // + containerd + a real kubelet + a running container) needs noticeably more
    // than the control-plane-only build. containerd's state dir is tmpfs-backed
    // (see guest-init.sh) to speed container start, so the image rootfs copies
    // live in RAM too; default to 1792MB. Do NOT use 2048: 2048*1024*1024 is
    // exactly 2^31, which overflows v86's 32-bit signed memory_size math and the
    // VM hangs right after mounting root. 1792MB is the safe ceiling under 2GB.
    // Override with VITE_MEMORY_MB.
    memorySize: envInt(import.meta.env.VITE_MEMORY_MB) !== undefined
      ? (envInt(import.meta.env.VITE_MEMORY_MB) as number) * 1024 * 1024
      : 1792 * 1024 * 1024,
    vgaMemorySize: 2 * 1024 * 1024,
    imageType: (import.meta.env.VITE_IMAGE_TYPE as ImageType) ?? "filesystem",
    imageUrl: params.get("image") ?? import.meta.env.VITE_IMAGE_URL,
    imageAsync: envBool(import.meta.env.VITE_IMAGE_ASYNC, false),
    imageSize: envInt(import.meta.env.VITE_IMAGE_SIZE),
    initialStateUrl: import.meta.env.VITE_INITIAL_STATE,
    fsBaseUrl: import.meta.env.VITE_FS_BASE_URL ?? asset("/images/v86-k8s/rootfs-flat/"),
    fsJsonUrl: import.meta.env.VITE_FS_JSON_URL ?? withFsVersion(asset("/images/v86-k8s/fs.json")),
    cmdline: import.meta.env.VITE_CMDLINE,
  };
}

/** Translate the high-level config into the v86 constructor options. */
export function toV86Options(cfg: EmulatorConfig): V86Options {
  const opts: V86Options = {
    wasm_path: asset("/v86/v86.wasm"),
    bios: { url: asset("/v86/seabios.bin") },
    vga_bios: { url: asset("/v86/vgabios.bin") },
    memory_size: cfg.memorySize,
    vga_memory_size: cfg.vgaMemorySize,
    autostart: true,
    disable_speaker: true,
  };

  const imageRef = () => {
    const ref: { url?: string; async?: boolean; size?: number } = { url: cfg.imageUrl };
    if (cfg.imageAsync) {
      ref.async = true;
      ref.size = cfg.imageSize;
    }
    return ref;
  };

  switch (cfg.imageType) {
    case "iso":
      opts.cdrom = imageRef();
      break;
    case "hda":
      opts.hda = imageRef();
      break;
    case "bzimage":
      opts.bzimage = { url: cfg.imageUrl };
      opts.cmdline = cfg.cmdline ?? "console=ttyS0 root=/dev/ram0 rw init=/sbin/init";
      break;
    case "filesystem":
      opts.filesystem = { baseurl: cfg.fsBaseUrl, basefs: cfg.fsJsonUrl };
      opts.bzimage_initrd_from_filesystem = true;
      opts.cmdline = cfg.cmdline ??
        "console=ttyS0 rw root=host9p rootfstype=9p rootflags=trans=virtio,cache=loose modules=virtio_pci tsc=reliable";
      break;
  }

  if (cfg.initialStateUrl) {
    opts.initial_state = { url: cfg.initialStateUrl };
  }

  return opts;
}
