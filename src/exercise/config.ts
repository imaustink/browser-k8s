// An exercise, as its author writes it (YAML):
//
//   title: Scale the web Deployment
//   nodes: cp:2:2048,w:2:1024        # optional: the launcher's format; default one node
//   addons: [ingress, storage]       # optional: loadbalancer, ingress, gateway, metrics, storage
//   images:                          # optional: files made by `browser-k8s images pack`
//     - images.tar                   # relative to the exercise; every node
//     - url: big.tar                 # or only on some nodes
//       nodes: [worker-1]
//   registry: registry/              # optional: a static registry (browser-k8s images registry),
//                                    # relative to the exercise; the nodes pull from it
//   egress: false                    # optional: no way out through the page (default true)
//   namespace: default               # optional: the default for every check
//   setup:
//     manifests:                     # applied with kubectl apply, in order
//       - |
//         apiVersion: apps/v1
//         kind: Deployment
//         ...
//       - url: web-service.yaml      # fetched relative to the exercise
//     run:                           # shell commands on the first node, after the manifests
//       - kubectl label node control-plane-1 tier=web
//     ready:                         # the lab is ready when all of these pass (same forms as checks)
//       - rollout: deployment/web
//     timeout: 300                   # seconds to wait for ready
//   validate:
//     label: Check my work           # the button
//   checks:                          # what Validate runs, in order
//     - name: web runs 3 replicas
//       field: deployment/web
//       jsonpath: "{.status.readyReplicas}"
//       equals: 3
//       hint: kubectl scale deployment web --replicas 3
//
// Check forms (each may have name, hint, namespace, node, timeout):
//   exists: KIND/NAME                       the resource exists
//   rollout: KIND/NAME                      a Deployment, StatefulSet or DaemonSet has rolled out
//   pods: SELECTOR, count: N                at least N Pods (default 1) matching the label selector are Ready
//   field: KIND/NAME, jsonpath: EXPR, then equals / contains / matches (a regex)
//   http: URL, status: CODE, contains: TEXT curl from the node (default status 200)
//   run: COMMAND, expect: {exitCode, contains, matches}   any shell command (default: exit 0)

import { parse as parseYaml } from "yaml";
import { ADDONS, NO_ADDONS, parseAddons, parseNodes } from "../config";
import type { Addons, NodeSpec } from "../config";
import type { ImageDisk } from "../k8s";

export type Check =
  | { kind: "exists"; resource: string }
  | { kind: "rollout"; resource: string }
  | { kind: "pods"; selector: string; count: number }
  | { kind: "field"; resource: string; jsonpath: string; equals?: string; contains?: string; matches?: string }
  | { kind: "http"; url: string; status: number; contains?: string }
  | { kind: "run"; command: string; exitCode: number; contains?: string; matches?: string };

export type CheckSpec = Check & {
  name: string;
  hint?: string;
  namespace: string;
  /** The node to run on (default: the first control-plane node). */
  node?: string;
  /** Seconds the command may take. */
  timeout: number;
};

/** A manifest: inline YAML, or a URL to fetch relative to the exercise. */
export type Manifest = string | { url: string };

export interface Exercise {
  title: string;
  description?: string;
  nodes: NodeSpec[] | null;
  /** Optional components; Ingress and the Gateway API turn the load balancer on too. */
  addons: Addons;
  /** Deploy browser-k8s's own nginx demo too (default false). */
  demo: boolean;
  /** Image files (browser-k8s images pack), URLs as written (relative to the exercise). */
  images: ImageDisk[];
  /** A static registry's URL (browser-k8s images registry), as written (relative to the exercise). */
  registry?: string;
  /** HTTP(S) out through the page's fetch() (default true). */
  egress: boolean;
  setup: { manifests: Manifest[]; run: string[]; ready: CheckSpec[]; timeout: number };
  validate: { label: string };
  checks: CheckSpec[];
}

export class ConfigError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, where: string): string => {
  if (typeof v === "string" && v.trim()) return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  throw new ConfigError(`${where}: expected text`);
};
const list = (v: unknown, where: string): unknown[] => {
  if (v == null) return [];
  if (Array.isArray(v)) return v;
  throw new ConfigError(`${where}: expected a list`);
};
const optStr = (v: unknown, where: string): string | undefined => (v == null ? undefined : str(v, where));
const num = (v: unknown, where: string, dflt: number): number => {
  if (v == null) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ConfigError(`${where}: expected a number`);
  return n;
};

const KINDS = ["exists", "rollout", "pods", "field", "http", "run"] as const;

