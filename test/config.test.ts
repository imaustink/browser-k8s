import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkCluster,
  formatAddons,
  formatNodes,
  LARGE_MEMORY_MAX_MIB,
  MAX_NODES,
  memoryChoices,
  NO_ADDONS,
  normalizeNode,
  orderNodes,
  parseAddons,
  parseNodes,
  type NodeSpec,
} from "../src/config";
import { memoryFallbacks, planNodes } from "../src/k8s";

const cp = (cpus = 2, memoryMiB = 2048): NodeSpec => ({ role: "server", cpus, memoryMiB });
const w = (cpus = 2, memoryMiB = 1024): NodeSpec => ({ role: "agent", cpus, memoryMiB });

describe("parseNodes and formatNodes", () => {
  it("round-trips the launcher's URL format", () => {
    const nodes = [cp(2, 2048), w(2, 1024), w(4, 3072)];
    const text = formatNodes(nodes);
    expect(text).toBe("cp:2:2048,w:2:1024,w:4:3072");
    expect(parseNodes(text)).toEqual(nodes);
  });

  it("puts control-plane nodes first", () => {
    expect(parseNodes("w:2:1024,cp:2:2048")).toEqual([cp(), w()]);
  });

  it("snaps CPUs and memory to the launcher's choices", () => {
    expect(parseNodes("cp:5:2000")).toEqual([cp(4, 2048)]);
    expect(parseNodes("w:100:99999")).toEqual([w(8, 4096)]);
  });

  it("allows up to 16 GiB a node where the wasm64 kernel runs", () => {
    expect(parseNodes("cp:2:8192,w:2:99999", LARGE_MEMORY_MAX_MIB)).toEqual([cp(2, 8192), w(2, 16384)]);
    expect(parseNodes("cp:2:8192")).toEqual([cp(2, 4096)]);
  });

  it(`keeps at most ${MAX_NODES} nodes`, () => {
    expect(parseNodes(Array(MAX_NODES + 3).fill("w:2:1024").concat("cp:2:2048").join(","))).toHaveLength(MAX_NODES);
  });

  it("rejects anything malformed", () => {
    for (const bad of ["", "cp", "cp:2", "x:2:1024", "cp:two:2048", "cp:2:2048,", "cp:2:2048;w:2:1024"]) {
      expect(parseNodes(bad), bad).toBeNull();
    }
  });

  it("tolerates spaces around nodes", () => {
    expect(parseNodes(" cp:2:2048 , w:2:1024 ")).toEqual([cp(), w()]);
  });
});

describe("parseAddons and formatAddons", () => {
  const only = (a: Partial<typeof NO_ADDONS>) => ({ ...NO_ADDONS, ...a });

  it("round-trips the URL format, and is empty for none", () => {
    expect(formatAddons(NO_ADDONS)).toBe("");
    expect(formatAddons(only({ loadBalancer: true }))).toBe("loadbalancer");
    expect(parseAddons(["loadbalancer"]).addons).toEqual(only({ loadBalancer: true }));
    expect(parseAddons([]).addons).toEqual(NO_ADDONS);
    const all = only({ loadBalancer: true, ingress: true, gateway: true, metrics: true, storage: true });
    expect(formatAddons(all)).toBe("loadbalancer,ingress,gateway,metrics,storage");
    expect(parseAddons(formatAddons(all).split(",")).addons).toEqual(all);
  });

  it("turns the load balancer on with Ingress or the Gateway API, and nothing else does", () => {
    expect(parseAddons(["ingress"]).addons).toEqual(only({ loadBalancer: true, ingress: true }));
    expect(parseAddons(["gateway"]).addons).toEqual(only({ loadBalancer: true, gateway: true }));
    expect(formatAddons(only({ ingress: true }))).toBe("loadbalancer,ingress");
    expect(parseAddons(["metrics", "storage"]).addons).toEqual(only({ metrics: true, storage: true }));
  });

  it("ignores case, spaces and empty names, and reports the first unknown one", () => {
    expect(parseAddons([" Ingress ", ""]).addons.ingress).toBe(true);
    expect(parseAddons(["ingress", "metallb", "x"]).unknown).toBe("metallb");
  });
});

