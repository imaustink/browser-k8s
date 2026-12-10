import { defineConfig } from "vite";

// The guest's CPUs run in workers on a SharedArrayBuffer, which is only
// available in a cross-origin isolated context. These headers enable that in
// the dev server and the `vite preview` server.
const crossOriginIsolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  // Project Pages serve from https://<user>.github.io/<repo>/, so the build
  // needs a non-root base. Set VITE_BASE="/<repo>/" in CI; defaults to "/"
  // for the dev server, `vite preview`, and user/org or custom-domain Pages.
  base: process.env.VITE_BASE || "/",
  server: {
    headers: crossOriginIsolation,
  },
  preview: {
    headers: crossOriginIsolation,
  },
  // unkernel loads its kernel and inline workers relative to its own module;
  // pre-bundling would move it away from them (unkernel's docs say so too).
  optimizeDeps: {
    exclude: ["unkernel"],
  },
  build: {
    target: "es2022",
  },
});
