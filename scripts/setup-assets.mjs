// Prepares the guest's runtime assets under public/ so they are served as
// static files:
//
// - public/images/debian.erofs: unkernel's Debian image, the guest's root.
//   Not on npm: downloaded once from the GitHub release of the installed
//   unkernel version, checked against that release's distros.json, and kept.
//
// The kernel needs no setup: Vite copies it from the unkernel package into
// assets/ (src/config.ts uses unkernel's bundledKernelUrl). The other image,
// public/images/k8s.ext4 (k3s and the offline images), is
// built by `npm run build:disk` (build/build-k8s-disk.sh).
//
// Runs on `postinstall` and via `npm run setup`. Never fails the install:
// a missing asset only warns, with instructions.

import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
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

let ok = 0;
try {
  if (await distro()) ok++;
} catch (err) {
  console.warn(`[setup-assets] could not fetch the ${DISTRO} image: ${err.message}\n  Retry with \`npm run setup\`.`);
}
const disk = existsSync(join(root, "public", "images", "k8s.ext4"));
console.log(`[setup-assets] ready ${ok}/1 assets in public/${disk ? "" : " (public/images/k8s.ext4 is missing: npm run build:disk)"}`);
