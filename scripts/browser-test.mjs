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
//   - ha: the same with the "3 control planes + 1 worker" preset (etcd).
//
// Browsers: `npx playwright-core install chromium firefox webkit`, or set
// CHROME to a Chrome binary to use it instead of Playwright's Chromium.
import { chromium, firefox, webkit } from "playwright-core";

const url = process.argv[2] ?? "http://localhost:8080/";
const engines = (process.argv[3] ?? "chromium,firefox,webkit").split(",");
const only = (process.argv[4] ?? "refuses,boots,multinode").split(",");
const launchers = { chromium, firefox, webkit };
const T0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(0).padStart(4)}s]`, ...a);

async function open(engine, { removeJspi = false } = {}) {
  const browser = await launchers[engine].launch(engine === "chromium" && process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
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
  await page.goto(url);
  return { browser, page };
}

/** The text of the terminal that is showing (one per node). */
const termText = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("#terminal .term-pane:not([hidden]) .xterm-rows > div")].map((d) => d.textContent).join("\n"),
  );

async function until(what, pred, seconds) {
  const start = Date.now();
  while ((Date.now() - start) / 1000 < seconds) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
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
for (const engine of engines) {
  for (const test of [refuses, boots, multinode, ha].filter((t) => only.includes(t.name))) {
    try {
      await test(engine);
    } catch (e) {
      failed++;
      log(`${engine}: ${test.name} FAILED: ${e.message}`);
    }
  }
}
log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
