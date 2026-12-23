// The relay (packages/browser-k8s/relay.mjs) end to end: the page's egress
// (src/net/egress.ts) with a relay, a real relay server, and a real site, all
// on this machine. And what a relay refuses.
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRelay, hostMatches, isPublicAddress, parseRelayArgs, parseRelayed, type RelayOptions } from "../packages/browser-k8s/relay.mjs";
import { relayedRequest, serveEgress } from "../src/net/egress";

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

// The site: says what it got, and a few things fetch() would change.
let seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[] = [];
const site = createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
  if (req.url === "/gz") {
    res.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": "gzip", "Set-Cookie": "a=1" }).end(gzipSync("hello, gzip"));
  } else if (req.url === "/moved") {
    res.writeHead(307, { Location: "https://elsewhere.example/blob" }).end();
  } else if (req.url === "/chunked") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.write("one,");
    setTimeout(() => res.end("two"), 10);
  } else {
    res.writeHead(200, { "Content-Type": "text/plain", "X-Thing": "1" }).end(`${req.method} ${req.url} ${body}`);
  }
});
let sitePort = 0;

// Relays: one that may reach this machine (the site is on 127.0.0.1), with options per test.
const relays: Server[] = [];
async function relayAt(opts: RelayOptions): Promise<string> {
  const s = createServer(createRelay(opts));
  relays.push(s);
  return `http://127.0.0.1:${await listen(s)}/relay`;
}

beforeAll(async () => {
  sitePort = await listen(site);
});
afterAll(() => {
  site.close();
  for (const r of relays) r.close();
});

// One connection from the guest's egress, as in egress.test.ts, but bytes out.
async function exchange(request: string, relay: string): Promise<{ head: string; body: Buffer; header(n: string): string | undefined }> {
  const bytes = new TextEncoder().encode(request);
  const readable = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
      c.close();
    },
  });
  const out: Uint8Array[] = [];
  const writable = new WritableStream<Uint8Array | string>({ write: (c) => void out.push(typeof c === "string" ? new TextEncoder().encode(c) : c) });
  await serveEgress({ readable, writable }, { relay });
  const all = Buffer.concat(out);
  const split = all.indexOf("\r\n\r\n");
  const head = all.subarray(0, split).toString("latin1");
  const header = (n: string) => {
    const l = head.split("\r\n").find((x) => x.toLowerCase().startsWith(`${n.toLowerCase()}:`));
    return l?.slice(l.indexOf(":") + 1).trim();
  };
  return { head, body: all.subarray(split + 4), header };
}

const get = (path: string, more = "") => `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${sitePort}\r\nX-Browser-K8s-Scheme: http\r\n${more}\r\n`;

describe("the relay, end to end", () => {
  const open = () => relayAt({ origins: ["*"], allowPrivate: true, ports: [sitePort] });

  it("makes the node's request with all its headers, and passes the response back as it was", async () => {
    seen = [];
    const r = await exchange(get("/gz", "User-Agent: containerd/2\r\nAccept-Encoding: gzip\r\nCookie: s=1\r\nnpm-command: install\r\n"), await open());
    expect(seen[0].url).toBe("/gz");
    // What a page couldn't send goes, and egress's own header doesn't.
    expect(seen[0].headers).toMatchObject({ "user-agent": "containerd/2", "accept-encoding": "gzip", cookie: "s=1", "npm-command": "install", host: `127.0.0.1:${sitePort}` });
    expect(seen[0].headers["x-browser-k8s-scheme"]).toBeUndefined();
    // Still compressed, with what a page couldn't read.
    expect(r.head).toMatch(/^HTTP\/1.1 200 OK/);
    expect(r.header("content-encoding")).toBe("gzip");
    expect(r.header("set-cookie")).toBe("a=1");
    expect(r.header("connection")).toBe("close");
    expect((await import("node:zlib")).gunzipSync(r.body).toString()).toBe("hello, gzip");
  });

  it("doesn't follow redirects: the node does", async () => {
    const r = await exchange(get("/moved"), await open());
    expect(r.head).toMatch(/^HTTP\/1.1 307/);
    expect(r.header("location")).toBe("https://elsewhere.example/blob");
  });

  it("passes a chunked answer on, ending at the close", async () => {
    const r = await exchange(get("/chunked"), await open());
    expect(r.header("transfer-encoding")).toBeUndefined();
    expect(r.body.toString()).toBe("one,two");
  });

  it("passes a body on, chunked or not", async () => {
    seen = [];
    const relay = await open();
    const chunked = `PUT /up HTTP/1.1\r\nHost: 127.0.0.1:${sitePort}\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n`;
    expect((await exchange(chunked, relay)).body.toString()).toBe("PUT /up abcde");
    const plain = `POST /p HTTP/1.1\r\nHost: 127.0.0.1:${sitePort}\r\nContent-Length: 3\r\n\r\nxyz`;
    expect((await exchange(plain, relay)).body.toString()).toBe("POST /p xyz");
    expect(seen.map((s) => s.headers["content-length"])).toEqual(["5", "3"]);
  });

  it("says when the relay can't be reached", async () => {
    const r = await exchange(get("/"), "http://127.0.0.1:1/relay");
    expect(r.head).toMatch(/^HTTP\/1.1 502/);
    expect(r.body.toString()).toMatch(/the relay .* didn't answer/);
  });
});

/** POST one relayed request with the given Origin; the outer status and the inner response. */
async function post(relay: string, inner: string, origin?: string): Promise<{ status: number; inner: string }> {
  const u = new URL(relay);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "Content-Type": "text/plain", ...(origin ? { Origin: origin } : {}) } }, async (res) => {
      let body = "";
      for await (const c of res) body += c;
      resolve({ status: res.statusCode!, inner: body });
    });
    req.on("error", reject);
    req.end(inner);
  });
}

