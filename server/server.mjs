// Minimal zero-dependency static file server for the production build.
//
// Two things make it different from the simplest static server: it sends the
// COOP/COEP headers that make the page cross-origin isolated (the guest's CPUs
// share memory across workers), and it answers HTTP Range requests, because
// the guest reads its disk images (images/*.erofs, images/*.ext4) in ranges.
//
// Usage: npm run build && npm start
//
// RELAY=1 also runs a relay (browser-k8s relay) at /relay, for pages from
// this server (and RELAY_ORIGINS, comma-separated): open the page with
// ?relay=/relay and the cluster reaches every site and pulls images live.

import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createRelay } from "../packages/browser-k8s/relay.mjs";

const root = fileURLToPath(new URL("../dist", import.meta.url));
const port = Number(process.env.PORT) || 8080;
// HEADERS=none serves without the isolation headers, like GitHub Pages: the
// service worker (coi-serviceworker.js) has to provide them.
const isolate = process.env.HEADERS !== "none";
const relay = /^(1|on|true)$/i.test(process.env.RELAY ?? "")
  ? createRelay({
      origins: ["self", ...(process.env.RELAY_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean)],
      log: (msg) => console.log(msg),
    })
  : null;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const server = createServer(async (req, res) => {
  if (isolate) {
    // The same as public/_headers: CORP lets an isolated site embed the
    // exercise lab, and Document-Isolation-Policy isolates the lab inside an
    // iframe on a site that isn't (Chrome, Edge).
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Document-Isolation-Policy", "isolate-and-require-corp");
  }

  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (relay && (url.pathname === "/relay" || url.pathname === "/relay/")) return relay(req, res);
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

    const headers = {
      "Content-Type": MIME[extname(filePath)] ?? "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Last-Modified": info.mtime.toUTCString(),
      ETag: `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`,
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (range && (range[1] || range[2])) {
      // bytes=a-b, bytes=a- or bytes=-n (the last n bytes).
      let start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
      let end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
      if (start > end || start >= info.size) {
        res.writeHead(416, { "Content-Range": `bytes */${info.size}` }).end();
        return;
      }
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${info.size}`, "Content-Length": end - start + 1 });
      if (req.method === "HEAD") res.end();
      else createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, "Content-Length": info.size });
    if (req.method === "HEAD") res.end();
    else createReadStream(filePath).pipe(res);
  } catch (err) {
    res.writeHead(500).end(`Server error: ${err instanceof Error ? err.message : String(err)}`);
  }
});

server.listen(port, () => {
  console.log(`browser-k8s serving ${root} on http://localhost:${port}`);
  if (relay) console.log("Relay at /relay (open the page with ?relay=/relay).");
  console.log(isolate ? "Isolation headers enabled (cross-origin isolated); Range requests supported." : "No isolation headers (like GitHub Pages); Range requests supported.");
});
