// Builds the template for each node's data disk: an empty ext4 file system
// labelled k8sdata, as a gzipped kwsparse image (only its non-zero blocks: a
// few hundred KB for a disk of many GiB). The page hands it to unkernel,
// which seeds a node's disk in the browser's origin private file system
// (OPFS) from it the first time; k8s-boot puts containerd's store there.
//
//   node build/make-data-template.mjs <out.kws.gz> [size-GiB]    default 16
//
// The guest has no e2fsprogs (no resize2fs), so the file system is made at
// its full size; it's sparse, so that costs nothing until it's used. Needs
// mke2fs (e2fsprogs) and the unkernel package. From spike/opfs/.
import { execFileSync } from "node:child_process";
import { openSync, readSync, closeSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeKwsparse, isZeroBlock } from "unkernel";

const [out, gibArg = "16"] = process.argv.slice(2);
if (!out) {
  console.error("usage: make-data-template.mjs <out.kws.gz> [size-GiB]");
  process.exit(2);
}
const gib = Number(gibArg);
const size = gib * 1024 ** 3;
const mke2fs = [process.env.MKE2FS, "mke2fs", "/opt/homebrew/opt/e2fsprogs/sbin/mke2fs", "/usr/local/opt/e2fsprogs/sbin/mke2fs", "/sbin/mke2fs"]
  .filter(Boolean)
  .find((p) => {
    try {
      execFileSync(p, ["-V"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
if (!mke2fs) throw new Error("mke2fs not found (e2fsprogs)");
const dir = mkdtempSync(join(tmpdir(), "k8sdata-"));
const raw = join(dir, "k8sdata.ext4");
try {
  // Lazy init: inode tables and the journal stay zero (the kernel fills them in), so the image stays sparse.
  execFileSync(mke2fs, ["-q", "-F", "-t", "ext4", "-L", "k8sdata", "-m", "0", "-E", "lazy_itable_init=1,lazy_journal_init=1,root_owner=0:0", raw, `${gib}G`]);
  const BS = 4096;
  const blocks = [];
  const fd = openSync(raw, "r");
  const buf = Buffer.alloc(BS * 256);
  for (let off = 0; off < size; off += buf.length) {
    const n = readSync(fd, buf, 0, buf.length, off);
    for (let i = 0; i < n; i += BS) {
      const b = buf.subarray(i, i + BS);
      if (!isZeroBlock(b)) blocks.push([(off + i) / BS, Uint8Array.from(b)]);
    }
  }
  closeSync(fd);
  const gz = gzipSync(encodeKwsparse({ size, blockSize: BS, blocks }));
  writeFileSync(out, gz);
  console.log(`wrote ${out}: ${gib} GiB ext4 (k8sdata), ${blocks.length} non-zero blocks, ${(gz.length / 1024).toFixed(0)} KB`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
