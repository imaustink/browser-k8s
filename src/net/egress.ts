// The page's side of a node's way out (build/egress, in the guest). A
// browser can't open sockets, so the node's HTTP and HTTPS requests come
// here, already out of TLS, over vsock: one plain HTTP/1.1 request per
// connection. The page makes each with fetch() and writes the response back,
// then closes the connection.
//
// fetch() reaches what the browser lets a page reach: sites that allow it
// (CORS: GitHub's raw files, npm, PyPI, ...). For the rest the node gets a
// 502 that says so. Container registries don't allow it, so k3s's registry
// mirror (registries.yaml) points at REGISTRY_HOST, which is answered from a
// static registry: files on any web server, written by
// `browser-k8s images registry`.
//
// With a relay (browser-k8s relay, a small server the site runs), requests go
// to it instead, and it makes them: every site, with every header, as a
// server would. The page sends the node's request as HTTP/1.1 bytes in a
// plain POST and passes the relay's answer, the site's response as HTTP/1.1
// bytes, back to the node untouched. Images not in the static registry are
// then pulled live: containerd falls back from the mirror to the real
// registry, through the relay like everything else.
//
// No dependencies, and only type annotations Node can strip (the Node boot
// test runs it directly).

/** The part of unkernel's VsockConnection this uses. */
export interface ByteStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array | string>;
}

export interface EgressOptions {
  /** The static registry's base URL (browser-k8s images registry), if any. */
  registry?: string;
  /**
   * A relay's URL (browser-k8s relay): it makes the requests instead of the
   * page's fetch(), so they reach every site, not only those that allow
   * pages (CORS).
   */
  relay?: string;
  /** Make plain-HTTP requests over HTTPS (a page served over HTTPS can't fetch http:). Not through a relay. */
  upgradeHttp?: boolean;
  /** One line per request. */
  log?: (msg: string) => void;
  fetch?: typeof fetch;
}

/** The registry mirror's name (k8s-boot's registries.yaml). */
export const REGISTRY_HOST = "registry.browser-k8s.internal";

/** The vsock port the guest's egress connects to (k8s-boot's K8S_EGRESS_PORT). */
export const EGRESS_PORT = 5556;

interface Request {
  method: string;
  target: string;
  headers: [string, string][];
  body?: Uint8Array;
}

