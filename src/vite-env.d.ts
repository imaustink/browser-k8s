/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Default guest memory in MiB (1024–4096); `?mem=` overrides it. */
  readonly VITE_MEMORY_MB?: string;
  /** Cache-busting token for the guest images (set by CI). */
  readonly VITE_ASSET_VERSION?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
