#!/usr/bin/env node
// browser-k8s images: package container images for a browser-k8s cluster.
//
//   npx browser-k8s images pack nginx:1.27 ghcr.io/acme/api:v3 ./my-app.tar -o images.tar
//   npx browser-k8s images ls images.tar
//
// The nodes can't reach a registry, so their images come on a disk: one file
// you serve next to your page (any static host; it is read lazily with Range
// requests) and name in the cluster's config (`images:`). Each node imports
// the images at boot, before Kubernetes runs any Pod, so `image: nginx:1.27`
// with the default pull policy just works.
//
// The file is a plain tar: a list (browser-k8s-images.txt), then one image
// archive per image (docker-archive, as `docker save` and `crane pull` write).
// `tar tf images.tar` shows what's inside.
//
// Images come from a registry (pulled here for linux/arm64, the nodes'
// platform, with no Docker) or from a file: a tarball from `docker save`,
// `podman save`, `crane pull` or `ferry image build --export` (an arm64
// image). Registry logins come from ~/.docker/config.json ("auths" entries;
// not credential helpers), or BROWSER_K8S_AUTH="host=user:token,...".
//
// Needs Node 18+. No other dependencies.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, openSync, readSync, closeSync, statSync, readFileSync, writeFileSync, mkdirSync, renameSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

export const INDEX_NAME = "browser-k8s-images.txt";
const PLATFORM = { os: "linux", architecture: "arm64" };

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];

// --- Image references --------------------------------------------------------

/**
 * A reference as Docker reads it: registry (docker.io by default), repository
 * (library/ for official images), and a tag (default latest) or digest.
 */
export function parseRef(ref) {
  let rest = ref.trim();
  let digest;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  let tag;
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  const slash = rest.indexOf("/");
  const first = slash >= 0 ? rest.slice(0, slash) : "";
  let registry = "docker.io";
  let repo = rest;
  if (slash >= 0 && (first.includes(".") || first.includes(":") || first === "localhost")) {
    registry = first;
    repo = rest.slice(slash + 1);
  }
  if (registry === "docker.io" && !repo.includes("/")) repo = `library/${repo}`;
  if (!repo || !/^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$/.test(repo)) throw new Error(`${ref}: not an image reference`);
  if (!tag && !digest) tag = "latest";
  const name = `${registry}/${repo}${tag ? `:${tag}` : ""}`;
  return { registry, repo, tag, digest, name };
}

// --- Registry ----------------------------------------------------------------