interface Answer {
  /** A whole HTTP/1.1 response, written as it is (a relay's answer). */
  raw?: ReadableStream<Uint8Array>;
  status: number;
  statusText?: string;
  headers: [string, string][];
  body?: ReadableStream<Uint8Array> | Uint8Array | null;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// Not passed on: hop-by-hop headers, ones fetch() sets itself, and ones that
// would only make the browser ask the site's permission first (preflight).
const DROP_REQUEST = new Set(["host", "connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "accept-encoding", "user-agent", "x-browser-k8s-scheme"]);
// fetch() has already undone the encoding and doesn't say how long the body is.
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length"]);

/** Answer one connection from a node's egress: read a request, fetch it, write the response, close. */
export async function serveEgress(conn: ByteStream, opts: EgressOptions = {}): Promise<void> {
  const reader = new BufferedReader(conn.readable.getReader());
  const writer = conn.writable.getWriter();
  let req: Request | undefined;
  try {
    req = await readRequest(reader);
    if (!req) return;
    const answer = await handle(req, opts);
    await writeAnswer(writer, req, answer);
  } catch (err) {
    opts.log?.(`egress: ${req ? `${req.method} ${req.target}` : "a request"}: ${err instanceof Error ? err.message : err}`);
  } finally {
    reader.release();
    await writer.close().catch(() => {});
  }
}

async function handle(req: Request, opts: EgressOptions): Promise<Answer> {
  const header = (name: string) => req.headers.find(([k]) => k.toLowerCase() === name)?.[1];
  const host = (header("host") ?? "").toLowerCase();
  let scheme = header("x-browser-k8s-scheme") === "https" ? "https" : "http";
  const path = req.target.startsWith("/") ? req.target : new URL(req.target).pathname + new URL(req.target).search;
  if (!host) return text(400, "browser-k8s egress: no Host header");
  if (host.split(":")[0] === REGISTRY_HOST) return registry(req, path, opts);
  if (opts.relay) return viaRelay(req, `${scheme}://${host}${path}`, opts.relay, opts);
  if (scheme === "http" && opts.upgradeHttp) scheme = "https";
  const url = `${scheme}://${host}${path}`;
  const f = opts.fetch ?? fetch;
  const headers = new Headers();
  for (const [k, v] of req.headers) {
    if (!DROP_REQUEST.has(k.toLowerCase())) {
      try {
        headers.append(k, v);
      } catch {} // a header the browser won't let a page set
    }
  }
  const body = req.body && req.method !== "GET" && req.method !== "HEAD" ? (req.body as Uint8Array<ArrayBuffer>) : undefined;
  const init = (h: Headers): RequestInit => ({ method: req.method, headers: h, body, redirect: "follow", credentials: "omit", mode: "cors" });
  let res: Response;
  try {
    res = await f(url, init(headers));
  } catch (err) {
    // Headers beyond the few a page may always send make the browser ask the
    // site first (preflight), and many sites that allow pages say no to
    // those: npm to npm's own (npm-command), PyPI to pip's Cache-Control.
    // Once more without them.
    const plain = safelisted(headers);
    try {
      if ([...plain].length === [...headers].length) throw err;
      res = await f(url, init(plain));
      opts.log?.(`egress: ${req.method} ${url}: without its own headers`);
    } catch {
      opts.log?.(`egress: ${req.method} ${url}: refused`);
      return text(
        502,
        `browser-k8s: the browser couldn't fetch ${url}.\n` +
          `A web page can only reach sites that allow it (CORS), and this one doesn't, or it can't be reached.\n` +
          `A relay reaches every site: run \`npx browser-k8s relay\` and give the lab its URL (?relay=URL).\n` +
          `(${err instanceof Error ? err.message : err})\n`,
      );
    }
  }
  opts.log?.(`egress: ${req.method} ${url}: ${res.status}`);
  return { status: res.status, statusText: res.statusText, headers: [...res.headers].filter(([k]) => !DROP_RESPONSE.has(k.toLowerCase())), body: res.body };
}

// The headers a page may send without the browser asking the site first
// (CORS-safelisted request headers), with the values it allows.
const SIMPLE_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"];
function safelisted(h: Headers): Headers {
  const out = new Headers();
  for (const [k, v] of h) {
    const simple =
      k === "accept" || k === "accept-language" || k === "content-language" || (k === "range" && /^bytes=\d+-\d*$/.test(v)) ||
      (k === "content-type" && SIMPLE_TYPES.includes(v.split(";")[0].trim().toLowerCase()));
    if (simple && v.length <= 128) out.append(k, v);
  }
  return out;
}

// --- Through a relay -----------------------------------------------------------

// Not sent to the relay: hop-by-hop headers and egress's own. The body is
// whole here, so it gets a Content-Length of its own.
const DROP_RELAYED = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "x-browser-k8s-scheme"]);

/** The node's request as the relay takes it: HTTP/1.1, with the absolute URL in the request line (a proxy's form). */
export function relayedRequest(req: { method: string; headers: [string, string][]; body?: Uint8Array }, url: string): Uint8Array<ArrayBuffer> {
  const body = req.body ?? new Uint8Array();
  const lines = [`${req.method} ${url} HTTP/1.1`];
  for (const [k, v] of req.headers) if (!DROP_RELAYED.has(k.toLowerCase())) lines.push(`${k}: ${v}`);
  if (body.length) lines.push(`Content-Length: ${body.length}`);
  lines.push("", "");
  return concat([enc.encode(lines.join("\r\n")), body]) as Uint8Array<ArrayBuffer>;
}

async function viaRelay(req: Request, url: string, relay: string, opts: EgressOptions): Promise<Answer> {
  const f = opts.fetch ?? fetch;
  let res: Response;
  try {
    // text/plain and no headers of its own: the browser sends it without asking the relay first (preflight).
    res = await f(relay, { method: "POST", headers: { "Content-Type": "text/plain" }, body: relayedRequest(req, url), credentials: "omit", mode: "cors", redirect: "error" });
  } catch (err) {
    opts.log?.(`egress: ${req.method} ${url}: the relay didn't answer`);
    return text(502, `browser-k8s: the relay (${relay}) didn't answer for ${url}.\n(${err instanceof Error ? err.message : err})\n`);
  }
  if (!res.ok || !res.body) {
    const why = (await res.text().catch(() => "")).trim();
    opts.log?.(`egress: ${req.method} ${url}: the relay said ${res.status}`);
    return text(502, `browser-k8s: the relay (${relay}) refused ${url}: HTTP ${res.status}${why ? `\n${why}` : ""}\n`);
  }
  opts.log?.(`egress: ${req.method} ${url}: through the relay`);
  return { status: 200, headers: [], raw: res.body };
}

// --- The static registry ------------------------------------------------------------

// A static registry is the Distribution API's GETs as files:
//   <base>/<registry>/<repository>/manifests/<tag, or sha256-HEX>
//   <base>/blobs/sha256-HEX
// containerd asks the mirror for /v2/<repository>/... with ?ns=<registry>.
async function registry(req: Request, path: string, opts: EgressOptions): Promise<Answer> {
  const u = new URL(path, `https://${REGISTRY_HOST}`);
  if (u.pathname === "/v2/" || u.pathname === "/v2") return json(200, {});
  if (!opts.registry) return regError(404, "NAME_UNKNOWN", "this cluster has no image registry (browser-k8s images registry)");
  const base = opts.registry.replace(/\/+$/, "");
  const ns = u.searchParams.get("ns") ?? "docker.io";
  const m = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(u.pathname);
  if (!m) return regError(404, "UNSUPPORTED", `${u.pathname}: not something a static registry has`);
  const [, repo, kind, ref] = m;
  const file = (s: string) => s.replace(":", "-");
  const url = kind === "blobs" ? `${base}/blobs/${file(ref)}` : `${base}/${ns}/${repo}/manifests/${file(ref)}`;
  const f = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await f(url, { method: kind === "blobs" ? req.method : "GET", headers: rangeOf(req), credentials: "omit" });
  } catch (err) {
    return regError(502, "UNAVAILABLE", `${url}: ${err instanceof Error ? err.message : err}`);
  }
  opts.log?.(`registry: ${req.method} ${ns}/${repo} ${kind} ${ref}: ${res.status}`);
  if (res.status === 404) {
    return regError(404, kind === "blobs" ? "BLOB_UNKNOWN" : "MANIFEST_UNKNOWN", `${ns}/${repo}:${ref} isn't in this cluster's registry`);
  }
  if (!res.ok) return regError(res.status, "UNAVAILABLE", `${url}: HTTP ${res.status}`);
  if (kind === "blobs") {
    const headers: [string, string][] = [["Content-Type", "application/octet-stream"], ["Docker-Content-Digest", ref]];
    const len = res.headers.get("content-length");
    if (len && !res.headers.get("content-encoding")) headers.push(["Content-Length", len]);
    const range = res.headers.get("content-range");
    if (range) headers.push(["Content-Range", range]);
    return { status: res.status, headers, body: req.method === "HEAD" ? null : res.body };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  let type = "application/vnd.oci.image.manifest.v1+json";
  try {
    const doc = JSON.parse(dec.decode(bytes));
    type = doc.mediaType ?? (doc.manifests ? "application/vnd.oci.image.index.v1+json" : type);
  } catch {}
  const digest = `sha256:${hex(await crypto.subtle.digest("SHA-256", bytes))}`;
  return {
    status: 200,
    headers: [["Content-Type", type], ["Docker-Content-Digest", digest], ["Content-Length", String(bytes.length)]],
    body: req.method === "HEAD" ? null : bytes,
  };
}

function rangeOf(req: Request): Record<string, string> {
  const r = req.headers.find(([k]) => k.toLowerCase() === "range");
  return r ? { Range: r[1] } : {};
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

function text(status: number, body: string): Answer {
  return { status, headers: [["Content-Type", "text/plain; charset=utf-8"]], body: enc.encode(body) };
}

function json(status: number, doc: unknown): Answer {
  return { status, headers: [["Content-Type", "application/json"]], body: enc.encode(JSON.stringify(doc)) };
}

function regError(status: number, code: string, message: string): Answer {
  return json(status, { errors: [{ code, message }] });
}

// --- HTTP/1.1 on the stream -----------------------------------------------------

class BufferedReader {
  private buf = new Uint8Array(0);
  private done = false;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader;
  }

  private async more(): Promise<boolean> {
    if (this.done) return false;
    const { value, done } = await this.reader.read();
    if (done) {
      this.done = true;
      return false;
    }
    const next = new Uint8Array(this.buf.length + value.length);
    next.set(this.buf);
    next.set(value, this.buf.length);
    this.buf = next;
    return true;
  }

  /** Bytes up to and including `delim`, or undefined at the end of the stream. */
  async until(delim: Uint8Array, max = 1 << 20): Promise<Uint8Array | undefined> {
    for (;;) {
      const i = indexOf(this.buf, delim);
      if (i >= 0) return this.take(i + delim.length);
      if (this.buf.length > max) throw new Error("request head too long");
      if (!(await this.more())) return undefined;
    }
  }

  async exactly(n: number): Promise<Uint8Array> {
    while (this.buf.length < n) if (!(await this.more())) throw new Error("the request ended early");
    return this.take(n);
  }

  private take(n: number): Uint8Array {
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }

  release(): void {
    this.reader.releaseLock();
  }
}

function indexOf(hay: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

const CRLF = enc.encode("\r\n");
const HEAD_END = enc.encode("\r\n\r\n");

async function readRequest(r: BufferedReader): Promise<Request | undefined> {
  const head = await r.until(HEAD_END);
  if (!head) return undefined;
  const [line, ...lines] = dec.decode(head).split("\r\n").filter(Boolean);
  const [method, target] = line.split(" ");
  if (!method || !target) throw new Error(`not an HTTP request: ${line}`);
  const headers = lines.map((l): [string, string] => {
    const c = l.indexOf(":");
    return [l.slice(0, c).trim(), l.slice(c + 1).trim()];
  });
  const get = (n: string) => headers.find(([k]) => k.toLowerCase() === n)?.[1];
  let body: Uint8Array | undefined;
  if (/chunked/i.test(get("transfer-encoding") ?? "")) {
    const parts: Uint8Array[] = [];
    for (;;) {
      const size = parseInt(dec.decode((await r.until(CRLF)) ?? new Uint8Array()), 16);
      if (!size) {
        await r.until(CRLF); // the end (no trailers from Go's client)
        break;
      }
      parts.push(await r.exactly(size));
      await r.exactly(2);
    }
    body = concat(parts);
  } else if (Number(get("content-length")) > 0) {
    body = await r.exactly(Number(get("content-length")));
  }
  return { method, target, headers, body };
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function writeAnswer(w: WritableStreamDefaultWriter<Uint8Array | string>, req: Request, a: Answer): Promise<void> {
  // A body that isn't written in full is cancelled, so the request behind it (a relay's
  // connection, a fetch()) ends now rather than at the other end's idle timeout.
  const stream = a.raw ?? (a.body instanceof ReadableStream ? a.body : undefined);
  try {
    if (a.raw) return await pipe(a.raw, w);
    // No length: the body ends when the connection does.
    const lines = [`HTTP/1.1 ${a.status} ${a.statusText || "-"}`, ...a.headers.map(([k, v]) => `${k}: ${v}`), "Connection: close", "", ""];
    await w.write(enc.encode(lines.join("\r\n")));
    if (req.method === "HEAD" || !a.body) return void (await stream?.cancel().catch(() => {}));
    if (a.body instanceof Uint8Array) return await w.write(a.body);
    await pipe(a.body, w);
  } catch (err) {
    // pipe() has cancelled a stream it was reading; one it never got to is cancelled here.
    if (stream && !stream.locked) await stream.cancel(err).catch(() => {});
    throw err;
  }
}

async function pipe(body: ReadableStream<Uint8Array>, w: WritableStreamDefaultWriter<Uint8Array | string>): Promise<void> {
  const rd = body.getReader();
  try {
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      await w.write(value);
    }
  } catch (err) {
    // The node stopped reading (or the body failed): stop what's behind the body too.
    await rd.cancel(err).catch(() => {});
    throw err;
  }
}
