// Air-gapped k3s on unkernel: no egress at all; k3s + images from a host mount.
import { createKernel, fetchDistro, nodeFs, loadKernelModule, bundledKernelUrl } from "unkernel";
const T0 = Date.now(), t = () => ((Date.now() - T0) / 1000).toFixed(1).padStart(6) + "s", log = (...a) => console.log(`[${t()}]`, ...a);
const attempts = [];
const deny = { // a NIC with nowhere to go: every connect/lookup is refused and recorded
  connect(o) { attempts.push(`connect ${JSON.stringify(o).slice(0, 80)}`); throw Object.assign(new Error("offline"), { code: "ECONNREFUSED" }); },
  lookup(name) { attempts.push(`lookup ${name}`); return Promise.reject(Object.assign(new Error("offline"), { code: "ENOTFOUND" })); },
};
const vm = await createKernel({
  kernel: await loadKernelModule(bundledKernelUrl, { smp: true }), distro: await fetchDistro("debian"),
  cpus: 2, memoryMiB: Number(process.argv[2] ?? 4096), net: deny,
  mounts: { "/mnt/airgap": nodeFs(process.argv[3]) },
  log: (m) => { if (!m.startsWith("[net]")) console.error(`[${t()}] ${m}`); },
});
const sh = async (c, ok = false) => { const r = await vm.exec("sh", ["-c", c], { user: "root", maxBuffer: 64 << 20 }); log(`$ ${c.slice(0, 110)}\n${(r.stdout + r.stderr).trimEnd()}`); if (r.exitCode && !ok) throw new Error("failed: " + c); return r; };
const until = async (d, c, to = 900) => { const s = Date.now(); for (;;) { const r = await vm.exec("sh", ["-c", c], { user: "root" }); if (!r.exitCode) { log(`${d}: ok after ${((Date.now() - s) / 1000).toFixed(0)} s`); return; } if ((Date.now() - s) / 1000 > to) throw new Error(d + " timeout " + r.stdout + r.stderr); await new Promise((r) => setTimeout(r, 3000)); } };
const K = "/var/lib/rancher/k3s/data/current/bin/kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml";
try {
  await sh("ip -4 route; ls -la /mnt/airgap");
  await sh("install -m 755 /mnt/airgap/k3s /usr/local/bin/k3s && mkdir -p /var/lib/rancher/k3s && mount -t tmpfs -o mode=755 kw-k3s /var/lib/rancher/k3s && mkdir -p /var/lib/rancher/k3s/agent/images && cp /mnt/airgap/*.tar* /var/lib/rancher/k3s/agent/images/ && ls -la /var/lib/rancher/k3s/agent/images");
  await sh(`setsid -f sh -c 'exec /usr/local/bin/k3s server --write-kubeconfig-mode 644 --node-name unkernel --disable traefik,servicelb,metrics-server,local-storage,gateway-api-crd >>/var/log/k3s.log 2>&1 </dev/null'`);
  await until("node Ready", `${K} get node unkernel -o 'jsonpath={.status.conditions[?(@.type=="Ready")].status}' | grep -qx True`);
  await until("coredns", `${K} -n kube-system rollout status deploy/coredns --timeout=5s`);
  await sh(`printf '%s\\n' 'apiVersion: apps/v1' 'kind: Deployment' 'metadata: { name: web, labels: { app: web } }' 'spec:' '  replicas: 1' '  selector: { matchLabels: { app: web } }' '  template:' '    metadata: { labels: { app: web } }' '    spec:' '      containers: [{ name: web, image: "docker.io/library/nginx:alpine", imagePullPolicy: Never, ports: [{ containerPort: 80 }] }]' > /tmp/web.yaml && ${K} apply -f /tmp/web.yaml`);
  await until("web rollout", `${K} rollout status deploy/web --timeout=5s`);
  await sh(`${K} get pods -A; IP=$(${K} get pod -l app=web -o jsonpath='{.items[0].status.podIP}'); curl -s http://$IP/ | grep -o '<title>.*</title>'; free -m`);
  log("AIRGAP OK");
} catch (e) { log("AIRGAP FAILED", e.message); await sh("tail -n 30 /var/log/k3s.log", true).catch(() => {}); process.exitCode = 1; }
log(`egress attempts: ${attempts.length}`, [...new Set(attempts)].slice(0, 15));
await vm.exec("poweroff", [], { user: "root" }).catch(() => {}); setTimeout(() => process.exit(), 4000);
