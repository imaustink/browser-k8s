import { describe, expect, it } from "vitest";
import { parseK8s } from "../src/telemetry";

const OUT = `control-plane-1   10.42.0.0/24   7.3.8+   v1.37.2+k3s1   Debian GNU/Linux 13 (trixie)
worker-1          10.42.1.0/24   7.3.8+   v1.37.2+k3s1   Debian GNU/Linux 13 (trixie)
---
default       web-694f997f9f-cfscf     control-plane-1   10.42.0.3   Running
kube-system   coredns-577d995dff-lsx4h control-plane-1   10.42.0.2   Running
default       web-694f997f9f-m6gn1     worker-1          <none>      Pending
---
default       kubernetes   10.43.0.1      443   <none>
default       web          10.43.179.51   80    30080
`;

describe("parseK8s", () => {
  const k = parseK8s(OUT, 42);

  it("reads the nodes, keeping the OS name whole", () => {
    expect(k.nodes).toEqual([
      { name: "control-plane-1", podCIDR: "10.42.0.0/24", kernel: "7.3.8+", kubelet: "v1.37.2+k3s1", os: "Debian GNU/Linux 13 (trixie)" },
      { name: "worker-1", podCIDR: "10.42.1.0/24", kernel: "7.3.8+", kubelet: "v1.37.2+k3s1", os: "Debian GNU/Linux 13 (trixie)" },
    ]);
  });

  it("reads the Pods", () => {
    expect(k.pods).toHaveLength(3);
    expect(k.pods[2]).toEqual({ namespace: "default", name: "web-694f997f9f-m6gn1", node: "worker-1", ip: "<none>", phase: "Pending" });
  });

  it("writes a NodePort as port:nodePort", () => {
    expect(k.services.map((s) => [s.name, s.clusterIP, s.ports])).toEqual([
      ["kubernetes", "10.43.0.1", "443"],
      ["web", "10.43.179.51", "80:30080"],
    ]);
    expect(k.at).toBe(42);
  });

  it("copes with empty output", () => {
    expect(parseK8s("", 1)).toEqual({ nodes: [], pods: [], services: [], at: 1 });
    expect(parseK8s("---\n---\n", 1).pods).toEqual([]);
  });
});
