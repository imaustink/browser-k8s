// Checks a bundled wasm64 kernel (bundle-kernel64.mjs): 64-bit memory, the
// initramfs and command line in it, and that it boots past 4 GiB: in Node,
// base initramfs only (no distro), and the guest must see more than 4 GiB.
//
//   node build/kernel/check-kernel64.mjs <unkernel64.wasm> [memoryMiB=6144]
//
// Needs Node 24+ (JSPI) and that much free memory on the machine.

import { readFile } from "node:fs/promises";
import { bundledBoot, createKernel, loadKernelModule, moduleIsMemory64 } from "unkernel";

const [path, mem = "6144"] = process.argv.slice(2);
if (!path) {
  console.error("usage: check-kernel64.mjs <unkernel64.wasm> [memoryMiB]");
  process.exit(2);
}
const memoryMiB = Number(mem);
const fail = (msg) => {
  console.error(`check-kernel64: ${msg}`);
  process.exit(1);
};

const module = await loadKernelModule(await readFile(path), { smp: true });
if (!moduleIsMemory64(module)) fail("not a memory64 kernel");
const boot = bundledBoot(module);
if (!boot.initrd?.length || !boot.cmdline) fail("no bundled initramfs or command line");
console.log(`memory64 kernel, initramfs ${boot.initrd.length} B, cmdline "${boot.cmdline}"`);

const vm = await createKernel({ kernel: module, cpus: 2, memoryMiB, memoryFallbackMiB: [], log: () => {} });
try {
  const r = await vm.exec("sh", ["-c", "grep MemTotal /proc/meminfo; nproc"]);
  const kib = Number(/MemTotal:\s+(\d+)/.exec(r.stdout)?.[1] ?? 0);
  console.log(`booted with ${memoryMiB} MiB: ${r.stdout.trim().replace(/\s+/g, " ")}`);
  if (kib < 4 * 1024 * 1024) fail(`the guest sees ${kib} kB, not more than 4 GiB`);
  if (r.stdout.trim().split("\n").pop() !== "2") fail("the guest does not see 2 CPUs (not the SMP kernel?)");
  console.log("ok");
} finally {
  await vm.stop?.();
}
process.exit(0);
