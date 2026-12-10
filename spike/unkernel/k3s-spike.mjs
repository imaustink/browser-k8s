// Spike: boot unkernel (Debian, SMP) with k3s and the browser-k8s nginx demo.
// Usage: node k3s-spike.mjs [memMiB=4096] [cpus=2] [kernel=bundled] [fillMiB=0]
import { createKernel, fetchDistro, directBackend, openDisk, createImageFromKwsparse, bundledBoot, loadKernelModule, bundledKernelUrl, moduleIsMemory64 } from "unkernel";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const MEM = Number(process.argv[2] ?? 4096);
const CPUS = Number(process.argv[3] ?? 2);
const KERNEL = process.argv[4] && process.argv[4] !== "bundled" ? process.argv[4] : null;
const FILL = Number(process.argv[5] ?? 0);
const DATA = path.resolve(`data-${MEM}.img`);
const T0 = Date.now();
const t = () => ((Date.now() - T0) / 1000).toFixed(1).padStart(6) + "s";
const rss = () => (process.memoryUsage().rss / 1048576).toFixed(0) + " MiB host RSS";
const log = (...a) => console.log(`[${t()}]`, ...a);

const VER = "v1.37.2+k3s1";
const K3S = `https://github.com/k3s-io/k3s/releases/download/${encodeURIComponent(VER)}/k3s-arm64`;
const SHA = "a779ccf1e5e2e33a62f5a29c2f1c0bbf99431e100579d4c10f0aa0742a6aa84b";

const kernelSrc = KERNEL ? readFileSync(KERNEL) : bundledKernelUrl;
const module = await loadKernelModule(kernelSrc, KERNEL ? {} : { smp: CPUS > 1 });
log(`kernel ${KERNEL ?? "bundled"} memory64=${moduleIsMemory64(module)}`);
const bundle = await loadKernelModule(bundledKernelUrl);
if (!existsSync(DATA)) {
  const tmpl = bundledBoot(bundle).datadisk;
  await createImageFromKwsparse(DATA, tmpl);
  log("created data disk", DATA);
}

const vm = await createKernel({
  kernel: module,
  ...(KERNEL ? (() => { const b = bundledBoot(bundle); return { initrd: b.initrd, cmdline: b.cmdline }; })() : {}),
  distro: await fetchDistro("debian"),
  cpus: CPUS,
  memoryMiB: MEM,
  net: directBackend(),
  disks: [await openDisk(DATA)],
  log: (m) => { if (!/^\[net\]/.test(m)) console.error(`[${t()}] ${m}`); },
  onProgress: (p) => { if (p.stage === "memory" || p.stage === "compiled") log("progress", JSON.stringify(p)); },
});
log("booted; stats", JSON.stringify({ cpus: vm.stats().cpus, memoryMiB: vm.memoryMiB, memory64: vm.memory64 }), rss());

async function sh(cmd, { quiet = false, allowFail = false } = {}) {
  const r = await vm.exec("sh", ["-c", cmd], { user: "root", maxBuffer: 64 << 20 });
  const out = (r.stdout + r.stderr).trimEnd();
  if (!quiet) log(`$ ${cmd.length > 120 ? cmd.slice(0, 117) + "..." : cmd}\n${out}`);
  if (r.exitCode !== 0 && !allowFail) throw new Error(`exit ${r.exitCode}: ${cmd}\n${out}`);
  return out;
}
async function until(desc, cmd, timeoutS = 900) {
  const s = Date.now();
  for (;;) {
    const r = await vm.exec("sh", ["-c", cmd], { user: "root" });
    if (r.exitCode === 0) { log(`${desc}: ok after ${((Date.now() - s) / 1000).toFixed(0)} s`, rss()); return; }
    if ((Date.now() - s) / 1000 > timeoutS) throw new Error(`${desc}: timed out\n${r.stdout}${r.stderr}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

try {
  await sh("uname -a; nproc; free -m; cat /sys/fs/cgroup/cgroup.controllers");
  await sh(`[ -x /usr/local/bin/k3s ] || { cd /tmp && curl -fsSL -o k3s '${K3S}' && echo '${SHA}  k3s' | sha256sum -c && install -m 755 k3s /usr/local/bin/k3s && rm k3s; }; ls -la /usr/local/bin/k3s`);
  await sh(`mkdir -p /var/lib/rancher /data/distros/debian/k3s; [ -e /var/lib/rancher/k3s ] || ln -sfn /data/distros/debian/k3s /var/lib/rancher/k3s`);
  const tk = Date.now();
  await sh(`setsid -f sh -c 'exec /usr/local/bin/k3s server --write-kubeconfig-mode 644 --node-name unkernel --disable traefik,servicelb,metrics-server,local-storage,gateway-api-crd >>/var/log/k3s.log 2>&1 </dev/null'`);
  const K = "/var/lib/rancher/k3s/data/current/bin/kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml";
  await until("node Ready", `${K} get node unkernel -o 'jsonpath={.status.conditions[?(@.type=="Ready")].status}' | grep -qx True`);
  log(`k3s server -> node Ready: ${((Date.now() - tk) / 1000).toFixed(0)} s`);
  await until("coredns available", `${K} -n kube-system rollout status deploy/coredns --timeout=5s`);
  await sh(`${K} get nodes -o wide; ${K} get pods -A`);
  await sh(`cat > /tmp/web.yaml <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata: { name: web, labels: { app: web } }
spec:
  replicas: 1
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      containers:
        - name: web
          image: nginx:alpine
          ports: [{ containerPort: 80 }]
EOF
${K} apply -f /tmp/web.yaml`);
  const td = Date.now();
  await until("web rollout", `${K} rollout status deploy/web --timeout=5s`);
  log(`demo apply -> running: ${((Date.now() - td) / 1000).toFixed(0)} s`);
  await sh(`${K} get pods -l app=web -o wide`);
  await sh(`IP=$(${K} get pod -l app=web -o jsonpath='{.items[0].status.podIP}'); wget -qO- http://$IP/ 2>/dev/null | head -5 || curl -s http://$IP/ | head -5`);
  await sh(`${K} logs deploy/web | tail -3; ${K} exec deploy/web -- uname -m`);
  await sh(`free -m; ps -eo rss,comm --sort=-rss | head -8`);
  log("after demo", rss());
  if (FILL > 0) {
    // Commit FILL MiB of guest RAM (a tmpfs), proving memory above what v86 allowed is usable.
    await sh(`mkdir -p /mnt/fill && mount -t tmpfs -o size=${FILL + 64}m fill /mnt/fill && dd if=/dev/urandom of=/mnt/fill/a bs=1M count=${FILL} status=none; free -m; ${K} get nodes`);
    log(`after filling ${FILL} MiB`, rss());
    await sh(`${K} get pods -A | head -5; IP=$(${K} get pod -l app=web -o jsonpath='{.items[0].status.podIP}'); curl -s -o /dev/null -w '%{http_code}\\n' http://$IP/`);
  }
  log("SPIKE OK");
} catch (e) {
  log("SPIKE FAILED", e.message);
  await sh("tail -n 40 /var/log/k3s.log", { allowFail: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
  setTimeout(() => process.exit(), 5000);
}
