> **Historical.** This is the original design, from before the project ran a
> real node: v86 (x86 emulation) and a stripped control plane. browser-k8s now
> runs k3s on unkernel (Linux compiled to WebAssembly); see
> [docs/how-it-works.md](docs/how-it-works.md).

# Plan: K8s Control Plane in the Browser via v86 + Stripped k3s

## Goal

Run a real (but gutted) Kubernetes API server inside a browser tab using x86 Linux emulation (v86), giving users a functional `kubectl` experience without any server-side infrastructure.

Pods do not actually execute containers. The control plane responds to real API calls. The illusion holds for ~80% of typical training exercises.

---

## Architecture Overview

```
Browser Tab
├── v86 (x86 emulator, WASM)
│   └── Alpine Linux (minimal, ~50MB)
│       ├── kube-apiserver (static binary)
│       ├── fake-etcd shim (bbolt or in-process store)
│       └── node-faker (spoofs kubelet heartbeats + pod status)
├── xterm.js (terminal UI)
├── 9P filesystem bridge (host ↔ guest file sharing)
└── SharedArrayBuffer (performance-critical, requires COOP/COEP headers)
```

The user types `kubectl` commands in xterm.js. Those run inside the Alpine guest. The API server responds. A small Go sidecar (`node-faker`) pretends to be a kubelet and advances pod phases so things don't just sit Pending forever.

---

## Components

### 1. v86 Emulator

- Repo: https://github.com/copy/v86
- Emulates x86-32/64 in WASM
- Boots a real Linux kernel from a disk image
- Requires `SharedArrayBuffer` → page must be served with:
  ```
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  ```
- Performance ceiling: roughly 100–300 MHz effective clock. Slow, but usable for CLI interactions that aren't CPU-bound.

### 2. Base Linux Image

Use Alpine Linux (musl libc, busybox). Target image size: under 100MB compressed.

Strip to bare minimum:
- No init system beyond what v86 needs to boot
- No package manager at runtime (bake everything in)
- Static binaries only — avoids shared library hell

Build the disk image with:
```bash
# Use docker to build a minimal rootfs, then convert to raw disk image
docker export $(docker create alpine) | \
  docker run --rm -i -v $(pwd):/out alpine \
  sh -c "cat > /tmp/rootfs.tar && ... dd/mkfs/mount dance ..."
```

Or use a tool like `virt-make-fs` / `genimage` for a cleaner pipeline.

### 3. kube-apiserver (Standalone)

Normal k3s/k8s requires etcd. The trick is replacing etcd with something lighter.

**Option A: Use k3s with SQLite backend**
k3s supports SQLite instead of etcd. Compiled binary is ~60MB. Boot time inside v86 will be slow (~30–60s) but only happens once per session.

```bash
k3s server \
  --disable-agent \
  --disable traefik \
  --disable servicelb \
  --disable metrics-server \
  --disable coredns \
  --disable local-storage \
  --no-deploy=true
```

