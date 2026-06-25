# browser-k8s: How It Works & What We Learned

A real Kubernetes cluster — control plane **and** a real container-running node —
booting unattended inside a single browser tab. No backend, no remote VM. The
whole thing runs on an x86 PC emulated in WebAssembly, and the containers are
genuinely created by real `containerd` + `runc`.

This document explains how the pieces fit together and the (many) things we
learned getting a real `kubelet` to run real containers on an emulated 386.

---

## 1. The big picture

```mermaid
flowchart TB
    subgraph Browser["Browser tab (crossOriginIsolated)"]
        UI["Vite + TypeScript UI<br/>xterm.js terminal"]
        subgraph v86["v86 — x86 PC emulated in WASM"]
            subgraph VM["Alpine Linux i686 guest"]
                init["guest-init.sh (boot script)"]
                subgraph CP["Control plane (127.0.0.1)"]
                    kine["kine<br/>(etcd API over SQLite)"]
                    api["kube-apiserver"]
                    cm["kube-controller-manager"]
                    sched["kube-scheduler"]
                end
                subgraph Node["Real node"]
                    kubelet["kubelet"]
                    containerd["containerd + runc"]
                    cni["CNI bridge (cni0)"]
                    pods["Pods<br/>(pause + busybox)"]
                end
            end
        end
    end

    UI -->|"serial console (ttyS0)"| VM
    init --> kine --> api
    api --> cm
    api --> sched
    api --> kubelet
    kubelet --> containerd --> pods
    cni --> pods
```

Everything above the browser line is ordinary, unmodified Kubernetes — just
compiled for 32-bit x86 and wired together by a single shell script.

---

## 2. The host side (what runs in the browser, not the VM)

The "outer" app is a small TypeScript + Vite project that does three things:

