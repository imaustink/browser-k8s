/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_IMAGE_TYPE?: "iso" | "hda" | "bzimage" | "filesystem";
  readonly VITE_IMAGE_URL?: string;
  readonly VITE_IMAGE_ASYNC?: string;
  readonly VITE_IMAGE_SIZE?: string;
  readonly VITE_INITIAL_STATE?: string;
  readonly VITE_FS_BASE_URL?: string;
  readonly VITE_FS_JSON_URL?: string;
  readonly VITE_CMDLINE?: string;
  readonly VITE_MEMORY_MB?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
