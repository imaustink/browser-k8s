// Prepares the guest's runtime assets under public/ so they are served as
// static files:
//
// - public/images/debian.erofs: unkernel's Debian image, the guest's root.
//   Not on npm: downloaded once from the GitHub release of the installed
//   unkernel version, checked against that release's distros.json, and kept.
//
// - public/images/unkernel64.wasm: the SMP kernel built for 64-bit memory,
//   so nodes can have more than 4 GiB. Optional. Built by this repo's CI
//   (.github/workflows/kernel64.yml, build/kernel/) for one unkernel version
//   and published as the release kernel64-v<version>; downloaded from there
//   when it exists and checked against its .sha256. A downloaded copy for
//   another unkernel version is removed: it would not match the runtime. One
//   you built yourself (no unkernel64.wasm.version next to it) is left alone.
//
// The 32-bit kernel needs no setup: Vite copies it from the unkernel package
// into assets/ (src/config.ts uses unkernel's bundledKernelUrl). The other image,
// public/images/k8s.ext4 (k3s and the offline images), is
// built by `npm run build:disk` (build/build-k8s-disk.sh).
//
// Runs on `postinstall` and via `npm run setup`. Never fails the install:
// a missing asset only warns, with instructions.

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkgDir = join(root, "node_modules", "unkernel");
const DISTRO = "debian";

async function sha256(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function distro() {
  const { version } = JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8"));
  const release = process.env.UNKERNEL_RELEASE_URL ?? `https://github.com/pithings/unkernel/releases/download/v${version}`;
  const dest = join(root, "public", "images", `${DISTRO}.erofs`);
  await mkdir(join(root, "public", "images"), { recursive: true });

  const index = await fetch(`${release}/distros.json`).then((r) => {
    if (!r.ok) throw new Error(`distros.json: HTTP ${r.status}`);
    return r.json();
  });
  const entry = index.distros.find((d) => d.name === DISTRO);
  if (!entry) throw new Error(`no ${DISTRO} in ${release}/distros.json`);

  if (existsSync(dest) && (await stat(dest)).size === entry.size && (await sha256(dest)) === entry.sha256) return true;

  console.log(`[setup-assets] downloading ${entry.file} (${(entry.size / 1048576).toFixed(0)} MiB) from unkernel v${version}`);
  const res = await fetch(`${release}/${entry.file}`);
  if (!res.ok || !res.body) throw new Error(`${entry.file}: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(`${dest}.tmp`));
  const got = await sha256(`${dest}.tmp`);
  if (got !== entry.sha256) {
    await rm(`${dest}.tmp`, { force: true });
    throw new Error(`${entry.file}: SHA-256 ${got}, expected ${entry.sha256}`);
  }
  await rename(`${dest}.tmp`, dest);
  return true;
}

const KERNEL64 = "unkernel64.wasm";
const KERNEL64_REPO = "https://github.com/imaustink/browser-k8s";

/** true: the kernel is in place; false: there is none for this unkernel version (nodes stay at 4 GiB or less). */
async function kernel64() {
  const { version } = JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8"));
  const release = process.env.KERNEL64_RELEASE_URL ?? `${KERNEL64_REPO}/releases/download/kernel64-v${version}`;
  const dest = join(root, "public", "images", KERNEL64);
  const stamp = `${dest}.version`;
  await mkdir(join(root, "public", "images"), { recursive: true });
  const have = existsSync(dest) && existsSync(stamp) ? (await readFile(stamp, "utf8")).trim() : "";
  if (existsSync(dest) && !existsSync(stamp)) {
    console.log(`[setup-assets] keeping your own public/images/${KERNEL64} (no .version: not downloaded here)`);
    return true;
  }
  /** Remove a downloaded copy for another unkernel version. */
  const drop = async () => {
    if (have !== version) await Promise.all([rm(dest, { force: true }), rm(stamp, { force: true })]);
  };

  let res;
  try {
    res = await fetch(`${release}/${KERNEL64}.sha256`);
  } catch (err) {
    // Offline: keep a copy for this version, drop one for another.
    if (have === version) return true;
    await drop();
    throw err;
  }
  if (res.status === 404) {
    await drop();
    return false;
  }
  if (!res.ok) throw new Error(`${KERNEL64}.sha256: HTTP ${res.status}`);
  const want = (await res.text()).trim().split(/\s+/)[0];
  if (have === version && (await sha256(dest)) === want) return true;

  console.log(`[setup-assets] downloading ${KERNEL64} (the wasm64 kernel, nodes past 4 GiB) for unkernel v${version}`);
  const bin = await fetch(`${release}/${KERNEL64}`);
  if (!bin.ok || !bin.body) throw new Error(`${KERNEL64}: HTTP ${bin.status}`);
  await pipeline(Readable.fromWeb(bin.body), createWriteStream(`${dest}.tmp`));
  const got = await sha256(`${dest}.tmp`);
  if (got !== want) {
    await rm(`${dest}.tmp`, { force: true });
    throw new Error(`${KERNEL64}: SHA-256 ${got}, expected ${want}`);
  }
  await rename(`${dest}.tmp`, dest);
  await writeFile(stamp, `${version}\n`);
  return true;
}

let ok = 0;
try {
  if (await distro()) ok++;
} catch (err) {
  console.warn(`[setup-assets] could not fetch the ${DISTRO} image: ${err.message}\n  Retry with \`npm run setup\`.`);
}
let large = false;
try {
  large = await kernel64();
} catch (err) {
  console.warn(`[setup-assets] could not fetch ${KERNEL64}: ${err.message}\n  Nodes are limited to 4 GiB. Retry with \`npm run setup\`.`);
}
if (!large) console.log(`[setup-assets] no wasm64 kernel for this unkernel version: nodes are limited to 4 GiB`);
const disk = existsSync(join(root, "public", "images", "k8s.ext4"));
console.log(`[setup-assets] ready ${ok}/1 assets in public/${disk ? "" : " (public/images/k8s.ext4 is missing: npm run build:disk)"}`);
