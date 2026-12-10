# browser-k8s

Run a real Kubernetes cluster **entirely inside a browser tab**, with no
server behind it.

> **This is not a web terminal connected to a remote Kubernetes cluster.** There
> is no backend API, no remote node, and nothing your `kubectl` commands talk to
> over the network. The only thing served is **static files** (GitHub Pages on
> the live demo). The whole cluster runs client-side, in a Linux machine in your
> tab. Reload the page and it's gone.

![Nginx Demo](./img/nginx-demo.png)

**▶ Try it live: <a href="https://imaustink.github.io/browser-k8s/" target="_blank">https://imaustink.github.io/browser-k8s/</a>**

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
Debian userland and a single-node [k3s](https://k3s.io/) cluster: a real
`kube-apiserver` backed by SQLite (via kine), a real `kubelet`, and
`containerd` running real containers. Nothing is provisioned server-side and
no request ever leaves the browser, so learners get a throwaway cluster they
can break and reset freely.

**There is no server-side infrastructure of any kind.** Hosting the app is just
static file serving: the live demo is plain GitHub Pages, and locally it's a
tiny static server that adds the COOP/COEP headers the guest's CPUs need. See
[docs/how-it-works.md](docs/how-it-works.md) for the architecture.

## Repository layout

| Path                 | What it is                                                         |
| -------------------- | ------------------------------------------------------------------ |
| `index.html`, `src/` | The web frontend: boots unkernel, xterm.js terminal, Pod preview   |
| `build/`             | Builds the k8s disk (k3s + offline images) and its guest scripts   |
| `scripts/`           | Asset setup (downloads the Debian image) and the Node boot test    |
| `server/`            | Zero-dep static server with COOP/COEP headers and Range requests   |
| `spike/unkernel/`    | The spike that led to the move from v86 to unkernel, with results  |

## Quick start

Needs Node 24+, and for the k8s disk `crane` and `mke2fs` (see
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
npm run test:boot      # boots the same guest in Node, offline, and checks the cluster
npm run test:browser -- http://localhost:8080/   # Chrome, Firefox, WebKit: boots, kubectl, preview,
                                                 # and the unsupported-browser message without JSPI
```

`test:browser` needs Playwright's browsers: `npx playwright-core install
chromium firefox webkit`.

## Using it

The terminal is a root shell on the node. While the cluster starts (about a
minute) it shows progress, then the node and the demo:

```sh
kubectl get nodes
kubectl get pods -A
kubectl run hello --image=busybox:1.37 --restart=Never -- echo hello
kubectl logs hello
```

At boot the page deploys an nginx demo (`web-demo`; its manifest is at
`/etc/kubernetes/demo/web-demo.yaml`): a Deployment and a NodePort Service on
port 30080. The panel under the terminal fetches a URL **from inside the
node**, so it can show a Pod IP, a Service IP, or a NodePort on localhost; it
opens on `http://localhost:30080/`. Run `web-demo` again any time to
redeploy it.

URL options: `?mem=4096` sets the guest's memory in MiB (1024–4096, default
2048), and `?cpus=4` its CPU count (2–4, default 2).

## What works / what doesn't

Works: `kubectl apply/get/describe/delete/explain/edit`, namespaces, RBAC,
ConfigMaps, Secrets, Services (ClusterIP and NodePort), Deployments,
ReplicaSets, Jobs, DaemonSets, `scale`, `rollout`, CoreDNS, and `kubectl
logs`/`exec` against the real kubelet. Standard `linux/arm64` images run
unmodified.

Doesn't: `kubectl port-forward` to your own machine, Ingress (traefik is not
included), LoadBalancer Services, and persistent volumes (local-storage is
disabled).

## Limitations

**Browsers.** See the note at the top: Chrome/Edge 137+ or Firefox 153+ on a
desktop. Safari 26 and earlier are not supported.

**No registry.** Nothing in the tab can reach the network, so the node cannot
pull images. A few images are baked into the k8s disk and imported at boot:

| Image                                  | Use                       |
| -------------------------------------- | ------------------------- |
| `docker.io/library/nginx:alpine`       | the demo, web servers     |
| `docker.io/library/busybox:1.37`       | shells, jobs, one-offs    |

Use them by tag. Avoid `:latest` (and plain `nginx` or `busybox`, which mean
`:latest`): Kubernetes' default pull policy for `:latest` is `Always`, which
fails offline with `ErrImagePull`. Any other tag defaults to `IfNotPresent`
and uses the local copy. Anything else fails to pull.

**Memory.** The cluster runs in the guest's RAM (2 GiB by default, up to
4 GiB with `?mem=`), and the browser keeps every page the guest has touched
until the tab closes. k3s, containerd and CoreDNS take about 500 MiB; an idle
nginx Pod about 10 MiB, so small exercises fit with room to spare, but
memory-hungry workloads (JVMs, databases) won't.

**CPU.** The guest runs aarch64 code through a JIT inside WebAssembly: fine
for `kubectl` and small workloads, slow for anything compute-heavy.

## Adding an image

1. Add its reference (with a tag that isn't `:latest`) to `IMAGES` in
   [build/build-k8s-disk.sh](build/build-k8s-disk.sh), or pass it in
   `EXTRA_IMAGES`. It's pulled for `linux/arm64`.
2. Rebuild the disk with `npm run build:disk` and reload the page.
3. Use it in a Pod by that reference. Keep images small: each one adds to the
   download and to the guest's memory once it runs.
