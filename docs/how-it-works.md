# browser-k8s: How It Works

A real Kubernetes cluster, control plane **and** real container-running
nodes, one or several, booting unattended inside a single browser tab. No
backend, no remote VM. A real Linux kernel compiled to WebAssembly runs a
Debian userland and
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
        UI["Vite + TypeScript UI<br/>launcher, a terminal per node, Pod preview"]
        SW["FrameSwitch<br/>(Ethernet switch in the page)"]
        subgraph N1["control-plane-1: unkernel instance<br/>(Linux 7.3 in WebAssembly, its own CPUs and memory)"]
            subgraph G1["Debian 13 userland (aarch64, run by a JIT)"]
                K1["k3s server<br/>apiserver, scheduler, controllers,<br/>SQLite or etcd, kubelet"]
                C1["containerd + runc → Pods"]
                T1["tap0 10.99.0.1 ⇄ tapbridge"]
            end
        end
        subgraph N2["worker-1: unkernel instance"]
            subgraph G2["Debian 13 userland"]
                K2["k3s agent (kubelet)"]
                C2["containerd + runc → Pods"]
                T2["tap0 10.99.0.2 ⇄ tapbridge"]
            end
        end
        disks["HTTP disks (Range requests), shared by every node<br/>debian.erofs · k8s.ext4"]
    end

    UI -->|"pty over vsock, per node"| G1
    UI -->|"pty over vsock"| G2
    UI -->|"exec: curl for the preview"| G1
    T1 <-->|"frames over vsock"| SW
    T2 <-->|"frames over vsock"| SW
    K2 -->|"joins: https://10.99.0.1:6443"| K1
    disks --> G1
    disks --> G2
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
- [src/main.ts](../src/main.ts) shows the launcher, where you pick the
  cluster's nodes (role, CPUs, memory), then a terminal tab per node and the
  preview panel.
- [src/config.ts](../src/config.ts) holds the asset URLs, the presets, the
  launcher's choices and checks, the add-ons, and the URL form of a cluster
  (`?nodes=cp:2:2048,w:2:1024&addons=ingress,storage`).
