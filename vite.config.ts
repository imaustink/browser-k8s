import { defineConfig } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";

// The guest's CPUs run in workers on a SharedArrayBuffer, which is only
// available in a cross-origin isolated context. These headers enable that in
// the dev server and the `vite preview` server.
// Document-Isolation-Policy isolates the exercise lab inside an iframe on a
// site that isn't isolated (Chrome, Edge); CORP lets an isolated site embed it.
const crossOriginIsolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "Document-Isolation-Policy": "isolate-and-require-corp",
};

export default defineConfig({
  // `npm run dev:lan` serves over HTTPS (a self-signed certificate) on every
  // interface, for other devices on the network: cross-origin isolation, and
  // so SharedArrayBuffer, needs a secure context, which plain http:// to an
  // IP address isn't.
  plugins: process.env.HTTPS ? [basicSsl()] : [],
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
    rollupOptions: {
      // The app, and the exercise lab that embed.js puts on training sites.
      input: { main: "index.html", exercise: "exercise.html" },
    },
  },
});
