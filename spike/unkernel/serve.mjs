// Static server with COOP/COEP + Range, and a Wisp endpoint at /wisp/.
import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";
const ROOT = path.resolve("."), PORT = Number(process.env.PORT ?? 8099);
const MAP = { "/debian.erofs": path.join(os.homedir(), ".cache/unkernel/v0.3.0-261208-e33fa0c/debian.erofs") };
const TYPES = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };
const srv = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const f = MAP[u] ?? path.join(ROOT, u === "/" ? "web/index.html" : u);
  if (!f.startsWith(ROOT) && !MAP[u]) { res.writeHead(403).end(); return; }
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end(); return; }
    const h = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Type": TYPES[path.extname(f)] ?? "application/octet-stream", "Accept-Ranges": "bytes", "ETag": `"${st.size}-${st.mtimeMs}"`, "Cache-Control": "no-cache" };
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    if (m) { const s = +m[1], e = m[2] ? +m[2] : st.size - 1;
      res.writeHead(206, { ...h, "Content-Range": `bytes ${s}-${e}/${st.size}`, "Content-Length": e - s + 1 }); fs.createReadStream(f, { start: s, end: e }).pipe(res);
    } else { res.writeHead(200, { ...h, "Content-Length": st.size }); req.method === "HEAD" ? res.end() : fs.createReadStream(f).pipe(res); }
  });
});
srv.on("upgrade", (req, sock, head) => { if (req.url.startsWith("/wisp/")) wisp.routeRequest(req, sock, head); else sock.end(); });
srv.listen(PORT, "127.0.0.1", () => console.log(`serving on http://127.0.0.1:${PORT}/`));