**Option B: Standalone kube-apiserver + kine**
[kine](https://github.com/k3s-io/kine) is a shim that makes kube-apiserver talk to SQLite/Postgres/MySQL instead of etcd. Use kine + kube-apiserver directly, skip the rest of k3s entirely.

```bash
kine --endpoint sqlite:///var/lib/kine/kine.db &
kube-apiserver \
  --etcd-servers=http://localhost:2379 \  # kine listens here
  --service-cluster-ip-range=10.96.0.0/12 \
  --authorization-mode=AlwaysAllow \
  --anonymous-auth=true \
  ...
```

This is leaner and boots faster. Recommended.

### 4. node-faker (Fake Kubelet)

Without a real kubelet, pods stay in `Pending` forever. Write a small Go program that:

1. Registers a fake Node with the API server (status: Ready)
2. Watches for new Pods assigned to that node
3. Advances pod phase: `Pending → Running → (if completed) Succeeded`
4. Injects fake container statuses and fake log output

This is ~200–300 lines of Go using `client-go`. Compile to a static Linux binary and bake into the image.

Fake log output can be templated per image name:
```go
var fakeLogs = map[string]string{
  "nginx":  "nginx: started on port 80",
  "redis":  "Ready to accept connections",
  "default": "Container started.",
}
```

### 5. kubectl

Include a static `kubectl` binary in the image. Users interact with it normally. No changes needed — it just talks to the local kube-apiserver.

Optionally alias it and inject a training shim:
```sh
alias kubectl='kubectl-shim'
```

The shim can intercept commands, validate against exercise objectives, and print hints.

### 6. xterm.js Frontend

Use xterm.js to render the terminal. Connect to the v86 serial console (v86 exposes a serial port as a JS event emitter).

```js
const term = new Terminal();
term.open(document.getElementById('terminal'));

v86.add_listener("serial0-output-byte", (byte) => {
  term.write(String.fromCharCode(byte));
});

term.onData((data) => {
  for (const char of data) {
    v86.bus.send("serial0-input-byte", char.charCodeAt(0));
  }
});
```

### 7. State Persistence

v86 supports saving/restoring machine state as a binary blob. Use this to:

- **Pre-boot snapshot**: Boot the VM once during build, save state after kube-apiserver is ready. Load this snapshot on page load instead of cold-booting. Reduces startup from ~60s to ~3–5s.
- **Exercise checkpoints**: Save state after setup steps so users can resume or reset.

Store snapshots in IndexedDB (can hold several hundred MB).

---

## Build Pipeline

```
1. Build node-faker binary (Go, static, linux/amd64)
2. Build Alpine rootfs
   ├── Install: kube-apiserver, kine, kubectl, node-faker
   ├── Configure: startup scripts, kubeconfig pointing to localhost
   └── Bake in: exercise scripts, hint system
3. Create raw disk image from rootfs
4. Boot in v86, wait for kube-apiserver ready
5. Save v86 state snapshot → store as preboot.bin
6. Ship: v86.wasm + disk image + preboot.bin + xterm frontend
```

---

## Performance Expectations

| Operation | Expected time |
|---|---|
| Cold boot (no snapshot) | 45–90 seconds |
| Boot from snapshot | 3–8 seconds |
| `kubectl get pods` response | 1–4 seconds |
| `kubectl apply -f` | 2–6 seconds |
| Pod reaching Running phase (via node-faker) | 3–10 seconds |

These are rough estimates. v86 performance varies significantly by host hardware. M-series Macs and modern x86 laptops will be on the faster end.

---

## Known Limitations

- No actual container execution — `kubectl exec` will fail or need to be faked
- `kubectl port-forward` won't work (no real network stack bridging to host)
- etcd watch performance through kine+SQLite may be sluggish under load
- SharedArrayBuffer requirement means you control the serving headers (not compatible with arbitrary CDN setups without configuration)
- Image downloads (`kubectl run nginx --image=nginx`) need to be intercepted — the fake kubelet should accept any image name without actually pulling

---

## What Works Well for Training

- `kubectl apply`, `get`, `describe`, `delete`, `explain`
- Namespace operations
- RBAC (`kubectl auth can-i`, roles, bindings)
- ConfigMaps, Secrets, Services (objects stored, not functional)
- Deployments, ReplicaSets (control loop runs, pods get faked to Running)
- `kubectl rollout`, `kubectl scale`
- Resource limits/requests (stored and visible, not enforced)
- Most CRD/operator conceptual exercises

---

## References

- v86: https://github.com/copy/v86
- kine: https://github.com/k3s-io/kine
- k3s `--disable-agent`: https://docs.k3s.io/cli/server
- Prior art (kube-apiserver in browser): https://github.com/tnqn/kube-apiserver-in-browser
- xterm.js: https://xtermjs.org
- client-go (for node-faker): https://github.com/kubernetes/client-go