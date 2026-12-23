import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { REGISTRY_HOST, serveEgress, type EgressOptions } from "../src/net/egress";

// One connection from the guest's egress: the request's bytes in (in pieces,
// as vsock delivers them), the response's out.
async function exchange(request: string | Uint8Array, opts: EgressOptions) {
  const bytes = typeof request === "string" ? new TextEncoder().encode(request) : request;
  const readable = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
      c.close();
    },
  });
  const out: Uint8Array[] = [];
  const writable = new WritableStream<Uint8Array | string>({
    write(chunk) {
      out.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
    },
  });
  await serveEgress({ readable, writable }, opts);
  const all = Buffer.concat(out).toString("latin1");
  const split = all.indexOf("\r\n\r\n");
  const [status, ...headers] = all.slice(0, split).split("\r\n");
  const header = (name: string) => {
    const h = headers.find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
    return h?.slice(h.indexOf(":") + 1).trim();
  };
  return { status, headers, header, body: all.slice(split + 4) };
}

const get = (host: string, path: string, scheme = "https", more = "") =>
  `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: curl/8\r\nAccept-Encoding: gzip\r\nAccept: */*\r\nX-Browser-K8s-Scheme: ${scheme}\r\n${more}\r\n`;

describe("serveEgress", () => {
  it("makes the request with fetch() and writes the response back", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response("hello", { status: 200, headers: { "content-type": "text/plain", "content-encoding": "gzip", "x-thing": "1" } }));
    const r = await exchange(get("example.com", "/a?b=1"), { fetch: fetch as typeof globalThis.fetch });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://example.com/a?b=1");
    expect(init).toMatchObject({ method: "GET", mode: "cors", credentials: "omit", redirect: "follow" });
    // What would only make the browser ask first (or that fetch() sets itself) isn't passed on.
    const sent = init!.headers as Headers;
    expect(sent.get("accept")).toBe("*/*");
    expect(sent.get("user-agent")).toBeNull();
    expect(sent.get("accept-encoding")).toBeNull();
    expect(sent.get("x-browser-k8s-scheme")).toBeNull();
    expect(r.status).toBe("HTTP/1.1 200 -");
    expect(r.header("x-thing")).toBe("1");
    // fetch() has already decoded the body; its end is the connection's.
    expect(r.header("content-encoding")).toBeUndefined();
    expect(r.header("content-length")).toBeUndefined();
    expect(r.header("connection")).toBe("close");
    expect(r.body).toBe("hello");
  });

  it("tells a site that doesn't allow it (CORS) with a 502", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const r = await exchange(get("registry-1.docker.io", "/v2/"), { fetch: fetch as typeof globalThis.fetch });
    expect(r.status).toMatch(/^HTTP\/1.1 502/);
    expect(r.body).toMatch(/https:\/\/registry-1.docker.io\/v2\//);
    expect(r.body).toMatch(/CORS/);
  });

  it("tries once more without headers that need the site's permission (preflight)", async () => {
    const seen: string[][] = [];
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const h = init!.headers as Headers;
      seen.push([...h.keys()]);
      if (h.has("npm-command")) throw new TypeError("Failed to fetch (preflight)");
      return new Response("{}");
    });
    const r = await exchange(get("registry.npmjs.org", "/left-pad", "https", "npm-command: install\r\nRange: bytes=0-\r\nCache-Control: no-cache\r\n"), { fetch: fetch as typeof globalThis.fetch });
    expect(r.status).toMatch(/^HTTP\/1.1 200/);
    expect(seen).toEqual([
      ["accept", "cache-control", "npm-command", "range"],
      ["accept", "range"],
    ]);
    // Nothing to drop: no second try.
    fetch.mockClear();
    fetch.mockImplementation(async () => {
      throw new TypeError("Failed to fetch");
    });
    await exchange(get("registry-1.docker.io", "/v2/"), { fetch: fetch as typeof globalThis.fetch });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("makes plain HTTP requests over HTTPS when the page can't fetch http:", async () => {
    const fetch = vi.fn(async (_url: string) => new Response("ok"));
    await exchange(get("example.com", "/", "http"), { fetch: fetch as typeof globalThis.fetch, upgradeHttp: true });
    await exchange(get("example.com", "/", "http"), { fetch: fetch as typeof globalThis.fetch });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(["https://example.com/", "http://example.com/"]);
  });

  it("passes a request's body on, chunked or not", async () => {
    const bodies: string[] = [];
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(new TextDecoder().decode(init!.body as Uint8Array));
      return new Response(null, { status: 204 });
    });
    const post = (head: string, body: string) => `POST /x HTTP/1.1\r\nHost: api.example.com\r\nX-Browser-K8s-Scheme: https\r\n${head}\r\n${body}`;
    await exchange(post("Content-Length: 11\r\n", "hello world"), { fetch: fetch as typeof globalThis.fetch });
    await exchange(post("Transfer-Encoding: chunked\r\n", "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"), { fetch: fetch as typeof globalThis.fetch });
    expect(bodies).toEqual(["hello world", "hello world"]);
  });

  it("stops reading the answer when the node stops taking it", async () => {
    // A body that would go on for ever: only a cancel ends it.
    const cancelled = vi.fn();
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(1024));
        },
        cancel: cancelled,
      });
    const bytes = new TextEncoder().encode(get("example.com", "/big"));
    const run = async (opts: EgressOptions, failAfter: number) => {
      let writes = 0;
      const readable = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      });
      const writable = new WritableStream<Uint8Array | string>({
        write() {
          if (++writes > failAfter) throw new Error("the node hung up");
        },
      });
      await serveEgress({ readable, writable }, opts);
    };
    const fetch = vi.fn(async () => new Response(endless()));
    // Mid-body (a ^C on curl) and before the body, on the status line.
    await run({ fetch: fetch as typeof globalThis.fetch }, 3);
    await run({ fetch: fetch as typeof globalThis.fetch }, 0);
    // A relay's answer is written as it is: the same when the node hangs up.
    await run({ fetch: fetch as typeof globalThis.fetch, relay: "https://relay.example/" }, 3);
    expect(cancelled).toHaveBeenCalledTimes(3);
  });

  it("answers nothing to a connection that sends nothing", async () => {
    const fetch = vi.fn();
    const r = await exchange("", { fetch: fetch as typeof globalThis.fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(r.status).toBe("");
  });
});