1. **Hosts [v86](https://github.com/copy/v86)** — a 32-bit x86 emulator compiled
   to WebAssembly. It emulates a whole PC: CPU, memory, serial port, virtio
   devices.
2. **Renders a terminal** with xterm.js, wired to the emulated machine's serial
   console (`ttyS0`). What you type goes to a real Linux shell inside the VM.
3. **Serves itself with COOP/COEP headers** so the page is `crossOriginIsolated`,
   which is required to use `SharedArrayBuffer` — v86 needs it for performance.

Key files:

- [src/emulator.ts](../src/emulator.ts) — constructs and boots the v86 machine.
- [src/config.ts](../src/config.ts) — emulator config (RAM size, boot mode, kernel cmdline).
- [server/server.mjs](../server/server.mjs) — zero-dependency static server that sets the isolation headers in production.
- [scripts/setup-assets.mjs](../scripts/setup-assets.mjs) — stages the v86 runtime + BIOS blobs into `public/`.

### v86 gotchas we hit

- The npm `v86` package is `0.5.x` (not the older `0.4.x`). It ships
  `build/libv86.js` (a classic script that defines a global `V86`) and
  `build/v86.wasm`, but **not** the BIOS blobs. We fetch `seabios.bin` /
  `vgabios.bin` from the v86 GitHub `master` branch (tagged refs 404).
- v86 must be loaded via a classic `<script>` using the global `V86` — bundling
  it as ESM doesn't work cleanly, so Vite is told to exclude it from
  optimization.
- No `SharedArrayBuffer` → no v86. That's why the COOP/COEP isolation headers
  are non-negotiable.

---

## 3. Booting a real Linux inside the tab (the 9p trick)

Instead of shipping a disk image, the guest filesystem is served as **plain
files over HTTP** and mounted by the guest over **9p** (a network filesystem
that v86 emulates via virtio).

The build produces, from an Alpine Docker image:

- `public/images/v86-k8s/fs.json` — a manifest of every file (path, size, mode, content hash).
- `public/images/v86-k8s/rootfs-flat/` — the file contents, content-addressed as `sha256[:8].bin.zst` (zstd-compressed).

v86 is configured with:

```
filesystem: { baseurl, basefs }   // serve the 9p root from those files
bzimage_initrd_from_filesystem: true   // pull kernel + initrd from /boot in the rootfs
```

and a kernel command line of:

```
console=ttyS0 rw root=host9p rootfstype=9p rootflags=trans=virtio,cache=loose modules=virtio_pci tsc=reliable
```

The browser only downloads the files it actually touches, so boot is reasonably
quick despite the rootfs being a few hundred MB.

The image is built by [build/v86-image/build-v86-image.sh](../build/v86-image/build-v86-image.sh),
which `docker build --platform linux/386`s [the Dockerfile](../build/v86-image/Dockerfile),
exports the rootfs, then runs `tools/fs2json.py` + `tools/copy-to-sha256.py`
(pure-stdlib Python; the `--zstd` path needs Python 3.14+).

> **Why Alpine `linux-virt`?** It's a small kernel with the virtio + 9p drivers
> v86 needs. `mkinitfs -F "base virtio 9p"` bakes those modules into the initrd
> so the 9p root can be mounted at boot.

---

## 4. The control plane

A single boot script, [build/guest-init.sh](../build/guest-init.sh), brings the
whole cluster up in order. It is **shared** between the amd64 Docker test path
and the v86 path, so every line has to be safe in both.

Boot sequence:

1. **Networking + hostname.** v86's Alpine doesn't start networking, so loopback
   is **down** — and the entire control plane talks over `127.0.0.1`. We bring
   `lo` up and set a valid hostname (the apiserver rejects `(none)` as a Lease
   label).
2. **PKI + token.** One-time self-signed serving cert, a service-account
   keypair, and a single static admin bearer token.
3. **kine** — presents an etcd API backed by a local SQLite file. This is the
   cluster's datastore (the same trick k3s uses).
4. **kube-apiserver** — `--authorization-mode=AlwaysAllow` + the static admin
   token, `--endpoint-reconciler-type=none` (single node).
5. **kube-controller-manager** — runs the controllers that turn Deployments /
   Jobs / etc. into Pods.
6. **kube-scheduler** — assigns Pods to the node.
7. **The node** — the real kubelet + containerd (below).

### Control-plane lessons

- **`AlwaysAllow` silently disables anonymous auth**, so you *must* authenticate.
  We use a static `token,user,uid,"groups"` file and a kubeconfig that carries
  the token with `insecure-skip-tls-verify`.
- **`kube-controller-manager` is required** for anything higher-level than a bare
  Pod. The `kubelet` only runs Pods that already exist; Deployments and
  Jobs need controllers to *create* those Pods.
- The apiserver on emulated 386 takes **~1–2 minutes** to become ready. Timeouts
  in the boot script are generous and non-fatal (downstream components retry).

---

## 5. The headline: a real node, not a fake one

We started with `node-faker` — a small Go program using client-go that
registered a fake node and flipped Pods to `Running`. It was great for demoing
the control plane, but nothing actually ran. It has since been removed in favour
of a real node.

The goal became: **run a real container.** That means a real `kubelet` driving a
real container runtime, which on Alpine's 32-bit x86 port is fully available:

- `containerd` 2.0, `runc` 1.2, `crun`, `cri-tools` (`crictl`),
  `cni-plugins`, `cni-plugin-flannel` — all installable via `apk` under
  `i386/alpine:3.21`.

`guest-init.sh` boots the real node when `kubelet` + `containerd` are present
(they always are in the v86 image). The real-node path
([guest-init.sh](../build/guest-init.sh)):

1. Mounts cgroup v2, loads `bridge`/`veth`/`br_netfilter`.
2. Gives `eth0` a static IP (`10.0.2.15`) for the node's `InternalIP`.
3. Starts `containerd`, waits for its socket.
4. Imports the **offline** image tarballs (no registry is reachable from the
   tab).
5. Starts `kubelet` pointed at containerd over CRI.

The result, on a clean unattended boot:

```text
$ kubectl get nodes
NAME           STATUS   ROLES    AGE   VERSION
browser-node   Ready    <none>   77s   v0.0.0-master+$Format:%H$

$ kubectl run realboot --image=docker.io/i386/busybox --image-pull-policy=Never \
    --command -- sh -c 'echo HELLO; uname -a; sleep 3600'

$ kubectl get pod realboot -o wide
NAME       READY   STATUS    IP           NODE
realboot   1/1     Running   10.244.0.2   browser-node

$ crictl logs <id>
HELLO-FROM-CLEAN-BOOT
Linux realboot 6.12.94-0-virt #1-Alpine SMP ... i686 GNU/Linux
```

That `i686` line is a real process, started by `runc`, inside a real Linux
namespace, on a CPU that exists only as WebAssembly.

---

## 6. Building 32-bit Kubernetes

Kubernetes doesn't ship 386 server binaries, but the code is pure Go and
cross-compiles cleanly. We build inside a `golang:1.22` container (to match k8s
v1.29's toolchain rather than the host's newer Go) — see
[build/build-k8s-386.sh](../build/build-k8s-386.sh):

```bash
GOOS=linux GOARCH=386 CGO_ENABLED=0 go build -ldflags="-s -w $VERSION_LDFLAGS" ./cmd/kubelet
```

This gave us 386 `kube-apiserver`, `kube-controller-manager`, `kube-scheduler`,
and `kubelet`. **No atomic-alignment panics** — the old "k8s can't run on 386"
worry didn't materialize.

**Stamp the version.** A bare `go build ./cmd/kubelet` omits the ldflags
Kubernetes' own build (`hack/lib/version.sh`) injects, so the node reports
`VERSION = v0.0.0-master+$Format:%H$`. We set the same `-X` vars on both
`k8s.io/component-base/version` and `k8s.io/client-go/pkg/version`
(`gitVersion`, `gitCommit`, `gitTreeState`, `gitMajor`, `gitMinor`,
`buildDate`) so `kubectl get node` shows a real version like `v1.29.3`.

The one exception: **`kine` must be built with CGO** (`CGO_ENABLED=1` inside
`i386/alpine` with `gcc musl-dev sqlite-dev`). The pure-Go build compiles but
fails at runtime with "built without CGO, sqlite is disabled."

`kubectl` has an official 386 release, so we just download it.

---

## 7. The bugs we fought (and how we won)

Getting from "node registers" to "container actually runs" was a gauntlet. In
order:

| # | Symptom | Root cause | Fix |
|---|---------|-----------|-----|
| 1 | Pod stuck `Pending`, `FailedScheduling` | kubelet adds a `node.kubernetes.io/not-ready:NoSchedule` taint at registration; we'd disabled the controller that clears it | Re-enable the **`nodelifecycle`** controller |
| 2 | kubelet refuses to start: "nodeIP can't be loopback" | `--node-ip=127.0.0.1` is rejected | Give `eth0` a static `10.0.2.15/24` and use that |
| 3 | Sandbox create/destroy loop; containerd tries to pull from the internet | `ctr` isn't in Alpine's `containerd` package, so offline image import silently failed | `apk add` the separate **`containerd-ctr`** package |
| 4 | containerd can't create the container snapshot | overlayfs `upperdir` is unsupported on a 9p root | Switch containerd to the **`native`** snapshotter |
| 5 | No `pause` image for 386 | upstream `registry.k8s.io/pause` has no 386 variant | Build our own tiny 386 pause ([build/pause/pause.go](../build/pause/pause.go)) |
| 6 | Every workload container dies, exit 128 | **the final boss** — see below | kubelet `--cpu-cfs-quota=false` |
| 7 | `kubectl logs`/`exec` fail: `dial tcp: lookup browser-node ... connection refused` | the apiserver tries the node's **Hostname** address first and there's no DNS in the VM | apiserver `--kubelet-preferred-address-types=InternalIP,Hostname` so it dials `10.0.2.15:10250` |

### The final boss: `cpu.max: no such file or directory`

Even with everything else working — node Ready, scheduler binding, CNI handing
out IPs, the pause sandbox running — the *workload* container crash-looped with:

```
runc create failed: ... error setting cgroup config for procHooks process:
openat2 /sys/fs/cgroup/k8s.io/<id>/cpu.max: no such file or directory
```

The obvious guess was a cgroup v2 **delegation** problem — that the `cpu`
controller wasn't enabled in `cgroup.subtree_control`. But it *was* enabled, at
both the root and the `k8s.io` level. So why no `cpu.max`?

Inspecting the actual sandbox cgroup gave it away:

```
$ ls /sys/fs/cgroup/k8s.io/<sandbox>/ | grep cpu
cpu.idle  cpu.stat  cpu.stat.local  cpu.weight  cpu.weight.nice
# ...no cpu.max
```

`cpu.weight` (CPU **shares**) exists, but `cpu.max` (CPU **bandwidth /
quota**) does not. `cpu.max` only appears when the kernel is built with
**`CONFIG_CFS_BANDWIDTH`** — and Alpine's `linux-virt` kernel isn't. runc tries
to write `cpu.max` whenever the container has a CPU period set, hits a file that
can't exist, and dies.

The fix is a single kubelet flag:

```
--cpu-cfs-quota=false
```

This tells kubelet not to set CPU CFS quota at all, so runc never touches
`cpu.max`. It's a legitimate, documented option for systems without CFS
bandwidth control. (Switching to the `linux-lts` kernel would also work, but
`virt` is what v86's Alpine recipe is built around.)

We validated the fix live by restarting just the kubelet with the flag,
re-creating the Pod, and watching it go `Running` — then baked it into the boot
script and rebuilt.

---

## 8. Container networking (CNI)

Pods get real IPs from a CNI bridge, configured in
[build/v86-image/files/10-browserbridge.conflist](../build/v86-image/files/10-browserbridge.conflist):

- a `bridge` plugin (`cni0`) with `host-local` IPAM on `10.244.0.0/24`,
- a `loopback` plugin,
- **no NAT / iptables** — pods don't need internet, and skipping it avoids
  pulling in `br_netfilter` rules that complicate this minimal setup.

Real veth pairs are created and attached to `cni0`; `kubectl get pod -o wide`
shows real per-Pod addresses like `10.244.0.2`.

---

## 9. Offline images

Nothing can be pulled from a registry inside the tab, so the workload images are
baked into the rootfs as tarballs and imported at boot:

- A **custom 386 `pause`** image, built from [build/pause/pause.go](../build/pause/pause.go)
  (a minimal init that reaps zombies and blocks on SIGTERM) into a `scratch`
  image.
- **`i386/busybox`**, pulled and `docker save`d.
- A **custom 386 `nginx`** image ([build/v86-image/nginx/](../build/v86-image/nginx/)),
  built from `i386/alpine` + `apk add nginx` (no reliable upstream `i386/nginx`),
  with a self-contained config that logs to stdout/stderr so `kubectl logs` works.
  Run it with
  `kubectl run web --image=docker.io/browser-k8s/nginx:386 --image-pull-policy=Never`.

[build/v86-image/build-images.sh](../build/v86-image/build-images.sh) produces
both tarballs into `build/v86-image/images/`, the Dockerfile copies them into
`/var/lib/browser-k8s-images/`, and `guest-init.sh` imports each with
`ctr -n k8s.io images import` (then retags to the canonical `docker.io/...`
form). Pods use `imagePullPolicy: Never`.

---

## 10. Resource budget

The real stack is heavier than the fake one. The 386 binaries' working set:

- `kube-apiserver` ~354 MB, `kube-controller-manager` ~202 MB, `kine` ~78 MB,
  plus `kubelet` + `containerd` + `kube-scheduler`.

We raised the emulated RAM to **1536 MB** ([src/config.ts](../src/config.ts),
overridable via `VITE_MEMORY_MB`). 32-bit caps usable RAM at ~2 GB, so there's
headroom but not a lot.

---

## 11. Known limitations

- Single node, single tenant, throwaway. The PKI/token setup is intentionally
  minimal — this is a local toy, not a hardened cluster.

> `kubectl logs`, `kubectl exec`, and `kubectl logs -f` all work on the real node
> (the apiserver reaches the kubelet at its InternalIP — see bug #7). `crictl logs
> <id>` inside the VM is still handy for low-level debugging, after
> `export CONTAINER_RUNTIME_ENDPOINT=unix:///run/containerd/containerd.sock`.

---

## 12. The short version of what we learned

- **32-bit Kubernetes is fine.** It cross-compiles and runs; the old "386 won't
  work" fear was unfounded. `kine` is the only piece that needs CGO.
- **The runtime stack exists for 386** on Alpine — you just have to know that
  `ctr` lives in `containerd-ctr`, and that a 9p root forces the `native`
  snapshotter.
- **Most of the pain is environmental, not Kubernetes-specific:** loopback being
  down, a missing `pause` image, a kernel without CFS bandwidth control. Each
  failure was a small, specific mismatch between what kubelet/containerd/runc
  expect and what a minimal emulated box provides.
- **Read the actual cgroup files.** The `cpu.max` bug looked like a delegation
  problem for a long time; the fix only became obvious after listing the cgroup
  directory and seeing `cpu.weight` present but `cpu.max` absent.

The payoff: open a tab, wait ~90 seconds, and `kubectl run` a real container on a
real kubelet — with no server anywhere but your browser.
