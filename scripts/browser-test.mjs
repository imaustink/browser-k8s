// Browser test: drives the built page with Playwright.
//
//   npm run build && npm start          (in another terminal; or any URL)
//   npm run test:browser -- [url] [engines] [tests]
//
// engines: comma-separated, default chromium,firefox,webkit. tests:
// comma-separated, default refuses,boots,multinode (ha also exists: 4 nodes,
// about 7 GiB). For each engine:
//   - refuses: with JSPI removed (as in Safari 26 and older), the page shows
//     the unsupported-browser message instead of the launcher, and WebKit gets
//     the Safari wording;
//   - boots: launches the default (single-node) cluster from the launcher,
//     waits for "browser-k8s is ready" in the terminal, types
//     `kubectl get pods -A` and waits for CoreDNS, and checks that the preview
//     panel shows the demo page, filled in with the node that served it;
//   - multinode: launches the "control plane + 2 workers" preset, waits for
//     all three nodes, checks `kubectl get nodes` in the terminal and a shell
//     on a worker;
//   - ha: the same with the "3 control planes + 1 worker" preset (etcd);
//   - addons: the "control plane + 2 workers" preset with every add-on checked
//     in the launcher (Ingress and the Gateway API each check and lock
//     LoadBalancer Services): Traefik's LoadBalancer Service gets all three
//     nodes' addresses; the demo answers through Traefik on a worker's
//     address; the Gateway is programmed, and once the demo's Ingress is
//     deleted, the demo's HTTPRoute and one of your own (by host name)
//     answer; a LoadBalancer Service of your own answers on
//     another worker, and a second one on the same port stays pending until
//     the first is deleted; `kubectl top` shows every node and the demo's
//     Pods; and a PersistentVolumeClaim keeps a file from one Pod to the next;
//   - addons-single: one node from a URL with the Gateway API and persistent
//     volumes only: the demo answers through the Gateway, a claim keeps its
//     file, and there is no IngressClass, Ingress or metrics-server;
//   - images: needs dist/test-images.tar (browser-k8s images pack
//     redis:7.4-alpine -o dist/test-images.tar): a control plane and a worker
//     with it from ?images=; each node keeps containerd's store and k3s's
//     binaries on its data disk (OPFS), not in RAM, and the worker runs redis
//     from the file; after a reload (which doesn't unmount anything) the
//     image file isn't unpacked again and every Pod still runs;
//   - images-quota: the same with the browser's storage quota faked at 1 GiB:
//     the stores stay in RAM, the terminal says why, and redis still runs;
//   - large: needs public/images/unkernel64.wasm (npm run setup) and an
//     engine with shared memory64 (all three, as of WebKit 27): the launcher offers 16 GiB,
//     and one 8 GiB node from a URL boots the wasm64 kernel, sees more than
//     4 GiB, gets the demo running, and writes and reads back 5 GiB.
//   - egress: needs dist/test-registry (browser-k8s images registry
//     nginx:1.27-alpine -o dist/test-registry) and the internet: a control
//     plane and a worker reach GitHub over HTTPS, npm's registry and PyPI
//     with their clients' headers, and kubectl apply -f https://...; Docker
//     Hub gets a 502 that says why; the worker pulls nginx:1.27-alpine from
//     the static registry; Pods fetch over HTTP and HTTPS.
//   - relay: needs the page served with a relay at /relay (RELAY=1 npm
//     start) and the internet: a site that doesn't allow pages answers, Docker
//     Hub asks for a token (a 401, not the page's 502), and a Pod's image that
//     isn't on the node or in a static registry is pulled live from Docker
//     Hub; a Pod reaches the same site over HTTPS.
//
// Browsers: `npx playwright-core install chromium firefox webkit`, or set
// CHROME to a Chrome binary to use it instead of Playwright's Chromium.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright-core";

