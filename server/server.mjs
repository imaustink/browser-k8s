// Minimal zero-dependency static file server for the production build.
//
// The only thing that makes this different from any other static server is
// that it sends the COOP/COEP headers v86 needs for SharedArrayBuffer.
//
// Usage: npm run build && npm start

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../dist", import.meta.url));
const port = Number(process.env.PORT) || 8080;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".bin": "application/octet-stream",
  ".iso": "application/octet-stream",
  ".img": "application/octet-stream",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const server = createServer(async (req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");

  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    // Prevent path traversal: normalize and confine to root.
    const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    let filePath = join(root, rel);

    let info = await stat(filePath).catch(() => null);
    if (info?.isDirectory()) {
      filePath = join(filePath, "index.html");
      info = await stat(filePath).catch(() => null);
    }
    if (!info) {
      // SPA-ish fallback to index.html for unknown non-asset routes.
      filePath = join(root, "index.html");
      info = await stat(filePath).catch(() => null);
      if (!info) {
        res.writeHead(404).end("Not found");
        return;
      }
    }

    const body = await readFile(filePath);
    res.writeHead(200, { "Content-Type": MIME[extname(filePath)] ?? "application/octet-stream" });
    res.end(body);
  } catch (err) {
    res.writeHead(500).end(`Server error: ${err instanceof Error ? err.message : String(err)}`);
  }
});

server.listen(port, () => {
  console.log(`browser-k8s serving ${root} on http://localhost:${port}`);
  console.log("COOP/COEP headers enabled (cross-origin isolated).");
});
