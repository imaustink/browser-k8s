// The exercise lab: a cluster set up for one exercise, its terminals, a ready
// indicator, and a Validate button that runs the exercise's checks.
//
// It runs in an iframe that embed.js puts on a training site, or as its own
// window. Where its exercise comes from, in order:
//   1. #config=...  a compressed { yaml, files } (the new-window fallback)
//   2. ?src=URL     an exercise file, fetched (it needs CORS when cross-origin)
//   3. its parent   it posts k8s-exercise/hello and waits for k8s-exercise/config
//
// Messages to the parent (embed.js turns them into DOM events):
//   { type: "k8s-exercise/status", state: "working" | "ready" | "failed" | "unsupported", label, error? }
//     (unsupported: this browser can't run the cluster inline; the lab offers its own window)
//   { type: "k8s-exercise/result", passed, total, failed, results: CheckResult[] }
// and from it: k8s-exercise/config { yaml, base }, k8s-exercise/file (the
// answer to a k8s-exercise/fetch), and k8s-exercise/validate.

import "../style.css";
import "./style.css";
import { assets, normalizeNode, PRESETS, type NodeSpec } from "../config";
import { bootCluster, planNodes, type Cluster } from "../k8s";
import { detectSupport } from "../support";
import { say, TerminalPanes } from "../terminals";
import { runCheck, type CheckResult } from "./checks";
import { ConfigError, parseExercise, type CheckSpec, type Exercise } from "./config";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const embedded = window.parent !== window;
const toParent = (msg: Record<string, unknown>): void => {
  if (embedded) window.parent.postMessage(msg, "*");
};

// ---- Where the exercise comes from --------------------------------------------

interface Source {
  yaml: string;
  /** Manifests fetched so far, by URL as written in the exercise. */
  files: Record<string, string>;
  /** Fetch a manifest the exercise names by URL. */
  fetchFile(url: string): Promise<string>;
  /** What the exercise's relative URLs resolve against (its image files are fetched here, directly). */
  base?: string;
}

