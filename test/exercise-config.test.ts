import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConfigError, parseExercise } from "../src/exercise/config";

const fails = (yaml: string, message: RegExp) => {
  expect(() => parseExercise(yaml)).toThrow(ConfigError);
  expect(() => parseExercise(yaml)).toThrow(message);
};

describe("parseExercise", () => {
  it("has defaults for everything but the checks", () => {
    const ex = parseExercise("title: Hello\n");
    expect(ex).toMatchObject({
      title: "Hello",
      nodes: null,
      demo: false,
      setup: { manifests: [], run: [], ready: [], timeout: 300 },
      validate: { label: "Check my work" },
      checks: [],
    });
  });

  it("reads image files: URLs, or URLs with the nodes that get them", () => {
    const ex = parseExercise("images:\n  - images.tar\n  - url: big.tar\n    nodes: [worker-1, worker-2]\n  - url: other.tar\n    nodes: worker-1\n");
    expect(ex.images).toEqual([{ url: "images.tar" }, { url: "big.tar", nodes: ["worker-1", "worker-2"] }, { url: "other.tar", nodes: ["worker-1"] }]);
    expect(parseExercise("title: x\n").images).toEqual([]);
    fails("images:\n  - { nodes: [worker-1] }\n", /images\[0\]: expected a URL/);
  });

  it("reads a static registry, and egress (on by default)", () => {
    expect(parseExercise("title: x\n")).toMatchObject({ registry: undefined, egress: true });
    expect(parseExercise("registry: registry/\negress: false\n")).toMatchObject({ registry: "registry/", egress: false });
  });

  it("parses the example exercise", () => {
    const ex = parseExercise(readFileSync(new URL("../public/examples/scale-web.yaml", import.meta.url), "utf8"));
    expect(ex.title).toBe("Scale and expose a Deployment");
    expect(ex.setup.manifests).toEqual([{ url: "web.yaml" }]);
    expect(ex.setup.ready).toMatchObject([{ kind: "rollout", resource: "deployment/web", name: "deployment/web has rolled out" }]);
    expect(ex.checks.map((c) => c.kind)).toEqual(["field", "pods", "field", "run"]);
    expect(ex.checks[0]).toMatchObject({ resource: "deployment/web", jsonpath: "{.status.readyReplicas}", equals: "3", hint: expect.stringMatching(/scale/) });
    expect(ex.checks[1]).toMatchObject({ selector: "app=web", count: 3 });
    expect(ex.checks[3]).toMatchObject({ exitCode: 0, contains: "Welcome to nginx" });
  });

  it("reads nodes in the launcher's format", () => {
    expect(parseExercise("nodes: cp:2:2048,w:2:1024").nodes).toEqual([
      { role: "server", cpus: 2, memoryMiB: 2048 },
      { role: "agent", cpus: 2, memoryMiB: 1024 },
    ]);
    fails("nodes: three big ones", /nodes: use the launcher's format/);
  });

  it("reads add-ons as a list or as text, none by default", () => {
    const none = { loadBalancer: false, ingress: false, gateway: false, metrics: false, storage: false };
    expect(parseExercise("checks: []").addons).toEqual(none);
    expect(parseExercise("addons: [loadbalancer]").addons).toEqual({ ...none, loadBalancer: true });
    expect(parseExercise("addons: ingress").addons).toEqual({ ...none, loadBalancer: true, ingress: true });
    expect(parseExercise("addons: [storage, metrics]").addons).toEqual({ ...none, metrics: true, storage: true });
    fails("addons: [traefik]", /addons: unknown add-on "traefik" \(use loadbalancer, ingress, gateway, metrics, storage\)/);
    fails("addons: { lb: 1 }", /addons: expected a list/);
  });

  it("takes manifests as text, as a URL, or as YAML structure", () => {
    const ex = parseExercise(`
setup:
  manifests:
    - |
      kind: ConfigMap
    - url: web.yaml
    - kind: Namespace
      metadata: { name: lab }
`);
    expect(ex.setup.manifests).toEqual(["kind: ConfigMap\n", { url: "web.yaml" }, JSON.stringify({ kind: "Namespace", metadata: { name: "lab" } })]);
    fails("setup:\n  manifests:\n    - 42", /setup.manifests\[0\]/);
  });

  it("names checks that have no name", () => {
    const ex = parseExercise(`
checks:
  - exists: configmap/settings
  - pods: app=web
  - pods: app=web
    count: 1
  - field: svc/web
    jsonpath: "{.spec.type}"
    contains: Port
  - http: http://web
  - kubectl get nodes
`);
    expect(ex.checks.map((c) => c.name)).toEqual([
      "configmap/settings exists",
      "1 Pod with app=web is Ready",
      "1 Pod with app=web is Ready",
      "svc/web {.spec.type} contains Port",
      "http://web answers",
      "kubectl get nodes",
    ]);
    expect(ex.checks[4]).toMatchObject({ kind: "http", status: 200 });
    expect(ex.checks[5]).toMatchObject({ kind: "run", command: "kubectl get nodes", exitCode: 0 });
  });

  it("applies the exercise's namespace unless a check overrides it", () => {
    const ex = parseExercise(`
namespace: lab
checks:
  - exists: deploy/a
  - exists: deploy/b
    namespace: other
    node: worker-1
    timeout: 60
`);
    expect(ex.checks.map((c) => [c.namespace, c.node, c.timeout])).toEqual([
      ["lab", undefined, 20],
      ["other", "worker-1", 60],
    ]);
  });

  it("says where a check is wrong", () => {
    fails("checks:\n  - name: nothing", /checks\[0\]: give exactly one of exists, rollout, pods, field, http, run/);
    fails("checks:\n  - exists: a\n    rollout: b", /checks\[0\]: .*found exists and rollout/);
    fails("checks:\n  - field: svc/web\n    jsonpath: '{.x}'", /checks\[0\]: a field check needs equals, contains or matches/);
    fails("checks:\n  - field: svc/web\n    equals: 1", /checks\[0\].jsonpath: expected text/);
    fails("checks:\n  - field: svc/web\n    jsonpath: '{.x}'\n    matches: '('", /checks\[0\].matches: not a valid regular expression/);
    fails("checks:\n  - run: 'true'\n    expect: { matches: '[' }", /checks\[0\].expect.matches/);
    fails("checks:\n  - pods: app=web\n    count: lots", /checks\[0\].count: expected a number/);
    fails("setup:\n  ready:\n    - 7", /setup.ready\[0\]/);
  });

  it("rejects what isn't an exercise", () => {
    fails("title: [unclosed", /not valid YAML/);
    fails("- a list", /should be a YAML mapping/);
    fails("", /should be a YAML mapping/);
    fails("checks: nope", /checks: expected a list/);
  });
});