const url = process.argv[2] ?? "http://localhost:8080/";
const engines = (process.argv[3] ?? "chromium,firefox,webkit").split(",");
const only = (process.argv[4] ?? "refuses,boots,multinode").split(",");
const launchers = { chromium, firefox, webkit };
const T0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(0).padStart(4)}s]`, ...a);

async function open(engine, { removeJspi = false, query = "", profile = true, quotaBytes = 0 } = {}) {
  const opts = engine === "chromium" && process.env.CHROME ? { executablePath: process.env.CHROME } : {};
  // profile (the default): a browser profile on disk, like a user's, with a
  // storage quota from the disk. Without one the context keeps its storage in
  // memory, and headless Chromium then reports a quota (10 GiB) it doesn't
  // honour: on a CI runner writes failed near 1 GiB in all.
  const browser = profile
    ? await launchers[engine].launchPersistentContext(mkdtempSync(join(tmpdir(), "browser-k8s-profile-")), { ...opts, viewport: { width: 1280, height: 900 } })
    : await launchers[engine].launch(opts);
  const page = profile ? (browser.pages()[0] ?? (await browser.newPage())) : await browser.newPage({ viewport: { width: 1280, height: 900 } });
  if (quotaBytes) {
    await page.addInitScript((q) => {
      navigator.storage.estimate = async () => ({ quota: q, usage: 0 });
    }, quotaBytes);
  }
  if (removeJspi) {
    await page.addInitScript(() => {
      delete WebAssembly.Suspending;
      delete WebAssembly.promising;
    });
  }
  // The tests read the terminal's visible rows, so give it most of the height
  // (the splitter's saved size; the preview defaults to 60%).
  await page.addInitScript(() => {
    try {
      localStorage.setItem("browser-k8s.preview-size", "30");
    } catch {} // the sandboxed preview frame has no storage
  });
  page.on("pageerror", (e) => log(`${engine}: page error: ${e.message}`));
  // The host's own messages (unkernel's disks among them), for diagnose().
  hostLog = [];
  page.on("console", (m) => {
    const t = m.text();
    if (/\[host\]|disk|opfs|quota|storage|error/i.test(t)) hostLog.push(`${m.type()}: ${t}`.slice(0, 400));
    if (hostLog.length > 200) hostLog.shift();
  });
  current = page;
  await page.goto(query ? new URL(query, url).href : url);
  return { browser, page };
}

/** The text of the terminal that is showing (one per node). */
const termText = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("#terminal .term-pane:not([hidden]) .xterm-rows > div")].map((d) => d.textContent).join("\n"),
  );

let current = null;
let hostLog = [];

/** On a timeout: the host's messages, and each node's state, kernel messages about its disks and mounts. */
async function diagnose() {
  if (!current || current.isClosed()) return;
  log(`host messages:\n${hostLog.slice(-40).join("\n") || "(none)"}`);
  const nodes = await current.evaluate(async () => {
    const out = [];
    for (const n of window.k8s?.nodes ?? []) {
      let r = "";
      try {
        const x = await Promise.race([
          n.guest.exec("sh", ["-c", "dmesg | grep -iE 'ext4|wd[a-z]|i/o|error|oom|readonly|read-only' | tail -n 25; df -h /mnt/k8s-data /var/lib/rancher/k3s 2>&1; grep -E 'k8s-data|rancher' /proc/mounts"], { user: "root" }),
          new Promise((_, no) => setTimeout(() => no(new Error("no answer in 20 s")), 20000)),
        ]);
        r = `${x.stdout}${x.stderr}`;
      } catch (e) {
        r = `(${e.message})`;
      }
      out.push(`--- ${n.name} (${n.state ?? "?"}): disks ${JSON.stringify(n.guest?.disks ?? null)}\n${r}`);
    }
    return out.join("\n");
  }).catch((e) => `(no node state: ${e.message})`);
  log(`nodes:\n${nodes}`);
}

async function until(what, pred, seconds) {
  const start = Date.now();
  while ((Date.now() - start) / 1000 < seconds) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  await diagnose().catch(() => {});
  throw new Error(`${what}: timed out after ${seconds} s`);
}

async function typeInTerminal(page, text) {
  await page.click("#terminal .term-pane:not([hidden])");
  await page.keyboard.type(text, { delay: 5 });
}

async function boots(engine) {
  const { browser, page } = await open(engine);
  try {
    await page.waitForSelector("#launcher:not([hidden])", { timeout: 30000 });
    await page.click("#launch");
    await until("cluster ready", async () => (await termText(page)).includes("browser-k8s is ready"), 600);
    log(`${engine}: cluster ready`);
    await page.waitForTimeout(2000);
    await typeInTerminal(page, "kubectl get pods -A\n");
    await until("kubectl in the terminal", async () => /coredns\S*\s+1\/1\s+Running/.test(await termText(page)), 60);
    await until("preview shows the demo page", async () => /id="node">(control-plane|worker)-\d+</.test((await page.getAttribute("#http-frame", "srcdoc")) ?? ""), 120);
    log(`${engine}: kubectl and preview OK (status: ${await page.textContent("#status")})`);
  } finally {
    await browser.close();
  }
}

const multinode = (engine) => launchPreset(engine, "workers", 3, "worker-1");
const ha = (engine) => launchPreset(engine, "ha", 4, "control-plane-2");

async function launchPreset(engine, preset, count, other) {
  const { browser, page } = await open(engine);
  try {
    await page.waitForSelector("#launcher:not([hidden])", { timeout: 30000 });
    await page.click(`button.preset[data-preset="${preset}"]`);
    const rows = await page.locator("#node-list tr").count();
    if (rows !== count) throw new Error(`the preset should list ${count} nodes, got ${rows}`);
    await page.click("#launch");
    await until("all nodes ready", async () => new RegExp(`^ready · ${count} nodes`).test((await page.textContent("#status")) ?? ""), 900);
    const states = await page.$$eval("button.nodetab", (tabs) => tabs.map((t) => t.dataset.state));
    if (states.some((s) => s !== "ready")) throw new Error(`node tabs: ${states.join()}`);
    log(`${engine}: ${preset}: ${count} nodes ready (status: ${await page.textContent("#status")})`);
    await until("terminal ready", async () => (await termText(page)).includes("browser-k8s is ready"), 120);
    await page.waitForTimeout(2000);
    await typeInTerminal(page, "kubectl get nodes\n");
    await until(
      `kubectl get nodes shows ${count} Ready`,
      async () => ((await termText(page)).match(/^(control-plane|worker)-\d\s+Ready\b/gm) ?? []).length >= count,
      60,
    );
    const otherTab = page.locator("button.nodetab", { hasText: other });
    await otherTab.click();
    // A shell opened once the cluster is up prints no banner: wait for its prompt.
    await until(`${other} shell`, async () => (await termText(page)).trim().length > 0, 120);
    await page.waitForTimeout(1000);
    await typeInTerminal(page, "echo on-$(hostname); kubectl get nodes --no-headers | wc -l\n");
    await until(`shell and kubectl on ${other}`, async () => new RegExp(`on-${other}\\s+${count}\\b`).test(await termText(page)), 60);
    await until("preview shows the demo page", async () => /id="node">(control-plane|worker)-\d+</.test((await page.getAttribute("#http-frame", "srcdoc")) ?? ""), 120);
    log(`${engine}: ${preset}: kubectl get nodes, a shell on ${other}, and the preview OK`);
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
  } catch (e) {
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT.replace(/\.png$/, "-fail.png") });
    throw e;
  } finally {
    await browser.close();
  }
}

/** A shell command on the cluster's first node (as root, with the admin kubeconfig), through the page's handle on the cluster. */
const clusterSh = (page) => (cmd) =>
  page.evaluate(async (c) => {
    const r = await window.k8s.nodes[0].guest.exec("sh", ["-c", c], { user: "root", env: { KUBECONFIG: "/etc/rancher/k3s/k3s.yaml" } });
    return `${r.stdout}${r.stderr}`.trim();
  }, cmd);

const LB_IPS = "jsonpath={.status.loadBalancer.ingress[*].ip}";
const DEMO = /id="node">(control-plane|worker)-\d+</;

/** What the cluster looked like, for a failed add-on test. */
async function dumpCluster(engine, name, sh) {
  const state = await sh(
    "kubectl get pods,svc,ingress,pvc,pv -A -o wide; kubectl get gateway,httproute -A 2>&1; kubectl get events -A --sort-by=.lastTimestamp | tail -n 25; grep -iE 'deploy|manifest' /var/log/k3s.log | tail -n 15; kubectl -n kube-system logs deploy/traefik --tail 20 2>&1",
  ).catch((err) => `(no cluster state: ${err.message})`);
  log(`${engine}: ${name}: the cluster when it failed:\n${state}`);
}

/**
 * A claim on the default StorageClass keeps its data from one Pod to the
 * next: a Pod writes a file to it and goes away, another (on the same node:
 * the volume is a directory there) reads it back. onNode: where the first
 * Pod (so the volume) goes.
 */
async function checkStorage(engine, name, sh, onNode) {
  const sc = await sh("kubectl get storageclass -o jsonpath='{range .items[*]}{.metadata.name}={.metadata.annotations.storageclass\\.kubernetes\\.io/is-default-class}{\"\\n\"}{end}'");
  if (!/^local-path=true$/m.test(sc)) throw new Error(`local-path should be the default StorageClass, got: ${sc}`);
  const pod = (podName, cmd) => `apiVersion: v1
