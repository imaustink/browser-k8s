// Multi-node test: boots several unkernel instances in this process, one per
// node, joins them over the page's Ethernet switch (src/net/switch.ts), the
// way the page does, and checks the cluster.
//
//   npm run test:cluster                        (1 control plane + 1 worker)
//   npm run test:cluster -- cp:2:2048,w:2:1024,w:2:1024
//   npm run test:cluster -- cp:2:2048,cp:2:2048,cp:2:2048     (HA control plane)
//
// Each node is ROLE:CPUS:MiB, ROLE cp (control plane) or w (worker), as in the page's ?nodes=. Checks:
// every node Ready, the nginx demo spread over the nodes, the NodePort
// answering on every node, Pod-to-Pod traffic across nodes, and kubectl
// logs/exec on a Pod on the last node.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel } from "unkernel";
import { FrameSwitch } from "../src/net/switch.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const spec = process.argv[2] ?? "cp:2:2048,w:2:1024";
const T0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s]`, ...a);

const nodes = spec.split(",").map((s) => {
  const [role, cpus, mem] = s.split(":");
  return { role: role === "w" ? "agent" : "server", cpus: Number(cpus), memoryMiB: Number(mem) };
});
// Control-plane nodes first: the first one starts the cluster.
nodes.sort((a, b) => (a.role === b.role ? 0 : a.role === "server" ? -1 : 1));
let cp = 0;
let wk = 0;
nodes.forEach((n, i) => {
  n.name = n.role === "server" ? `control-plane-${++cp}` : `worker-${++wk}`;
  n.ip = `10.99.0.${i + 1}`;
});

const sw = new FrameSwitch();
const run = async (vm, cmd) => {
  const r = await vm.exec("sh", ["-c", cmd], { user: "root" });
  return { code: r.exitCode ?? r.code, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};

log(`booting ${nodes.map((n) => `${n.name} (${n.cpus} CPUs, ${n.memoryMiB} MiB)`).join(", ")}`);
await Promise.all(
  nodes.map(async (n) => {
    n.vm = await createKernel({
      worker: true,
      cpus: n.cpus,
      memoryMiB: n.memoryMiB,
      distro: { kind: "file", path: path.join(root, "public/images/debian.erofs"), readOnly: true },
      disks: [{ kind: "file", path: path.join(root, "public/images/k8s.ext4"), readOnly: true }],
    });
    n.vm.vsock.listen(5555, (conn) => void sw.attach(n.name, conn));
    const i = nodes.indexOf(n);
    const after = n.role === "server" && i > 0 ? ` K8S_AFTER=${nodes[i - 1].ip}` : "";
    const env = `K8S_NODE=${n.name} K8S_ROLE=${n.role} K8S_IP=${n.ip} K8S_SERVER=10.99.0.1 K8S_NODES=${nodes.length}${after}${cp > 1 ? " K8S_ETCD=1" : ""}`;
    const r = await run(n.vm, `mkdir -p /mnt/k8s && mount -o ro -L k8sdisk /mnt/k8s && ${env} /mnt/k8s/bin/k8s-boot`);
    if (r.code) throw new Error(`${n.name}: k8s-boot failed: ${r.out}`);
    log(`${n.name}: guest up, k8s-boot started`);
  }),
);

const first = nodes[0];
const workers = nodes.filter((n) => n.role === "agent");
// Workers have no admin kubeconfig: copy the first control-plane node's.
if (workers.length) {
  let kcfg = "";
  while (!kcfg.includes("server:")) {
    kcfg = (await run(first.vm, "cat /etc/rancher/k3s/k3s.yaml 2>/dev/null")).out;
    if (!kcfg.includes("server:")) await new Promise((r) => setTimeout(r, 2000));
  }
  const b64 = Buffer.from(kcfg.replace("https://127.0.0.1:6443", "https://10.99.0.1:6443")).toString("base64");
  await Promise.all(workers.map((n) => run(n.vm, `mkdir -p /etc/rancher/k3s && echo ${b64} | base64 -d > /etc/rancher/k3s/k3s.yaml`)));
  log("kubeconfig copied to the workers");
}

const pending = new Set(nodes);
let lastSwitch = 0;
while (pending.size) {
  for (const n of [...pending]) {
    const r = await run(n.vm, "if [ -e /run/k8s-failed ]; then echo failed; elif [ -e /run/k8s-ready ]; then echo ready; fi");
    if (r.out === "failed") {
      log(`${n.name} FAILED:\n${(await run(n.vm, "tail -n 20 /var/log/k8s-boot.log; tail -n 15 /var/log/k3s.log")).out}`);
      process.exit(1);
    }
    if (r.out === "ready") {
      log(`${n.name} ready`);
      pending.delete(n);
    }
  }
  if (Date.now() - lastSwitch > 30000) {
    lastSwitch = Date.now();
    log(`switch: ${JSON.stringify(sw.stats)}; ${first.name}: ${(await run(first.vm, "KUBECONFIG=/etc/rancher/k3s/k3s.yaml kubectl get nodes --no-headers 2>&1 | tr '\\n' ';'")).out}`);
  }
  if (Date.now() - T0 > 900000) {
    log("timed out");
    for (const n of pending) log(`${n.name}:\n${(await run(n.vm, "tail -n 8 /var/log/k8s-boot.log; tail -n 12 /var/log/k3s.log")).out}`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 3000));
}
log(`cluster ready; switch: ${JSON.stringify(sw.stats)}`);

const k = (n, args) => run(n.vm, `KUBECONFIG=/etc/rancher/k3s/k3s.yaml kubectl ${args}`);
let failed = 0;
const check = (ok, what, detail = "") => {
  log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `\n${detail}` : ""}`);
  if (!ok) failed++;
};

