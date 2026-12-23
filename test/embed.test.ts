// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// By path: jsdom's URL isn't one readFileSync takes.
const EMBED = readFileSync(resolve(__dirname, "../public/embed.js"), "utf8");

interface Lab extends HTMLElement {
  state: string;
  validate(): Promise<{ passed: boolean }>;
}

/** A message event as the browser would deliver it (jsdom's MessageEvent only takes a real Window as source). */
function message(data: unknown, source: unknown): Event {
  const e = new Event("message");
  Object.defineProperties(e, { data: { value: data }, source: { value: source } });
  return e;
}

/**
 * Put a <k8s-exercise> on the page; return it, its iframe and what the page
 * posted to the lab. jsdom gives an iframe in a shadow root no window, so the
 * frame gets a stand-in that records postMessage.
 */
function mount(html: string) {
  document.body.innerHTML = html;
  const el = document.querySelector("k8s-exercise") as Lab;
  const frame = el.shadowRoot!.querySelector("iframe")!;
  const posted: Record<string, unknown>[] = [];
  const labWindow = { postMessage: (msg: Record<string, unknown>) => void posted.push(msg) };
  Object.defineProperty(frame, "contentWindow", { value: labWindow });
  const fromLab = (data: Record<string, unknown>) => window.dispatchEvent(message(data, labWindow));
  return { el, frame, posted, fromLab };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("<k8s-exercise>", () => {
  beforeAll(() => {
    // eslint-disable-next-line no-new-func
    new Function(EMBED)();
  });
  beforeEach(() => vi.restoreAllMocks());

  it("opens the lab in an iframe that may be cross-origin isolated", () => {
    const { frame } = mount(`<k8s-exercise height="480"><script type="text/yaml">title: x</script></k8s-exercise>`);
    expect(frame.getAttribute("src")).toMatch(/exercise\.html$/);
    expect(frame.allow).toMatch(/cross-origin-isolated/);
    expect(frame.style.height).toBe("480px");
  });

  it("uses the lab attribute and any CSS height", () => {
    const { frame } = mount(`<k8s-exercise lab="https://lab.example/exercise.html" height="70vh"><script type="text/yaml">a: 1</script></k8s-exercise>`);
    expect(frame.getAttribute("src")).toBe("https://lab.example/exercise.html");
    expect(frame.style.height).toBe("70vh");
  });

  it("gives the lab the site's relay, as an absolute URL", () => {
    const { frame } = mount(`<k8s-exercise lab="https://lab.example/exercise.html?x=1" relay="/relay"><script type="text/yaml">a: 1</script></k8s-exercise>`);
    const src = new URL(frame.getAttribute("src")!);
    expect(src.origin + src.pathname).toBe("https://lab.example/exercise.html");
    expect(src.searchParams.get("x")).toBe("1");
    expect(src.searchParams.get("relay")).toBe(new URL("/relay", location.href).href);
  });

  it("answers the lab's hello with the inline exercise, dedented", async () => {
    const { posted, fromLab } = mount(`<k8s-exercise>
      <script type="text/yaml">
        title: Inline
        checks:
          - run: "true"
      </script>
    </k8s-exercise>`);
    fromLab({ type: "k8s-exercise/hello" });
    await settle();
    expect(posted).toEqual([{ type: "k8s-exercise/config", yaml: 'title: Inline\nchecks:\n  - run: "true"\n', base: location.href }]);
  });

  it("fetches an exercise from src, and the manifests it names, relative to it", async () => {
    const fetch = vi.fn(async (url: URL) => {
      const text = String(url).endsWith("lab.yaml") ? "title: From a file\n" : "kind: Deployment\n";
      return new Response(text);
    });
    vi.stubGlobal("fetch", fetch);
    const { posted, fromLab } = mount(`<k8s-exercise src="exercises/lab.yaml"></k8s-exercise>`);
    fromLab({ type: "k8s-exercise/hello" });
    await settle();
    expect(posted[0]).toMatchObject({ type: "k8s-exercise/config", yaml: "title: From a file\n" });
    fromLab({ type: "k8s-exercise/fetch", id: 7, url: "web.yaml" });
    await settle();
    expect(String(fetch.mock.calls[1][0])).toBe(new URL("exercises/web.yaml", location.href).href);
    expect(posted[1]).toEqual({ type: "k8s-exercise/file", id: 7, ok: true, text: "kind: Deployment\n" });
    vi.unstubAllGlobals();
  });

  it("reports a manifest it can't fetch", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    const { posted, fromLab } = mount(`<k8s-exercise><script type="text/yaml">a: 1</script></k8s-exercise>`);
    fromLab({ type: "k8s-exercise/fetch", id: 1, url: "missing.yaml" });
    await settle();
    expect(posted).toEqual([{ type: "k8s-exercise/file", id: 1, ok: false, error: "missing.yaml: HTTP 404" }]);
    vi.unstubAllGlobals();
  });

  it("turns the lab's messages into events and state", () => {
    const { el, fromLab } = mount(`<k8s-exercise><script type="text/yaml">a: 1</script></k8s-exercise>`);
    const seen: string[] = [];
    for (const t of ["k8s-exercise-status", "k8s-exercise-ready", "k8s-exercise-validated"]) document.addEventListener(t, (e) => seen.push(`${t}:${JSON.stringify((e as CustomEvent).detail.state ?? (e as CustomEvent).detail.passed)}`));
    fromLab({ type: "k8s-exercise/status", state: "working", label: "Boot" });
    expect(el.state).toBe("working");
    fromLab({ type: "k8s-exercise/status", state: "ready", label: "Ready" });
    fromLab({ type: "k8s-exercise/result", passed: true, total: 1, failed: 0, results: [] });
    expect(el.state).toBe("ready");
    expect(seen).toEqual(['k8s-exercise-status:"working"', 'k8s-exercise-status:"ready"', 'k8s-exercise-ready:"ready"', "k8s-exercise-validated:true"]);
  });

  it("validate(): refuses before ready, then asks the lab and resolves with its result", async () => {
    const { el, posted, fromLab } = mount(`<k8s-exercise><script type="text/yaml">a: 1</script></k8s-exercise>`);
    await expect(el.validate()).rejects.toThrow(/isn't ready/);
    fromLab({ type: "k8s-exercise/status", state: "ready", label: "Ready" });
    const result = el.validate();
    expect(posted).toEqual([{ type: "k8s-exercise/validate" }]);
    fromLab({ type: "k8s-exercise/result", passed: false, total: 2, failed: 1, results: [] });
    await expect(result).resolves.toMatchObject({ passed: false, failed: 1 });
  });

  it("ignores messages from other windows", () => {
    const { el } = mount(`<k8s-exercise><script type="text/yaml">a: 1</script></k8s-exercise>`);
    window.dispatchEvent(message({ type: "k8s-exercise/status", state: "ready" }, window));
    expect(el.state).toBe("loading");
  });
});
