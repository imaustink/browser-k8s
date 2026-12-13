// End-to-end boot test in Node: does what the page does (src/k8s.ts) with the
// same kernel, distro and k8s disk, with no network at all, then checks the
// cluster: node Ready, the nginx demo answering on its NodePort, and a pod
// started from a baked-in image with the default pull policy.
//
//   npm run test:boot              (2 CPUs, 2048 MiB)
//   MEM=1024 CPUS=4 npm run test:boot
//
// Needs public/images/{debian.erofs,k8s.ext4} (npm run setup, npm run build:disk).
import { createKernel, loadKernelModule, bundledKernelUrl, openDisk, openDistroDisk } from "unkernel";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const MEM = Number(process.env.MEM ?? 2048);
const CPUS = Number(process.env.CPUS ?? 2);
const T0 = Date.now();
const t = () => `${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s`;
const log = (...a) => console.log(`[${t()}]`, ...a);

const vm = await createKernel({
  kernel: await loadKernelModule(bundledKernelUrl, { smp: true }),
  distro: await openDistroDisk(`${root}public/images/debian.erofs`),
  disks: [await openDisk(`${root}public/images/k8s.ext4`, { readOnly: true })],
  cpus: CPUS,
  memoryMiB: MEM,
  log: (m) => console.error(`[${t()}] ${m}`),
});
log(`booted: ${vm.stats().cpus} CPUs, ${vm.memoryMiB} MiB`);

const sh = async (cmd) => {
  const r = await vm.exec("sh", ["-c", cmd], { user: "root", maxBuffer: 16 << 20 });
  return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
};
const must = async (cmd) => {
  const r = await sh(cmd);
  if (r.code !== 0) throw new Error(`${cmd}\n${r.out}`);
  return r.out;
};
const until = async (what, cmd, seconds) => {
  const start = Date.now();
  while ((Date.now() - start) / 1000 < seconds) {
    const { code } = await sh(cmd);
    if (code === 0) return log(`${what} after ${((Date.now() - start) / 1000).toFixed(0)} s`);
    if (code === 3) throw new Error(`${what}: gave up (the guest reported a failure)`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${what}: timed out after ${seconds} s`);
};

let failed = false;
try {
  // The page's boot steps (src/k8s.ts).
  await must("mkdir -p /mnt/k8s && mount -o ro -L k8sdisk /mnt/k8s && /mnt/k8s/bin/k8s-boot");
  await until("cluster ready (k8s-ready sentinel)", "test -e /run/k8s-ready || { test -e /run/k8s-failed && exit 3; exit 1; }", 600);
  log(await must("k8s-ready"));
  log(await must("curl -sS -m 10 http://localhost:30080/ | grep -o '<title>.*</title>' | grep -v 'POD_NAME'"));
  await must("kubectl run bb --image=busybox:1.37 --restart=Never -- sh -c 'echo hello from busybox'");
  await until("busybox pod Succeeded", "[ \"$(kubectl get pod bb -o jsonpath='{.status.phase}')\" = Succeeded ]", 180);
  log(await must("kubectl logs bb; kubectl get pods -A; free -m"));
  log("BOOT TEST OK");
} catch (e) {
  failed = true;
  log("BOOT TEST FAILED:", e.message);
  log((await sh("tail -n 20 /var/log/k8s-boot.log; tail -n 30 /var/log/k3s.log")).out);
}
await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
setTimeout(() => process.exit(failed ? 1 : 0), 3000);
