// Run a check against the cluster: each form becomes a shell command on a node
// (kubectl or curl, which every node has), and its output decides.

import type { Cluster } from "../k8s";
import type { CheckSpec } from "./config";

export interface CheckResult {
  name: string;
  passed: boolean;
  /** Why it failed (or what it saw), in a line or two. */
  detail: string;
  hint?: string;
}

/** Quote for sh. */
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

const ns = (c: CheckSpec): string => `-n ${q(c.namespace)}`;

const tail = (text: string, lines = 4): string => text.trim().split("\n").slice(-lines).join("\n");

interface Plan {
  script: string;
  judge(out: string, err: string, code: number): { passed: boolean; detail: string };
}

function plan(c: CheckSpec): Plan {
  switch (c.kind) {
    case "exists":
      return {
        script: `kubectl get ${q(c.resource)} ${ns(c)} -o name`,
        judge: (out, err, code) =>
          code === 0 ? { passed: true, detail: out.trim() } : { passed: false, detail: tail(err) || `${c.resource} not found in ${c.namespace}` },
      };
    case "rollout":
      return {
        script: `kubectl rollout status ${q(c.resource)} ${ns(c)} --timeout=${Math.max(1, c.timeout - 2)}s`,
        judge: (out, err, code) => ({ passed: code === 0, detail: tail(code === 0 ? out : err || out) }),
      };
    case "pods":
      return {
        // One line per Pod: its name, and True when its Ready condition is.
        script: `kubectl get pods ${ns(c)} -l ${q(c.selector)} -o jsonpath='{range .items[*]}{.metadata.name}{" "}{range .status.conditions[?(@.type=="Ready")]}{.status}{end}{"\\n"}{end}'`,
        judge: (out, err, code) => {
          if (code !== 0) return { passed: false, detail: tail(err) };
          const pods = out.trim().split("\n").filter(Boolean);
          const ready = pods.filter((l) => l.endsWith(" True")).length;
          return {
            passed: ready >= c.count,
            detail: pods.length ? `${ready} of ${pods.length} Pods with ${c.selector} are Ready (need ${c.count})` : `no Pods with ${c.selector} in ${c.namespace}`,
          };
        },
      };
    case "field":
      return {
        script: `kubectl get ${q(c.resource)} ${ns(c)} -o jsonpath=${q(c.jsonpath)}`,
        judge: (out, err, code) => {
          if (code !== 0) return { passed: false, detail: tail(err) };
          const got = out.trim();
          const passed =
            c.equals != null ? got === c.equals.trim() : c.contains != null ? got.includes(c.contains) : new RegExp(c.matches as string).test(got);
          const want = c.equals != null ? `"${c.equals}"` : c.contains != null ? `something containing "${c.contains}"` : `a match for /${c.matches}/`;
          return { passed, detail: passed ? `${c.jsonpath} is "${got}"` : `${c.jsonpath} is "${got || "(empty)"}", expected ${want}` };
        },
      };
    case "http":
      return {
        // The body, then the status code on a line of its own.
        script: `curl -sS -m ${Math.max(1, c.timeout - 2)} -w '\\n%{http_code}' -- ${q(c.url)}`,
        judge: (out, err, code) => {
          if (code !== 0) return { passed: false, detail: tail(err) || `curl exited ${code}` };
          const i = out.lastIndexOf("\n");
          const status = Number(out.slice(i + 1));
          const body = out.slice(0, i);
          if (status !== c.status) return { passed: false, detail: `${c.url} answered HTTP ${status}, expected ${c.status}` };
          if (c.contains != null && !body.includes(c.contains)) return { passed: false, detail: `the response doesn't contain "${c.contains}"` };
          return { passed: true, detail: `HTTP ${status}` };
        },
      };
    case "run":
      return {
        script: c.command,
        judge: (out, err, code) => {
          const both = out + err;
          if (code !== c.exitCode) return { passed: false, detail: tail(both) || `exited ${code}, expected ${c.exitCode}` };
          if (c.contains != null && !both.includes(c.contains)) return { passed: false, detail: `the output doesn't contain "${c.contains}"` };
          if (c.matches != null && !new RegExp(c.matches).test(both)) return { passed: false, detail: `the output doesn't match /${c.matches}/` };
          return { passed: true, detail: tail(both, 2) };
        },
      };
  }
}

/** Run one check. Never throws: a node that can't run it is a failed check. */
export async function runCheck(cluster: Cluster, c: CheckSpec): Promise<CheckResult> {
  const node = c.node ? cluster.nodes.find((n) => n.name === c.node) : cluster.nodes[0];
  const base = { name: c.name, hint: c.hint };
  if (!node?.guest) return { ...base, passed: false, detail: c.node ? `no node called ${c.node}` : "the cluster isn't running" };
  const p = plan(c);
  try {
    const r = await withTimeout(
      node.guest.exec("sh", ["-c", p.script], { user: "root" }),
      (c.timeout + 5) * 1000,
    );
    return { ...base, ...p.judge(r.stdout, r.stderr, r.exitCode ?? -1) };
  } catch (e) {
    return { ...base, passed: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer after ${Math.round(ms / 1000)} s`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}