describe("the static registry", () => {
  const base = "https://training.example/registry/";
  const manifest = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [] });
  const files: Record<string, Response | (() => Response)> = {
    "https://training.example/registry/docker.io/library/nginx/manifests/1.27-alpine": () => new Response(manifest),
    "https://training.example/registry/ghcr.io/acme/api/manifests/sha256-abc": () => new Response(manifest),
    "https://training.example/registry/blobs/sha256-def": () => new Response("layer", { headers: { "content-length": "5" } }),
  };
  const fetch = vi.fn(async (url: string) => {
    const f = files[url];
    return f ? (typeof f === "function" ? f() : f) : new Response("not found", { status: 404 });
  });
  const opts = { registry: base, fetch: fetch as unknown as typeof globalThis.fetch };

  it("says it's a registry", async () => {
    const r = await exchange(get(REGISTRY_HOST, "/v2/"), opts);
    expect(r.status).toMatch(/^HTTP\/1.1 200/);
    expect(r.body).toBe("{}");
  });

  it("serves a manifest by tag, with its type and digest", async () => {
    const r = await exchange(get(REGISTRY_HOST, "/v2/library/nginx/manifests/1.27-alpine?ns=docker.io"), opts);
    expect(r.status).toMatch(/^HTTP\/1.1 200/);
    expect(r.header("content-type")).toBe("application/vnd.oci.image.index.v1+json");
    expect(r.header("docker-content-digest")).toBe(`sha256:${createHash("sha256").update(manifest).digest("hex")}`);
    expect(r.body).toBe(manifest);
  });

  it("serves a manifest by digest, from the registry containerd names", async () => {
    const r = await exchange(get(REGISTRY_HOST, "/v2/acme/api/manifests/sha256:abc?ns=ghcr.io"), opts);
    expect(r.status).toMatch(/^HTTP\/1.1 200/);
  });

  it("answers HEAD without a body", async () => {
    const r = await exchange(get(REGISTRY_HOST, "/v2/library/nginx/manifests/1.27-alpine?ns=docker.io").replace("GET", "HEAD"), opts);
    expect(r.header("content-length")).toBe(String(manifest.length));
    expect(r.body).toBe("");
  });

  it("serves blobs from one place, passing Range on", async () => {
    fetch.mockClear();
    const r = await exchange(get(REGISTRY_HOST, "/v2/library/nginx/blobs/sha256:def?ns=docker.io", "https", "Range: bytes=0-\r\n"), opts);
    expect(fetch.mock.calls[0][0]).toBe("https://training.example/registry/blobs/sha256-def");
    expect((fetch.mock.calls[0] as unknown[])[1]).toMatchObject({ headers: { Range: "bytes=0-" } });
    expect(r.header("docker-content-digest")).toBe("sha256:def");
    expect(r.body).toBe("layer");
  });

  it("says what isn't there, as a registry would", async () => {
    const r = await exchange(get(REGISTRY_HOST, "/v2/library/redis/manifests/7?ns=docker.io"), opts);
    expect(r.status).toMatch(/^HTTP\/1.1 404/);
    expect(JSON.parse(r.body).errors[0].code).toBe("MANIFEST_UNKNOWN");
    const none = await exchange(get(REGISTRY_HOST, "/v2/library/redis/manifests/7?ns=docker.io"), { fetch: opts.fetch });
    expect(JSON.parse(none.body).errors[0].code).toBe("NAME_UNKNOWN");
  });
});
