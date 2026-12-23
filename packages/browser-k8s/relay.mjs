// browser-k8s relay: a way out for the nodes past what a web page can reach.
//
//   npx browser-k8s relay --origin https://lab.example.com
//
// A browser-k8s node's HTTP and HTTPS requests are made by the page, with
// fetch(), so they reach only the sites that allow pages (CORS): not
// container registries, not most APIs. A relay is a small server you run next
// to your page that makes them instead. Give the lab its URL (?relay=URL on
// the page, or relay="URL" on <k8s-exercise>) and the nodes get the internet
// as a server sees it: every site, every header, redirects as the site sent
// them, and live image pulls from Docker Hub, ghcr.io and the rest.
//
// The protocol is one POST per request. Its body is the node's request as
// HTTP/1.1 bytes, in a proxy's form (an absolute URL in the request line);
// the answer's body is the site's response as HTTP/1.1 bytes, which the page
// passes to the node untouched. The POST is a "simple" request (text/plain,
// no headers of its own), so the browser sends it without asking first
// (preflight), and neither side's headers are limited by what a page may set
// or read.
//
// A relay is an open door to the internet for whoever can reach it, so it
// checks:
//   - the page's origin (Origin) against --origin (default: its own host).
//     That's the lab's origin (exercise.html, which makes the requests), not
//     the site that embeds it;
//   - the target: http or https on port 80 or 443, a name allowed by
//     --allow-host and not refused by --deny-host;
//   - the address the name resolves to: never a private, loopback,
//     link-local or other reserved address (unless --allow-private), and the
//     connection goes to the address that was checked;
//   - sizes and time: a request body up to --max-body, an answer's headers
//     within a minute, no more than --max-per-client requests at once from
//     one address.
// A non-browser client can send any Origin, so the origin check only keeps
// other sites' pages from using your relay; the address checks keep anyone
// from reaching your own network through it.
//
// Use it on its own (the command, or `node relay.mjs`), or put its handler
// in your server:
//
//   import { createRelay } from "browser-k8s/relay";
//   const relay = createRelay({ origins: ["https://lab.example.com"] });
//   http.createServer((req, res) => req.url.startsWith("/relay") ? relay(req, res) : site(req, res));
//
// Needs Node 18+. No other dependencies.

import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { fileURLToPath } from "node:url";

/** The relay's protocol version, in its GET answer. */
export const RELAY_VERSION = 1;

const DEFAULTS = {
  origins: ["self"],
  allowHosts: [],
  denyHosts: [],
  allowPrivate: false,
  ports: [80, 443],
  maxBody: 32 * 2 ** 20,
  maxPerClient: 64,
  headerTimeoutMs: 60_000,
  idleTimeoutMs: 5 * 60_000,
  trustProxy: false,
};

// Not passed on to the site: hop-by-hop headers, and the guest egress's own.
const DROP_REQUEST = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "x-browser-k8s-scheme"]);
// Not passed back: hop-by-hop headers. The body is de-chunked here and ends
// at the connection's close, as the page writes it.
const DROP_RESPONSE = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "trailer", "upgrade"]);

// Addresses a relay never connects to, unless allowPrivate: everything that
// isn't the public internet (RFC 6890 and friends).
const RESERVED = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) RESERVED.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 96], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
]) RESERVED.addSubnet(net, bits, "ipv6");

/** Whether a relay may connect to this address (false for private, loopback, link-local and other reserved ones). */
export function isPublicAddress(address) {
  const family = isIP(address);
  if (!family) return false;
  // An IPv4 address mapped into IPv6 (::ffff:10.0.0.1) is that IPv4 address.
  // (Not a subnet in RESERVED: BlockList counts every IPv4 address as in ::ffff:0:0/96.)
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPublicAddress(mapped[1]);
  return !RESERVED.check(address, family === 4 ? "ipv4" : "ipv6");
}

