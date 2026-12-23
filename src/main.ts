
import "./style.css";
import {
  ADDONS,
  assets,
  formatAddons,
  normalizeAddons,
  type AddonKey,
  type Addons,
  checkCluster,
  CPU_CHOICES,
  fmtMiB,
  formatNodes,
  hostInfo,
  imageOptions,
  initialCluster,
  LARGE_MEMORY_MAX_MIB,
  MAX_NODES,
  MEMORY_MAX_MIB,
  memoryChoices,
  normalizeNode,
  orderNodes,
  PRESETS,
  type NodeRole,
  type NodeSpec,
} from "./config";
import { bootCluster, planNodes, storeState, type Cluster } from "./k8s";
import { detectSupport } from "./support";
import { Telemetry } from "./telemetry";
import { say, TerminalPanes } from "./terminals";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const statusEl = $<HTMLSpanElement>("status");
// ?relay= sends the cluster's traffic, HTTPS decrypted, to that host: always say so.
const relayHost = ((): string | undefined => {
  const relay = imageOptions().relay;
  if (!relay) return undefined;
  try {
    return new URL(relay, location.href).host;
  } catch {
    return relay;
  }
})();
if (relayHost) statusEl.title = `The cluster's traffic goes through the relay at ${relayHost}`;
const setStatus = (text: string): void => {
  statusEl.textContent = relayHost ? `${text} · through relay ${relayHost}` : text;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- Unsupported browsers ---------------------------------------------------

function showUnsupported(title: string, detail: string, problems: string[]): void {
  const banner = $<HTMLDivElement>("unsupported");
  (banner.querySelector(".title") as HTMLElement).textContent = title;
  (banner.querySelector(".detail") as HTMLElement).textContent = detail;
  (banner.querySelector(".problems") as HTMLElement).textContent = problems.length
    ? `Details: ${problems.join("; ")}.`
    : "";
  banner.hidden = false;
  setStatus("unsupported browser");
}

// --- Launcher ---------------------------------------------------------------
// Configure the nodes (role, CPUs, memory), then launch. The configuration
// lives in the URL (?nodes=), so a link or a reload brings it back.

const ROLE_LABEL: Record<NodeRole, string> = { server: "Control plane", agent: "Worker" };

function urlFor(nodes: NodeSpec[], addons: Addons, launch: boolean): string {
  // Built by hand so the node list stays readable (cp:2:2048, not cp%3A2%3A2048).
  const url = new URL(window.location.href);
  const extra = formatAddons(addons);
  // ?images=, ?store=, ?registry=, ?relay= and ?egress= aren't set here, only carried along.
  const keep = ["images", "store", "registry", "relay", "egress"].map((k) => [k, url.searchParams.get(k)]).filter(([, v]) => v);
  url.search = `?nodes=${formatNodes(nodes)}${extra ? `&addons=${extra}` : ""}${keep.map(([k, v]) => `&${k}=${v}`).join("")}${launch ? "&launch=1" : ""}`;
  return url.href;
}

function option(value: number | string, label: string, selected: boolean): HTMLOptionElement {
  const o = document.createElement("option");
  o.value = String(value);
  o.textContent = label;
  o.selected = selected;
  return o;
}

function showLauncher(start: NodeSpec[], startAddons: Addons, maxMiB: number): Promise<{ nodes: NodeSpec[]; addons: Addons }> {
  let nodes = orderNodes(start);
  let addons = normalizeAddons(startAddons);
  const boxes = new Map<AddonKey, HTMLInputElement>();
  const addonList = $<HTMLDivElement>("addons");
  addonList.replaceChildren(
    ...ADDONS.map((def) => {
      const label = document.createElement("label");
      label.className = "addon";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.id = `addon-${def.name}`;
      box.addEventListener("change", () => {
        addons = { ...addons, [def.key]: box.checked };
        render();
      });
      boxes.set(def.key, box);
      const text = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = def.title;
      const detail = document.createElement("span");
      detail.textContent = def.detail;
      text.append(title, detail);
      label.append(box, text);
      return label;
    }),
  );
  const launcher = $<HTMLElement>("launcher");
  const list = $<HTMLTableSectionElement>("node-list");
  const presets = $<HTMLDivElement>("presets");
  const summary = $<HTMLDivElement>("cluster-summary");
  const notes = $<HTMLUListElement>("cluster-notes");
  const launchBtn = $<HTMLButtonElement>("launch");
  const share = $<HTMLAnchorElement>("share-link");
  const addServer = $<HTMLButtonElement>("add-server");
  const addAgent = $<HTMLButtonElement>("add-agent");

  for (const preset of PRESETS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "preset";
    b.dataset.preset = preset.id;
    b.innerHTML = `<strong></strong><span></span>`;
    (b.querySelector("strong") as HTMLElement).textContent = preset.label;
    (b.querySelector("span") as HTMLElement).textContent = preset.detail;
    b.addEventListener("click", () => {
      nodes = preset.nodes();
      render();
    });
    presets.append(b);
  }

  const render = (): void => {
    nodes = orderNodes(nodes);
    const planned = planNodes(nodes);
    list.replaceChildren(
      ...nodes.map((node, i) => {
        const tr = document.createElement("tr");
        const name = document.createElement("td");
        name.className = "node-name";
        name.textContent = planned[i].name;

        const role = document.createElement("select");
        role.setAttribute("aria-label", `${planned[i].name} role`);
        for (const r of ["server", "agent"] as NodeRole[]) role.append(option(r, ROLE_LABEL[r], r === node.role));
        role.addEventListener("change", () => {
          nodes[i] = normalizeNode({ ...node, role: role.value as NodeRole }, maxMiB);
          render();
        });

        const cpus = document.createElement("select");
        cpus.setAttribute("aria-label", `${planned[i].name} CPUs`);
        for (const c of CPU_CHOICES) cpus.append(option(c, String(c), c === node.cpus));
        cpus.addEventListener("change", () => {
          nodes[i] = { ...node, cpus: Number(cpus.value) };
          render();
        });

        const mem = document.createElement("select");
        mem.setAttribute("aria-label", `${planned[i].name} memory`);
        for (const m of memoryChoices(node.role, maxMiB)) mem.append(option(m, fmtMiB(m), m === node.memoryMiB));
        mem.addEventListener("change", () => {
          nodes[i] = { ...node, memoryMiB: Number(mem.value) };
          render();
        });

        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "remove";
        remove.textContent = "Remove";
        remove.setAttribute("aria-label", `Remove ${planned[i].name}`);
        remove.disabled = nodes.length === 1;
        remove.addEventListener("click", () => {
          nodes.splice(i, 1);
          render();
        });

        for (const el of [name, role, cpus, mem, remove]) {
          if (el === name) {
            tr.append(el);
          } else {
            const td = document.createElement("td");
            td.append(el);
            tr.append(td);
          }
        }
        return tr;
      }),
    );

    const cpuTotal = nodes.reduce((s, n) => s + n.cpus, 0);
    const memTotal = nodes.reduce((s, n) => s + n.memoryMiB, 0);
    const host = hostInfo();
    const device = [host.cores && `${host.cores} cores`, host.memoryGiB && `${host.memoryGiB >= 8 ? "8+" : host.memoryGiB} GB memory`]
      .filter(Boolean)
      .join(", ");
    summary.textContent =
      `${nodes.length} node${nodes.length === 1 ? "" : "s"} · ${cpuTotal} virtual CPUs · up to ${fmtMiB(memTotal)} memory` +
      (device ? `   (this device: ${device})` : "");

    const check = checkCluster(nodes);
    notes.replaceChildren(
      ...[...check.errors.map((t) => ["error", t]), ...check.warnings.map((t) => ["warning", t])].map(([kind, text]) => {
        const li = document.createElement("li");
        li.className = kind;
        li.textContent = text;
        return li;
      }),
    );
    launchBtn.disabled = check.errors.length > 0;
    addServer.disabled = addAgent.disabled = nodes.length >= MAX_NODES;
    // Traefik (Ingress, Gateway API) runs behind a LoadBalancer Service:
    // checking either checks (and locks) the load balancer.
    addons = normalizeAddons(addons);
    for (const [key, box] of boxes) box.checked = addons[key];
    boxes.get("loadBalancer")!.disabled = addons.ingress || addons.gateway;
    share.href = urlFor(nodes, addons, false);
    for (const b of presets.querySelectorAll<HTMLButtonElement>(".preset")) {
      const preset = PRESETS.find((p) => p.id === b.dataset.preset);
      b.classList.toggle("active", !!preset && formatNodes(preset.nodes()) === formatNodes(nodes));
    }
    history.replaceState(null, "", urlFor(nodes, addons, false));
  };

  addServer.addEventListener("click", () => {
    nodes.push({ role: "server", cpus: 2, memoryMiB: 2048 });
    render();
  });
  addAgent.addEventListener("click", () => {
    nodes.push({ role: "agent", cpus: 2, memoryMiB: 1024 });
    render();
  });

  render();
  launcher.hidden = false;
  setStatus("configure your cluster");
  return new Promise((resolve) => {
    launchBtn.addEventListener("click", () => {
      launcher.hidden = true;
      resolve({ nodes, addons });
    });
  });
}

// --- Terminals ------------------------------------------------------------------

const terminals = new TerminalPanes($<HTMLElement>("nodetabs"), $<HTMLDivElement>("terminal"));

// --- Pod preview --------------------------------------------------------------
// GETs a URL from inside the first control-plane node (with curl), so Pod IPs,
// Service ClusterIPs and NodePorts on localhost all work, and shows the
// response. Polls until the server answers, since the Pod may still be starting.

const httpForm = $<HTMLFormElement>("http-form");
const httpUrl = $<HTMLInputElement>("http-url");
const httpGo = $<HTMLButtonElement>("http-go");
const httpCancel = $<HTMLButtonElement>("http-cancel");
const httpStatus = $<HTMLDivElement>("http-status");
const httpFrame = $<HTMLIFrameElement>("http-frame");

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Each poll run bumps the token; a loop bails as soon as a newer run (or a
// cancel, or an edit to the URL) supersedes it, so only one is ever live.
let pollToken = 0;
let cluster: Cluster | null = null;
// Live cluster state for a page in the preview that asks for it (the demo page draws it).
const telemetry = new Telemetry(httpFrame, () => cluster, assets());

function setPolling(on: boolean): void {
  httpGo.disabled = on || !cluster;
  httpCancel.disabled = !on;
}

function stopPolling(): void {
  pollToken++;
  setPolling(false);
}

async function startPolling(url: string): Promise<void> {
  if (!url || !cluster) return;
  const token = ++pollToken;
  setPolling(true);
  httpFrame.removeAttribute("srcdoc");
  let attempt = 0;
  while (token === pollToken) {
    attempt++;
    httpStatus.textContent = attempt === 1 ? `→ GET ${url}…` : `waiting for ${url}… (attempt ${attempt})`;
    try {
      const started = performance.now();
      const res = await cluster.httpGet(url, 5000);
      if (token !== pollToken) return;
      telemetry.reset();
      telemetry.fetched({
        url,
        node: cluster.nodes[0].name,
        status: res.status,
        bytes: new TextEncoder().encode(res.text).length,
        ms: Math.round(performance.now() - started),
        attempts: attempt,
      });
      httpStatus.textContent = `HTTP ${res.status} ${res.statusText}`.trim();
      const looksHtml = (res.headers["content-type"] ?? "").includes("html") || /^\s*<(?:!doctype|html)/i.test(res.text);
      // srcdoc renders in an opaque-origin sandboxed frame (no
      // allow-same-origin), so the Pod's page cannot reach this document.
      httpFrame.srcdoc = looksHtml
        ? res.text
        : `<pre style="margin:0;padding:8px;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word">${escapeHtml(res.text)}</pre>`;
      break;
    } catch (err) {
      if (token !== pollToken) return;
      if (err instanceof Error && /only http/.test(err.message)) {
        httpStatus.textContent = err.message;
        break;
      }
      await sleep(2000);
    }
  }
  if (token === pollToken) setPolling(false);
}

httpForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void startPolling(httpUrl.value.trim());
});
httpCancel.addEventListener("click", () => {
  stopPolling();
  httpStatus.textContent = "Stopped.";
});
httpUrl.addEventListener("input", () => stopPolling());

