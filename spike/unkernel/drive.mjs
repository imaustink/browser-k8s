// Drive the spike page in Chrome: boot, k3s, demo, fill.
import { chromium } from "playwright-core";
const [,, qs = "", fill = "0"] = process.argv;
const T0 = Date.now(), t = () => ((Date.now() - T0) / 1000).toFixed(1).padStart(6) + "s";
const log = (...a) => console.log(`[${t()}]`, ...a);
const browser = await chromium.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true, args: ["--enable-features=SharedArrayBuffer"] });
const page = await browser.newPage();
page.on("console", (m) => { if (m.text().startsWith("[spike")) console.log(m.text()); });
page.on("pageerror", (e) => log("PAGEERROR", e.message));
const cdp = await page.context().newCDPSession(page);
async function chromeMem() { // sum RSS of all Chrome processes (renderer holds the wasm memory)
  const { execSync } = await import("node:child_process");
  const kb = execSync(`ps -axo rss,command | grep -E 'Google Chrome' | grep -v grep | awk '{s+=$1} END {print s}'`).toString().trim();
  return `${(kb / 1024).toFixed(0)} MiB chrome RSS`;
}
await page.goto(`http://127.0.0.1:8099/${qs}`);
await page.waitForFunction(() => document.getElementById("o").textContent.match(/READY|DONE/), null, { timeout: 300000 });
if (/boot=0/.test(qs)) { await browser.close(); process.exit(0); }
log("booted", await chromeMem());
const sh = async (cmd, quiet) => { const r = await page.evaluate((c) => window.sh(c), cmd); if (!quiet) log(`$ ${cmd.slice(0, 110)}\n${r.out}`); return r; };
const until = async (desc, cmd, to = 1200) => { const s = Date.now(); for (;;) { const r = await sh(cmd, true); if (r.code === 0) { log(`${desc}: ok after ${((Date.now() - s) / 1000).toFixed(0)} s`, await chromeMem()); return; }
  if ((Date.now() - s) / 1000 > to) throw new Error(desc + " timeout: " + r.out); await new Promise((r) => setTimeout(r, 3000)); } };
const K = "/var/lib/rancher/k3s/data/current/bin/kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml";
try {
  await sh("nproc; free -m; cat /sys/fs/cgroup/cgroup.controllers");
  const td = Date.now();
  await sh(`cd /tmp && curl -fsSL -o k3s 'https://github.com/k3s-io/k3s/releases/download/v1.37.2%2Bk3s1/k3s-arm64' && echo 'a779ccf1e5e2e33a62f5a29c2f1c0bbf99431e100579d4c10f0aa0742a6aa84b  k3s' | sha256sum -c && install -m 755 k3s /usr/local/bin/k3s && rm k3s`);
  log(`k3s download+install ${((Date.now() - td) / 1000).toFixed(0)} s`);
  await sh(`mkdir -p /var/lib/rancher/k3s && mount -t tmpfs -o mode=755 kw-k3s /var/lib/rancher/k3s`);
  const tk = Date.now();
  await sh(`setsid -f sh -c 'exec /usr/local/bin/k3s server --write-kubeconfig-mode 644 --node-name unkernel --disable traefik,servicelb,metrics-server,local-storage,gateway-api-crd >>/var/log/k3s.log 2>&1 </dev/null'`);
  await until("node Ready", `${K} get node unkernel -o 'jsonpath={.status.conditions[?(@.type=="Ready")].status}' | grep -qx True`);
  log(`k3s server -> Ready ${((Date.now() - tk) / 1000).toFixed(0)} s`);
  await until("coredns", `${K} -n kube-system rollout status deploy/coredns --timeout=5s`);
  await sh(`printf '%s\n' 'apiVersion: apps/v1' 'kind: Deployment' 'metadata: { name: web, labels: { app: web } }' 'spec:' '  replicas: 1' '  selector: { matchLabels: { app: web } }' '  template:' '    metadata: { labels: { app: web } }' '    spec:' '      containers: [{ name: web, image: "nginx:alpine", ports: [{ containerPort: 80 }] }]' > /tmp/web.yaml && ${K} apply -f /tmp/web.yaml`);
  const ta = Date.now();
  await until("web rollout", `${K} rollout status deploy/web --timeout=5s`);
  log(`demo apply -> running ${((Date.now() - ta) / 1000).toFixed(0)} s`);
  await sh(`${K} get pods -A -o wide; IP=$(${K} get pod -l app=web -o jsonpath='{.items[0].status.podIP}'); curl -s http://$IP/ | grep -o '<title>.*</title>'; ${K} exec deploy/web -- uname -m; free -m`);
  if (+fill) { await sh(`mkdir -p /mnt/fill && mount -t tmpfs -o size=${+fill + 64}m fill /mnt/fill && dd if=/dev/urandom of=/mnt/fill/a bs=1M count=${fill} status=none; free -m; ${K} get nodes`);
    log(`after fill ${fill} MiB`, await chromeMem()); await sh(`IP=$(${K} get pod -l app=web -o jsonpath='{.items[0].status.podIP}'); curl -s -o /dev/null -w '%{http_code}\\n' http://$IP/`); }
  log("BROWSER SPIKE OK");
} catch (e) { log("BROWSER SPIKE FAILED", e.message); await sh("tail -n 30 /var/log/k3s.log").catch(() => {}); process.exitCode = 1; }
await browser.close();