function parseCheck(raw: unknown, where: string, namespace: string): CheckSpec {
  if (typeof raw === "string") raw = { run: raw };
  if (!isObj(raw)) throw new ConfigError(`${where}: expected a check`);
  const kinds = KINDS.filter((k) => raw[k] != null);
  if (kinds.length !== 1) {
    throw new ConfigError(`${where}: give exactly one of ${KINDS.join(", ")}${kinds.length ? ` (found ${kinds.join(" and ")})` : ""}`);
  }
  const kind = kinds[0];
  const value = str(raw[kind], `${where}.${kind}`);
  const common = {
    hint: optStr(raw.hint, `${where}.hint`),
    namespace: optStr(raw.namespace, `${where}.namespace`) ?? namespace,
    node: optStr(raw.node, `${where}.node`),
    timeout: num(raw.timeout, `${where}.timeout`, 20),
  };
  const expect = isObj(raw.expect) ? raw.expect : {};
  let check: Check;
  let name: string;
  switch (kind) {
    case "exists":
      check = { kind, resource: value };
      name = `${value} exists`;
      break;
    case "rollout":
      check = { kind, resource: value };
      name = `${value} has rolled out`;
      break;
    case "pods": {
      const count = num(raw.count, `${where}.count`, 1);
      check = { kind, selector: value, count };
      name = `${count} Pod${count === 1 ? "" : "s"} with ${value} ${count === 1 ? "is" : "are"} Ready`;
      break;
    }
    case "field": {
      const jsonpath = str(raw.jsonpath, `${where}.jsonpath`);
      const equals = optStr(raw.equals, `${where}.equals`);
      const contains = optStr(raw.contains, `${where}.contains`);
      const matches = optStr(raw.matches, `${where}.matches`);
      if (equals == null && contains == null && matches == null) throw new ConfigError(`${where}: a field check needs equals, contains or matches`);
      if (matches != null) regex(matches, `${where}.matches`);
      check = { kind, resource: value, jsonpath, equals, contains, matches };
      name = `${value} ${jsonpath} ${equals != null ? `is ${equals}` : contains != null ? `contains ${contains}` : `matches ${matches}`}`;
      break;
    }
    case "http":
      check = { kind, url: value, status: num(raw.status, `${where}.status`, 200), contains: optStr(raw.contains, `${where}.contains`) };
      name = `${value} answers`;
      break;
    case "run": {
      const matches = optStr(raw.matches ?? expect.matches, `${where}.expect.matches`);
      if (matches != null) regex(matches, `${where}.expect.matches`);
      check = {
        kind,
        command: value,
        exitCode: num(raw.exitCode ?? expect.exitCode, `${where}.expect.exitCode`, 0),
        contains: optStr(raw.contains ?? expect.contains, `${where}.expect.contains`),
        matches,
      };
      name = value;
      break;
    }
  }
  return { ...check, ...common, name: optStr(raw.name, `${where}.name`) ?? name };
}

function regex(source: string, where: string): RegExp {
  try {
    return new RegExp(source);
  } catch (e) {
    throw new ConfigError(`${where}: not a valid regular expression (${(e as Error).message})`);
  }
}

/** Parse and check an exercise. Throws ConfigError with where the problem is. */
export function parseExercise(text: string): Exercise {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new ConfigError(`The exercise is not valid YAML: ${(e as Error).message}`);
  }
  if (!isObj(raw)) throw new ConfigError("The exercise should be a YAML mapping (title, setup, checks, ...)");
  const namespace = optStr(raw.namespace, "namespace") ?? "default";
  let nodes: NodeSpec[] | null = null;
  if (raw.nodes != null) {
    nodes = parseNodes(str(raw.nodes, "nodes"));
    if (!nodes) throw new ConfigError('nodes: use the launcher\'s format, like "cp:2:2048" or "cp:2:2048,w:2:1024"');
  }
  let addons = NO_ADDONS;
  if (raw.addons != null) {
    const names = typeof raw.addons === "string" ? raw.addons.split(",") : list(raw.addons, "addons").map((a, i) => str(a, `addons[${i}]`));
    const parsed = parseAddons(names);
    if (parsed.unknown !== undefined) throw new ConfigError(`addons: unknown add-on "${parsed.unknown}" (use ${ADDONS.map((d) => d.name).join(", ")})`);
    addons = parsed.addons;
  }
  const images = list(raw.images, "images").map((d, i): ImageDisk => {
    if (typeof d === "string" && d.trim()) return { url: d.trim() };
    if (isObj(d) && d.url != null) {
      const nodes = d.nodes == null ? undefined : typeof d.nodes === "string" ? d.nodes.split(",").map((n) => n.trim()) : list(d.nodes, `images[${i}].nodes`).map((n, j) => str(n, `images[${i}].nodes[${j}]`));
      return { url: str(d.url, `images[${i}].url`), nodes };
    }
    throw new ConfigError(`images[${i}]: expected a URL or { url, nodes }`);
  });
  const setup = isObj(raw.setup) ? raw.setup : {};
  const manifests = list(setup.manifests, "setup.manifests").map((m, i): Manifest => {
    if (typeof m === "string") return m;
    if (isObj(m) && m.url != null) return { url: str(m.url, `setup.manifests[${i}].url`) };
    if (isObj(m)) return JSON.stringify(m); // a manifest written as YAML structure: kubectl takes JSON too
    throw new ConfigError(`setup.manifests[${i}]: expected YAML text or { url: ... }`);
  });
  const validate = isObj(raw.validate) ? raw.validate : {};
  const checks = list(raw.checks, "checks").map((c, i) => parseCheck(c, `checks[${i}]`, namespace));
  return {
    title: optStr(raw.title, "title") ?? "Kubernetes exercise",
    description: optStr(raw.description, "description"),
    nodes,
    addons,
    demo: raw.demo === true,
    images,
    registry: optStr(raw.registry, "registry"),
    egress: raw.egress !== false,
    setup: {
      manifests,
      run: list(setup.run, "setup.run").map((r, i) => str(r, `setup.run[${i}]`)),
      ready: list(setup.ready, "setup.ready").map((c, i) => parseCheck(c, `setup.ready[${i}]`, namespace)),
      timeout: num(setup.timeout, "setup.timeout", 300),
    },
    validate: { label: optStr(validate.label, "validate.label") ?? "Check my work" },
    checks,
  };
}
