// Turns the bare wasm64 kernel (build-kernel64.sh) into a bundle like the npm
// package's unkernel.wasm: copies the npm bundle's base initramfs, command
// line and data disk template (custom sections "unkernel.initrd",
// "unkernel.cmdline", "unkernel.datadisk") onto the end of it. createKernel
// reads those itself, so the result boots exactly like the bundled kernel and
// a page loads only the one file. The SMP patch is not copied: this kernel
// is already SMP.
//
//   node build/kernel/bundle-kernel64.mjs <vmlinux64-smp.wasm> <out.wasm> [npm-bundle.wasm]
//
// The npm bundle defaults to the installed unkernel's dist/unkernel.wasm, so
// run it with the same unkernel version the kernel was built from.

import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const COPY = ["unkernel.initrd", "unkernel.cmdline", "unkernel.datadisk"];

function leb(b, p) {
  let v = 0;
  let shift = 0;
  let c;
  do {
    c = b[p++];
    v += (c & 0x7f) * 2 ** shift;
    shift += 7;
  } while (c & 0x80);
  return [v, p];
}

/** Every section: id, name (custom sections), and its raw bytes including the header. */
export function sections(b) {
  if (b.readUInt32BE(0) !== 0x0061736d) throw new Error("not a wasm module");
  const out = [];
  let p = 8;
  while (p < b.length) {
    const start = p;
    const id = b[p++];
    let size;
    [size, p] = leb(b, p);
    const end = p + size;
    let name;
    if (id === 0) {
      let len;
      let q;
      [len, q] = leb(b, p);
      name = b.subarray(q, q + len).toString("utf8");
    }
    out.push({ id, name, raw: b.subarray(start, end) });
    p = end;
  }
  return out;
}

export function bundle(kernel, npmBundle) {
  const have = new Set(sections(kernel).filter((s) => s.id === 0).map((s) => s.name));
  const copied = sections(npmBundle).filter((s) => s.id === 0 && COPY.includes(s.name));
  for (const name of ["unkernel.initrd", "unkernel.cmdline"]) {
    if (!copied.some((s) => s.name === name)) throw new Error(`the npm bundle has no ${name} section`);
  }
  const added = copied.filter((s) => !have.has(s.name));
  return { bytes: Buffer.concat([kernel, ...added.map((s) => s.raw)]), added: added.map((s) => `${s.name} (${s.raw.length} B)`) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [kernelPath, outPath, npmPath] = process.argv.slice(2);
  if (!kernelPath || !outPath) {
    console.error("usage: bundle-kernel64.mjs <vmlinux64-smp.wasm> <out.wasm> [npm-bundle.wasm]");
    process.exit(2);
  }
  const npm = npmPath ?? fileURLToPath(new URL("../../node_modules/unkernel/dist/unkernel.wasm", import.meta.url));
  const { bytes, added } = bundle(await readFile(kernelPath), await readFile(npm));
  if (!WebAssembly.validate(bytes)) throw new Error("the bundled kernel does not validate");
  await writeFile(outPath, bytes);
  console.log(`${outPath}: ${bytes.length} B, sha256 ${createHash("sha256").update(bytes).digest("hex")}; added ${added.join(", ")}`);
}