const nodesOut = (await k(first, "get nodes -o wide")).out;
check(nodesOut.split("\n").filter((l) => / Ready /.test(l)).length === nodes.length, `${nodes.length} nodes Ready`, nodesOut);
const podsOut = (await k(first, "get pods -A -o wide")).out;
console.log(podsOut);
const webNodes = new Set(
  (await k(first, "get pods -l app=web -o jsonpath='{range .items[*]}{.spec.nodeName}{\"\\n\"}{end}'")).out.split("\n").filter(Boolean),
);
check(webNodes.size === nodes.length, `nginx Pods on every node (${[...webNodes].join(", ")})`);

for (const n of nodes) {
  const r = await run(n.vm, "curl -s -m 20 -o /dev/null -w '%{http_code}' http://localhost:30080/");
  check(r.out === "200", `NodePort 30080 on ${n.name}: ${r.out}`);
}
const ips = (await k(first, "get pods -l app=web -o jsonpath='{range .items[*]}{.status.podIP} {.spec.nodeName}{\"\\n\"}{end}'")).out
  .split("\n")
  .filter(Boolean)
  .map((l) => l.split(" "));
for (const [ip, on] of ips) {
  // The demo page names the node that served it (nginx fills it in at start).
  const r = await run(first.vm, `curl -s -m 20 http://${ip}/ | grep -o 'id="node">[^<]*'`);
  check(r.out === `id="node">${on}`, `${first.name} -> Pod ${ip} on ${on}: page says ${r.out.replace('id="node">', "") || "nothing"}`);
}

const last = nodes[nodes.length - 1];
await k(first, `run probe --image=docker.io/library/busybox:1.37 --restart=Never --overrides='{"spec":{"nodeName":"${last.name}"}}' -- sh -c 'nslookup web.default.svc.cluster.local; wget -qO- http://web/ | grep -o "<h1>.*</h1>"; sleep 600'`);
for (let i = 0; i < 60; i++) {
  if ((await k(first, "get pod probe -o jsonpath={.status.phase}")).out === "Running") break;
  await new Promise((r) => setTimeout(r, 2000));
}
await new Promise((r) => setTimeout(r, 4000));
const logs = (await k(first, "logs probe")).out;
check(/running in your browser tab/.test(logs) && /Address/.test(logs), `kubectl logs from a Pod on ${last.name} (DNS and Service across nodes)`, logs);
const ex = (await k(first, "exec probe -- hostname")).out;
check(ex === "probe", `kubectl exec into a Pod on ${last.name}: ${ex}`);

log(`${failed ? `${failed} FAILED` : "all passed"}; switch: ${JSON.stringify(sw.stats)}`);
process.exit(failed ? 1 : 0);