// Expand: the preview takes the workspace (the terminal hides) and back.
const httpExpand = $<HTMLButtonElement>("http-expand");
httpExpand.addEventListener("click", () => {
  const expanded = $<HTMLDivElement>("workspace").classList.toggle("preview-expanded");
  httpExpand.textContent = expanded ? "Collapse" : "Expand";
  httpExpand.setAttribute("aria-pressed", String(expanded));
  if (!expanded) terminals.active?.fit.fit();
});

// Splitter: the bar between the terminal and the preview sets the preview's
// share of the workspace (kept across reloads). Double-click resets it.
const PREVIEW_DEFAULT = 60;
const PREVIEW_KEY = "browser-k8s.preview-size";
const splitter = $<HTMLDivElement>("splitter");
const workspace = $<HTMLDivElement>("workspace");
function setPreviewSize(percent: number, save = false): void {
  const p = Math.round(Math.min(85, Math.max(15, percent)));
  workspace.style.setProperty("--preview-size", `${p}%`);
  splitter.setAttribute("aria-valuenow", String(p));
  if (save) localStorage.setItem(PREVIEW_KEY, String(p));
}
setPreviewSize(Number(localStorage.getItem(PREVIEW_KEY)) || PREVIEW_DEFAULT);
splitter.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  splitter.setPointerCapture(e.pointerId);
  document.body.classList.add("resizing");
  const box = workspace.getBoundingClientRect();
  const move = (ev: PointerEvent) => setPreviewSize(((box.bottom - ev.clientY) / box.height) * 100);
  const up = () => {
    splitter.removeEventListener("pointermove", move);
    document.body.classList.remove("resizing");
    setPreviewSize(parseFloat(workspace.style.getPropertyValue("--preview-size")), true);
  };
  splitter.addEventListener("pointermove", move);
  splitter.addEventListener("pointerup", up, { once: true });
  splitter.addEventListener("pointercancel", up, { once: true });
});
splitter.addEventListener("dblclick", () => setPreviewSize(PREVIEW_DEFAULT, true));
splitter.addEventListener("keydown", (e) => {
  const step = e.key === "ArrowUp" ? 5 : e.key === "ArrowDown" ? -5 : 0;
  if (!step) return;
  e.preventDefault();
  setPreviewSize(parseFloat(workspace.style.getPropertyValue("--preview-size")) + step, true);
});