function dockerAuths() {
  const auths = {};
  const file = process.env.DOCKER_CONFIG ? join(process.env.DOCKER_CONFIG, "config.json") : join(homedir(), ".docker", "config.json");
  try {
    for (const [host, v] of Object.entries(JSON.parse(readFileSync(file, "utf8")).auths ?? {})) {
      if (v?.auth) auths[host.replace(/^https?:\/\//, "").replace(/\/.*$/, "")] = v.auth;
    }
  } catch {}
  for (const pair of (process.env.BROWSER_K8S_AUTH ?? "").split(",").filter(Boolean)) {
    const eq = pair.indexOf("=");
    if (eq > 0) auths[pair.slice(0, eq)] = Buffer.from(pair.slice(eq + 1)).toString("base64");
  }
  return auths;
}

class Registry {
  constructor(registry) {
    this.host = registry === "docker.io" ? "registry-1.docker.io" : registry;
    const auths = dockerAuths();
    this.basic = auths[registry] ?? auths[this.host] ?? (registry === "docker.io" ? auths["index.docker.io"] : undefined);
    this.token = undefined;
    this.scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(this.host) ? "http" : "https";
  }

  async get(path, accept) {
    const url = `${this.scheme}://${this.host}/v2/${path}`;
    const headers = { Accept: accept ?? "*/*" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    else if (this.basic) headers.Authorization = `Basic ${this.basic}`;
    let res = await fetch(url, { headers });
    if (res.status === 401 && !this.token) {
      await this.login(res.headers.get("www-authenticate") ?? "");
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      res = await fetch(url, { headers });
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const hint = res.status === 401 || res.status === 403 || res.status === 404 ? " (no such image, or a private one: docker login, or BROWSER_K8S_AUTH)" : "";
      throw new Error(`${this.host}/v2/${path}: HTTP ${res.status}${hint}${body ? `: ${body.slice(0, 160)}` : ""}`);
    }
    return res;
  }

  async login(challenge) {
    const m = /^Bearer\s+(.*)$/i.exec(challenge);
    if (!m) return;
    const params = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((p) => [p[1], p[2]]));
    if (!params.realm) return;
    const url = new URL(params.realm);
    if (params.service) url.searchParams.set("service", params.service);
    if (params.scope) url.searchParams.set("scope", params.scope);
    const res = await fetch(url, { headers: this.basic ? { Authorization: `Basic ${this.basic}` } : {} });
    if (!res.ok) throw new Error(`${this.host}: login failed (HTTP ${res.status}${this.basic ? "" : "; for a private image, log in with docker login or set BROWSER_K8S_AUTH"})`);
    const body = await res.json();
    this.token = body.token ?? body.access_token;
  }
}

const sha256hex = (buf) => createHash("sha256").update(buf).digest("hex");

/** The linux/arm64 image manifest for `ref`, its config and its layers' descriptors. */
async function resolve(reg, ref) {
  let res = await reg.get(`${ref.repo}/manifests/${ref.digest ?? ref.tag}`, MANIFEST_TYPES.join(", "));
  let body = Buffer.from(await res.arrayBuffer());
  let manifest = JSON.parse(body);
  let digest = res.headers.get("docker-content-digest") ?? `sha256:${sha256hex(body)}`;
  if (manifest.manifests) {
    const pick = manifest.manifests.find(
      (m) => m.platform?.os === PLATFORM.os && m.platform?.architecture === PLATFORM.architecture && (!m.platform.variant || m.platform.variant === "v8"),
    );
    if (!pick) {
      const have = manifest.manifests.map((m) => m.platform && `${m.platform.os}/${m.platform.architecture}`).filter(Boolean);
      throw new Error(`${ref.name}: no linux/arm64 image (it has ${[...new Set(have)].join(", ") || "none"}); browser-k8s nodes are arm64`);
    }
    digest = pick.digest;
    res = await reg.get(`${ref.repo}/manifests/${pick.digest}`, MANIFEST_TYPES.join(", "));
    body = Buffer.from(await res.arrayBuffer());
    if (`sha256:${sha256hex(body)}` !== pick.digest) throw new Error(`${ref.name}: the manifest doesn't match its digest`);
    manifest = JSON.parse(body);
  }
  if (!manifest.config || !Array.isArray(manifest.layers)) throw new Error(`${ref.name}: not an image manifest (${manifest.mediaType ?? "unknown type"})`);
  const configRes = await reg.get(`${ref.repo}/blobs/${manifest.config.digest}`);
  const config = Buffer.from(await configRes.arrayBuffer());
  if (`sha256:${sha256hex(config)}` !== manifest.config.digest) throw new Error(`${ref.name}: the config doesn't match its digest`);
  const cfg = JSON.parse(config);
  if (cfg.architecture && cfg.architecture !== PLATFORM.architecture) {
    throw new Error(`${ref.name}: a ${cfg.os}/${cfg.architecture} image; browser-k8s nodes are arm64`);
  }
  return { digest, manifest: body, config, configDigest: manifest.config.digest, layers: manifest.layers };
}

// --- Tar ---------------------------------------------------------------------

function tarHeader(name, size) {
  if (Buffer.byteLength(name) > 100) throw new Error(`tar: name too long: ${name}`);
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write(`${Math.floor(Date.UTC(2000, 0, 1) / 1000).toString(8).padStart(11, "0")}\0`, 136);
  h.write("        ", 148);
  h.write("0", 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}
const pad = (size) => Buffer.alloc((512 - (size % 512)) % 512);

/** Writes a tar member by member; every member's size must be known up front. */
class TarWriter {
  constructor(path) {
    this.out = createWriteStream(path);
    this.size = 0;
  }
  write(buf) {
    this.size += buf.length;
    return new Promise((ok, fail) => this.out.write(buf, (e) => (e ? fail(e) : ok())));
  }
  async add(name, data) {
    await this.write(tarHeader(name, data.length));
    await this.write(data);
    await this.write(pad(data.length));
  }
  /** A member whose bytes come from a stream of exactly `size` bytes (checked). */
  async addStream(name, size, stream, check) {
    await this.write(tarHeader(name, size));
    let n = 0;
    const hash = check && createHash("sha256");
    for await (const chunk of stream) {
      n += chunk.length;
      if (n > size) throw new Error(`${name}: more than the ${size} bytes expected`);
      hash?.update(chunk);
      await this.write(chunk);
    }
    if (n !== size) throw new Error(`${name}: ${n} bytes, expected ${size}`);
    if (check && `sha256:${hash.digest("hex")}` !== check) throw new Error(`${name}: doesn't match its digest ${check}`);
    await this.write(pad(size));
  }
  /** End-of-archive, padded to a multiple of `align` bytes (a disk is read in blocks). */
  async end(align = 4096) {
    await this.write(Buffer.alloc(1024));
    const extra = (align - (this.size % align)) % align;
    if (extra) await this.write(Buffer.alloc(extra));
    await new Promise((ok, fail) => this.out.end((e) => (e ? fail(e) : ok())));
  }
}

/** The members of a tar file: name, size and data offset. */
export function readTar(path) {
  const fd = openSync(path, "r");
  const members = [];
  try {
    const h = Buffer.alloc(512);
    let off = 0;
    for (;;) {
      if (readSync(fd, h, 0, 512, off) < 512 || h.every((b) => b === 0)) break;
      const name = h.toString("utf8", 0, 100).replace(/\0.*$/s, "");
      const prefix = h.toString("utf8", 345, 500).replace(/\0.*$/s, "");
      const sizeField = h.subarray(124, 136);
      const size = sizeField[0] & 0x80 ? Number(sizeField.readBigUInt64BE(4)) : parseInt(sizeField.toString("ascii").replace(/\0.*$/s, "").trim() || "0", 8);
      if (Number.isNaN(size)) throw new Error(`${path}: not a tar file`);
      members.push({ name: prefix ? `${prefix}/${name}` : name, size, offset: off + 512, type: String.fromCharCode(h[156] || 48) });
      off += 512 + Math.ceil(size / 512) * 512;
    }
  } finally {
    closeSync(fd);
  }
  return members;
}

function readMember(path, member) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(member.size);
    readSync(fd, buf, 0, member.size, member.offset);
    return buf;
  } finally {
    closeSync(fd);
  }
}

// --- Images ------------------------------------------------------------------

const slug = (name) => name.replace(/^docker\.io\/(library\/)?/, "").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);

