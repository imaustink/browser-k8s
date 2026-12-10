// Browser test: drives the built page with Playwright.
//
//   npm run build && npm start          (in another terminal; or any URL)
//   npm run test:browser -- [url] [engines]
//
// engines: comma-separated, default chromium,firefox,webkit. For each:
//   - boots the page and waits for "browser-k8s is ready" in the terminal,
//     types `kubectl get pods -A` and waits for CoreDNS, and checks that the
//     preview panel shows the nginx demo;
//   - with JSPI removed (as in Safari 26 and older), checks that the page
//     shows the unsupported-browser message instead of booting, and that
//     WebKit gets the Safari wording.
//
// Browsers: `npx playwright-core install chromium firefox webkit`, or set
// CHROME to a Chrome binary to use it instead of Playwright's Chromium.
import { chromium, firefox, webkit } from "playwright-core";

const url = process.argv[2] ?? "http://localhost:8080/";
const engines = (process.argv[3] ?? "chromium,firefox,webkit").split(",");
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
  page.on("pageerror", (e) => log(`${engine}: page error: ${e.message}`));
  await page.goto(url);
  return { browser, page };
}

const termText = (page) =>
  page.evaluate(() => [...document.querySelectorAll("#terminal .xterm-rows > div")].map((d) => d.textContent).join("\n"));

async function until(what, pred, seconds) {
  const start = Date.now();
  while ((Date.now() - start) / 1000 < seconds) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${what}: timed out after ${seconds} s`);
}

async function boots(engine) {
  const { browser, page } = await open(engine);
  try {
    await until("cluster ready", async () => (await termText(page)).includes("browser-k8s is ready"), 600);
    log(`${engine}: cluster ready`);
    await page.waitForTimeout(2000);
    await page.click("#terminal");
    await page.keyboard.type("kubectl get pods -A\n", { delay: 5 });
    await until("kubectl in the terminal", async () => /coredns\S*\s+1\/1\s+Running/.test(await termText(page)), 60);
    await until("preview shows nginx", async () => /Welcome to nginx/.test((await page.getAttribute("#http-frame", "srcdoc")) ?? ""), 120);
    log(`${engine}: kubectl and preview OK (status: ${await page.textContent("#status")})`);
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
    if (!(await page.isHidden("#httppanel"))) throw new Error("the preview panel should be hidden");
    log(`${engine}: without JSPI shows "${title}"`);
  } finally {
    await browser.close();
  }
}

let failed = 0;
for (const engine of engines) {
  for (const test of [refuses, boots]) {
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
