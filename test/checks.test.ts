import { afterEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../src/exercise/checks";
import { parseExercise, type CheckSpec } from "../src/exercise/config";
import type { Cluster } from "../src/k8s";

interface Ran {
  node: string;
  script: string;
}

/** A cluster whose nodes answer every exec with `reply`, and record what ran. */
function cluster(reply: (script: string) => { stdout?: string; stderr?: string; exitCode?: number } | Promise<never>, names = ["control-plane-1", "worker-1"]) {
  const ran: Ran[] = [];
  const nodes = names.map((name) => ({
    name,
    guest: {
      exec: async (cmd: string, args: string[]) => {
        expect(cmd).toBe("sh");
        ran.push({ node: name, script: args[1] });
        const r = await reply(args[1]);
        return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.exitCode ?? 0 };
      },
    },
  }));
  return { c: { nodes } as unknown as Cluster, ran };
}

const check = (yaml: string): CheckSpec => parseExercise(`checks:\n${yaml.replace(/^/gm, "  ")}`).checks[0];

describe("runCheck", () => {
  afterEach(() => vi.useRealTimers());

  it("exists: kubectl get, in the check's namespace", async () => {
    const { c, ran } = cluster(() => ({ stdout: "deployment.apps/web\n" }));
    const r = await runCheck(c, check("- exists: deployment/web\n  namespace: lab"));
    expect(ran).toEqual([{ node: "control-plane-1", script: "kubectl get 'deployment/web' -n 'lab' -o name" }]);
    expect(r).toMatchObject({ passed: true, detail: "deployment.apps/web" });
  });

  it("exists: fails with kubectl's error", async () => {
    const { c } = cluster(() => ({ stderr: 'Error from server (NotFound): deployments.apps "web" not found\n', exitCode: 1 }));
    const r = await runCheck(c, check("- exists: deployment/web\n  hint: create it"));
    expect(r).toEqual({ name: "deployment/web exists", passed: false, detail: 'Error from server (NotFound): deployments.apps "web" not found', hint: "create it" });
  });

  it("rollout: waits inside the check's timeout", async () => {
    const { c, ran } = cluster(() => ({ stdout: 'deployment "web" successfully rolled out\n' }));
    const r = await runCheck(c, check("- rollout: deployment/web\n  timeout: 30"));
    expect(ran[0].script).toBe("kubectl rollout status 'deployment/web' -n 'default' --timeout=28s");
    expect(r.passed).toBe(true);
  });

  it("pods: counts the Ready ones", async () => {
    const out = "web-a True\nweb-b False\nweb-c True\n";
    const { c } = cluster(() => ({ stdout: out }));
    expect(await runCheck(c, check("- pods: app=web\n  count: 2"))).toMatchObject({ passed: true, detail: "2 of 3 Pods with app=web are Ready (need 2)" });
    expect(await runCheck(c, check("- pods: app=web\n  count: 3"))).toMatchObject({ passed: false });
    const none = cluster(() => ({ stdout: "" }));
    expect(await runCheck(none.c, check("- pods: app=web"))).toMatchObject({ passed: false, detail: "no Pods with app=web in default" });
  });

  it("field: equals, contains and matches", async () => {
    const { c, ran } = cluster(() => ({ stdout: "3" }));
    expect(await runCheck(c, check("- field: deployment/web\n  jsonpath: '{.status.readyReplicas}'\n  equals: 3"))).toMatchObject({ passed: true });
    expect(ran[0].script).toBe("kubectl get 'deployment/web' -n 'default' -o jsonpath='{.status.readyReplicas}'");
    expect(await runCheck(c, check("- field: d/w\n  jsonpath: '{.x}'\n  equals: 2"))).toMatchObject({ passed: false, detail: '{.x} is "3", expected "2"' });
    expect(await runCheck(c, check("- field: d/w\n  jsonpath: '{.x}'\n  matches: '^[0-9]$'"))).toMatchObject({ passed: true });
    const empty = cluster(() => ({ stdout: "" }));
    expect(await runCheck(empty.c, check("- field: d/w\n  jsonpath: '{.x}'\n  contains: a"))).toMatchObject({ passed: false, detail: '{.x} is "(empty)", expected something containing "a"' });
  });

  it("quotes what it passes to the shell", async () => {
    const { c, ran } = cluster(() => ({ stdout: "x" }));
    await runCheck(c, check(`- field: "d/it's"\n  jsonpath: "{.a}"\n  equals: x`));
    expect(ran[0].script).toBe(`kubectl get 'd/it'\\''s' -n 'default' -o jsonpath='{.a}'`);
  });

  it("http: the status, then the body", async () => {
    const { c, ran } = cluster(() => ({ stdout: "<h1>Welcome to nginx</h1>\n200" }));
    expect(await runCheck(c, check("- http: http://web\n  contains: Welcome"))).toMatchObject({ passed: true, detail: "HTTP 200" });
    expect(ran[0].script).toBe("curl -sS -m 18 -w '\\n%{http_code}' -- 'http://web'");
    expect(await runCheck(c, check("- http: http://web\n  status: 404"))).toMatchObject({ passed: false, detail: "http://web answered HTTP 200, expected 404" });
    expect(await runCheck(c, check("- http: http://web\n  contains: Apache"))).toMatchObject({ passed: false, detail: `the response doesn't contain "Apache"` });
    const down = cluster(() => ({ stderr: "curl: (7) Failed to connect\n", exitCode: 7 }));
    expect(await runCheck(down.c, check("- http: http://web"))).toMatchObject({ passed: false, detail: "curl: (7) Failed to connect" });
  });

  it("run: exit code and output", async () => {
    const { c } = cluster((s) => (s.startsWith("false") ? { exitCode: 1, stderr: "nope\n" } : { stdout: "Ready\n" }));
    expect(await runCheck(c, check("- run: kubectl get nodes\n  expect: { contains: Ready }"))).toMatchObject({ passed: true });
    expect(await runCheck(c, check("- run: false"))).toMatchObject({ passed: false, detail: "nope" });
    expect(await runCheck(c, check("- run: false\n  expect: { exitCode: 1 }"))).toMatchObject({ passed: true });
    expect(await runCheck(c, check("- run: x\n  expect: { matches: '^NotReady' }"))).toMatchObject({ passed: false, detail: "the output doesn't match /^NotReady/" });
  });

  it("runs on the node the check names", async () => {
    const { c, ran } = cluster(() => ({}));
    await runCheck(c, check("- run: hostname\n  node: worker-1"));
    expect(ran[0].node).toBe("worker-1");
    expect(await runCheck(c, check("- run: hostname\n  node: worker-9"))).toMatchObject({ passed: false, detail: "no node called worker-9" });
  });

  it("fails, without throwing, when the node does", async () => {
    const { c } = cluster(() => Promise.reject(new Error("vsock reset")));
    expect(await runCheck(c, check("- run: x"))).toMatchObject({ passed: false, detail: "vsock reset" });
    expect(await runCheck({ nodes: [] } as unknown as Cluster, check("- run: x"))).toMatchObject({ passed: false, detail: "the cluster isn't running" });
  });

  it("gives up on a node that doesn't answer", async () => {
    vi.useFakeTimers();
    const { c } = cluster(() => new Promise<never>(() => {}));
    const r = runCheck(c, check("- run: sleep 999\n  timeout: 5"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await r).toMatchObject({ passed: false, detail: "no answer after 10 s" });
  });
});