kind: Pod
metadata: { name: ${podName} }
spec:
  restartPolicy: Never${onNode ? `\n  nodeSelector: { kubernetes.io/hostname: ${onNode} }` : ""}
  containers:
    - name: c
      image: docker.io/library/busybox:1.37
      command: [sh, -c, '${cmd}']
      volumeMounts: [{ name: data, mountPath: /data }]
  volumes: [{ name: data, persistentVolumeClaim: { claimName: notes } }]`;
  await sh(`kubectl apply -f - <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: notes }
spec:
  accessModes: [ReadWriteOnce]
  resources: { requests: { storage: 64Mi } }
---
${pod("writer", "echo kept-across-pods > /data/note && sync")}
EOF`);
  await until("the claim's writer to finish", async () => (await sh("kubectl get pod writer -o jsonpath={.status.phase}")) === "Succeeded", 240);
  const pv = await sh("kubectl get pvc notes -o jsonpath={.spec.volumeName}");
  const node = await sh(`kubectl get pv ${pv} -o 'jsonpath={.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]}'`);
  if (!pv || !node || (onNode && node !== onNode)) throw new Error(`the claim should be bound to a volume on ${onNode ?? "a node"} (volume "${pv}", node "${node}")`);
  await sh(`kubectl delete pod writer --wait; kubectl apply -f - <<'EOF'
