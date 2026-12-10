# browser-k8s: How It Works

A real Kubernetes cluster, control plane **and** a real container-running node,
booting unattended inside a single browser tab. No backend, no remote VM. A
real Linux kernel compiled to WebAssembly runs a Debian userland and
[k3s](https://k3s.io/), and the containers are genuinely created by
`containerd` and `runc`.

This document explains how the pieces fit together, the decisions behind them,
and what we learned. The first version of the project ran on an emulated x86
PC instead; [section 9](#9-history-the-v86-era) summarizes that era.

---

## 1. The big picture

```mermaid
flowchart TB
    subgraph Browser["Browser tab (crossOriginIsolated)"]
        UI["Vite + TypeScript UI<br/>xterm.js terminal, Pod preview"]
        subgraph UK["unkernel: Linux 7.3 compiled to WebAssembly<br/>(2 CPUs, each a Web Worker on shared memory)"]
            subgraph Guest["Debian 13 userland (aarch64, run by a JIT)"]
                boot["k8s-boot (from the k8s disk)"]
                subgraph K3S["k3s server (one process)"]
                    kine["kine + SQLite"]
                    api["kube-apiserver"]
                    ctrl["controller-manager<br/>scheduler"]
                    kubelet["kubelet"]
                end
                containerd["containerd + runc"]
                pods["Pods (CoreDNS, nginx, yours)"]
            end
        end
        disks["HTTP disks (Range requests)<br/>debian.erofs · k8s.ext4"]
    end

    UI -->|"pty over vsock (spawn)"| Guest
    UI -->|"exec: curl for the preview"| Guest
    disks --> Guest
    boot --> K3S
    kubelet --> containerd --> pods
```

Everything inside the guest is ordinary, unmodified software: the k3s release
binary for `linux/arm64`, Debian's userland, and stock container images.

---

## 2. The host side (what runs in the browser)

A small TypeScript + Vite app:

- [src/support.ts](../src/support.ts) checks that the browser can run the
  guest (WebAssembly JSPI, cross-origin isolation) before downloading
  anything, and shows a message instead of booting when it can't: a
  Safari-specific one for Safari 26 and older, a generic one otherwise.
- [src/k8s.ts](../src/k8s.ts) boots the guest with
  [unkernel](https://github.com/pithings/unkernel)'s SDK, runs the boot
  script, waits for the cluster, opens shells and runs the preview's HTTP
  requests.
- [src/main.ts](../src/main.ts) wires the terminal and the preview panel.
- [src/config.ts](../src/config.ts) holds the asset URLs and the memory and
  CPU settings (`?mem=`, `?cpus=`).
- [server/server.mjs](../server/server.mjs) serves the build with COOP/COEP
  headers and Range requests; [public/coi-serviceworker.js](../public/coi-serviceworker.js)
  adds the headers on hosts that can't (GitHub Pages).

The page needs to be **cross-origin isolated** because each guest CPU runs in
its own Web Worker on a shared `WebAssembly.Memory` (a `SharedArrayBuffer`).

### The terminal

The terminal is a login shell (`bash -l`, as root) on its own pty in the
guest, spawned over vsock with `guest.spawn()`. A real pty carries the window
size, so resizing the page resizes the shell (SIGWINCH), and full-screen
programs work. The guest's console (kernel log, init) goes to devtools
instead.

### The Pod preview

The panel under the terminal runs `curl -i <url>` **in the guest** with
`guest.exec()` and renders the response in a sandboxed iframe (`srcdoc`, no
`allow-same-origin`). Because the request starts on the node, a Pod IP, a
Service ClusterIP and a NodePort on `localhost` all work. It polls until the
server answers, since the Pod may still be starting.

---

## 3. The guest

unkernel compiles Linux itself to WebAssembly (`arch/wasm`) and links in an
aarch64 CPU emulator with a JIT, so unmodified aarch64 Linux user space runs
on it. The page gives it:

| Piece | What | Size |
| --- | --- | --- |
| Kernel | unkernel's bundle (from the npm package): the kernel lowered to 32-bit memory, its base initramfs, and a patch to the SMP kernel | 13 MB |
| Root | unkernel's Debian 13 image (erofs, read-only; changes go to an in-memory overlay) | 78 MB |
| k8s disk | ext4, read-only: k3s, offline images, boot scripts ([build/](../build/)) | 146 MB |

Both disks are **HTTP disks**: the guest reads them in blocks with Range
requests, so only what it touches is downloaded (k3s and the images are read
in full; most of Debian isn't). Their URLs carry a content hash
(`VITE_ASSET_VERSION`), because mixing ranges of two versions of a disk would
corrupt it, and they're opened with `ignoreValidator`, because GitHub Pages'
edge nodes disagree on ETags.

**Two CPUs, the SMP kernel.** k3s refuses to start without the cpuset cgroup
controller, which only unkernel's SMP kernel has. The bundle carries the SMP
kernel as a patch, applied when the kernel is loaded with `{ smp: true }`.
Without that option `cpus: 2` silently boots one CPU and k3s fails.

**No network device.** Nothing leaves the tab. k3s needs a default route to
pick the node's address, so `k8s-boot` adds a dummy interface (`k8s0`,
10.0.2.15) with one. Pods talk over flannel's bridge inside the node as usual.

**Memory.** 2 GiB by default; `?mem=` picks 1024–4096 MiB. The bundled kernel
is lowered to 32-bit memory so it runs everywhere JSPI does, which caps it at
4 GiB. If the browser can't reserve the requested size, the page falls back
to 1536, then 1024 MiB, and says so in the terminal.

---

## 4. Booting the cluster

[build/guest/k8s-boot](../build/guest/k8s-boot), run by the page as root right
after the guest comes up:

1. Links `k3s` into `/usr/local/bin`, plus `kubectl`, `crictl` and `ctr`
   (k3s is a multi-call binary).
2. Adds the dummy interface and default route.
3. Mounts a tmpfs on `/var/lib/rancher/k3s`: the cluster lives in RAM and
   vanishes on reload, like everything else in the guest. (containerd's
   overlayfs snapshotter can't stack on the root's overlay anyway.)
4. Links the image tarballs into `/var/lib/rancher/k3s/agent/images/`, which
   k3s imports at start.
5. Starts `k3s server` with traefik, servicelb, metrics-server,
   local-storage and the Gateway API CRDs disabled: fewer images, less RAM.
6. Waits for the node to be Ready, runs `web-demo` (nginx and a NodePort
   Service on 30080), and drops `/run/k8s-ready`, or `/run/k8s-failed` if k3s
   exits.

The page polls for those files to update its status bar. A new shell runs
[k8s-ready](../build/guest/k8s-ready) while the cluster is starting, so the
terminal shows progress instead of kubectl errors.

Typical timings (Chrome 158, Apple silicon, 2 CPUs, 2 GiB): the guest is up in
about 2 s, the node is Ready about 25 s later, and the demo answers about
45–50 s after the page loads. Firefox is slower (about 70 s).

---

## 5. Offline images

With no network, kubelet can't pull. k3s imports the tarballs on the k8s disk
into containerd at start; they're pulled for `linux/arm64` with `crane` when
the disk is built. The set: `nginx:alpine`, `busybox:1.37`, and the pause and
CoreDNS images k3s itself needs.

The trick that removes the old `imagePullPolicy: Never` rule: **avoid
`:latest` tags.** Kubernetes defaults the pull policy to `Always` for
`:latest` (and for untagged references) and to `IfNotPresent` for anything
else, so `kubectl run x --image=busybox:1.37` uses the local copy with no
flags, while `--image=busybox` fails with `ErrImagePull`.

---

## 6. Browser support

unkernel needs **WebAssembly JSPI** (JavaScript Promise Integration), which
lets the kernel's synchronous code wait on asynchronous browser APIs:

| Browser | Status |
| --- | --- |
| Chrome / Edge 137+ | Supported (end-to-end test in Chrome 158: ready in about 45 s) |
| Firefox 153+ | Supported (end-to-end test in Firefox 159: ready in about 70 s) |
| Safari 27+ | Has JSPI; passed the end-to-end test in WebKit 27.2 (about 48 s) |
| Safari 26 and earlier, any iOS browser on iOS 26 or earlier | **Not supported**: no JSPI. The page shows a message instead of booting |

The check is on the feature (unkernel's `checkSupport()`), not the browser's
name, so a browser that gains JSPI starts working without a change here.

---

## 7. Why unkernel (and why not more memory)

The move from v86 was decided by a spike; its harnesses, logs and numbers are
in [spike/unkernel/](../spike/unkernel/). In short:

- **Speed:** the demo runs about 50 s after load, against roughly 90 s to just
  the apiserver on v86.
- **Memory:** v86 capped the guest at 1792 MiB; the bundled unkernel kernel
  allows 4 GiB, and a self-built wasm64 kernel 16 GiB (the browsers' memory64
  ceiling). We don't ship the wasm64 kernel: it means building and pinning our
  own kernel, and measurements showed 2 GiB is plenty for training-sized
  workloads (100 idle nginx Pods fit in 1792 MiB).
- **Real images:** standard `linux/arm64` images instead of 386-only builds.
- **Real k3s:** the release binary instead of a hand-wired control plane.
- **Cost:** Safari 26 and older can't run it (no JSPI).

---

## 8. Known limitations

- Single node, single tenant, throwaway; everything is gone on reload.
- No registry; only the baked-in images run.
- No Ingress, LoadBalancer Services or persistent volumes (those components
  are disabled to save memory).
- The browser keeps every page of guest memory the guest has touched until
  the tab closes (there's no balloon).

---

## 9. History: the v86 era

Until December 2026 the cluster ran on [v86](https://github.com/copy/v86), an
x86 PC emulated in WebAssembly, with an Alpine i686 guest and every
Kubernetes binary cross-compiled for 32-bit x86: kine, kube-apiserver,
controller-manager and scheduler wired together by a shell script, plus a real
kubelet, containerd and runc. It worked, and taught us a lot (a hand-built
386 pause image, the `native` snapshotter on a 9p root, `--cpu-cfs-quota=false`
for a kernel without CFS bandwidth control, kubelet needing an InternalIP for
`logs`/`exec`), but it was slow, capped at 1792 MiB, and limited to 386
images. The full write-up of that design and its bugs is in this file's
history, at commit `36ef396`
([docs/how-it-works.md](https://github.com/imaustink/browser-k8s/blob/36ef396/docs/how-it-works.md)).