async function fromHash(): Promise<Source | null> {
  const m = /^#config=([\w-]+)$/.exec(location.hash);
  if (!m) return null;
  const bytes = Uint8Array.from(atob(m[1].replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
  const { yaml, files } = JSON.parse(text) as { yaml: string; files: Record<string, string> };
  return { yaml, files, fetchFile: (url) => Promise.reject(new Error(`${url} was not included`)) };
}

async function fromQuery(): Promise<Source | null> {
  const src = new URLSearchParams(location.search).get("src");
  if (!src) return null;
  const base = new URL(src, location.href);
  const get = async (url: string) => {
    const r = await fetch(new URL(url, base));
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r.text();
  };
  return { yaml: await get(base.href), files: {}, fetchFile: get, base: base.href };
}

function fromParent(): Promise<Source> {
  const pending = new Map<number, { resolve(t: string): void; reject(e: Error): void }>();
  let nextId = 1;
  return new Promise((resolve) => {
    window.addEventListener("message", (e) => {
      if (e.source !== window.parent) return;
      const d = e.data as { type?: string; yaml?: string; base?: string; id?: number; ok?: boolean; text?: string; error?: string };
      if (d?.type === "k8s-exercise/config" && typeof d.yaml === "string") {
        resolve({
          yaml: d.yaml,
          base: typeof d.base === "string" ? d.base : undefined,
          files: {},
          fetchFile: (url) =>
            new Promise((res, rej) => {
              const id = nextId++;
              pending.set(id, { resolve: res, reject: rej });
              toParent({ type: "k8s-exercise/fetch", id, url });
            }),
        });
      } else if (d?.type === "k8s-exercise/file" && d.id && pending.has(d.id)) {
        const p = pending.get(d.id)!;
        pending.delete(d.id);
        if (d.ok) p.resolve(d.text ?? "");
        else p.reject(new Error(d.error ?? "could not fetch"));
      }
    });
    toParent({ type: "k8s-exercise/hello" });
  });
}

/** Every manifest as text: fetch the ones given by URL. */
async function loadManifests(ex: Exercise, src: Source): Promise<string[]> {
  const out: string[] = [];
  for (const m of ex.setup.manifests) {
    if (typeof m === "string") {
      out.push(m);
    } else {
      src.files[m.url] ??= await src.fetchFile(m.url);
      out.push(src.files[m.url]);
    }
  }
  return out;
}

/** The same exercise as a #config= fragment, for the lab in its own window. */
async function configHash(src: Source): Promise<string> {
  const json = JSON.stringify({ yaml: src.yaml, files: src.files });
  const packed = new Uint8Array(
    await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer(),
  );
  let bin = "";
  for (const b of packed) bin += String.fromCharCode(b);
  return "#config=" + btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---- Readiness: the steps, the header indicator, and what the parent hears ----

type StepState = "pending" | "active" | "done" | "failed";
interface Step {
  id: string;
  label: string;
  el: HTMLLIElement;
}

const readiness = $<HTMLSpanElement>("readiness");

// ?relay= sends the cluster's traffic, HTTPS decrypted, to that host: always say so.
{
  const relay = new URLSearchParams(location.search).get("relay");
  if (relay) {
    let host = relay;
    try {
      host = new URL(relay, location.href).host;
    } catch {
      // Shown as given.
    }
    const note = document.createElement("span");
    note.className = "relay-note";
    note.textContent = `through relay ${host}`;
    note.title = `The cluster's traffic goes through the relay at ${host}`;
    readiness.after(note);
  }
}
const steps = new Map<string, Step>();
const started = performance.now();
let timer = 0;

function addStep(id: string, label: string): void {
  const el = document.createElement("li");
  el.dataset.state = "pending";
  el.innerHTML = `<span class="mark" aria-hidden="true"></span><span class="text"><span class="label"></span><span class="detail"></span></span>`;
  (el.querySelector(".label") as HTMLElement).textContent = label;
  $<HTMLOListElement>("steps").append(el);
  steps.set(id, { id, label, el });
}

function setStep(id: string, state: StepState, detail = ""): void {
  const step = steps.get(id);
  if (!step) return;
  step.el.dataset.state = state;
  (step.el.querySelector(".detail") as HTMLElement).textContent = detail;
  if (state === "active") indicate("working", detail ? `${step.label}: ${detail}` : step.label);
}

let lastStatus = "";
type LabState = "working" | "ready" | "failed" | "unsupported";
function indicate(state: LabState, label: string, error?: string): void {
  if (`${state}:${label}` === lastStatus && !error) return;
  lastStatus = `${state}:${label}`;
  readiness.dataset.state = state;
  (readiness.querySelector(".label") as HTMLElement).textContent = label;
  if (state !== "working") {
    clearInterval(timer);
    (readiness.querySelector(".time") as HTMLElement).textContent = "";
  }
  toParent({ type: "k8s-exercise/status", state, label, ...(error ? { error } : {}) });
}

function startClock(): void {
  const time = readiness.querySelector(".time") as HTMLElement;
  timer = window.setInterval(() => {
    const s = Math.round((performance.now() - started) / 1000);
    time.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }, 1000);
}

function fail(stepId: string | null, message: string): void {
  if (stepId) setStep(stepId, "failed");
  $<HTMLHeadingElement>("setup-title").textContent = "The lab couldn't start";
  $<HTMLParagraphElement>("setup-note").textContent = "Reload the page to try again. If it keeps failing, tell the exercise's author:";
  const err = $<HTMLPreElement>("setup-error");
  err.textContent = message;
  err.hidden = false;
  indicate("failed", "Setup failed", message);
}

// ---- When this browser can't run the cluster here --------------------------------

// Whether this page loaded through the service worker, and so with the
// headers it adds. exercise.html records it before anything else runs: when
// the worker activates it claims the page (clients.claim), which sets
// controller without the page having the headers.
declare global {
  interface Window {
    labLoadedThroughWorker?: boolean;
  }
}
const loadedThroughWorker = window.labLoadedThroughWorker ?? Boolean(navigator.serviceWorker?.controller);
const RELOADED = "browser-k8s.lab-reloaded";
/** sessionStorage, which a browser blocking third-party storage may refuse in an iframe. */
const session = {
  get(key: string): string | null {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string | null): void {
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    } catch {
      // No storage: loadedThroughWorker alone stops swSettled reloading again.
    }
  },
};

/**
 * On a first visit the page didn't load through the service worker
 * (coi-serviceworker.js), so it lacks the headers that isolate it. This
 * waits, by the worker's own state events, until the worker has activated,
 * then reloads the page once: from then on its navigations go through the
 * worker. The lab is the only one that reloads (exercise.html turns off the
 * worker script's own reload), so there's one path and no timing to it.
 *
 * Returns, so the lab shows its fallback, when the page did load through the
 * worker (the browser can't isolate it here), there's no worker or it fails
 * to install, or the lab has already reloaded once.
 */
async function swSettled(): Promise<void> {
  if (!navigator.serviceWorker || !isSecureContext || loadedThroughWorker || session.get(RELOADED)) return;
  console.info("lab: waiting for the service worker to activate, then reloading through it");
  if (!(await workerActivated())) return;
  session.set(RELOADED, "1");
  location.reload();
  await new Promise(() => {}); // the reload ends this page
}

/**
 * Registers the page's service worker (the same registration its script
 * makes; registering again returns it) and resolves true once a worker of it
 * is activated, false if it fails or becomes redundant.
 */
async function workerActivated(): Promise<boolean> {
  const script = document.querySelector<HTMLScriptElement>('script[src*="coi-serviceworker"]');
  if (!script) return false;
  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register(script.src);
  } catch {
    return false;
  }
  const worker = registration.active ?? registration.waiting ?? registration.installing;
  if (!worker) return false;
  return new Promise((resolve) => {
    const settle = () => {
      if (worker.state === "activated") resolve(true);
      else if (worker.state === "redundant") resolve(false);
    };
    worker.addEventListener("statechange", settle);
    settle();
  });
}

function showFallback(title: string, text: string, src: Source | null): void {
  $<HTMLDivElement>("setup").hidden = true;
  $<HTMLDivElement>("fallback").hidden = false;
  $<HTMLHeadingElement>("fallback-title").textContent = title;
  $<HTMLParagraphElement>("fallback-text").textContent = text;
  $<HTMLButtonElement>("validate").hidden = true;
  indicate("unsupported", src ? "Runs in its own window" : "Not supported in this browser");
  if (!src) return;
  const button = $<HTMLButtonElement>("open-window");
  button.hidden = false;
  button.onclick = async () => {
    // The site's relay goes along; the exercise travels in the fragment.
    const relay = new URLSearchParams(location.search).get("relay");
    const url = location.origin + location.pathname + (relay ? `?relay=${encodeURIComponent(relay)}` : "") + (await configHash(src));
    window.open(url, "_blank");
  };
}

// ---- Validate ---------------------------------------------------------------------

const ICON = {
  pass: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  fail: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  wait: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2" fill="currentColor"/></svg>`,
};

async function validate(cluster: Cluster, checks: CheckSpec[], button: HTMLButtonElement): Promise<CheckResult[]> {
  const panel = $<HTMLElement>("results");
  const listEl = $<HTMLUListElement>("results-list");
  const summary = $<HTMLSpanElement>("results-summary");
  const label = button.textContent ?? "";
  button.disabled = true;
  button.textContent = "Checking…";
  panel.hidden = false;
  summary.textContent = `Checking ${checks.length} thing${checks.length === 1 ? "" : "s"}…`;
  listEl.innerHTML = "";
  const rows = checks.map((c) => {
    const li = document.createElement("li");
    li.dataset.state = "pending";
    li.innerHTML = `<span class="icon">${ICON.wait}</span><span class="body"><span class="name"></span><span class="detail"></span><span class="hint"></span></span>`;
    (li.querySelector(".name") as HTMLElement).textContent = c.name;
    listEl.append(li);
    return li;
  });
  const results: CheckResult[] = [];
  for (const [i, c] of checks.entries()) {
    rows[i].dataset.state = "running";
    const r = await runCheck(cluster, c);
    results.push(r);
    const li = rows[i];
    li.dataset.state = r.passed ? "pass" : "fail";
    (li.querySelector(".icon") as HTMLElement).innerHTML = r.passed ? ICON.pass : ICON.fail;
    if (!r.passed) {
      (li.querySelector(".detail") as HTMLElement).textContent = r.detail;
      if (r.hint) (li.querySelector(".hint") as HTMLElement).textContent = `Hint: ${r.hint}`;
    }
  }
  const passed = results.filter((r) => r.passed).length;
  summary.textContent =
    passed === results.length ? `All ${results.length} checks passed` : `${passed} of ${results.length} checks passed`;
  panel.dataset.outcome = passed === results.length ? "pass" : "fail";
  button.disabled = false;
  button.textContent = label;
  toParent({ type: "k8s-exercise/result", passed: passed === results.length, total: results.length, failed: results.length - passed, results });
  return results;
}

// ---- The lab ------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  indicate("working", "Loading the exercise");
  let src: Source | null = null;
  try {
    src = (await fromHash()) ?? (await fromQuery()) ?? (embedded ? await fromParent() : null);
  } catch (e) {
    return fail(null, `Couldn't load the exercise: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!src) {
    return fail(null, "No exercise given. Embed this page with embed.js, or open it with ?src=exercise.yaml.");
  }

  let ex: Exercise;
  try {
    ex = parseExercise(src.yaml);
  } catch (e) {
    return fail(null, e instanceof ConfigError ? e.message : String(e));
  }
  document.title = ex.title;
  $<HTMLSpanElement>("lab-title").textContent = ex.title;
  const validateBtn = $<HTMLButtonElement>("validate");
  validateBtn.textContent = ex.validate.label;
  validateBtn.hidden = ex.checks.length === 0;

  // Manifests named by URL come from the training site, so fetch them now: the
  // new-window fallback carries them along.
  let manifests: string[];
  try {
    manifests = await loadManifests(ex, src);
  } catch (e) {
    return fail(null, `Couldn't fetch a manifest: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Can this browser run the cluster here?
  const support = await detectSupport();
  if (support.ok) session.set(RELOADED, null);
  if (!support.ok) {
    const jspi = !support.problems.every((p) => /cross-origin isolated/.test(p));
    if (jspi) return showFallback(support.title, support.detail, null);
    // Not isolated. On a first visit the service worker (coi-serviceworker.js)
    // is still installing, and reloads this page with the headers that fix
    // that once it is: wait for it, so a training site doesn't see
    // "unsupported" for a page about to work. Once it controls the page and
    // the page still isn't isolated, the browser can't do it here.
    await swSettled();
    const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
    const worker = registration ? (["installing", "waiting", "active"] as const).map((k) => `${k}=${registration[k]?.state ?? "-"}`).join(" ") : "none";
    console.info(`lab: not isolated (loaded through the service worker: ${loadedThroughWorker}, reloads: ${session.get(RELOADED) ?? 0}, worker: ${worker})`);
    return showFallback(
      "Open the lab in its own window",
      "This browser can only run the cluster in its own window here (Chrome and Edge can run it right on this page). " +
        "Your exercise opens in a new window; come back here when you're done.",
      src,
    );
  }

  // The steps the ready indicator walks through.
  const specs: NodeSpec[] = ex.nodes ?? [normalizeNode(PRESETS[0].nodes()[0])];
  const planned = planNodes(specs);
  const vms = planned.length === 1 ? "the virtual machine" : `${planned.length} virtual machines`;
  addStep("download", "Download Linux");
  addStep("boot", `Boot ${vms}`);
  addStep("k8s", "Start Kubernetes");
  if (manifests.length || ex.setup.run.length) addStep("setup", "Set up the exercise");
  for (const [i, c] of ex.setup.ready.entries()) addStep(`ready-${i}`, `Wait until ${c.name}`);
  startClock();

  const terminals = new TerminalPanes($<HTMLElement>("nodetabs"), $<HTMLDivElement>("terminal"), { fontSize: 13 });
  terminals.create(planned);
  const firstPane = terminals.showFirst();

  // Boot.
  setStep("download", "active");
  let cluster: Cluster;
  try {
    cluster = await bootCluster(
      specs,
      assets(),
      {
        onStatus: (text) => {
          const pct = /(\d+)%/.exec(text);
          if (/download/.test(text)) setStep("download", "active", pct ? `${pct[1]}%` : "");
          else if (/boot/.test(text)) {
            setStep("download", "done");
            setStep("boot", "active");
          }
        },
        onNode: (node) => {
          const pane = terminals.panes.find((p) => p.node.name === node.name);
          if (pane) terminals.update(pane, node);
        },
      },
      {
        demo: ex.demo,
        addons: ex.addons,
        // The lab reads image files itself (Range requests): from another site they need CORS.
        images: ex.images.map((d) => ({ ...d, url: new URL(d.url, src.base ?? location.href).href })),
        registry: ex.registry && new URL(ex.registry, src.base ?? location.href).href,
        // The site's relay, if it runs one: ?relay= on the lab (embed.js sets it from relay="...").
        relay: new URLSearchParams(location.search).get("relay") || undefined,
        egress: ex.egress,
      },
    );
  } catch (e) {
    return fail(steps.has("boot") && steps.get("boot")!.el.dataset.state === "active" ? "boot" : "download", e instanceof Error ? e.message : String(e));
  }
  setStep("download", "done");
  setStep("boot", "done");
  terminals.attach(cluster);
  (window as unknown as { k8s: Cluster }).k8s = cluster;

  setStep("k8s", "active");
  if (!(await cluster.ready)) return fail("k8s", "Kubernetes didn't start. The terminal may show why.");
  setStep("k8s", "done");

  // The exercise's own setup.
  const first = cluster.nodes[0].guest!;
  if (steps.has("setup")) {
    setStep("setup", "active", manifests.length ? `applying ${manifests.length} manifest${manifests.length === 1 ? "" : "s"}` : "");
    if (manifests.length) {
      const r = await first.exec("kubectl", ["apply", "-f", "-"], { user: "root", input: manifests.join("\n---\n") });
      if (r.exitCode !== 0) return fail("setup", `kubectl apply failed:\n${(r.stderr || r.stdout).trim()}`);
    }
    for (const cmd of ex.setup.run) {
      setStep("setup", "active", cmd);
      const r = await first.exec("sh", ["-c", cmd], { user: "root" });
      if (r.exitCode !== 0) return fail("setup", `${cmd} exited ${r.exitCode}:\n${(r.stderr || r.stdout).trim()}`);
    }
    setStep("setup", "done");
  }

  // Wait for the exercise's ready conditions.
  const deadline = performance.now() + ex.setup.timeout * 1000;
  for (const [i, c] of ex.setup.ready.entries()) {
    const id = `ready-${i}`;
    setStep(id, "active");
    for (;;) {
      const r = await runCheck(cluster, { ...c, timeout: Math.min(c.timeout, 10) });
      if (r.passed) break;
      if (performance.now() > deadline) return fail(id, `Still waiting after ${ex.setup.timeout} s: ${c.name}\n${r.detail}`);
      setStep(id, "active", r.detail.split("\n")[0]);
      await sleep(2000);
    }
    setStep(id, "done");
  }

  // Ready.
  const total = Math.round((performance.now() - started) / 1000);
  indicate("ready", "Ready");
  $<HTMLDivElement>("setup").classList.add("done");
  setTimeout(() => ($<HTMLDivElement>("setup").hidden = true), 300);
  say(firstPane.term, `\x1b[90mYour cluster is ready (${total} s). You're root on ${cluster.nodes[0].name}; kubectl works on every node.\x1b[0m\n`);
  terminals.select(cluster, firstPane);

  if (ex.checks.length) {
    validateBtn.disabled = false;
    const run = () => (validateBtn.disabled ? Promise.resolve([]) : validate(cluster, ex.checks, validateBtn));
    validateBtn.onclick = () => void run();
    window.addEventListener("message", (e) => {
      if (e.source === window.parent && (e.data as { type?: string })?.type === "k8s-exercise/validate") void run();
    });
  }
  $<HTMLButtonElement>("results-close").onclick = () => {
    $<HTMLElement>("results").hidden = true;
    terminals.active?.term.focus();
  };
}

void main();