describe("normalizeNode and orderNodes", () => {
  it("gives a control-plane node at least 1.5 GiB", () => {
    expect(normalizeNode(cp(2, 512)).memoryMiB).toBe(1536);
    expect(normalizeNode(w(2, 512)).memoryMiB).toBe(1024);
  });

  it("offers sizes past 4 GiB only up to the ceiling it is given", () => {
    expect(memoryChoices("server")).toEqual([1536, 2048, 3072, 4096]);
    expect(memoryChoices("agent", LARGE_MEMORY_MAX_MIB)).toEqual([1024, 1536, 2048, 3072, 4096, 6144, 8192, 12288, 16384]);
    expect(normalizeNode(w(2, 7000), LARGE_MEMORY_MAX_MIB).memoryMiB).toBe(6144);
  });

  it("falls back from a large node through smaller sizes", () => {
    expect(memoryFallbacks(16384)).toEqual([8192, 4096, 1536, 1024]);
    expect(memoryFallbacks(4096)).toEqual([1536, 1024]);
    expect(memoryFallbacks(1024)).toEqual([]);
  });

  it("orders without losing nodes", () => {
    const nodes = [w(3), cp(4), w(2), cp(2)];
    expect(orderNodes(nodes)).toEqual([cp(4), cp(2), w(3), w(2)]);
  });
});

describe("planNodes", () => {
  it("names and addresses control-plane nodes first", () => {
    const plan = planNodes([w(), cp(), w(), cp()]);
    expect(plan.map((n) => [n.name, n.ip, n.role])).toEqual([
      ["control-plane-1", "10.99.0.1", "server"],
      ["control-plane-2", "10.99.0.2", "server"],
      ["worker-1", "10.99.0.3", "agent"],
      ["worker-2", "10.99.0.4", "agent"],
    ]);
    expect(plan.every((n) => n.state === "booting")).toBe(true);
  });
});

describe("checkCluster", () => {
  afterEach(() => vi.unstubAllGlobals());
  const host = (hardwareConcurrency: number, deviceMemory?: number) =>
    vi.stubGlobal("navigator", { hardwareConcurrency, deviceMemory });

  it("needs a control-plane node", () => {
    host(16);
    expect(checkCluster([w()]).errors).toEqual(["A cluster needs at least one control-plane node."]);
    expect(checkCluster([cp()]).errors).toEqual([]);
  });

  it(`refuses more than ${MAX_NODES} nodes`, () => {
    host(64);
    expect(checkCluster([cp(), ...Array(MAX_NODES).fill(w())]).errors).toContain(`At most ${MAX_NODES} nodes.`);
  });

  it("warns about two control-plane nodes, and even numbers above three", () => {
    host(64);
    expect(checkCluster([cp(), cp()]).warnings.join()).toMatch(/etcd needs a majority/);
    expect(checkCluster([cp(), cp(), cp()]).warnings).toEqual([]);
    expect(checkCluster([cp(), cp(), cp(), cp()]).warnings.join()).toMatch(/odd number/);
  });

  it("warns when the virtual CPUs outnumber the device's cores", () => {
    host(4);
    expect(checkCluster([cp(4), w(2)]).warnings.join()).toMatch(/6 virtual CPUs on a device with 4 cores/);
    expect(checkCluster([cp(4)]).warnings).toEqual([]);
  });

  it("warns about memory: against a small device, or past 8 GiB", () => {
    host(64, 4);
    expect(checkCluster([cp(2, 2048), w(2, 1024)]).warnings.join()).toMatch(/about 4 GB of memory/);
    host(64);
    expect(checkCluster([cp(2, 4096), w(2, 4096), w(2, 2048)]).warnings.join()).toMatch(/up to 10 GiB/);
    expect(checkCluster([cp(2, 4096), w(2, 4096)]).warnings).toEqual([]);
  });
});