${pod("reader", "cat /data/note")}
EOF`);
  await until("the claim's reader to finish", async () => (await sh("kubectl get pod reader -o jsonpath={.status.phase}")) === "Succeeded", 180);
  const note = await sh("kubectl logs reader");
  if (note !== "kept-across-pods") throw new Error(`the second Pod should read what the first wrote, got "${note}"`);
  log(`${engine}: ${name}: a PersistentVolumeClaim (${pv}, on ${node}) keeps a file from one Pod to the next`);
}

/** The Gateway is programmed with the nodes' addresses, and the demo's HTTPRoute is accepted. */
async function checkGateway(engine, name, sh, count) {
  let addrs = "";
  await until(
    "the Gateway to be programmed",
    async () =>
      (await sh("kubectl -n kube-system get gateway traefik-gateway -o 'jsonpath={.status.conditions[?(@.type==\"Programmed\")].status}'")) === "True" &&
      (addrs = await sh("kubectl -n kube-system get gateway traefik-gateway -o 'jsonpath={.status.addresses[*].value}'")).split(" ").length === count,
    300,
  );
  await until(
    "the demo's HTTPRoute to be accepted",
    async () => (await sh("kubectl get httproute web -o 'jsonpath={.status.parents[0].conditions[?(@.type==\"Accepted\")].status}'")) === "True",
    120,
  );
  log(`${engine}: ${name}: the Gateway is programmed (addresses ${addrs}) and the demo's HTTPRoute accepted`);
}

async function addons(engine) {
  const { browser, page } = await open(engine);
  const sh = clusterSh(page);
  try {
    await page.waitForSelector("#launcher:not([hidden])", { timeout: 30000 });
    await page.click('button.preset[data-preset="workers"]');
    await page.check("#addon-ingress");
    if (!(await page.isChecked("#addon-loadbalancer")) || !(await page.isDisabled("#addon-loadbalancer"))) {
      throw new Error("Ingress should check and lock LoadBalancer Services");
    }
    await page.uncheck("#addon-ingress");
    await page.check("#addon-gateway");
    if (!(await page.isChecked("#addon-loadbalancer")) || !(await page.isDisabled("#addon-loadbalancer"))) {
      throw new Error("the Gateway API should check and lock LoadBalancer Services");
    }
    for (const a of ["ingress", "metrics", "storage"]) await page.check(`#addon-${a}`);
    if (!/[?&]addons=loadbalancer,ingress,gateway,metrics,storage\b/.test(page.url())) throw new Error(`the URL should carry the add-ons: ${page.url()}`);
    await page.click("#launch");
    await until("all nodes ready", async () => /^ready · 3 nodes/.test((await page.textContent("#status")) ?? ""), 900);
    log(`${engine}: addons: 3 nodes ready`);

    // Ingress (Traefik) and the load balancer.
    let traefik = "";
    await until("Traefik's external IPs", async () => (traefik = await sh(`kubectl -n kube-system get svc traefik -o '${LB_IPS}'`)).split(" ").length === 3, 300);
    log(`${engine}: addons: traefik's EXTERNAL-IP: ${traefik}`);
    await until("the demo on worker-1's address, port 80", async () => DEMO.test(await sh("curl -s -m 5 http://10.99.0.2/")), 180);
    let ingress = "";
    await until("the Ingress's address", async () => (ingress = await sh(`kubectl get ingress web -o '${LB_IPS}'`)).includes("10.99.0."), 120);
    log(`${engine}: addons: the demo answers through Traefik (the Ingress's ADDRESS: ${ingress})`);

    // The Gateway API: the demo's HTTPRoute, and one of our own to a backend
    // only it reaches, by host name. One Traefik serves both APIs, and the
    // demo's Ingress (any host, any path) would take hello.example's requests
    // too, so it goes first; the demo then answers through its HTTPRoute.
    await checkGateway(engine, "addons", sh, 3);
    await sh("kubectl delete ingress web");
    await until("the demo through the Gateway on worker-2's address", async () => DEMO.test(await sh("curl -s -m 5 http://10.99.0.3/")), 120);
    await sh(`kubectl create deployment hello --image=docker.io/library/busybox:1.37 -- sh -c 'mkdir -p /www && echo hello-from-the-gateway > /www/index.html && exec httpd -f -p 8080 -h /www'
kubectl expose deployment hello --port 80 --target-port 8080
kubectl apply -f - <<'EOF'
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: hello }
spec:
  parentRefs: [{ name: traefik-gateway, namespace: kube-system }]
  hostnames: [hello.example]
  rules: [{ backendRefs: [{ name: hello, port: 80 }] }]
EOF`);
    await until(
      "hello.example through the Gateway on worker-2's address",
      async () => (await sh("curl -s -m 5 -H 'Host: hello.example' http://10.99.0.3/")) === "hello-from-the-gateway",
      180,
    );
    log(`${engine}: addons: without the Ingress, the demo's HTTPRoute and one of its own (Host: hello.example) answer on worker-2's address`);

    // The load balancer: a Service of our own, and the port rule.
    await sh("kubectl expose deployment web --name web-lb --type LoadBalancer --port 8080 --target-port 80");
    await until("web-lb's external IPs", async () => (await sh(`kubectl get svc web-lb -o '${LB_IPS}'`)).split(" ").length === 3, 180);
    await until("web-lb on worker-2's address", async () => DEMO.test(await sh("curl -s -m 5 http://10.99.0.3:8080/")), 120);
    log(`${engine}: addons: a LoadBalancer Service of its own answers on worker-2's address`);
    await sh("kubectl expose deployment web --name web-lb2 --type LoadBalancer --port 8080 --target-port 80");
    await until("lb-controller to see web-lb2", async () => /web-lb2: pending/.test(await sh("cat /var/log/lb-controller.log")), 60);
    if (await sh(`kubectl get svc web-lb2 -o '${LB_IPS}'`)) throw new Error("web-lb2 should wait: web-lb has port 8080");
    await sh("kubectl delete svc web-lb");
    await until("web-lb2 takes port 8080", async () => (await sh(`kubectl get svc web-lb2 -o '${LB_IPS}'`)).split(" ").length === 3, 60);
    log(`${engine}: addons: a second Service on the same port waits for the first, then takes it`);

    // Metrics: kubectl top, for every node and for Pods.
    let top = "";
    await until("kubectl top nodes for all 3 nodes", async () => (top = await sh("kubectl top nodes --no-headers 2>/dev/null")).split("\n").filter((l) => /\d+m\s/.test(l)).length === 3, 300);
    await until("kubectl top pods", async () => /^web-\S+\s+\d+m\s+\d+Mi/m.test(await sh("kubectl top pods --no-headers 2>/dev/null")), 180);
    log(`${engine}: addons: kubectl top nodes:\n${top}`);

    // Persistent volumes, on a worker: the provisioner runs on the control
    // plane, the helper Pod that makes the directory on the worker.
    await checkStorage(engine, "addons", sh, "worker-1");
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
  } catch (e) {
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT.replace(/\.png$/, "-fail.png") });
    await dumpCluster(engine, "addons", sh);
    throw e;
  } finally {
    await browser.close();
  }
}

