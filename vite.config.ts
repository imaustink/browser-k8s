import { defineConfig, type Plugin } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { existsSync } from "node:fs";
import { createRelay } from "./packages/browser-k8s/relay.mjs";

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

// The wasm64 kernel (nodes past 4 GiB) is optional: `npm run setup` downloads
// it when this repo has a release of it for the installed unkernel version.
// Without it the launcher offers up to 4 GiB per node, as before.
const kernel64 = existsSync(new URL("public/images/unkernel64.wasm", import.meta.url));

// RELAY=1 runs a relay (browser-k8s relay) at /relay in the dev and preview
// servers, as server/server.mjs does: open the page with ?relay=/relay.
const relayPlugin = (): Plugin => {
  const relay = createRelay({ log: (msg) => console.log(msg) });
  const mount = (server: { middlewares: { use(path: string, fn: (req: any, res: any, next: () => void) => void): void } }) =>
    server.middlewares.use("/relay", (req, res, next) => (req.url === "/" || req.url === "" ? relay(req, res) : next()));
  return { name: "browser-k8s-relay", configureServer: mount, configurePreviewServer: mount };
};

export default defineConfig({
  define: {
    "import.meta.env.VITE_KERNEL64": JSON.stringify(kernel64 ? "1" : ""),
  },
  // `npm run dev:lan` serves over HTTPS (a self-signed certificate) on every
  // interface, for other devices on the network: cross-origin isolation, and
  // so SharedArrayBuffer, needs a secure context, which plain http:// to an
  // IP address isn't.
  plugins: [...(process.env.HTTPS ? [basicSsl()] : []), ...(/^(1|on|true)$/i.test(process.env.RELAY ?? "") ? [relayPlugin()] : [])],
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
