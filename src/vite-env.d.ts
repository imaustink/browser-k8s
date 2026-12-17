/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Default guest memory in MiB (1024–4096, or up to 16384 with the wasm64 kernel); `?mem=` overrides it. */
  readonly VITE_MEMORY_MB?: string;
  /** Cache-busting token for the guest images (set by CI). */
  readonly VITE_ASSET_VERSION?: string;
  /** "1" when public/images/unkernel64.wasm exists at build time (vite.config.ts): nodes may go past 4 GiB. */
  readonly VITE_KERNEL64?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