/**
 * One node with only some add-ons, from the URL: the Gateway API without
 * Ingress, and persistent volumes without metrics. Checks that what is off
 * stays off.
 */
async function addonsSingle(engine) {
  const { browser, page } = await open(engine, { query: "?nodes=cp:4:2048&addons=gateway,storage&launch=1" });
  const sh = clusterSh(page);
  const name = "addons-single";
  try {
    await until("the node ready", async () => /^ready/.test((await page.textContent("#status")) ?? ""), 600);
    await checkGateway(engine, name, sh, 1);
    await until("the demo through the Gateway on the node's address", async () => DEMO.test(await sh("curl -s -m 5 http://10.99.0.1/")), 180);
    log(`${engine}: ${name}: the demo answers through the Gateway's HTTPRoute`);
    const off = await sh("kubectl get ingressclass -o name; kubectl get ingress -A -o name; kubectl -n kube-system get deploy -o name");
    if (/ingressclass|ingress\.networking|metrics-server/.test(off)) throw new Error(`Ingress and metrics are off; found:\n${off}`);
    if (!/deployment\.apps\/local-path-provisioner/.test(off)) throw new Error(`local-path-provisioner should run; found:\n${off}`);
    log(`${engine}: ${name}: no IngressClass, Ingress or metrics-server`);
    await checkStorage(engine, name, sh);
  } catch (e) {
    await dumpCluster(engine, name, sh);
    throw e;
  } finally {
    await browser.close();
  }
}

async function large(engine) {
  const { browser, page } = await open(engine);
  try {
    await page.waitForSelector("#launcher:not([hidden])", { timeout: 30000 });
    const sizes = await page.$$eval("#node-list select[aria-label$='memory'] option", (os) => os.map((o) => o.value));
    if (!sizes.includes("16384")) throw new Error(`the launcher should offer 16 GiB; offers ${sizes.join(", ")}`);
    log(`${engine}: large: the launcher offers up to ${sizes.at(-1)} MiB`);
  } finally {
    await browser.close();
  }
  const run = await open(engine, { query: "?nodes=cp:2:8192&launch=1" });
  const sh = clusterSh(run.page);
  try {
    await until("the node ready", async () => /^ready/.test((await run.page.textContent("#status")) ?? ""), 600);
    const got = await run.page.evaluate(() => ({ mib: window.k8s.nodes[0].memoryMiB, memory64: window.k8s.nodes[0].guest.memory64 }));
    if (!got.memory64 || got.mib !== 8192) throw new Error(`expected the wasm64 kernel with 8192 MiB, got ${JSON.stringify(got)}`);
    const kib = Number(/MemTotal:\s+(\d+)/.exec(await sh("grep MemTotal /proc/meminfo"))?.[1] ?? 0);
    if (kib <= 4 * 1024 * 1024) throw new Error(`the guest sees ${kib} kB`);
    await until("the demo running", async () => DEMO.test(await sh("curl -s -m 5 $(kubectl get svc web -o jsonpath='{.spec.clusterIP}')")), 180);
    log(`${engine}: large: 8 GiB node ready, MemTotal ${(kib / 1048576).toFixed(1)} GiB, demo answers`);
    // Use memory past the 32-bit kernel's 4 GiB: 5 GiB of random data in a tmpfs, read back.
    const fill = await sh(
      "mkdir -p /mnt/fill && mount -t tmpfs -o size=6g tmpfs /mnt/fill && " +
        "head -c 1073741824 /dev/urandom > /mnt/fill/0 && for i in 1 2 3 4; do cp /mnt/fill/0 /mnt/fill/$i; done && " +
        "cat /mnt/fill/* | wc -c && cmp /mnt/fill/0 /mnt/fill/4 && echo same; grep MemAvailable /proc/meminfo; " +
        "kubectl get node -o jsonpath='{.items[0].status.conditions[?(@.type==\"Ready\")].status}'; echo; umount /mnt/fill",
    );
    if (!/^5368709120$/m.test(fill) || !/^same$/m.test(fill) || !/^True$/m.test(fill)) throw new Error(`filling 5 GiB:\n${fill}`);
    log(`${engine}: large: wrote and read back 5 GiB in the guest, node still Ready`);
  } finally {
    await run.browser.close();
  }
}