/** Pull `refText` for linux/arm64 into a docker-archive at `path`; returns its index line's parts. */
async function pullImage(refText, path, log) {
  const ref = parseRef(refText);
  if (ref.tag === "latest" && !ref.digest) {
    log(`warning: ${ref.name}: Kubernetes always pulls :latest images (imagePullPolicy Always), which fails offline. Use another tag, or set imagePullPolicy: IfNotPresent.`);
  }
  const reg = new Registry(ref.registry);
  const img = await resolve(reg, ref);
  const total = img.layers.reduce((s, l) => s + l.size, 0);
  log(`pulling ${ref.name} (linux/arm64, ${img.layers.length} layers, ${(total / 2 ** 20).toFixed(1)} MiB)`);
  const configName = `${img.configDigest.slice(7)}.json`;
  const layerNames = img.layers.map((l) => `${l.digest.slice(7)}.tar${/gzip/.test(l.mediaType) ? ".gz" : /zstd/.test(l.mediaType) ? ".zst" : ""}`);
  // Docker's name for a digest reference has no tag: keep the repository's name with the digest.
  const repoTag = ref.tag ? ref.name : `${ref.registry}/${ref.repo}:digest-${img.digest.slice(7, 19)}`;
  const manifest = Buffer.from(JSON.stringify([{ Config: configName, RepoTags: [repoTag], Layers: layerNames }]));
  const tar = new TarWriter(path);
  await tar.add(configName, img.config);
  for (const [i, layer] of img.layers.entries()) {
    const res = await reg.get(`${ref.repo}/blobs/${layer.digest}`);
    await tar.addStream(layerNames[i], layer.size, Readable.fromWeb(res.body), layer.digest);
  }
  await tar.add("manifest.json", manifest);
  await tar.end(512);
  return { names: [repoTag], digest: img.digest };
}