- [src/k8s.ts](../src/k8s.ts) boots one guest per node with
  [unkernel](https://github.com/pithings/unkernel)'s SDK, runs the boot
  script in each with its role, waits for the cluster, opens shells and runs
  the preview's HTTP requests.
- [src/net/switch.ts](../src/net/switch.ts) is the network between the
  nodes: a learning Ethernet switch (section 4).
- [server/server.mjs](../server/server.mjs) serves the build with COOP/COEP
  headers and Range requests; [public/coi-serviceworker.js](../public/coi-serviceworker.js)
  adds the headers on hosts that can't (GitHub Pages).

The page needs to be **cross-origin isolated** because each guest CPU runs in
its own Web Worker on a shared `WebAssembly.Memory` (a `SharedArrayBuffer`).
Every node is a separate unkernel instance with its own memory and its own
workers, so nodes run in parallel on the device's cores.

### The terminal

Each node's terminal is a login shell (`bash -l`, as root) on its own pty in
that guest, started the first time its tab is shown and spawned over vsock with `guest.spawn()`. A real pty carries the window
size, so resizing the page resizes the shell (SIGWINCH), and full-screen
programs work. The guest's console (kernel log, init) goes to devtools
instead.

### The Pod preview

The panel under the terminal runs `curl -i <url>` **in the first
control-plane node** with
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
| Kernel, nodes past 4 GiB | instead of the above, when a node asks for more than 4 GiB: the SMP kernel built for 64-bit memory with the same initramfs ([build/kernel/](../build/kernel/), from this repo's `kernel64-v<unkernel version>` release) | 14 MB |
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

**A network between nodes, and HTTP out through the page.** The guests have
no NIC to the outside. Each gets a `tap0` device on 10.99.0.0/24 that the page
bridges to the other nodes (section 4). k3s needs a default route to pick the
node's address, so `k8s-boot` points one into `tap0` at an address nobody
answers. The way out is HTTP(S) only, carried over vsock to the page's
`fetch()` (section 5).

**Memory.** Per node, 1–4 GiB (control-plane nodes at least 1.5 GiB), or up
to 16 GiB where the wasm64 kernel runs. The bundled kernel is lowered to
32-bit memory so it runs everywhere JSPI does, which caps it at 4 GiB. Past
that, a node needs unkernel's kernel built for 64-bit memory (memory64), which
the npm package doesn't ship: this repo builds it from the same unkernel
commit ([build/kernel/](../build/kernel/), `.github/workflows/kernel64.yml`)
and publishes it as a release, and `npm run setup` downloads it. The launcher
offers 6, 8, 12 and 16 GiB only when the deploy has that kernel and the
browser can share 64-bit memory between workers (Chrome and Edge 133+,
Firefox 134+, Safari 27); 16 GiB is the browsers' memory64 ceiling. The page loads the
wasm64 kernel only when a node asks for more than 4 GiB, and then every node
boots it. If the browser can't reserve the requested size, the page falls
back to 8 GiB, 4 GiB, 1536, then 1024 MiB, and says so in the terminal.

---

## 4. Booting the cluster

[build/guest/k8s-boot](../build/guest/k8s-boot), run by the page as root right
after the guest comes up:

1. Links `k3s` into `/usr/local/bin`, plus `kubectl`, `crictl` and `ctr`
   (k3s is a multi-call binary).
2. Creates `tap0` with the node's address, starts `tapbridge` on it, and adds
   the default route. (Run without an address, as `npm run test:boot` does,
   it adds a dummy interface instead: one node, no network.) Then makes the
   egress CA, starts `egress`, and writes `resolv.conf` and `registries.yaml`
   (section 5).
3. Mounts a tmpfs on `/var/lib/rancher/k3s`: the cluster lives in RAM and
   vanishes on reload, like everything else in the guest. (containerd's
   overlayfs snapshotter can't stack on the root's overlay anyway.)
4. Links the image tarballs into `/var/lib/rancher/k3s/agent/images/`, which
   k3s imports at start: the base set, plus, on the first control-plane node,
   an add-on's images when it is on (k3s reads and imports every tarball it
   is given, so an unused one would still cost boot time, and the imported
   copy lives in the node's memory). The add-ons' Pods are pinned to that
   node.
5. Starts k3s in the node's role. A control-plane node runs `k3s server`
   with traefik, servicelb, metrics-server, local-storage and the Gateway API
   CRDs disabled (fewer images, less RAM); a worker runs `k3s agent`. The
   page names the add-ons in `K8S_ADDONS`, and the first control-plane node
   brings in their own copies of what they need. servicelb
   stays off even with the load balancer add-on: its Pods use
   hostPorts, and the CNI's portmap plugin needs the iptables multiport
   match, which the guest kernel doesn't have. Instead, once every node is
   Ready, the first control-plane node starts
   [lb-controller](../build/guest/lb-controller), which watches Services and
   gives each LoadBalancer Service the nodes' addresses (kube-proxy already
   forwards a Service's LoadBalancer IPs). With Ingress or the Gateway API,
   the first control-plane node first copies
   [addons/traefik.yaml](../build/guest/addons/traefik.yaml) into k3s's
   auto-deploy directory, with the providers they need, and the IngressClass
   or the Gateway API's CRDs, GatewayClass and Gateway, and k3s's own
   metrics-server and local-path-provisioner manifests, all in
   [addons/](../build/guest/addons/): plain manifests, because k3s's own
   Traefik and Gateway API CRDs are Helm charts installed by a Job whose image
   (klipper-helm) is 71 MB and adds about a minute.
6. Waits for the node to be Ready and drops `/run/k8s-ready`, or
   `/run/k8s-failed` if k3s exits. The first control-plane node first waits
   for every node, then runs `web-demo` (nginx with one Pod per node, and a
   NodePort Service on 30080). nginx serves a page that draws all this
   from live state (see "The demo page" below) and lists curl commands to try
   ([web-demo.html](../build/guest/web-demo.html)), a template its entrypoint
   fills in with the Pod and node from the downward API.

The page polls for those files to update its status bar. A new shell runs
[k8s-ready](../build/guest/k8s-ready) while the cluster is starting, so the
terminal shows progress instead of kubectl errors.

The page tells each node what it is through the environment of that
command: name, role, address, the first control-plane node's address, the
number of nodes, and whether to use etcd.

### Several nodes

**The network is the page.** In each guest,
[tapbridge](../build/tapbridge/main.go) (a small Go program on the k8s disk)
attaches to `tap0` and connects to the page over vsock, sending every frame
as a 2-byte length and the frame. The page listens on that vsock port in
every instance and plugs each connection into one
[FrameSwitch](../src/net/switch.ts), which learns which node each MAC address
is behind, forwards unicast frames there, and floods broadcasts (ARP) to the
rest. To the guests it is an ordinary Ethernet segment: k3s's flannel runs
its VXLAN overlay over it, so Pod-to-Pod traffic across nodes, Services,
CoreDNS, `kubectl logs` and `exec` (the API server dialing a kubelet) all
work unchanged. Worker mode keeps this cheap: unkernel lets a worker-backed
kernel take only built-in network types, but vsock works in every mode.

**Control plane.** With one control-plane node, k3s keeps the cluster's state
in SQLite. With more, the first starts embedded etcd (`--cluster-init`) and
the others join it (`--server https://10.99.0.1:6443`). etcd adds one member
at a time, so each joining node waits until the API server of the node
before it answers, and starts over a few times if a join still loses a race.
Workers run `k3s agent` against the first node and retry by themselves until
it is up.

**kubectl everywhere.** A k3s agent has only the kubelet's credentials, so the
page copies the first control-plane node's admin kubeconfig to each worker
(pointed at 10.99.0.1) once it exists: kubectl works in every node's terminal.

Typical timings (Apple silicon, 16 cores):

| Cluster | Chrome 158 | Firefox 159 | WebKit 27.2 |
| --- | --- | --- | --- |
| 1 node (4 CPUs, 2 GiB) | ~40 s | ~45 s | ~40 s |
| control plane + 2 workers | ~60 s | ~85 s | ~65 s |
| 3 control planes (etcd) + 1 worker | ~85 s | ~115 s | ~110 s |

From page load to the status bar saying ready (every node Ready, the demo
deployed). A guest itself is up in about 2 s; the rest is k3s.

---

## 5. Images, and the way out

With no network, kubelet can't pull. k3s imports the tarballs on the k8s disk
into containerd at start; they're pulled for `linux/arm64` with `crane` when
the disk is built. The set: `nginx:alpine`, `busybox:1.37`, and the pause and
CoreDNS images k3s itself needs.

**Your images** come on their own disks: files made by `browser-k8s images pack`
(the npm package's CLI, [packages/browser-k8s/cli.mjs](../packages/browser-k8s/cli.mjs)),
which pulls the references for arm64 with no Docker and writes a plain tar
whose first member is a list (`browser-k8s-images.txt`), then a docker-archive
per image. The page attaches each as another read-only HTTP disk, on every
node or the ones the config names. `k8s-boot` recognises them by their first
22 bytes, unpacks the archives with `tar --seek` (reading only what it needs)
next to containerd's store, and links them where k3s imports from.

**containerd's store isn't in RAM.** Each node also gets a data disk in the
browser's OPFS (unkernel's `{ kind: "data", backend: "opfs" }`, named
`browser-k8s-<node>`), seeded from a 46 KB template of an empty 16 GiB ext4
labelled `k8sdata` (`build/make-data-template.mjs`, sparse). `k8s-boot`
bind-mounts it over containerd's directory and k3s's unpacked binaries, so the
node's tmpfs drops from about 260 MiB to 6. Only the unpacked image
archives are kept between visits (synced before they're marked done): a
reload kills the VM without unmounting, so data still in the guest's page
cache is lost, and containerd would trust a half-written snapshot (seen in
testing as crashing containers after a reload). containerd's store and k3s's
binaries start over at every boot, still on the disk. A write over the
browser's quota reaches the guest as an I/O error and ext4 turns read-only
under containerd, so the page checks `navigator.storage.estimate()` first and
gives no data disk when the stores might not fit (`storeBudget()` in k8s.ts). Without OPFS (a private window,
a second tab) unkernel gives the disk in memory; without the disk at all,
everything stays on the tmpfs as before.

**The way out.** A page can't open sockets but can `fetch()`, so that's what
the nodes get. `k8s-boot` starts [build/egress](../build/egress/) (Go) on each
node:

- It answers every DNS query (A) with 198.18.0.1, bound on the node's
  loopback, and is the node's resolver, so CoreDNS forwards Pods' outside
  names to it too and their connections reach it through the node. It listens
  on the node's address, not a wildcard: from a wildcard socket its replies
  to Pods would leave from the Pod network's gateway address, and CoreDNS
  would drop them.
- On port 443 it terminates TLS with a certificate for the name the client
  asked for (SNI), minted from a CA made at boot. On port 80 it takes plain
  HTTP.
- It sends each request as plain HTTP/1.1 over vsock (port 5556), one
  connection per request, with the original scheme in a header. The page
  ([src/net/egress.ts](../src/net/egress.ts)) makes it with `fetch()` and
  writes the response back, ending the body at the connection's close.

The browser applies its usual rules: a site that doesn't send CORS headers is
refused, and the node gets a 502 that says so. Headers outside the
CORS-safelisted few make the browser ask the site first (preflight), which
some sites that allow pages refuse (npm's registry for `npm-command`, PyPI
for `Cache-Control`), so a refused request is tried once more without them.
A page served over HTTPS can't fetch `http:` URLs, so it upgrades those.
Cookies are never sent.

The node trusts the CA (appended to its bundle). Pods trust it because
containerd starts every container from a base spec (`base_runtime_spec`, set
in a drop-in k3s's containerd config imports) that `egress spec` makes from
containerd's default: the node's bundle mounted read-only at
`/etc/ssl/certs/ca-certificates.crt` and `/etc/pki/tls/certs/ca-bundle.crt`,
and `NODE_EXTRA_CA_CERTS` and `REQUESTS_CA_BUNDLE` for runtimes that keep
their own roots. A Pod's own volume at those paths wins.

**A relay.** With `?relay=URL` (the element's `relay` attribute), the page
doesn't `fetch()` the sites: it sends each request to a relay
([packages/browser-k8s/relay.mjs](../packages/browser-k8s/relay.mjs), `npx
browser-k8s relay`), a Node server the site runs. The request goes as
HTTP/1.1 bytes with the absolute URL in the request line (a proxy's form),
in a `POST` with `Content-Type: text/plain` and no headers of its own: a
simple request, so the browser sends it without a preflight, and nothing
limits the headers inside. The relay checks the page's Origin, the target
(http or https, ports 80 and 443, its host lists), resolves the name and
refuses private and reserved addresses, connects to the address it checked,
and answers with the site's response as HTTP/1.1 bytes: no redirects
followed, nothing decoded, only hop-by-hop headers dropped, the body ending
at the close. The page writes that to the vsock connection as it is.

**A static registry.** No registry allows pages, so k3s's `registries.yaml`
makes `registry.browser-k8s.internal` the mirror for Docker Hub, ghcr.io,
quay.io, registry.k8s.io, gcr.io and public ECR. The page answers that name
itself, from files: `<base>/<registry>/<repository>/manifests/<tag or
sha256-HEX>` and `<base>/blobs/sha256-HEX`, written by `browser-k8s images
registry` (containerd names the registry in `?ns=`). It sets the content type
from the manifest's `mediaType` and computes the digest, as a registry would.
A miss is a registry 404, and containerd falls back to the real registry,
which gets the 502, or, through a relay, answers: containerd then fetches a
token from the registry's auth server and follows the blob redirects to its
CDN, all through the relay, and the image is pulled live.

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
  ceiling). 2 GiB is plenty for training-sized workloads (100 idle nginx Pods
  fit in 1792 MiB), so that stays the default; for real workloads we build and
  ship the wasm64 kernel too, pinned to the npm package's unkernel commit.
- **Real images:** standard `linux/arm64` images instead of 386-only builds.
- **Real k3s:** the release binary instead of a hand-wired control plane.
- **Cost:** Safari 26 and older can't run it (no JSPI).

---

## 8. Known limitations

- Single tenant and throwaway: every node lives in the tab, and everything is
  gone on reload. Closing the tab is losing every node at once.
- The nodes' network is carried by the page, several hops per frame: fine for
  the cluster's own traffic, slow for bulk transfers.
- No registry reaches the page; images come from the k8s disk, image files
  or a static registry. Out to the internet: HTTP(S) to sites that allow web
  pages (CORS) only.
- Persistent volumes (an add-on) live in the node's memory like the rest of
  the cluster, and are ReadWriteOnce only. No `hostPort` (the guest kernel
  has no iptables multiport match), and NetworkPolicies are stored but not
  enforced (k3s skips its policy controller: the kernel has no ipset).
- LoadBalancer Services, Ingress, the Gateway API, metrics and persistent
  volumes are add-ons, off unless the launcher (or `?addons=`, or an
  exercise's `addons:`) turns them on.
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

## The demo page

The page nginx serves ([web-demo.html](../build/guest/web-demo.html)) draws
the cluster from live state. The Pod and node that answered come from the
downward API: nginx's entrypoint fills them into the template when the
container starts. Everything else comes from the page around the preview,
which is the only thing that can see it: once the demo page posts
`{ type: "browser-k8s/hello" }` to its parent, [telemetry.ts](../src/telemetry.ts)
sends it a `TelemetryState` about once a second:

- each node's VM counters from unkernel's `stats()`: vCPUs, memory, uptime,
  task switches, JIT blocks compiled, disk bytes read and vsock traffic;
- the switch's counters, per port;
- `kubectl get nodes`, `pods` and `svc`, run on the first node every
  8 seconds (kernel version, Pod subnets, which Pods run where);
- the fetch that loaded the page: URL, status, size and time.

The diagram is SVG drawn by the page's script. Wide, it is a 1200-unit
drawing scaled to the frame. Below 720 pixels (a phone, or a narrow preview)
it is drawn at the frame's own width instead: the boxes stack, the nodes form
one column, and the switch moves below them, joined to each node by a rail.
Text that won't fit is measured and cut short.

The preview frame is sandboxed with an opaque origin, so the messages go to
`"*"`; they hold nothing the page's own shell can't see. Opened anywhere else
(`curl` in a terminal, say), the page draws only what the downward API told it.