/** A shell command on node `i` (as root, with the admin kubeconfig once it has one). */
const nodeSh = (page, i) => (cmd) =>
  page.evaluate(
    async ([n, c]) => {
      const r = await window.k8s.nodes[n].guest.exec("sh", ["-c", c], { user: "root", env: { KUBECONFIG: "/etc/rancher/k3s/k3s.yaml" } });
      return `${r.stdout}${r.stderr}`.trim();
    },
    [i, cmd],
  );

async function images(engine) {
  // Needs dist/test-images.tar: browser-k8s images pack redis:7.4-alpine -o dist/test-images.tar
  const query = "?nodes=cp:2:2048,w:2:1024&images=test-images.tar&launch=1";
  const { browser, page } = await open(engine, { query });
  try {
    for (const round of ["first visit", "reload"]) {
      if (round === "reload") await page.reload();
      await until("the cluster ready", async () => /^ready/.test((await page.textContent("#status")) ?? ""), 600);
      for (const i of [0, 1]) {
        const sh = nodeSh(page, i);
        const mnt = await sh("findmnt -no SOURCE /var/lib/rancher/k3s/agent/containerd; findmnt -no SOURCE /var/lib/rancher/k3s/data; df -m /var/lib/rancher/k3s | awk 'NR == 2 { print $3 }'");
        const [store, bin, tmpfsMiB] = mnt.split("\n");
        if (!/^\/dev\/wd/.test(store) || !/^\/dev\/wd/.test(bin)) throw new Error(`node ${i}: containerd's store isn't on the data disk:\n${mnt}`);
        if (Number(tmpfsMiB) > 64) throw new Error(`node ${i}: ${tmpfsMiB} MiB still in the tmpfs`);
        const unpacked = /unpacking the images/.test(await sh("cat /var/log/k8s-boot.log"));
        // Playwright's default WebKit context refuses OPFS (as a private window does): unkernel gives the disk in memory.
        const disk = await page.evaluate((n) => {
          const d = window.k8s.nodes[n].guest.disks.find((x) => x.store || x.kind === "data");
          return d && { persistent: d.persistent, store: d.store, notice: d.notice, kind: d.kind };
        }, i);
        if (i === 0 && round === "first visit") log(`${engine}: images: node 0's data disk: ${JSON.stringify(disk)}`);
        if (round === "reload" && unpacked && disk?.persistent) throw new Error(`node ${i}: unpacked the images again after a reload`);
        if (round === "first visit" && !unpacked) throw new Error(`node ${i}: never unpacked the image file`);
        log(`${engine}: images: ${round}: node ${i} keeps containerd on ${store}, ${tmpfsMiB} MiB in RAM (tmpfs)`);
      }
      const sh = nodeSh(page, 0);
      await sh("kubectl delete pod mine --ignore-not-found --wait=false >/dev/null; sleep 1; kubectl run mine --image=redis:7.4-alpine --restart=Never --overrides='{\"spec\":{\"nodeName\":\"worker-1\"}}'");
      try {
        await until("redis from the image file on worker-1", async () => (await sh("kubectl get pod mine -o jsonpath='{.status.phase}'")) === "Running", 180);
      } catch (e) {
        log(`${engine}: images: ${round}: redis never ran; the cluster:`);
        log(await sh("kubectl get nodes -o wide; kubectl get pods -A -o wide; kubectl get pod mine -o jsonpath='{.metadata.uid} {.metadata.deletionTimestamp} {.status.phase} {.status.reason} {.status.message}'; echo; kubectl get events -A --sort-by=.lastTimestamp | tail -n 25"));
        log(await nodeSh(page, 1)("cat /var/log/k8s-boot.log; grep -iE 'mine|evict|orphan|kill|delet' /var/log/k3s.log | tail -n 30; crictl ps -a; crictl pods"));
        throw e;
      }
      log(`${engine}: images: ${round}: redis:7.4-alpine runs on worker-1 from the image file`);
      // Every other Pod runs too, and none has restarted (a half-written store crashes containers).
      await until("every Pod Running without restarts", async () => {
        const rows = (await sh("kubectl get pods -A --no-headers -o custom-columns=P:.status.phase,R:.status.containerStatuses[*].restartCount")).split("\n");
        return rows.length > 0 && rows.every((r) => /^Running\s+0(,0)*$/.test(r.trim()));
      }, 60).catch(async (e) => {
        log(await sh("kubectl get pods -A -o wide"));
        throw e;
      });
      log(`${engine}: images: ${round}: every Pod runs, no restarts`);
    }
  } finally {
    await browser.close();
  }
}