/**
 * Pull images for linux/arm64 into a static registry at `dir`, for egress
 * (src/net/egress.ts) to serve to k3s as a registry mirror:
 *   dir/<registry>/<repository>/manifests/<tag> and .../sha256-HEX (the image manifest)
 *   dir/blobs/sha256-HEX (config and layers, shared between images)
 * More images can be added to the same directory later.
 */
export async function registry(refs, dir, log = console.error) {
  if (!refs.length) throw new Error("name at least one image (a reference like nginx:1.27)");
  const blobs = join(dir, "blobs");
  mkdirSync(blobs, { recursive: true });
  const out = [];
  for (const refText of refs) {
    if (existsSync(refText)) throw new Error(`${refText}: registry takes image references, not files`);
    const ref = parseRef(refText);
    const reg = new Registry(ref.registry);
    const img = await resolve(reg, ref);
    const total = img.layers.reduce((n, l) => n + l.size, 0);
    log(`pulling ${ref.name} (linux/arm64, ${img.layers.length} layers, ${(total / 2 ** 20).toFixed(1)} MiB)`);
    const blobFile = (digest) => join(blobs, digest.replace(":", "-"));
    if (!existsSync(blobFile(img.configDigest))) writeFileSync(blobFile(img.configDigest), img.config);
    for (const layer of img.layers) {
      if (existsSync(blobFile(layer.digest)) && statSync(blobFile(layer.digest)).size === layer.size) continue;
      const res = await reg.get(`${ref.repo}/blobs/${layer.digest}`);
      const tmp = `${blobFile(layer.digest)}.part`;
      const hash = createHash("sha256");
      const file = createWriteStream(tmp);
      for await (const chunk of Readable.fromWeb(res.body)) {
        hash.update(chunk);
        if (!file.write(chunk)) await new Promise((r) => file.once("drain", r));
      }
      await new Promise((r, no) => file.end((e) => (e ? no(e) : r())));
      if (`sha256:${hash.digest("hex")}` !== layer.digest) {
        rmSync(tmp, { force: true });
        throw new Error(`${ref.name}: a layer doesn't match its digest`);
      }
      renameSync(tmp, blobFile(layer.digest));
    }
    const manifests = join(dir, ref.registry, ref.repo, "manifests");
    mkdirSync(manifests, { recursive: true });
    writeFileSync(join(manifests, img.digest.replace(":", "-")), img.manifest);
    if (ref.tag) writeFileSync(join(manifests, ref.tag), img.manifest);
    out.push({ name: ref.name, digest: img.digest, size: total });
  }
  log(`wrote ${dir}: ${out.length} image${out.length === 1 ? "" : "s"}; serve it with your page and give the cluster its URL`);
  return out;
}

/** The names a docker-archive or OCI archive gives its images (to list them). */
export function archiveNames(path) {
  const members = readTar(path);
  const docker = members.find((m) => m.name === "manifest.json");
  if (docker) return JSON.parse(readMember(path, docker)).flatMap((e) => e.RepoTags ?? []);
  const oci = members.find((m) => m.name === "index.json");
  if (oci) {
    const index = JSON.parse(readMember(path, oci));
    return index.manifests.map((m) => m.annotations?.["io.containerd.image.name"] ?? m.annotations?.["org.opencontainers.image.ref.name"] ?? m.digest);
  }
  throw new Error(`${path}: not an image archive (no manifest.json or index.json; use docker save, podman save, crane pull or an OCI archive)`);
}

