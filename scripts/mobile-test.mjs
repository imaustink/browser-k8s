// End-to-end test of the UI at phone sizes: nothing may overflow sideways or
// sit off screen, and the demo page's diagram must use its narrow layout.
//
//   npm run build && npm start          (in another terminal; or any URL)
//   npm run test:mobile -- [url]
//
// Pixel 7 (Chromium): the launcher, a two-node cluster (top bar, node tabs,
//   terminal, preview bar, and the demo page's diagram in the preview), and
//   the exercise example's lab.
// iPhone 15 (WebKit): the launcher.
// SCREENSHOTS=dir saves a screenshot of each screen.
// CHROME=/path/to/chrome uses a real Chrome for the Pixel.

import { chromium, devices, webkit } from "playwright-core";

const base = (process.argv[2] ?? "http://localhost:8080/").replace(/\/?$/, "/");
const T0 = Date.now();
const log = (...a) => console.log(`[${String(Math.round((Date.now() - T0) / 1000)).padStart(4)}s]`, ...a);
const shots = process.env.SCREENSHOTS;

async function until(what, fn, seconds) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (await fn().catch(() => false)) return;
    if (Date.now() > end) throw new Error(`${what}: timed out after ${seconds} s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Fails with every element (by selector) that sticks out past the right edge of `frame`'s viewport. */
async function fits(frame, label, selectors) {
  const problems = await frame.evaluate((selectors) => {
    const out = [];
    const width = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > width + 1) out.push(`the page scrolls sideways (${document.documentElement.scrollWidth} > ${width})`);
    for (const sel of selectors) {
      const els = [...document.querySelectorAll(sel)];
      if (!els.length) out.push(`${sel}: not found`);
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (r.width && (r.left < -1 || r.right > width + 1)) out.push(`${sel} spans ${Math.round(r.left)}..${Math.round(r.right)} of ${width}`);
      }
    }
    return out;
  }, selectors);
  if (problems.length) throw new Error(`${label}: ${problems.join("; ")}`);
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
}

async function launcher(page, label) {
  await page.goto(`${base}?nodes=cp:2:2048,w:2:1024,w:2:1024`);
  await page.waitForSelector("#launcher:not([hidden])", { timeout: 30000 });
  await fits(page, `${label} launcher`, ["#topbar", ".brand", ".repo-link", "button.preset", "#node-list select", "button.remove", "#add-agent", "#launch"]);
  const topbar = await page.$eval("#topbar", (el) => el.getBoundingClientRect().height);
  if (topbar > 56) throw new Error(`${label} launcher: the top bar wraps (${topbar}px tall)`);
  await shot(page, `${label}-launcher`);
  log(`${label}: the launcher fits`);
}

let failed = 0;
async function run(label, fn) {
  try {
    await fn();
  } catch (e) {
    failed++;
    log(`${label} FAILED: ${e.message}`);
  }
}

// Pixel 7: everything, with a cluster.
await run("pixel", async () => {
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  try {
    const ctx = await browser.newContext({ ...devices["Pixel 7"], ignoreHTTPSErrors: true });
    const page = await ctx.newPage();
    await launcher(page, "pixel");

    await page.goto(`${base}?nodes=cp:2:2048,w:2:1024&launch=1`);
    await until("cluster ready", async () => /^ready ·/.test((await page.textContent("#status")) ?? ""), 600);
    log("pixel: the cluster is ready");
    await fits(page, "pixel workspace", ["#topbar", ".status", "button.nodetab", "#terminal", "#http-url", "#http-go", "#http-cancel", "#http-expand", "#http-frame"]);
    const topbar = await page.$eval("#topbar", (el) => el.getBoundingClientRect().height);
    if (topbar > 56) throw new Error(`pixel workspace: the top bar wraps (${topbar}px tall)`);
    const font = await page.$eval("#terminal .xterm-rows", (el) => getComputedStyle(el).fontSize);
    if (font !== "12px") throw new Error(`pixel workspace: terminal font ${font}, expected 12px`);

    // The demo page, in the preview, draws its diagram for the frame's width.
    await until("the preview shows the demo page", async () => /id="node">/.test((await page.getAttribute("#http-frame", "srcdoc")) ?? ""), 180);
    await page.click("#http-expand");
    const demo = page.frames().find((f) => f !== page.mainFrame());
    await until("the diagram has live state", () => demo.evaluate(() => /control-plane-1/.test(document.getElementById("diagram").textContent) && document.getElementById("offline").hidden), 30);
    const narrow = await demo.evaluate(() => document.getElementById("diagram").classList.contains("narrow"));
    if (!narrow) throw new Error("pixel preview: the diagram isn't in its narrow layout");
    await fits(demo, "pixel preview", ["header", "#diagram", ".steps", ".terms", "pre"]);
    // Every node appears in the diagram.
    const text = await demo.evaluate(() => document.getElementById("diagram").textContent);
    for (const name of ["control-plane-1", "worker-1", "Switch"]) if (!text.includes(name)) throw new Error(`pixel preview: the diagram has no ${name}`);
    await shot(page, "pixel-preview");
    log("pixel: the workspace and the demo page's diagram fit");

    // The exercise example: the lab's bar on two lines, nothing cut off.
    const lab = await ctx.newPage();
    await lab.goto(`${base}examples/exercise.html`);
    await lab.waitForSelector("k8s-exercise");
    await until("the lab loads", () => lab.locator("k8s-exercise").evaluate((el) => el.state !== "loading"), 60);
    const frame = lab.frames().find((f) => f !== lab.mainFrame());
    await fits(lab, "pixel exercise page", ["k8s-exercise"]);
    await fits(frame, "pixel lab", [".lab-title", "#readiness", "#validate", ".setup-card"]);
    await shot(lab, "pixel-exercise");
    log("pixel: the exercise lab fits");
  } finally {
    await browser.close();
  }
});

// iPhone: the launcher in WebKit.
await run("iphone", async () => {
  const browser = await webkit.launch();
  try {
    const page = await (await browser.newContext({ ...devices["iPhone 15"], ignoreHTTPSErrors: true })).newPage();
    await launcher(page, "iphone");
  } finally {
    await browser.close();
  }
});

log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
