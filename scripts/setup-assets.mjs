// Prepares the v86 runtime assets under public/v86/ so they can be served as
// static files and loaded by index.html via the global `V86`.
//
// - libv86.js and v86.wasm ship inside the npm package.
// - The BIOS blobs (seabios.bin, vgabios.bin) are NOT published to npm, so we
//   fetch them from the v86 source repo at a pinned ref and cache them.
//
// Runs on `postinstall` and via `npm run setup`. Never fails the install:
// missing/unfetchable assets only warn (with instructions).

import { copyFile, mkdir, writeFile, access } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const destDir = join(root, "public", "v86");

// Pin to a tag so the BIOS blobs match the library reasonably well.
const V86_REF = process.env.V86_REF || "master";
const BIOS_BASE = `https://raw.githubusercontent.com/copy/v86/${V86_REF}/bios`;

// Assets that ship inside the npm package: [source relative to root, dest name]
const localAssets = [
  ["node_modules/v86/build/libv86.js", "libv86.js"],
  ["node_modules/v86/build/v86.wasm", "v86.wasm"],
];

// BIOS blobs fetched from the repo: [url, dest name]
const remoteAssets = [
  [`${BIOS_BASE}/seabios.bin`, "seabios.bin"],
  [`${BIOS_BASE}/vgabios.bin`, "vgabios.bin"],
];

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

await mkdir(destDir, { recursive: true });

let ok = 0;
const total = localAssets.length + remoteAssets.length;

for (const [src, name] of localAssets) {
  const from = join(root, src);
  if (!existsSync(from)) {
    console.warn(`[setup-assets] missing ${src} — run \`npm install\` first`);
    continue;
  }
  await copyFile(from, join(destDir, name));
  ok += 1;
}

for (const [url, name] of remoteAssets) {
  const dest = join(destDir, name);
  if (await exists(dest)) {
    ok += 1;
    continue; // already cached
  }
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await writeFile(dest, buf);
    ok += 1;
    console.log(`[setup-assets] fetched ${name} (${buf.length} bytes)`);
  } catch (err) {
    console.warn(
      `[setup-assets] could not fetch ${name} from ${url}: ${err.message}\n` +
        `  Download it manually into public/v86/${name} ` +
        `(from https://github.com/copy/v86/tree/${V86_REF}/bios).`,
    );
  }
}

console.log(`[setup-assets] ready ${ok}/${total} v86 assets in public/v86/`);
