# browser-k8s

Run a real Kubernetes cluster **entirely inside a browser tab**, with no
server behind it.

> **This is not a web terminal connected to a remote Kubernetes cluster.** There
> is no backend API, no remote node, and nothing your `kubectl` commands talk to
> over the network. The only thing served is **static files** (GitHub Pages on
> the live demo). The whole cluster runs client-side, in a Linux machine in your
> tab. Reload the page and it's gone.

![A three-node cluster booting, with the demo page in the preview](./img/nginx-demo.png)

**▶ Try it live: <a href="https://browser-k8s.kurpuis.com/" target="_blank">https://browser-k8s.kurpuis.com/</a>**

> [!IMPORTANT]
> **Browser support: Chrome or Edge 137+, or Firefox 153+, on a desktop.
> Safari 26 and earlier are not supported**, and neither is any browser on
> iPhone or iPad running iOS 26 or earlier (they all use Safari's engine). The
> guest needs WebAssembly JSPI, which Safari only gets in version 27. The page
> checks for it and shows a message instead of booting when it's missing.
> Safari 27 has JSPI and passed our end-to-end test in WebKit 27.2, as did
> Chrome 158 and Firefox 159.

browser-k8s is a **training tool**: a self-contained, zero-setup sandbox for
learning Kubernetes and practicing `kubectl`. You type into an in-page
terminal, and your commands run in a real Linux kernel compiled to
WebAssembly ([unkernel](https://github.com/pithings/unkernel)), running a
Debian userland and [k3s](https://k3s.io/): a real `kube-apiserver`, a real
`kubelet`, and `containerd` running real containers. A launcher lets you pick
the cluster's shape first: one node, or several (control-plane and worker
nodes, each its own Linux VM with its own CPUs and memory) joined over a
network that lives inside the page. Nothing is provisioned server-side and
no request ever leaves the browser, so learners get a throwaway cluster they
can break and reset freely.

**There is no server-side infrastructure of any kind.** Hosting the app is just
static file serving: the live demo is plain GitHub Pages, and locally it's a
tiny static server that adds the COOP/COEP headers the guest's CPUs need. See
[docs/how-it-works.md](docs/how-it-works.md) for the architecture.

## Repository layout

| Path                 | What it is                                                         |
| -------------------- | ------------------------------------------------------------------ |
| `index.html`, `src/` | The web frontend: launcher, unkernel nodes and the switch between them, terminals, Pod preview |
| `build/`             | Builds the k8s disk (k3s + offline images), its guest scripts, `tapbridge` and `egress` (Go) |
| `scripts/`           | Asset setup (downloads the Debian image) and the tests             |
| `server/`            | Zero-dep static server with COOP/COEP headers and Range requests   |
| `exercise.html`, `src/exercise/`, `public/embed.js`, `packages/browser-k8s/` | Exercises for training sites: a lab with setup, a ready indicator and checks ([docs/exercises.md](docs/exercises.md)) |
| `spike/unkernel/`    | The spike that led to the move from v86 to unkernel, with results  |

## Quick start

Needs Node 24+, and for the k8s disk `crane`, Go and `mke2fs` (see
[build/README.md](build/README.md)).

```sh
npm install            # also downloads the Debian image (78 MB) into public/images/
npm run build:disk     # builds public/images/k8s.ext4 (k3s + images, ~146 MB)
npm run dev            # http://localhost:5173
```

Both `npm run dev` and `npm start` serve with the cross-origin isolation
headers the guest needs (its CPUs run in workers on shared memory):

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

### Production

```sh
npm run build          # typecheck + bundle into dist/
npm start              # serves dist/ on :8080 with COOP/COEP headers and Range support
```

### Test

```sh
npm test               # unit tests (Vitest, in Node): the launcher's config, the exercise
                       # parser and checks, the switch, telemetry parsing, <k8s-exercise>
npm run typecheck      # the app, and the tests with Node's types
npm run test:boot      # boots one node in Node, offline, and checks the cluster
npm run test:cluster -- cp:2:2048,w:2:1024,w:2:1024   # several nodes in Node, joined over the switch:
                                                      # cross-node Pods, DNS, NodePort, logs/exec
npm run test:browser -- http://localhost:8080/   # Chrome, Firefox, WebKit: the launcher, one node and
                                                 # three, kubectl, the preview, and the
                                                 # unsupported-browser message without JSPI
npm run test:browser -- http://localhost:8080/ chromium addons,addons-single   # the add-ons: all of them on
                                                                              # three nodes, then some on one
npm run test:exercise  # the exercise component on another site: inline in Chrome, its own window in
                       # Firefox, inline everywhere on an isolated site (after npm run build)
npm run test:mobile -- http://localhost:8080/   # phone sizes (Pixel in Chromium, iPhone in WebKit):
                                                # nothing overflows, the diagram's narrow layout
```

The browser tests need Playwright's browsers: `npx playwright-core install
chromium firefox webkit`. CI ([.github/workflows/ci.yml](.github/workflows/ci.yml))
runs all of them on every pull request, except `test:boot` and `test:cluster`:
each browser and test in its own job, all at once, in about 6 minutes. The
browser tests take arguments to run part of themselves, e.g.
`npm run test:browser -- http://localhost:8080/ firefox multinode` or
`npm run test:exercise -- isolated-webkit`.

To try it on a phone or another computer on your network, `npm run dev:lan`
serves over HTTPS with a self-signed certificate: the cluster needs a secure
context, which plain `http://` to an IP address isn't.

## Using it

![The launcher: presets, the node list, and the totals against this device](./img/launcher.png)

The page opens on a launcher. Pick a preset (a single node, a control plane
with two workers, or three control-plane nodes with a worker), or build your
own: up to six nodes, each a control-plane node or a worker, with 2–8 CPUs and
1–4 GiB of memory (up to 16 GiB in browsers with 64-bit WebAssembly memory; see "Memory"
below). The launcher shows the totals against your device and warns
about shapes that work badly (more virtual CPUs than cores, two control-plane
nodes). The add-ons are off unless you check them (see "Add-ons" below):
LoadBalancer Services, Ingress, the Gateway API, metrics and persistent
volumes. Then launch.

Every node is its own Linux VM (an unkernel instance with its own kernel,
CPUs and memory) in the same tab. With one control-plane node, k3s keeps the
cluster's state in SQLite; with more, in embedded etcd spread across them.
The nodes sit on a network of their own, 10.99.0.0/24, which the page carries:
each guest's `tap0` device is bridged to the page, and the page switches the
Ethernet frames between them. Flannel runs Pod traffic over it as on any
cluster.

Each node has a terminal tab (a root shell on that node; kubectl works on all
of them). While the cluster starts (about a minute for one node, 1–2 minutes
for three or four) the first one shows progress, then the nodes and the demo:

```sh
kubectl get nodes
kubectl get pods -A
kubectl run hello --image=busybox:1.37 --restart=Never -- echo hello
kubectl logs hello
```

At boot the page deploys an nginx demo (`web-demo`; its manifest is at
`/etc/kubernetes/demo/web-demo.yaml`): a Deployment with one Pod per node and
a NodePort Service on port 30080. nginx serves a page that draws how the
cluster runs, from live state: every node's VM with its vCPU workers, memory,
kernel, JIT and disk counters and its Pods, the switch between them, and the
path the request that fetched the page took. It also lists curl commands to
try in a node's terminal. It names the Pod, Pod IP and node that answered (from the
downward API), so pressing Fetch again shows the Service picking Pods on
different nodes. Drag the bar between the terminal and the preview to resize
them (double-click resets it), or press Expand to give the preview the whole
window.

![The demo page: a diagram of browser-k8s, served by a Pod on worker-2](./img/demo-page.png)

The panel under the terminal fetches a URL
**from inside the first control-plane node**, so it can show a Pod IP, a
Service IP, or a NodePort on localhost; it opens on `http://localhost:30080/`.
Run `web-demo` again any time to redeploy it.

### Add-ons

All are off by default, to keep boot fast and memory free. Check them in the
launcher, or name them in the URL: `&addons=ingress,metrics,storage` (any of
`loadbalancer`, `ingress`, `gateway`, `metrics`, `storage`). Their images are
on the k8s disk with the rest, so they work offline. Their Pods (Traefik,
metrics-server, local-path-provisioner) run on the first control-plane node,
the only one that imports their images, which keeps the workers' memory free.

- **LoadBalancer Services.** A `type: LoadBalancer` Service gets an external
  IP instead of `<pending>`: the nodes' own addresses, 10.99.0.x, as k3s's
  servicelb would give it. A small controller on the first control-plane
  node ([lb-controller](build/guest/lb-controller)) plays the part a cloud's
  controller or MetalLB plays: it writes the addresses into the Service's
  status, and kube-proxy on every node forwards them to the Pods. So
  `curl http://10.99.0.2:8080/` works from any node (and from the preview).
  As with servicelb, two LoadBalancer Services can't share a port: the second
  stays `<pending>` until the first is gone. Its log is
  `/var/log/lb-controller.log`. (servicelb itself can't run here: its Pods
  use hostPorts, which need an iptables match the guest kernel lacks.)
- **Ingress** adds [Traefik](https://doc.traefik.io/traefik/providers/kubernetes-ingress/)
  as the Ingress controller (the default IngressClass, `traefik`), in
  `kube-system` behind a LoadBalancer Service, so it turns on LoadBalancer
  Services too. Ingresses answer on port 80 (and 443, with Traefik's
  self-signed certificate) of every node's address. The demo gets an Ingress
  of its own: `curl http://10.99.0.1/`. For a host rule, send the header:
  `curl -H 'Host: shop.example' http://10.99.0.1/`.
- **Gateway API** installs its CRDs (v1.6, the standard channel) and makes
  Traefik their controller too: the GatewayClass `traefik` and one Gateway,
  `traefik-gateway` in `kube-system`, on port 80 of every node's address.
  HTTPRoutes in any namespace attach to it with
  `parentRefs: [{ name: traefik-gateway, namespace: kube-system }]`; the
  demo gets one of its own. Like Ingress, it turns on LoadBalancer
  Services. With both on, one Traefik serves both, so their rules compete:
  an Ingress for any host and path (like the demo's) takes requests an
  HTTPRoute with a host name was meant to get.
- **Metrics** runs k3s's [metrics-server](https://github.com/kubernetes-sigs/metrics-server),
  so `kubectl top nodes`, `kubectl top pods` and HorizontalPodAutoscalers
  work (the first numbers take about a minute).
- **Persistent volumes** runs k3s's
  [local-path-provisioner](https://github.com/rancher/local-path-provisioner)
  as the default StorageClass, `local-path`: a PersistentVolumeClaim
  (ReadWriteOnce) becomes a directory under `/var/lib/rancher/k3s/storage`
  on the node its first Pod lands on, and Pods using it later run there too.
  Like the rest of the cluster it lives in the node's memory, so it lasts
  until the tab reloads.

"External" here means the nodes' network inside the tab: nothing outside the
page can reach it. The other way works, within limits: see "The internet".

The cluster's shape lives in the URL, so a reload brings the same cluster back
and a link shares it: `?nodes=cp:2:2048,w:2:1024` (each node `cp` or `w`,
CPUs, MiB) fills in the launcher, `&addons=` the add-ons, and `&launch=1`
skips it. "New cluster" in
the top bar goes back to the launcher. `?mem=` and `?cpus=` still size a
single node.

### Exercises for training sites

`<k8s-exercise>` drops a lab into any page: a cluster that applies the
exercise's manifests, shows when it's ready, and checks the learner's work
with a button.

```html
<script src="https://browser-k8s.kurpuis.com/embed.js" defer></script>
<k8s-exercise src="exercises/scale-web.yaml"></k8s-exercise>
```

It's also on npm as [`browser-k8s`](packages/browser-k8s/): `import "browser-k8s"`.
To release a new version, set its `version`, merge, then push a matching tag
(`git tag -m v0.2.0 v0.2.0 && git push origin v0.2.0`; a tag needs a message when git signs tags): the Release workflow
([.github/workflows/release.yml](.github/workflows/release.yml)) publishes it
to npm with provenance, through trusted publishing, then creates the tag's
GitHub release.

The exercise is YAML: setup manifests and commands, ready conditions, and
checks (a resource exists, a rollout finished, Pods are Ready, a field's
value, an HTTP answer, or any shell command). See
[docs/exercises.md](docs/exercises.md), and the example in
[public/examples/](public/examples/).

## What works / what doesn't

Works: `kubectl apply/get/describe/delete/explain/edit`, namespaces, RBAC,
ConfigMaps, Secrets, Services (ClusterIP and NodePort; LoadBalancer, Ingress and
the Gateway API with the add-ons), Deployments,
ReplicaSets, Jobs, DaemonSets, StatefulSets and PersistentVolumeClaims (with
the storage add-on), `scale`, `rollout`, CoreDNS, and `kubectl
logs`/`exec` against the real kubelet. Standard `linux/arm64` images run
unmodified.

Doesn't: `kubectl port-forward` to your own machine, `hostPort` (the guest
kernel lacks the iptables multiport match the CNI needs for it),
NetworkPolicy (accepted, but not enforced: k3s's policy controller needs
ipset, which the guest kernel lacks), and ReadWriteMany volumes. LoadBalancer Services, Ingress, the Gateway API,
`kubectl top` and persistent volumes need their add-ons (above).

## Limitations

**Browsers.** See the note at the top: Chrome/Edge 137+ or Firefox 153+ on a
desktop. Safari 26 and earlier are not supported.

**The internet, as far as a web page can reach it.** The nodes' HTTP and
HTTPS requests are made by the page, with `fetch()` (see "The internet"
below), so they reach the sites that allow web pages to: GitHub's raw files,
npm, PyPI. Registries and Linux package mirrors don't, so `docker pull`-style
pulls from Docker Hub and `apk add` or `apt install` in a container fail.
Images come from the k8s disk, your image files, or a static registry you
serve, unless you run a relay (see "Through a relay"), which gives the nodes
the whole internet and live pulls. These are baked into the k8s disk and imported at boot:

| Image                                  | Use                       |
| -------------------------------------- | ------------------------- |
| `docker.io/library/nginx:alpine`       | the demo, web servers     |
| `docker.io/library/busybox:1.37`       | shells, jobs, one-offs    |

Use them by tag. Avoid `:latest` (and plain `nginx` or `busybox`, which mean
`:latest`): Kubernetes' default pull policy for `:latest` is `Always`, which
fails with `ErrImagePull` (unless your static registry has that tag). Any other tag defaults to `IfNotPresent`
and uses the local copy. For anything else, bring your own (see "Your own
images" below).

**Memory.** The cluster runs in its nodes' RAM (up to 4 GiB each, or 16 GiB
in browsers with 64-bit WebAssembly memory: Chrome and Edge 133+, Firefox
134+, Safari 27), and the browser keeps every page a guest has touched until the tab
closes. Past 4 GiB a node runs a kernel this repo builds for 64-bit memory
([build/kernel/](build/kernel/)). On one node
k3s, containerd and CoreDNS take about 500 MiB; an idle nginx Pod about
10 MiB, so small exercises fit with room to spare, but memory-hungry
workloads (JVMs, databases) won't. A four-node HA cluster asks for 7 GiB in
one tab.

**Several nodes, one tab.** The network between the nodes is the page, so
they all live and die with the tab, and a frame takes several hops (guest,
vsock, page, the other guest): fine for the cluster's own traffic and for
requests between Pods, slow for bulk transfers. Each node is a full VM, so
more nodes need more of your device's cores and memory.

**CPU.** Each guest runs aarch64 code through a JIT inside WebAssembly: fine
for `kubectl` and small workloads, slow for anything compute-heavy. A lone
node gets 4 CPUs by default on devices with 8 or more cores (it boots about
10 s faster than with 2); beyond 4, more CPUs add little.

## Your own images

Package them into one file with the npm package's command, serve it, and name
it in the URL (`?images=`, comma-separated, relative to the page) or in an
exercise (`images:`):

```sh
npx browser-k8s images pack redis:7.4-alpine ghcr.io/acme/api:v3 ./my-app.tar -o public/images.tar
# then open http://localhost:5173/?images=images.tar
```

It pulls each reference for `linux/arm64` with no Docker, or takes an image
archive you already have (`docker save`, `podman save`, `crane pull`,
`ferry image build --export`). The file is a plain tar: a list, then one image
archive per image. Each node reads it lazily over HTTP and imports its images
at boot, before Kubernetes runs any Pod.

**Images live on your disk, not in RAM.** Each node keeps containerd's store
(images, unpacked layers, containers' files) and k3s's own binaries on a data
disk in the browser's origin private file system (OPFS), so a node's tmpfs
holds a few MiB instead of hundreds. The unpacked image files are kept
between visits, per node name, so a file is downloaded and unpacked only
once; containerd's store starts over at every boot (a reload doesn't unmount
the disk, so it can't be trusted afterwards). If the browser's storage quota
is too small for every node's store (about 1.5 GiB a node, plus three times
its image files; Chromium's private windows get a share of RAM), the stores
stay in RAM and the terminal says why. A private window, or a second tab
of the same cluster, gets the store in memory instead (as before). `?store=memory`
keeps it in memory on purpose. The site's storage, in the browser's settings,
is where to clear it.

Or serve them as a **static registry**: the same images as files on any web
server, which the nodes pull from only when a Pod needs them, like a real
registry:

```sh
npx browser-k8s images registry redis:7.4-alpine ghcr.io/acme/api:v3 -o public/registry
# then open http://localhost:5173/?registry=registry/
```

Every node's containerd uses it as a mirror for Docker Hub, ghcr.io, quay.io,
registry.k8s.io, gcr.io and public ECR, so `image: redis:7.4-alpine` pulls
from it. Layers several images share are stored once. A pulled image is in
containerd's store, so it starts over at each boot like the rest.

## The internet

A page can't open sockets, but it can `fetch()`. Each node answers every DNS
name with one address of its own, where a small program
([build/egress](build/egress/)) takes the connection: it terminates TLS with a
certificate from a CA made at boot, and passes the request, now plain HTTP,
to the page, which makes it with `fetch()` and writes the response back. The
node trusts that CA, and so do its Pods: containerd mounts the node's CA
bundle over the image's (Debian, Alpine, Fedora paths) and sets
`NODE_EXTRA_CA_CERTS` and `REQUESTS_CA_BUNDLE` for Node.js and Python.

So `curl https://raw.githubusercontent.com/...` and `kubectl apply -f
https://...` work, from the node or a Pod, and npm's registry and PyPI answer
(packages and downloads). A site that doesn't allow web pages (no CORS
headers) gets a 502 whose body says so. Headers a page may not send without
the site's leave (npm's `npm-command`, pip's `Cache-Control`) are dropped
when a site refuses them. Only HTTP and HTTPS, on ports 80 and 443; no other protocols. A
page served over HTTPS makes plain-HTTP requests over HTTPS, since it can't
fetch `http:` URLs. `?egress=off` turns it off.

### Through a relay

A relay is an optional server, run next to the page, that makes the nodes'
requests instead of the page's `fetch()`. Then they reach every site, with
every header, as a server would: Docker Hub, `apk add`, any API. Images that
aren't on a node or in your static registry are pulled live: containerd
falls back from the static registry to the real one, through the relay.

```sh
npx browser-k8s relay --origin https://k8s.example.com   # the page's origin; port 8787
# then open the page with ?relay=https://relay.example.com/
```

Or with this repo's server, at `/relay` on the page's own origin:

```sh
npm run build && RELAY=1 npm start       # then open http://localhost:8080/?relay=/relay
RELAY=1 npm run dev                      # the same in the dev server
```

The page sends each request, as HTTP/1.1 bytes, in a plain `POST` (no CORS
preflight), and passes the relay's answer, the site's response as HTTP/1.1
bytes, back to the node untouched: redirects, compression and cookies as the
site sent them. In code: `createRelay()` from `browser-k8s/relay` is a Node
request handler to put in your own server.

A relay is a door to the internet for whoever can reach it, so it takes
requests only from pages on the origins you give (`--origin`; by default its
own host), and only to public addresses on ports 80 and 443: never private,
loopback or link-local ones (your cloud's metadata service included),
checked after DNS and connected to as checked. `--allow-host` and
`--deny-host` narrow the sites (`*.docker.io`). Other clients can fake an
Origin, so treat it as an open proxy to the public internet, and put it
behind HTTPS (a page served over HTTPS can't use an `http:` relay). Pulls
from Docker Hub count against the relay's address (anonymous limits).
`npx browser-k8s relay --help` lists the options.

A relay sees everything the cluster sends, in plain text: the page ends the
Pods' TLS itself (the egress CA) and passes the decrypted request on, so
`Authorization` headers, registry tokens and whatever is typed into `curl`
reach the relay. Use only a relay you trust. `?relay=` comes from the page's
URL, so a link can set it; the status bar (and the lab's header) then says
"through relay HOST".

## Adding an image to the k8s disk

1. Add its reference (with a tag that isn't `:latest`) to `IMAGES` in
   [build/build-k8s-disk.sh](build/build-k8s-disk.sh), or pass it in
   `EXTRA_IMAGES`. It's pulled for `linux/arm64`.
2. Rebuild the disk with `npm run build:disk` and reload the page.
3. Use it in a Pod by that reference. Keep images small: each one adds to the
   download and to the guest's memory once it runs.

## License

MIT: free to use, change and sell, for education or commercial work. See
[LICENSE](LICENSE).
