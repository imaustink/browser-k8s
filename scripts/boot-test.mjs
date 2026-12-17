// End-to-end boot test in Node: does what the page does (src/k8s.ts) with the
// same kernel, distro and k8s disk, with no network at all, then checks the
// cluster: node Ready, the nginx demo answering on its NodePort, and a pod
// started from a baked-in image with the default pull policy.
//
//   npm run test:boot              (2 CPUs, 2048 MiB)
//   MEM=1024 CPUS=4 npm run test:boot
//   IMAGES=images.tar IMAGE=redis:7.4-alpine npm run test:boot
//       also attaches an image file (browser-k8s images pack) and runs IMAGE
//       from it, with the default pull policy
//   DATA=1 npm run test:boot
//       also gives the node a data disk (a temporary ext4 file, labelled
//       k8sdata, as the page's OPFS disk) and checks containerd's store is on it;
//       DATA=path/to/disk.ext4 keeps it there, and a second run boots from it
//       as a reload would
//
//   EGRESS=1 npm run test:boot
//       also answers the node's way out (src/net/egress.ts) with a fetch that
//       refuses what a browser would (no CORS), and checks the node and a Pod
//       reach a site that allows it, and get a 502 that says why from one
//       that doesn't
//   EGRESS=1 REGISTRY=dir REG_IMAGE=nginx:1.27-alpine npm run test:boot
//       also serves a static registry (browser-k8s images registry) and runs
//       REG_IMAGE, which the node pulls from it
//
// Needs public/images/{debian.erofs,k8s.ext4} (npm run setup, npm run build:disk).
import { createKernel, loadKernelModule, bundledKernelUrl, openDisk, openDistroDisk } from "unkernel";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

import { EGRESS_PORT, serveEgress } from "../src/net/egress.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const MEM = Number(process.env.MEM ?? 2048);
const CPUS = Number(process.env.CPUS ?? 2);
const T0 = Date.now();
const t = () => `${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s`;
const log = (...a) => console.log(`[${t()}]`, ...a);