async function refuses(engine) {
  const { browser, page } = await open(engine, { removeJspi: true });
  try {
    await page.waitForSelector("#unsupported:not([hidden])", { timeout: 30000 });
    const title = await page.textContent("#unsupported .title");
    if (engine === "webkit" && !/Safari/.test(title)) throw new Error(`expected the Safari message, got "${title}"`);
    if (!(await page.isHidden("#launcher"))) throw new Error("the launcher should be hidden");
    if (!(await page.isHidden("#workspace"))) throw new Error("the terminal and preview should be hidden");
    log(`${engine}: without JSPI shows "${title}"`);
  } finally {
    await browser.close();
  }
}

let failed = 0;
/** A browser whose storage can't hold the nodes' stores: they stay in RAM, the terminal says why, and the images still run. */
async function imagesQuota(engine) {
  const query = "?nodes=cp:2:2048,w:2:1024&images=test-images.tar&launch=1";
  const { browser, page } = await open(engine, { query, quotaBytes: 2 ** 30 });
  try {
    await until("the cluster ready", async () => /^ready/.test((await page.textContent("#status")) ?? ""), 600);
    for (const i of [0, 1]) {
      const store = await nodeSh(page, i)("findmnt -no FSTYPE --target /var/lib/rancher/k3s/agent/containerd");
      if (store !== "tmpfs") throw new Error(`node ${i}: containerd's store should be in RAM, is on ${store}`);
    }
    await until("the terminal says why", async () => /of storage and 2 nodes need/.test(await termText(page)), 30);
    const sh = nodeSh(page, 0);
    await sh("kubectl run mine --image=redis:7.4-alpine --restart=Never --overrides='{\"spec\":{\"nodeName\":\"worker-1\"}}'");
    await until("redis from the image file on worker-1", async () => (await sh("kubectl get pod mine -o jsonpath='{.status.phase}'")) === "Running", 180);
    log(`${engine}: images-quota: 1 GiB of storage: the stores stay in RAM, the terminal says so, redis runs`);
  } finally {
    await browser.close();
  }
}

/**
 * The way out: the nodes' HTTP(S) goes through the page's fetch(). A site
 * that allows it (CORS) answers, one that doesn't gets a 502 that says why,
 * and images come from a static registry (dist/test-registry: browser-k8s
 * images registry nginx:1.27-alpine -o dist/test-registry).
 */