describe("what a relay refuses", () => {
  it("pages from other sites, and clients without an Origin", async () => {
    const relay = await relayAt({ origins: ["https://learn.example"], allowPrivate: true, ports: [sitePort] });
    const inner = `GET http://127.0.0.1:${sitePort}/ HTTP/1.1\r\n\r\n`;
    expect((await post(relay, inner, "https://learn.example")).status).toBe(200);
    expect((await post(relay, inner, "https://evil.example")).status).toBe(403);
    expect((await post(relay, inner)).status).toBe(403);
  });

  it("pages from its own host by default", async () => {
    const relay = await relayAt({ allowPrivate: true, ports: [sitePort] });
    const inner = `GET http://127.0.0.1:${sitePort}/ HTTP/1.1\r\n\r\n`;
    expect((await post(relay, inner, `http://${new URL(relay).host}`)).status).toBe(200);
    expect((await post(relay, inner, "http://localhost:1")).status).toBe(403);
  });

  it("the page reports a refusal as a 502 that says why", async () => {
    const relay = await relayAt({ origins: ["https://learn.example"] });
    // Node's fetch() sends no Origin.
    const r = await exchange(get("/"), relay);
    expect(r.head).toMatch(/^HTTP\/1.1 502/);
    expect(r.body.toString()).toMatch(/refused .*HTTP 403[\s\S]*only pages may use this relay/);
  });

  it("private addresses, however the name resolves", async () => {
    const relay = await relayAt({ origins: ["*"], lookup: async () => [{ address: "10.1.2.3", family: 4 }] });
    const r = await post(relay, "GET https://intranet.example/ HTTP/1.1\r\n\r\n");
    expect(r.status).toBe(200);
    expect(r.inner).toMatch(/^HTTP\/1.1 403[\s\S]*private address \(10.1.2.3\)/);
    const lit = await post(relay, "GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\n\r\n");
    expect(lit.inner).toMatch(/^HTTP\/1.1 403[\s\S]*private address/);
    const v6 = await post(relay, "GET http://[::ffff:127.0.0.1]/ HTTP/1.1\r\n\r\n");
    expect(v6.inner).toMatch(/^HTTP\/1.1 403/);
  });

  it("other ports and schemes, and the sites it's told to refuse or not told to allow", async () => {
    const relay = await relayAt({ origins: ["*"], allowHosts: ["*.example.com", "example.org"], denyHosts: ["bad.example.com"], lookup: async () => [{ address: "93.184.215.14", family: 4 }] });
    const inner = async (u: string) => (await post(relay, `GET ${u} HTTP/1.1\r\n\r\n`)).inner.split("\r\n")[0];
    expect(await inner("http://www.example.com:8080/")).toMatch(/403/);
    expect(await inner("ftp://www.example.com/")).toMatch(/400/);
    expect(await inner("https://bad.example.com/")).toMatch(/403/);
    expect(await inner("https://example.net/")).toMatch(/403/);
    expect(await inner("/relative")).toMatch(/400/);
  });

  it("a page that went away before its request was made: no request to the site", async () => {
    let connections = 0;
    const count = () => connections++;
    site.on("connection", count);
    try {
      // The name takes 300 ms to resolve; the page gives up after 100.
      const relay = new URL(await relayAt({ origins: ["*"], allowPrivate: true, ports: [sitePort], maxPerClient: 2, lookup: () => new Promise((r) => setTimeout(() => r([{ address: "127.0.0.1", family: 4 }]), 300)) }));
      await Promise.all(
        Array.from({ length: 5 }, () => new Promise<void>((done) => {
          const req = request({ host: relay.hostname, port: relay.port, path: relay.pathname, method: "POST", headers: { "Content-Type": "text/plain" } });
          req.on("error", () => done());
          req.on("close", () => done());
          req.end(`GET http://slow.test:${sitePort}/ HTTP/1.1\r\n\r\n`);
          setTimeout(() => req.destroy(), 100);
        })),
      );
      await new Promise((r) => setTimeout(r, 500));
      expect(connections).toBe(0);
    } finally {
      site.off("connection", count);
    }
  });

  it("behind a proxy, counts a client by the X-Forwarded-For entry the proxy added, not ones it sent", async () => {
    // A name that never resolves holds a request's slot.
    const relay = new URL(await relayAt({ origins: ["*"], trustProxy: true, maxPerClient: 1, lookup: () => new Promise(() => {}) }));
    const send = (xff: string) =>
      new Promise<number | undefined>((resolve) => {
        const req = request({ host: relay.hostname, port: relay.port, path: relay.pathname, method: "POST", headers: { "Content-Type": "text/plain", "X-Forwarded-For": xff } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on("error", () => resolve(undefined));
        req.end("GET https://hang.example/ HTTP/1.1\r\n\r\n");
        setTimeout(() => {
          req.destroy();
          resolve(undefined);
        }, 300);
      });
    const first = send("1.1.1.1, 203.0.113.7");
    await new Promise((r) => setTimeout(r, 50));
    // Another made-up first entry, the same client as the proxy saw it.
    expect(await send("2.2.2.2, 203.0.113.7")).toBe(429);
    expect(await first).toBeUndefined();
  });

  it("bodies over its limit", async () => {
    const relay = await relayAt({ origins: ["*"], maxBody: 100 });
    expect((await post(relay, `POST https://example.com/ HTTP/1.1\r\nContent-Length: 200\r\n\r\n${"x".repeat(200)}`)).status).toBe(413);
  });

  it("answers GET (is a relay here?) and preflights", async () => {
    const relay = await relayAt({ origins: ["*"] });
    const r = await fetch(relay);
    expect(await r.json()).toEqual({ relay: "browser-k8s", version: 1 });
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect((await fetch(relay, { method: "OPTIONS" })).status).toBe(204);
  });
});

describe("relay helpers", () => {
  it("tells public addresses from the rest", () => {
    for (const a of ["8.8.8.8", "93.184.215.14", "2606:4700::1111"]) expect(isPublicAddress(a)).toBe(true);
    for (const a of ["127.0.0.1", "10.0.0.1", "172.16.5.4", "192.168.1.1", "169.254.169.254", "100.64.0.1", "198.18.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "::127.0.0.1", "::a00:1", "64:ff9b::a00:1", "not an address"])
      expect(isPublicAddress(a), a).toBe(false);
  });

  it("matches host patterns", () => {
    expect(hostMatches("ghcr.io", "ghcr.io")).toBe(true);
    expect(hostMatches("pkg-containers.githubusercontent.com", "*.githubusercontent.com")).toBe(true);
    expect(hostMatches("githubusercontent.com", "*.githubusercontent.com")).toBe(false);
    expect(hostMatches("evilghcr.io", "ghcr.io")).toBe(false);
    expect(hostMatches("x.y", "*")).toBe(true);
  });

  it("the page's form is the relay's", () => {
    const bytes = relayedRequest(
      { method: "POST", headers: [["Host", "a.example"], ["Connection", "keep-alive"], ["X-Browser-K8s-Scheme", "https"], ["Content-Length", "99"], ["Accept", "*/*"]], body: new TextEncoder().encode("hi") },
      "https://a.example/x?y=1",
    );
    const r = parseRelayed(Buffer.from(bytes));
    expect(r).toMatchObject({ method: "POST", url: "https://a.example/x?y=1" });
    expect(r.headers).toEqual([["Host", "a.example"], ["Accept", "*/*"], ["Content-Length", "2"]]);
    expect(r.body.toString()).toBe("hi");
  });

  it("reads the command line", () => {
    expect(parseRelayArgs([])).toMatchObject({ origins: ["self"], port: 8787 });
    const o = parseRelayArgs(["--port", "9000", "--origin", "https://a.example/,https://b.example", "--allow-host", "*.docker.io", "--allow-private"]);
    expect(o).toMatchObject({ port: 9000, origins: ["https://a.example", "https://b.example"], allowHosts: ["*.docker.io"], allowPrivate: true });
    expect(() => parseRelayArgs(["--nope"])).toThrow(/unknown option/);
    expect(parseRelayArgs(["--max-body", "1048576", "--max-per-client", "4"])).toMatchObject({ maxBody: 1048576, maxPerClient: 4 });
    for (const bad of ["64MiB", "lots", "0", "-1", "1.5", ""]) {
      expect(() => parseRelayArgs(["--max-body", bad])).toThrow(/--max-body needs a positive whole number/);
      expect(() => parseRelayArgs(["--max-per-client", bad])).toThrow(/--max-per-client needs a positive whole number/);
    }
  });
});
