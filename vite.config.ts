import { defineConfig } from "vite";

// v86 requires SharedArrayBuffer, which is only available in a
// cross-origin isolated context. These headers enable that both in the
// dev server and the `vite preview` server.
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
  // v86 is loaded as a classic script (public/v86/libv86.js) and used via the
  // global `V86`, so it must not be pulled into the module graph.
  optimizeDeps: {
    exclude: ["v86"],
  },
  build: {
    target: "es2022",
  },
});