export async function pack(sources, out, log = console.error) {
  if (!sources.length) throw new Error("name at least one image (a reference like nginx:1.27, or a .tar file)");
  const work = mkdtempSync(join(tmpdir(), "browser-k8s-images-"));
  try {
    const entries = [];
    const used = new Set();
    for (const [i, src] of sources.entries()) {
      const isFile = existsSync(src) && statSync(src).isFile();
      let path = isFile ? src : join(work, `${i}.tar`);
      let names;
      let digest = "-";
      if (isFile) {
        names = archiveNames(src);
        log(`adding ${src} (${names.join(", ") || "unnamed image"})`);
      } else {
        ({ names, digest } = await pullImage(src, path, log));
      }
      let member = `images/${slug(isFile ? basename(src).replace(/\.tar$/, "") : names[0])}`;
      while (used.has(member)) member += "_";
      used.add(member);
      entries.push({ path, member: `${member}.tar`, names, digest, size: statSync(path).size });
    }
    const index = Buffer.from(
      `# browser-k8s images: member, digest, names\n${entries.map((e) => `${e.member} ${e.digest} ${e.names.join(",") || "-"}`).join("\n")}\n`,
    );
    const tar = new TarWriter(out);
    await tar.add(INDEX_NAME, index);
    for (const e of entries) await tar.addStream(e.member, e.size, createReadStream(e.path));
    await tar.end();
    log(`wrote ${out}: ${entries.length} image${entries.length === 1 ? "" : "s"}, ${(statSync(out).size / 2 ** 20).toFixed(1)} MiB`);
    return entries;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function list(path) {
  const members = readTar(path);
  const index = members[0]?.name === INDEX_NAME ? readMember(path, members[0]).toString("utf8") : null;
  if (!index) throw new Error(`${path}: not a browser-k8s image file (it should start with ${INDEX_NAME})`);
  return index
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const [member, digest, names] = l.split(" ");
      return { member, digest, names: names === "-" ? [] : names.split(","), size: members.find((m) => m.name === member)?.size ?? 0 };
    });
}

// --- Command line --------------------------------------------------------------

const USAGE = `browser-k8s images: package container images for a browser-k8s cluster

  browser-k8s images pack IMAGE... -o FILE   pull (linux/arm64) or add images into FILE
  browser-k8s images ls FILE                 list the images in FILE
  browser-k8s images registry IMAGE... -o DIR
                                             pull images into a static registry: the
                                             cluster pulls from it when a Pod needs one

IMAGE is a reference (nginx:1.27, ghcr.io/acme/api:v3, ...@sha256:...) or an
image archive (docker save, podman save, crane pull, an OCI archive). Serve
FILE with your page and list it under images: in the cluster's config.
Private registries: docker login, or BROWSER_K8S_AUTH="host=user:token".

  browser-k8s relay [--origin URL] [--port N] ...
                                             run a relay: the nodes reach any site, and
                                             pull images live (browser-k8s relay --help)`;

export async function main(argv) {
  const [group, cmd, ...rest] = argv;
  if (group === "relay") {
    const { RELAY_USAGE, serveRelay } = await import("./relay.mjs");
    if (argv.includes("-h") || argv.includes("--help") || cmd === "help") {
      console.log(RELAY_USAGE);
      return 0;
    }
    await serveRelay(argv.slice(1));
    return new Promise(() => {}); // until the process is stopped
  }
  if (group !== "images" || !cmd || cmd === "help" || rest.includes("-h") || rest.includes("--help")) {
    console.log(USAGE);
    return group === "images" || !group || group === "help" || group === "--help" || group === "-h" ? 0 : 2;
  }
  if (cmd === "pack") {
    const o = rest.findIndex((a) => a === "-o" || a === "--out");
    if (o < 0 || !rest[o + 1]) throw new Error("pack: give the output file with -o FILE");
    const out = rest[o + 1];
    await pack(rest.filter((_, i) => i !== o && i !== o + 1), out);
    return 0;
  }
  if (cmd === "registry") {
    const o = rest.findIndex((a) => a === "-o" || a === "--out");
    if (o < 0 || !rest[o + 1]) throw new Error("registry: give the output directory with -o DIR");
    await registry(rest.filter((_, i) => i !== o && i !== o + 1), rest[o + 1]);
    return 0;
  }
  if (cmd === "ls") {
    if (!rest[0]) throw new Error("ls: name the file");
    for (const e of list(rest[0])) console.log(`${e.names.join(", ") || e.member}\t${(e.size / 2 ** 20).toFixed(1)} MiB\t${e.digest}`);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:fs")).realpathSync(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`browser-k8s: ${err.message}`);
      process.exit(1);
    },
  );
}