/** Whether a host name matches a pattern: example.com (just it) or *.example.com (its subdomains). */
export function hostMatches(host, pattern) {
  host = host.toLowerCase().replace(/\.$/, "");
  pattern = pattern.toLowerCase().replace(/\.$/, "");
  if (pattern === "*") return true;
  if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
  return host === pattern;
}

/**
 * The relay's request handler, for http.createServer or any server that
 * gives it Node's (req, res). It answers whatever path it is given:
 *   OPTIONS  a preflight (the page doesn't need one; another client might)
 *   GET      { relay: "browser-k8s", version } (is a relay here?)
 *   POST     a node's request, relayed
 */
export function createRelay(options = {}) {
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) };
  const log = o.log ?? (() => {});
  const resolve = o.lookup ?? ((host) => dnsLookup(host, { all: true, verbatim: true }));
  const active = new Map();

  const originAllowed = (req) => {
    const origin = req.headers.origin;
    if (o.origins.includes("*")) return true;
    if (!origin || origin === "null") return false;
    if (o.origins.includes(origin)) return true;
    if (o.origins.includes("self")) {
      try {
        return new URL(origin).host === req.headers.host;
      } catch {
        return false;
      }
    }
    return false;
  };

  const cors = (req) => {
    const origin = req.headers.origin;
    return {
      "Access-Control-Allow-Origin": origin && origin !== "null" && !o.origins.includes("*") ? origin : "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      "Cross-Origin-Resource-Policy": "cross-origin",
      Vary: "Origin",
    };
  };

  // Behind a proxy, the client is the entry the proxy appended: the last one.
  // Earlier entries come from the client itself and could be anything.
  const clientOf = (req) => {
    const fwd = o.trustProxy && typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"].split(",").pop().trim() : "";
    return fwd || req.socket.remoteAddress || "?";
  };

  return function relay(req, res) {
    if (!originAllowed(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }).end(`browser-k8s relay: ${req.headers.origin ? `pages from ${req.headers.origin} may not use this relay` : "no Origin: only pages may use this relay"}\n`);
      return;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors(req)).end();
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      res.writeHead(200, { ...cors(req), "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify({ relay: "browser-k8s", version: RELAY_VERSION }));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { ...cors(req), Allow: "GET, POST, OPTIONS" }).end();
      return;
    }
    const client = clientOf(req);
    const n = active.get(client) ?? 0;
    if (n >= o.maxPerClient) {
      res.writeHead(429, { ...cors(req), "Content-Type": "text/plain; charset=utf-8" }).end(`browser-k8s relay: more than ${o.maxPerClient} requests at once from ${client}\n`);
      return;
    }
    active.set(client, n + 1);
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      const left = (active.get(client) ?? 1) - 1;
      if (left > 0) active.set(client, left);
      else active.delete(client);
    };
    res.on("close", release);
    relayOne(req, res, o, cors(req), resolve, log).catch((err) => {
      log(`relay: ${err.message}`);
      if (!res.headersSent) res.writeHead(500, { ...cors(req), "Content-Type": "text/plain; charset=utf-8" }).end(`browser-k8s relay: ${err.message}\n`);
      else res.destroy();
    });
  };
}

async function readBody(req, max) {
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error(`the request is over ${max} bytes`), { status: 413 });
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

/** A node's request as the page sends it: a request line with an absolute URL, headers, and a body. */
export function parseRelayed(bytes) {
  const end = bytes.indexOf("\r\n\r\n");
  if (end < 0) throw new Error("not an HTTP request (no end of headers)");
  const [line, ...lines] = bytes.subarray(0, end).toString("latin1").split("\r\n");
  const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(line);
  if (!m) throw new Error(`not an HTTP request line: ${line.slice(0, 100)}`);
  const headers = [];
  for (const l of lines) {
    const c = l.indexOf(":");
    if (c <= 0) throw new Error(`not a header: ${l.slice(0, 100)}`);
    headers.push([l.slice(0, c).trim(), l.slice(c + 1).trim()]);
  }
  return { method: m[1], url: m[2], headers, body: bytes.subarray(end + 4) };
}