async function egress(engine) {
  const { browser, page } = await open(engine, { query: "?nodes=cp:2:2048,w:2:1024&registry=test-registry/&launch=1" });
  try {
    await until("the cluster ready", async () => /^ready/.test((await page.textContent("#status")) ?? ""), 600);
    const cp = nodeSh(page, 0);
    const worker = nodeSh(page, 1);
    const readme = await worker("curl -sS -m 60 https://raw.githubusercontent.com/kubernetes/website/main/README.md | head -n 1");
    if (!/Kubernetes documentation/.test(readme)) throw new Error(`HTTPS to GitHub from worker-1:\n${readme}`);
    log(`${engine}: egress: worker-1 fetched a file from GitHub over HTTPS`);
    // With npm's and pip's own headers, which those sites don't allow a page to send: the page tries again without them.
    const npm = await cp("curl -sS -m 60 -H 'npm-command: install' -H 'npm-session: 1234' https://registry.npmjs.org/left-pad | head -c 200");
    if (!/"name":\s*"left-pad"/.test(npm)) throw new Error(`npm's registry:\n${npm}`);
    const pypi = await cp("curl -sS -m 60 -o /dev/null -w '%{http_code} %{size_download}' -H 'Cache-Control: max-age=0' https://files.pythonhosted.org/packages/b7/ce/149a00dd41f10bc29e5921b496af8b574d8413afcd5e30dfa0ed46c2cc5e/six-1.17.0-py2.py3-none-any.whl");
    if (!/^200 [1-9]/.test(pypi)) throw new Error(`a wheel from PyPI:\n${pypi}`);
    log(`${engine}: egress: npm's registry and PyPI answer, with their clients' headers`);
    const refused = await cp("curl -sS -m 60 -w '\\n%{http_code}' https://registry-1.docker.io/v2/");
    if (!/CORS[\s\S]*\n502$/.test(refused)) throw new Error(`Docker Hub should get a 502 that says why:\n${refused}`);
    log(`${engine}: egress: Docker Hub (no CORS): a 502 that says why`);
    const applied = await cp("kubectl apply -f https://raw.githubusercontent.com/kubernetes/website/main/content/en/examples/admin/namespace-dev.yaml 2>&1");
    if (!/created|unchanged/.test(applied)) throw new Error(`kubectl apply -f https://...:\n${applied}`);
    log(`${engine}: egress: kubectl apply -f https://raw.githubusercontent.com/...: ${applied}`);
    await cp("kubectl run reg --image=nginx:1.27-alpine --restart=Never --overrides='{\"spec\":{\"nodeName\":\"worker-1\"}}'");
    await until("nginx:1.27-alpine from the static registry on worker-1", async () => (await cp("kubectl get pod reg -o jsonpath='{.status.phase}'")) === "Running", 300).catch(async (e) => {
      log(await cp("kubectl describe pod reg | tail -n 15"));
      throw e;
    });
    log(`${engine}: egress: worker-1 pulled nginx:1.27-alpine from the static registry`);
    await cp("kubectl run fetcher --image=busybox:1.37 --restart=Never -- wget -qO- http://raw.githubusercontent.com/kubernetes/website/main/README.md");
    await until("a Pod fetched over HTTP", async () => (await cp("kubectl get pod fetcher -o jsonpath='{.status.phase}'")) === "Succeeded", 120).catch(async (e) => {
      log(await cp("kubectl logs fetcher; kubectl get pod fetcher -o wide"));
      throw e;
    });
    log(`${engine}: egress: a Pod fetched from GitHub`);
    // HTTPS from a Pod: containerd mounts the node's CA bundle (with egress's CA) over the image's.
    await cp("kubectl run tls --image=nginx:alpine --restart=Never --command -- curl -sS https://raw.githubusercontent.com/kubernetes/website/main/README.md");
    await until("a Pod fetched over HTTPS", async () => (await cp("kubectl get pod tls -o jsonpath='{.status.phase}'")) === "Succeeded", 120).catch(async (e) => {
      log(await cp("kubectl logs tls; kubectl get pod tls -o wide"));
      throw e;
    });
    log(`${engine}: egress: a Pod fetched from GitHub over HTTPS`);
  } finally {
    await browser.close();
  }
}

/**
 * Through a relay (browser-k8s relay, at /relay on the page's server: RELAY=1
 * npm start): the nodes reach sites that don't allow pages, and pull images
 * live from their registries.
 */
async function relay(engine) {
  const { browser, page } = await open(engine, { query: "?nodes=cp:2:2048&relay=/relay&launch=1" });
  try {
    await until("the cluster ready", async () => /^ready/.test((await page.textContent("#status")) ?? ""), 600);
    const cp = nodeSh(page, 0);
    const site = await cp("curl -sS -m 60 https://example.com/ | grep -o '<title>[^<]*'");
    if (!/Example Domain/.test(site)) throw new Error(`example.com (no CORS) through the relay:\n${site}`);
    log(`${engine}: relay: example.com (no CORS) answers`);
    const hub = await cp("curl -sS -m 60 -o /dev/null -w '%{http_code}' https://registry-1.docker.io/v2/");
    if (hub !== "401") throw new Error(`Docker Hub should ask for a token (401), not ${hub}`);
    log(`${engine}: relay: Docker Hub answers itself (401, a token please)`);
    await cp("kubectl run live --image=alpine:3.21 --restart=Never --command -- sleep 3600");
    await until("alpine:3.21 pulled live from Docker Hub", async () => (await cp("kubectl get pod live -o jsonpath='{.status.phase}'")) === "Running", 300).catch(async (e) => {
      log(await cp("kubectl describe pod live | tail -n 15"));
      throw e;
    });
    log(`${engine}: relay: alpine:3.21 pulled live from Docker Hub`);
    const fromPod = await cp("kubectl exec live -- wget -qO- https://example.com/ | grep -o '<title>[^<]*'");
    if (!/Example Domain/.test(fromPod)) throw new Error(`example.com from a Pod:\n${fromPod}`);
    log(`${engine}: relay: a Pod reached example.com over HTTPS`);
  } finally {
    await browser.close();
  }
}

for (const engine of engines) {
  const tests = { refuses, boots, multinode, ha, addons, "addons-single": addonsSingle, large, images, "images-quota": imagesQuota, egress, relay };
  for (const [name, test] of Object.entries(tests).filter(([n]) => only.includes(n))) {
    try {
      await test(engine);
    } catch (e) {
      failed++;
      log(`${engine}: ${name} FAILED: ${e.message}`);
    }
  }
}
log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