const IMAGES = process.env.IMAGES;
const IMAGE = process.env.IMAGE;
let dataDir;
let dataDisk;
if (process.env.DATA && process.env.DATA !== "1" && existsSync(process.env.DATA)) {
  dataDisk = process.env.DATA; // an earlier run's disk, kept: as a reload finds it
} else if (process.env.DATA) {
  if (process.env.DATA === "1") dataDir = mkdtempSync(join(tmpdir(), "browser-k8s-data-"));
  dataDisk = dataDir ? join(dataDir, "k8sdata.ext4") : process.env.DATA;
  const mke2fs = ["mke2fs", "/opt/homebrew/opt/e2fsprogs/sbin/mke2fs", "/sbin/mke2fs"].find((p) => {
    try {
      execFileSync(p, ["-V"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
  execFileSync(mke2fs, ["-q", "-F", "-t", "ext4", "-L", "k8sdata", "-m", "0", "-E", "root_owner=0:0", dataDisk, "4G"]);
}

const vm = await createKernel({
  kernel: await loadKernelModule(bundledKernelUrl, { smp: true }),
  distro: await openDistroDisk(`${root}public/images/debian.erofs`),
  disks: [
    await openDisk(`${root}public/images/k8s.ext4`, { readOnly: true }),
    ...(IMAGES ? [await openDisk(IMAGES, { readOnly: true })] : []),
    ...(dataDisk ? [await openDisk(dataDisk)] : []),
  ],
  cpus: CPUS,
  memoryMiB: MEM,
  log: (m) => console.error(`[${t()}] ${m}`),
});
log(`booted: ${vm.stats().cpus} CPUs, ${vm.memoryMiB} MiB`);

const EGRESS = process.env.EGRESS === "1";
const REGISTRY = process.env.REGISTRY;
const REG_IMAGE = process.env.REG_IMAGE;
let registryUrl;
if (REGISTRY) {
  // A static file server, as a page's host would be.
  const srv = createServer((req, res) => {
    const file = join(REGISTRY, decodeURIComponent(new URL(req.url, "http://x").pathname));
    try {
      if (!statSync(file).isFile()) throw new Error();
    } catch {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader("Content-Length", statSync(file).size);
    if (req.method === "HEAD") return res.end();
    createReadStream(file).pipe(res);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  srv.unref();
  registryUrl = `http://127.0.0.1:${srv.address().port}`;
}
if (EGRESS) {
  // What a page's fetch() gets: nothing from a site that doesn't allow it.
  const browserFetch = async (url, init) => {
    const res = await fetch(url, init);
    if (!String(url).startsWith("http://127.0.0.1:") && !res.headers.get("access-control-allow-origin")) {
      throw new TypeError("Failed to fetch (no Access-Control-Allow-Origin)");
    }
    return res;
  };
  vm.vsock.listen(EGRESS_PORT, (conn) => void serveEgress(conn, { registry: registryUrl, fetch: browserFetch, log: (m) => log(m) }));
}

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
  if (dataDisk) {
    log(await must("findmnt -no SOURCE,TARGET /var/lib/rancher/k3s/agent/containerd"));
    await must("findmnt -no SOURCE /var/lib/rancher/k3s/agent/containerd | grep -q '^/dev/wd'");
    log(await must("df -h /mnt/k8s-data /var/lib/rancher/k3s | sed 1d; du -xsh /var/lib/rancher/k3s/* /var/lib/rancher/k3s/*/* 2>/dev/null | sort -h | tail -n 6"));
  }
  if (EGRESS) {
    log(await must("cat /etc/resolv.conf; tail -n 3 /var/log/egress.log"));
    log(await must("curl -sS -m 30 https://raw.githubusercontent.com/kubernetes/website/main/README.md | head -n 3"));
    const refused = await sh("curl -sS -m 30 -w '\\n%{http_code}' https://registry-1.docker.io/v2/");
    if (!/CORS[\s\S]*\n502$/.test(refused.out)) throw new Error(`a site without CORS should get a 502 that says so:\n${refused.out}`);
    log("a site without CORS: 502, and why");
    await must("kubectl run fetcher --image=busybox:1.37 --restart=Never -- wget -qO- http://raw.githubusercontent.com/kubernetes/website/main/README.md");
    await until("a Pod fetched over HTTP", "[ \"$(kubectl get pod fetcher -o jsonpath='{.status.phase}')\" = Succeeded ]", 120).catch(async (e) => {
      log((await sh("kubectl get pod fetcher -o wide; kubectl logs fetcher; kubectl -n kube-system logs deploy/coredns --tail 20; kubectl run dbg --image=busybox:1.37 --restart=Never -- sh -c 'cat /etc/resolv.conf; nslookup raw.githubusercontent.com; wget -T 5 -qO- http://198.18.0.1/ 2>&1 | head -3'; sleep 15; kubectl logs dbg; tail -n 20 /var/log/egress.log")).out);
      throw e;
    });
    log(await must("kubectl logs fetcher | head -n 2"));
    // HTTPS from a Pod: containerd mounts the node's CA bundle (with egress's CA) over the image's.
    await must("kubectl run tls --image=nginx:alpine --restart=Never --command -- sh -c 'curl -sS https://raw.githubusercontent.com/kubernetes/website/main/README.md | head -n 2; echo NODE_EXTRA_CA_CERTS=$NODE_EXTRA_CA_CERTS'");
    await until("a Pod fetched over HTTPS", "[ \"$(kubectl get pod tls -o jsonpath='{.status.phase}')\" = Succeeded ]", 120).catch(async (e) => {
      log((await sh("kubectl get pod tls; kubectl logs tls; cat /etc/browser-k8s/egress/spec.json | head -c 600; ls /var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.d")).out);
      throw e;
    });
    log(await must("kubectl logs tls"));
  }
  if (REG_IMAGE) {
    await must(`kubectl run reg --image=${REG_IMAGE} --restart=Never`);
    await until(`${REG_IMAGE} Running (pulled from the static registry)`, "[ \"$(kubectl get pod reg -o jsonpath='{.status.phase}')\" = Running ]", 300);
    log(await must("kubectl get pod reg -o wide; crictl images | grep -v '^IMAGE'"));
  }
  if (IMAGE) {
    log(await must("crictl images | grep -v '^IMAGE'"));
    await must(`kubectl run mine --image=${IMAGE} --restart=Never`);
    await until(`${IMAGE} pod Running (from the image file)`, "[ \"$(kubectl get pod mine -o jsonpath='{.status.phase}')\" = Running ]", 180);
    log(await must("kubectl get pod mine -o wide; kubectl logs mine | tail -n 3"));
  }
  log("BOOT TEST OK");
} catch (e) {
  failed = true;
  log("BOOT TEST FAILED:", e.message);
  log((await sh("tail -n 20 /var/log/k8s-boot.log; tail -n 30 /var/log/k3s.log")).out);
}
await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
setTimeout(() => {
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}, 3000);