async function relayOne(req, res, o, cors, resolve, log) {
  // Every answer to a POST the origin check let through is readable by the
  // page; what the site said is in its body.
  const answer = (status, text) => {
    const body = Buffer.from(`browser-k8s relay: ${text}\n`);
    const head = `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "-"}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
    res.writeHead(200, { ...cors, "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
    res.end(Buffer.concat([Buffer.from(head, "latin1"), body]));
  };

  let inner;
  try {
    inner = parseRelayed(await readBody(req, o.maxBody));
  } catch (err) {
    res.writeHead(err.status ?? 400, { ...cors, "Content-Type": "text/plain; charset=utf-8" }).end(`browser-k8s relay: ${err.message}\n`);
    return;
  }
  const { method } = inner;
  let url;
  try {
    url = new URL(inner.url);
  } catch {
    return answer(400, `${inner.url}: not an absolute URL`);
  }
  const what = `${method} ${url.href}`;
  if (url.protocol !== "http:" && url.protocol !== "https:") return answer(400, `${url.protocol} isn't relayed (http and https only)`);
  if (method === "CONNECT" || method === "TRACE") return answer(405, `${method} isn't relayed`);
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  if (!o.ports.includes(port)) return answer(403, `port ${port} isn't relayed (${o.ports.join(", ")} only)`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (o.denyHosts.some((p) => hostMatches(host, p))) return answer(403, `${host} is refused by this relay`);
  if (o.allowHosts.length && !o.allowHosts.some((p) => hostMatches(host, p))) return answer(403, `${host} isn't one of the sites this relay allows`);

  // Resolve here and connect to an address that was checked, so a name can't
  // point somewhere else between the check and the connection (rebinding).
  let address, family;
  if (isIP(host)) {
    address = host;
    family = isIP(host);
  } else {
    let found;
    try {
      found = await resolve(host);
    } catch (err) {
      return answer(502, `${host}: ${err.code === "ENOTFOUND" ? "no such host" : err.message}`);
    }
    const ok = found.filter((a) => o.allowPrivate || isPublicAddress(a.address));
    if (!ok.length) return answer(403, `${host} is a private address (${found.map((a) => a.address).join(", ")}); this relay reaches the public internet only`);
    ({ address, family } = ok[0]);
  }
  if (!o.allowPrivate && !isPublicAddress(address)) return answer(403, `${address} is a private address; this relay reaches the public internet only`);

  const raw = [];
  for (const [k, v] of inner.headers) if (!DROP_REQUEST.has(k.toLowerCase())) raw.push(k, v);
  raw.push("Host", url.host);
  if (inner.body.length || !["GET", "HEAD", "DELETE", "OPTIONS"].includes(method)) raw.push("Content-Length", String(inner.body.length));

  // The page may have gone away while its body was read or the name resolved:
  // "close" has already fired (and freed its slot), so don't start a request
  // nothing would stop.
  if (res.destroyed) return;
  const t0 = Date.now();
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const upstream = send({
    method,
    host: address,
    family,
    port,
    path: url.pathname + url.search,
    headers: raw,
    servername: isIP(host) ? undefined : host,
    // The site's response goes back as it was: no redirects followed, no decoding.
    agent: false,
    setHost: false,
    timeout: o.headerTimeoutMs,
  });
  upstream.on("timeout", () => upstream.destroy(new Error(`no answer within ${o.headerTimeoutMs / 1000}s`)));
  // The page went away: stop the site's answer too.
  res.on("close", () => {
    if (!res.writableFinished) upstream.destroy();
  });

  let started = false;
  upstream.on("response", (up) => {
    started = true;
    upstream.setTimeout(o.idleTimeoutMs);
    const lines = [`HTTP/1.1 ${up.statusCode} ${up.statusMessage || "-"}`];
    for (let i = 0; i < up.rawHeaders.length; i += 2) {
      if (!DROP_RESPONSE.has(up.rawHeaders[i].toLowerCase())) lines.push(`${up.rawHeaders[i]}: ${up.rawHeaders[i + 1]}`);
    }
    lines.push("Connection: close", "", "");
    res.writeHead(200, { ...cors, "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
    res.write(Buffer.from(lines.join("\r\n"), "latin1"));
    up.on("data", (chunk) => {
      if (!res.write(chunk)) {
        up.pause();
        res.once("drain", () => up.resume());
      }
    });
    up.on("end", () => {
      res.end();
      log(`relay: ${what}: ${up.statusCode} (${Date.now() - t0} ms)`);
    });
    up.on("error", (err) => {
      log(`relay: ${what}: ${err.message} (after the headers)`);
      res.destroy(err);
    });
  });
  upstream.on("error", (err) => {
    if (started) return;
    log(`relay: ${what}: ${err.message}`);
    answer(502, `${url.href}: ${err.message}`);
  });
  upstream.end(inner.body.length ? inner.body : undefined);
}

const STATUS_TEXT = { 400: "Bad Request", 403: "Forbidden", 405: "Method Not Allowed", 502: "Bad Gateway" };

// --- Command line --------------------------------------------------------------

export const RELAY_USAGE = `browser-k8s relay: a way out for the nodes, past what a web page can reach

  browser-k8s relay [options]

  --port N               listen on port N (default: $PORT, or 8787)
  --listen ADDR          the address to listen on (default: every one)
  --origin URL           a page origin that may use the relay (repeat; "self":
                         pages from the relay's own host, the default; "*": any)
  --allow-host PATTERN   relay only to these sites (repeat; example.com or
                         *.example.com; default: any public site)
  --deny-host PATTERN    never relay to these sites (repeat)
  --allow-private        reach private and loopback addresses too (testing only)
  --max-body BYTES       the largest request body (default 32 MiB)
  --max-per-client N     requests at once from one address (default 64)
  --trust-proxy          take the client's address from X-Forwarded-For
                         (the last entry: the one your proxy added)
  --quiet                no line per request

Give the lab the relay's URL: ?relay=https://relay.example.com/ on the page,
or <k8s-exercise relay="https://relay.example.com/">.`;

/** Options from the command line (browser-k8s relay ...). */
export function parseRelayArgs(argv) {
  const opts = { origins: [], allowHosts: [], denyHosts: [], port: Number(process.env.PORT) || 8787, listen: undefined, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--port") opts.port = Number(value());
    else if (a === "--listen") opts.listen = value();
    else if (a === "--origin") opts.origins.push(...value().split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean));
    else if (a === "--allow-host") opts.allowHosts.push(...value().split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--deny-host") opts.denyHosts.push(...value().split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--allow-private") opts.allowPrivate = true;
    else if (a === "--max-body" || a === "--max-per-client") {
      // NaN would turn the limit off (size > NaN is never true): refuse it.
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1) throw new Error(`relay: ${a} needs a positive whole number`);
      opts[a === "--max-body" ? "maxBody" : "maxPerClient"] = n;
    }
    else if (a === "--trust-proxy") opts.trustProxy = true;
    else if (a === "--quiet") opts.quiet = true;
    else throw new Error(`relay: unknown option ${a}`);
  }
  if (!opts.origins.length) opts.origins = ["self"];
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) throw new Error("relay: --port needs a port number");
  return opts;
}

/** Run a relay until the process ends. Resolves with the listening server. */
export function serveRelay(argv) {
  const opts = parseRelayArgs(argv);
  const relay = createRelay({ ...opts, log: opts.quiet ? undefined : (msg) => console.log(msg) });
  const server = createServer(relay);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.listen, () => {
      const { port } = server.address();
      console.log(`browser-k8s relay on port ${port}, for pages from ${opts.origins.join(", ")}${opts.allowHosts.length ? `, to ${opts.allowHosts.join(", ")}` : ""}`);
      resolve(server);
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:fs")).realpathSync(process.argv[1])) {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help")) console.log(RELAY_USAGE);
  else
    serveRelay(argv).catch((err) => {
      console.error(`browser-k8s: ${err.message}`);
      process.exit(1);
    });
}
