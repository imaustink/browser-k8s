/*
 * browser-k8s exercises: a Kubernetes lab on any web page.
 *
 *   <script src="https://browser-k8s.kurpuis.com/embed.js" defer></script>
 *
 *   <k8s-exercise src="exercises/scale-web.yaml"></k8s-exercise>
 *
 *   <k8s-exercise height="600">
 *     <script type="text/yaml">
 *       title: Scale the web Deployment
 *       setup:
 *         manifests:
 *           - url: web.yaml
 *       checks:
 *         - field: deployment/web
 *           jsonpath: "{.status.readyReplicas}"
 *           equals: 3
 *     </script>
 *   </k8s-exercise>
 *
 * Attributes: src (the exercise, a YAML file, relative to this page), height
 * (default 560px), lab (the lab page, default exercise.html next to this
 * script; in the npm package, the hosted lab), relay (a relay's URL,
 * relative to this page: browser-k8s relay, which lets the cluster reach any
 * site and pull images live). Manifests the exercise names
 * by URL are fetched here, relative to the exercise, so they need no CORS.
 *
 * Events (on the element, with the lab's message as detail):
 *   k8s-exercise-status     { state: "working" | "ready" | "failed" | "unsupported", label, error? }
 *                           (unsupported: the browser can't run the lab inline; it offers its own window,
 *                           whose results don't come back to this page)
 *   k8s-exercise-ready      the cluster is set up
 *   k8s-exercise-validated  { passed, total, failed, results: [{ name, passed, detail, hint }] }
 * Properties and methods: el.state, el.validate() (resolves with the result
 * of a validation, as the button would run it).
 *
 * The lab needs a cross-origin isolated page. Inside this iframe Chrome and
 * Edge get one from Document-Isolation-Policy, on any site. Elsewhere the lab
 * offers to open in its own window, unless this page is cross-origin isolated
 * itself (COOP and COEP headers) and the lab is served with COEP and CORP
 * headers: then it runs inline in every browser. See docs/exercises.md.
 */
(() => {
  // Nothing to do outside a browser (an import during server-side rendering).
  if (typeof customElements === "undefined" || customElements.get("k8s-exercise")) return;
  // The lab: exercise.html next to this script. The npm package isn't served
  // next to a lab, so its copy of this line names the hosted lab instead.
  const defaultLab = new URL("exercise.html", document.currentScript ? document.currentScript.src : location.href).href; // @default-lab

  const dedent = (text) => {
    const lines = text.replace(/^\s*\n/, "").replace(/\s+$/, "").split("\n");
    const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length));
    return lines.map((l) => l.slice(indent)).join("\n") + "\n";
  };

  class K8sExercise extends HTMLElement {
    constructor() {
      super();
      this.state = "loading";
      this._pending = [];
    }

    connectedCallback() {
      if (this._frame) return;
      const root = this.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = ":host{display:block} iframe{display:block;width:100%;border:0;border-radius:10px;background:#000}";
      const frame = document.createElement("iframe");
      frame.title = "Kubernetes exercise";
      // cross-origin-isolated: so the lab is isolated inline when this page is.
      frame.allow = "cross-origin-isolated; clipboard-read; clipboard-write";
      frame.style.height = /^\d+$/.test(this.getAttribute("height") || "") ? this.getAttribute("height") + "px" : this.getAttribute("height") || "560px";
      const lab = new URL(this.getAttribute("lab") || defaultLab, location.href);
      // The lab makes the cluster's requests through the relay: it gets an absolute URL.
      if (this.getAttribute("relay")) lab.searchParams.set("relay", new URL(this.getAttribute("relay"), location.href).href);
      frame.src = lab.href;
      root.append(style, frame);
      this._frame = frame;
      this._onMessage = (e) => this._message(e);
      window.addEventListener("message", this._onMessage);
    }

    disconnectedCallback() {
      window.removeEventListener("message", this._onMessage);
    }

    /** The exercise's YAML and the URL its relative paths resolve against. */
    async _config() {
      const src = this.getAttribute("src");
      if (src) {
        const url = new URL(src, location.href);
        const r = await fetch(url);
        if (!r.ok) throw new Error(`${src}: HTTP ${r.status}`);
        return { yaml: await r.text(), base: url.href };
      }
      const inline = this.querySelector('script[type="text/yaml"], script[type="application/yaml"]');
      if (!inline) throw new Error("<k8s-exercise> needs a src attribute or a <script type=\"text/yaml\"> inside it");
      return { yaml: dedent(inline.textContent), base: location.href };
    }

    _post(msg) {
      this._frame.contentWindow.postMessage(msg, "*");
    }

    async _message(e) {
      if (!this._frame || e.source !== this._frame.contentWindow) return;
      const d = e.data || {};
      if (d.type === "k8s-exercise/hello") {
        try {
          this._cfg = await this._config();
          this._post({ type: "k8s-exercise/config", yaml: this._cfg.yaml, base: this._cfg.base });
        } catch (err) {
          this._post({ type: "k8s-exercise/config", yaml: `title: Exercise not found\n# ${String(err.message || err)}\n` });
          console.error("k8s-exercise:", err);
        }
      } else if (d.type === "k8s-exercise/fetch") {
        try {
          const r = await fetch(new URL(d.url, (this._cfg && this._cfg.base) || location.href));
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          this._post({ type: "k8s-exercise/file", id: d.id, ok: true, text: await r.text() });
        } catch (err) {
          this._post({ type: "k8s-exercise/file", id: d.id, ok: false, error: `${d.url}: ${err.message || err}` });
        }
      } else if (d.type === "k8s-exercise/status") {
        this.state = d.state;
        this.dispatchEvent(new CustomEvent("k8s-exercise-status", { detail: d, bubbles: true }));
        if (d.state === "ready") this.dispatchEvent(new CustomEvent("k8s-exercise-ready", { detail: d, bubbles: true }));
      } else if (d.type === "k8s-exercise/result") {
        this.dispatchEvent(new CustomEvent("k8s-exercise-validated", { detail: d, bubbles: true }));
        for (const resolve of this._pending.splice(0)) resolve(d);
      }
    }

    /** Run the exercise's checks, as its button would. Resolves with the result. */
    validate() {
      if (this.state !== "ready") return Promise.reject(new Error("the lab isn't ready yet"));
      return new Promise((resolve) => {
        this._pending.push(resolve);
        this._post({ type: "k8s-exercise/validate" });
      });
    }
  }

  customElements.define("k8s-exercise", K8sExercise);
})();