// --- Boot -------------------------------------------------------------------

function clusterStatus(c: Cluster): string {
  const ready = c.nodes.filter((n) => n.state === "ready").length;
  const failed = c.nodes.filter((n) => n.state === "failed").length;
  const mem = fmtMiB(c.nodes.reduce((s, n) => s + n.memoryMiB, 0));
  if (c.nodes.length === 1) return c.nodes[0].state === "ready" ? `ready · ${c.nodes[0].memoryMiB} MiB` : "starting Kubernetes…";
  if (failed) return `${failed} node${failed === 1 ? "" : "s"} failed · ${ready}/${c.nodes.length} ready`;
  return c.nodes[0].state === "ready" ? `ready · ${c.nodes.length} nodes · ${mem}` : `starting Kubernetes… ${ready}/${c.nodes.length} nodes ready`;
}

async function main(): Promise<void> {
  setPolling(false);
  setStatus("checking browser…");
  const support = await detectSupport();
  if (!support.ok) {
    showUnsupported(support.title, support.detail, support.problems);
    return;
  }

  // Past 4 GiB a node needs the wasm64 kernel: in this deploy, and a browser with shared memory64.
  const maxMiB = assets().kernel64Url && support.memory64 ? LARGE_MEMORY_MAX_MIB : MEMORY_MAX_MIB;
  const initial = initialCluster(maxMiB);
  const { nodes: specs, addons } = initial.launch ? initial : await showLauncher(initial.nodes, initial.addons, maxMiB);
  // A reload (or a shared link) brings back the same cluster; "New cluster" goes back to the launcher.
  history.replaceState(null, "", urlFor(specs, addons, true));
  const newCluster = $<HTMLAnchorElement>("new-cluster");
  newCluster.href = urlFor(specs, addons, false);
  newCluster.hidden = false;

  $<HTMLDivElement>("workspace").hidden = false;
  const planned = planNodes(specs);
  // The panes exist before the VMs do, so the terminal can show boot progress.
  terminals.create(planned);
  const firstPane = terminals.showFirst();
  say(
    firstPane.term,
    `\x1b[90mbrowser-k8s: booting ${
      planned.length === 1
        ? `Linux (unkernel, ${planned[0].cpus} CPUs, ${planned[0].memoryMiB} MiB)`
        : `${planned.length} nodes (${planned.map((n) => n.name).join(", ")})`
    } — about a minute to a running cluster.\x1b[0m\n`,
  );

  try {
    cluster = await bootCluster(
      specs,
      assets(),
      {
        onStatus: setStatus,
        onNode: (node) => {
          const pane = terminals.panes.find((p) => p.node.name === node.name);
          if (pane) terminals.update(pane, node);
          if (cluster) setStatus(clusterStatus(cluster));
        },
      },
      { addons, images: imageOptions().images.map((url) => ({ url })), store: imageOptions().store, registry: imageOptions().registry, relay: imageOptions().relay, egress: imageOptions().egress },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus("error");
    say(firstPane.term, `\n\x1b[31mFailed to start:\x1b[0m\n${message}\n`);
    throw err;
  }
  const c = cluster;
  terminals.attach(c);
  for (const n of c.nodes) {
    if (n.memoryMiB < n.requestedMiB) {
      say(firstPane.term, `\x1b[33mThe browser could not reserve ${n.requestedMiB} MiB for ${n.name}; it runs with ${n.memoryMiB} MiB.\x1b[0m\n`);
    }
  }
  // The nodes' image stores: on the user's disk (OPFS), unless the browser refused it.
  const inMemory = c.nodes.filter((n) => storeState(n)?.persistent === false);
  if (inMemory.length) {
    const why = storeState(inMemory[0])?.notice;
    say(
      firstPane.term,
      `\x1b[90m${inMemory.length === c.nodes.length ? "The nodes keep" : `${inMemory.map((n) => n.name).join(", ")} keep${inMemory.length === 1 ? "s" : ""}`} ` +
        `their images in memory this time: ${why ?? "this browser didn't give them storage (a private window, or the cluster is open in another tab)"}.\x1b[0m\n`,
    );
  }
  // Handy from the devtools console: `await k8s.nodes[0].guest.exec("kubectl", ["get", "nodes"])`.
  (window as unknown as { k8s: Cluster }).k8s = c;
  setStatus(clusterStatus(c));
  terminals.select(c, firstPane);
  setPolling(false);
  if (await c.ready) {
    setStatus(clusterStatus(c));
    void startPolling(httpUrl.value.trim());
  } else {
    setStatus("Kubernetes failed to start (see the terminal)");
  }
}

void main();
