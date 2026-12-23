// End-to-end test of the exercise component (embed.js + exercise.html), the
// way a training site uses it: the lab is served without isolation headers
// (like GitHub Pages) and embedded by a page on another site.
//
//   npm run build && npm run test:exercise -- [engines]
//
// chromium: the lab runs inline (Document-Isolation-Policy via the service
//   worker); Validate fails, the test solves the exercise in the terminal,
//   and Validate passes. CHROME=/path/to/chrome to use a real Chrome.
//   ORDER=lab-first (default) or worker-first forces which side of a first
//   visit finishes first: the lab's start, or the service worker's install.
// firefox: the lab offers its own window; the test opens it and waits for ready.
// isolated: the host sends COOP/COEP and the lab real headers, so the lab runs
//   inline in Firefox and WebKit too (isolated-firefox, isolated-webkit: one
//   of them).
//
// It starts its own servers on ports 8150-8153.
//
// IMAGES=path/to/images.tar (browser-k8s images pack redis:7.4-alpine): the
// exercise also lists that file, served by the training site (another origin
// than the lab, with CORS and Range requests), and its setup runs a redis Pod
// from it, which must be Ready before the lab is.
//
// REGISTRY=path/to/dir (browser-k8s images registry ghcr.io/stefanprodan/podinfo:6.7.1):
// the exercise names that static registry, served by the training site, and
// its setup runs a podinfo Pod the node pulls from it (REG_IMAGE, to run
// another image the registry has).
//
// RELAY=1: the lab's server also runs a relay (browser-k8s relay, at /relay,
// for the lab's origin), the element names it (relay="..."), and the setup
// runs a Pod whose image (alpine:3.21) is pulled live from Docker Hub through it.

import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { spawn } from "node:child_process";
import { chromium, firefox, webkit } from "playwright-core";

const engines = (process.argv[2] ?? "chromium,firefox,isolated").split(",");
const T0 = Date.now();
const log = (...a) => console.log(`[${String(Math.round((Date.now() - T0) / 1000)).padStart(4)}s]`, ...a);

const IMAGES = process.env.IMAGES ? readFileSync(process.env.IMAGES) : null;
const REGISTRY = process.env.REGISTRY;
const REG_IMAGE = process.env.REG_IMAGE ?? "ghcr.io/stefanprodan/podinfo:6.7.1";
const RELAY = /^(1|on|true)$/i.test(process.env.RELAY ?? "");
const EXERCISE = `
title: Scale and expose a Deployment
${IMAGES ? "images: [images.tar]\n" : ""}${REGISTRY ? "registry: registry/\n" : ""}setup:
  manifests:
    - url: web.yaml
${IMAGES ? "    - url: redis.yaml\n" : ""}${REGISTRY ? "    - url: pulled.yaml\n" : ""}${RELAY ? "    - url: live.yaml\n" : ""}  ready:
    - rollout: deployment/web
${IMAGES ? "    - pods: app=redis\n" : ""}${REGISTRY ? "    - pods: app=pulled\n      timeout: 300\n" : ""}${RELAY ? "    - pods: app=live\n      timeout: 300\n" : ""}checks:
  - name: The web Deployment runs 3 replicas
    field: deployment/web
    jsonpath: "{.status.readyReplicas}"
    equals: 3
    hint: kubectl scale deployment web --replicas 3
  - name: A NodePort Service called web exists
    field: service/web
    jsonpath: "{.spec.type}"
    equals: NodePort
  - name: The Service answers on its NodePort
    run: curl -s localhost:$(kubectl get svc web -o jsonpath='{.spec.ports[0].nodePort}')
    expect:
      contains: Welcome to nginx
`;
const WEB = `apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec:
  replicas: 1
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      containers: [{ name: nginx, image: "nginx:alpine" }]
`;

const REDIS = `apiVersion: v1
kind: Pod
metadata: { name: redis, labels: { app: redis } }
spec:
  containers: [{ name: redis, image: "redis:7.4-alpine" }]
`;

const PULLED = `apiVersion: v1
kind: Pod
metadata: { name: pulled, labels: { app: pulled } }
spec:
  containers: [{ name: pulled, image: "${REG_IMAGE}" }]
`;

const LIVE = `apiVersion: v1
kind: Pod
metadata: { name: live, labels: { app: live } }
spec:
  containers: [{ name: live, image: "alpine:3.21", command: ["sleep", "3600"] }]
`;

