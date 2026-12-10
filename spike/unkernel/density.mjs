// Scale nginx until pods stop becoming Ready or memory runs low; report.
import { createKernel, fetchDistro, nodeFs, loadKernelModule, bundledKernelUrl, bundledBoot, createImageFromKwsparse, openDisk } from "unkernel";
import { rmSync } from "node:fs";
const MEM = Number(process.argv[2]), STEP = 10, MAXR = Number(process.argv[4] ?? 100);
const T0 = Date.now(), t = () => ((Date.now() - T0) / 1000).toFixed(0).padStart(5) + "s", log = (...a) => console.log(`[${t()}]`, ...a);
const deny = { connect() { throw Object.assign(new Error("offline"), { code: "ECONNREFUSED" }); }, lookup() { return Promise.reject(Object.assign(new Error("x"), { code: "ENOTFOUND" })); } };
const DD = `density-${MEM}.img`; rmSync(DD, { force: true }); await createImageFromKwsparse(DD, bundledBoot(await loadKernelModule(bundledKernelUrl)).datadisk);
const vm = await createKernel({ disks: [await openDisk(DD)], kernel: await loadKernelModule(bundledKernelUrl, { smp: true }), distro: await fetchDistro("debian"), cpus: 2, memoryMiB: MEM, net: deny,
  mounts: { "/mnt/airgap": nodeFs(process.argv[3]) }, log: () => {} });
const sh = async (c) => { const r = await vm.exec("sh", ["-c", c], { user: "root", maxBuffer: 64 << 20 }); return (r.stdout + r.stderr).trim(); };
const K = "/var/lib/rancher/k3s/data/current/bin/kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml";
const wait = async (c, to) => { const s = Date.now(); while ((Date.now() - s) / 1000 < to) { if ((await vm.exec("sh", ["-c", c], { user: "root" })).exitCode === 0) return true; await new Promise((r) => setTimeout(r, 3000)); } return false; };
// k3s state (incl. unpacked images) on the data disk, not in RAM.
await sh("install -m 755 /mnt/airgap/k3s /usr/local/bin/k3s && mkdir -p /var/lib/rancher /data/k3s && ln -sfn /data/k3s /var/lib/rancher/k3s && mkdir -p /var/lib/rancher/k3s/agent/images && ln -s /mnt/airgap/nginx-alpine.tar /mnt/airgap/k3s-airgap-images-arm64.tar.zst /var/lib/rancher/k3s/agent/images/");
await sh(`setsid -f sh -c 'exec /usr/local/bin/k3s server --write-kubeconfig-mode 644 --node-name unkernel --disable traefik,servicelb,metrics-server,local-storage,gateway-api-crd >>/var/log/k3s.log 2>&1 </dev/null'`);
await wait(`${K} -n kube-system rollout status deploy/coredns --timeout=5s`, 600) || (log("k3s not up", await sh("tail -5 /var/log/k3s.log")), process.exit(1));
const used = async () => (await sh("free -m | awk '/Mem:/ {print $3\"+\"$5\" used+shared / \"$2\" total, avail \"$7}'"));
log(`MEM=${MEM} k3s up; ${await used()}`);
await sh(`printf '%s\\n' 'apiVersion: apps/v1' 'kind: Deployment' 'metadata: { name: web }' 'spec:' '  replicas: 0' '  selector: { matchLabels: { app: web } }' '  template:' '    metadata: { labels: { app: web } }' '    spec:' '      containers: [{ name: web, image: "docker.io/library/nginx:alpine", imagePullPolicy: Never }]' | ${K} apply -f -`);
let last = 0;
for (let r = STEP; r <= MAXR; r += STEP) {
  await sh(`${K} scale deploy/web --replicas=${r}`);
  const ok = await wait(`[ "$(${K} get deploy web -o jsonpath='{.status.readyReplicas}')" = "${r}" ]`, 300);
  const avail = Number((await sh("free -m | awk '/Mem:/ {print $7}'")));
  log(`replicas=${r} ready=${ok} ${await used()}`);
  if (!ok) { log("stopped: not all ready;", await sh(`${K} get pods --no-headers | awk '{print $3}' | sort | uniq -c; dmesg | grep -ci 'out of memory'`)); break; }
  last = r;
  if (avail < 150) { log("stopped: < 150 MiB available"); break; }
}
log(`RESULT MEM=${MEM}: ${last} nginx pods ready`);
await vm.exec("poweroff", [], { user: "root" }).catch(() => {}); setTimeout(() => process.exit(), 3000);