/** The static registry's files, as a static host serves them to another origin. */
function serveRegistry(req, res) {
  const file = normalize(join(REGISTRY, decodeURIComponent(req.url.split("?")[0].slice("/registry/".length))));
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  if (!file.startsWith(normalize(REGISTRY)) || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
  const body = readFileSync(file);
  res.setHeader("Content-Length", body.length).end(req.method === "HEAD" ? undefined : body);
}

/** The image file, as a static host serves it to another origin: CORS, and Range requests. */
function serveImages(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Accept-Ranges", "bytes");
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  if (!m) return res.setHeader("Content-Length", IMAGES.length).end(req.method === "HEAD" ? undefined : IMAGES);
  const start = Number(m[1]);
  const end = Math.min(m[2] ? Number(m[2]) : IMAGES.length - 1, IMAGES.length - 1);
  res.statusCode = 206;
  res.setHeader("Content-Range", `bytes ${start}-${end}/${IMAGES.length}`);
  res.setHeader("Content-Length", end - start + 1);
  res.end(req.method === "HEAD" ? undefined : IMAGES.subarray(start, end + 1));
}

/** A training site: one page with the exercise inline, and web.yaml next to it. */
function host(port, labOrigin, isolated) {
  const page = `<!doctype html><meta charset="utf-8"><title>Lesson</title>
<script src="${labOrigin}/embed.js"></script>
<h1>Lesson</h1>
<k8s-exercise height="520"${RELAY ? ` relay="${labOrigin}/relay"` : ""}><script type="text/yaml">${EXERCISE}</script></k8s-exercise>
<script>window.events = []; for (const t of ["k8s-exercise-status", "k8s-exercise-validated"]) document.querySelector("k8s-exercise").addEventListener(t, (e) => events.push([t, e.detail]));</script>`;
  const server = createServer((req, res) => {
    if (isolated) {
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    }
    if (req.url === "/web.yaml") res.end(WEB);
    else if (req.url === "/redis.yaml") res.end(REDIS);
    else if (req.url === "/pulled.yaml") res.end(PULLED);
    else if (req.url === "/live.yaml") res.end(LIVE);
    else if (req.url === "/images.tar" && IMAGES) serveImages(req, res);
    else if (req.url.startsWith("/registry/") && REGISTRY) serveRegistry(req, res);
    else res.setHeader("Content-Type", "text/html").end(page);
  });
  return new Promise((r) => server.listen(port, "127.0.0.1", () => r(server)));
}

function lab(port, headers) {
  const child = spawn(process.execPath, ["server/server.mjs"], { env: { ...process.env, PORT: String(port), HEADERS: headers, RELAY: RELAY ? "1" : "" }, stdio: "ignore" });
  return new Promise((r) => setTimeout(() => r(child), 500));
}

const state = (page) => page.locator("k8s-exercise").evaluate((el) => el.state);

async function waitFor(page, states, seconds) {
  for (let i = 0; i < seconds; i++) {
    const s = await state(page);
    if (states.includes(s)) return s;
    await page.waitForTimeout(1000);
  }
  throw new Error(`still ${await state(page)} after ${seconds} s`);
}

const validate = (page) => page.locator("k8s-exercise").evaluate((el) => el.validate());

async function inline(name, launcher, hostUrl, { solve }) {
  const browser = await launcher.launch(name === "chromium" && process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    // The lab's own console (not the guests' kernel logs), for a failure.
    const consoleLines = [];
    page.on("console", (m) => {
      if (m.type() !== "debug") consoleLines.push(`  ${m.type()}: ${m.text().slice(0, 300)}`);
    });
    // On a first visit the service worker installs while the lab starts, and
    // over a real network either can finish first. ORDER picks one, by
    // holding a download until the other side has got there (no timers):
    //   lab-first (default): the worker's script is held until the lab says
    //     it's waiting for the worker, so the lab decides first.
    //   worker-first: the lab's module is held until the worker has
    //     activated, so the worker claims the page before the lab runs.
    // Either way the lab must reach ready, without saying unsupported.
    const order = process.env.ORDER ?? "lab-first";
    let gated = false; // the order really was forced: checked once the lab is ready
    if (order === "lab-first") {
      const labWaiting = new Promise((resolve) => page.on("console", (m) => m.text().startsWith("lab: waiting for the service worker") && resolve()));
      let fetches = 0;
      await page.context().route("**/coi-serviceworker.js", async (route) => {
        // The first fetch is the page's <script>; the next ones install the worker.
        if (fetches++) {
          await labWaiting;
          gated = true;
        }
        await route.continue();
      });
    } else {
      let held = false;
      await page.context().route("**/assets/exercise-*.js", async (route) => {
        if (!held) {
          held = true;
          await route.request().frame().evaluate(async () => {
            const registration = await navigator.serviceWorker.ready;
            const worker = registration.active;
            if (worker.state !== "activated") await new Promise((r) => worker.addEventListener("statechange", () => worker.state === "activated" && r()));
          });
          gated = true;
        }
        await route.continue();
      });
    }
    await page.goto(hostUrl);
    const s = await waitFor(page, ["ready", "failed", "unsupported"], 300);
    if (s !== "ready")
      throw new Error(`the lab is ${s}: ${JSON.stringify((await page.evaluate(() => events)).at(-1))}\n${consoleLines.join("\n")}`);
    // A first visit installs the service worker and reloads the lab: the page
    // must not hear "unsupported" on the way.
    const states = (await page.evaluate(() => events)).filter(([t]) => t === "k8s-exercise-status").map(([, d]) => d.state);
    if (states.includes("unsupported")) throw new Error(`the lab said unsupported before it was ready: ${states.join(", ")}`);
    if (name === "chromium" && !gated) throw new Error(`${order}: the test never forced that order (its gate didn't run)`);
    log(`${name}: the lab is ready inline (${name === "chromium" ? order : "isolated"})`);
    const before = await validate(page);
    if (before.passed || before.failed !== 3) throw new Error(`before solving, expected 3 failed checks: ${JSON.stringify(before)}`);
    log(`${name}: Validate fails before solving (${before.failed} of ${before.total} failed)`);
    if (!solve) return;
    const frame = page.frames().find((f) => f !== page.mainFrame());
    await frame.click("#results-close");
    await frame.click("#terminal");
    await page.keyboard.type("kubectl scale deployment web --replicas 3 && kubectl expose deployment web --port 80 --type NodePort && kubectl rollout status deployment web\n", { delay: 5 });
    let after;
    for (let i = 0; i < 12; i++) {
      await page.waitForTimeout(5000);
      after = await validate(page);
      if (after.passed) break;
    }
    if (!after.passed) throw new Error(`after solving, Validate still fails: ${JSON.stringify(after.results)}`);
    log(`${name}: Validate passes after solving it in the terminal`);
  } finally {
    await browser.close();
  }
}

async function fallback(hostUrl) {
  const browser = await firefox.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(hostUrl);
    const s = await waitFor(page, ["ready", "failed", "unsupported"], 60);
    if (s !== "unsupported") throw new Error(`expected the lab to be unsupported inline, got ${s}`);
    log("firefox: inline, the lab offers its own window");
    const frame = page.frames().find((f) => f.url().includes("exercise.html"));
    const [popup] = await Promise.all([ctx.waitForEvent("page"), frame.click("#open-window")]);
    for (let i = 0; i < 300; i++) {
      const ps = await popup.evaluate(() => document.getElementById("readiness")?.dataset.state).catch(() => null);
      if (ps === "ready") return log("firefox: the lab's own window is ready");
      if (ps === "failed") throw new Error("the lab's window failed");
      await popup.waitForTimeout(1000);
    }
    throw new Error("the lab's window never got ready");
  } finally {
    await browser.close();
  }
}

const servers = [await host(8150, "http://localhost:8151", false), await host(8152, "http://localhost:8153", true)];
const labs = [await lab(8151, "none"), await lab(8153, "")];
let failed = 0;
const run = async (label, fn) => {
  try {
    await fn();
  } catch (e) {
    failed++;
    log(`${label} FAILED: ${e.message}`);
  }
};
try {
  if (engines.includes("chromium")) await run("chromium", () => inline("chromium", chromium, "http://127.0.0.1:8150/", { solve: true }));
  if (engines.includes("firefox")) await run("firefox", () => fallback("http://127.0.0.1:8150/"));
  if (engines.includes("isolated") || engines.includes("isolated-firefox"))
    await run("isolated firefox", () => inline("isolated firefox", firefox, "http://127.0.0.1:8152/", { solve: false }));
  if (engines.includes("isolated") || engines.includes("isolated-webkit"))
    await run("isolated webkit", () => inline("isolated webkit", webkit, "http://127.0.0.1:8152/", { solve: false }));
} finally {
  for (const s of servers) s.close();
  for (const l of labs) l.kill();
}
log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
