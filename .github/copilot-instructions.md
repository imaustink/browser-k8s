# browser-k8s — Copilot instructions

A full Kubernetes cluster (control plane **and** real container-running nodes)
that boots unattended inside a single browser tab. There is **no backend**: a
real Linux kernel compiled to WebAssembly
([unkernel](https://github.com/pithings/unkernel)) runs a Debian aarch64
userland and [k3s](https://k3s.io/), all from static files. A launcher picks
the nodes; each node is its own unkernel instance, and the page switches
Ethernet frames between them.

Read [docs/how-it-works.md](../docs/how-it-works.md) first.

## Architecture (where things live)

- **Host app (runs in the browser):** TypeScript + Vite + xterm.js.
  - [src/k8s.ts](../src/k8s.ts) — boots one guest per node (unkernel SDK), runs `k8s-boot` with each node's role, shares the kubeconfig with workers, shells, preview requests.
  - [src/net/switch.ts](../src/net/switch.ts) — the Ethernet switch between nodes (type-strippable TS: Node's tests import it directly).
  - [src/support.ts](../src/support.ts) — browser check (JSPI, cross-origin isolation) and the unsupported message (Safari 26 and older get their own).
  - [src/config.ts](../src/config.ts) — asset URLs, presets, the launcher's choices and checks, `?nodes=cp:2:2048,w:2:1024`.
  - [src/main.ts](../src/main.ts) — launcher, a terminal tab per node, status bar, Pod preview panel.
  - [server/server.mjs](../server/server.mjs) — static server with COOP/COEP headers and Range requests.
  - [scripts/setup-assets.mjs](../scripts/setup-assets.mjs) — downloads and checks the Debian image.
- **Guest scripts:** [build/guest/](../build/guest/) — `k8s-boot` (starts k3s; the
  most important file), `k8s-ready`, `web-demo`, `web-demo.yaml`, `profile.sh`.
  POSIX `sh`. They ship on the k8s disk, not in the page.
- **k8s disk:** [build/build-k8s-disk.sh](../build/build-k8s-disk.sh) — k3s +
  offline images (crane) + guest scripts + `tapbridge` ([build/tapbridge/](../build/tapbridge/), Go)
  into `public/images/k8s.ext4` (mke2fs).

## Commands

- `npm run dev` — setup assets + Vite dev server (COOP/COEP configured).
- `npm run build` — `tsc --noEmit` typecheck + Vite build.
- `npm run typecheck` — **run this after editing any `src/` file.**
- `npm run build:disk` — rebuild the k8s disk after editing anything in `build/`.
- `npm run test:boot` — boots one node in Node (offline) and checks the
  cluster. **Run this after any guest-side change.**
- `npm run test:cluster -- cp:2:2048,w:2:1024` — several nodes in Node over the
  switch. **Run this after any change to the network or to node roles.**
- `npm run test:browser -- <url>` — Chrome, Firefox and WebKit against a running
  build: boot, kubectl, preview, and the unsupported message without JSPI.

## Hard-won gotchas — DON'T regress these

- **Load the kernel with `{ smp: true }`.** k3s needs the cpuset cgroup
  controller, which only the SMP kernel has; without the option `cpus: 2`
  silently runs on one CPU and k3s refuses to start.
- **Worker kernels take specs, not objects.** With `worker: true` (implied by
  `cpus > 1` on the web), disks and the network must be plain specs
  (`{ kind: "http", url, ... }`); asset URLs must be absolute.
- **k3s needs a default route.** The guest has no NIC; `k8s-boot` adds a dummy
  interface with one. Without it k3s waits 60 s and exits.
- **No `:latest` images.** The default pull policy for `:latest` is `Always`,
  which fails offline. Bake images in with a specific tag.
- **Disk URLs are content-versioned and opened with `ignoreValidator`.** The
  guest reads them in ranges; a stale cached copy mixed with a new one corrupts
  the disk, and GitHub Pages' edge nodes disagree on ETags.
- **Nodes reach each other only through the page.** No unkernel network
  device is used: tapbridge carries `tap0`'s frames over vsock (which works in
  worker mode, unlike custom network backends). Pass `--node-ip` and
  `--flannel-iface tap0`, or k3s picks the wrong interface.
- **etcd joins one member at a time.** A joining control-plane node waits for
  the previous one's API server (`K8S_AFTER`); don't start them all at once.
  Use etcd (`K8S_ETCD=1`) only with more than one control-plane node.
- **Workers have no admin kubeconfig.** The page copies it from the first
  control-plane node; `k8s-boot` on a worker waits for it.
- **k3s's data dir is a tmpfs** (containerd's overlayfs snapshotter can't stack
  on the root's overlay, and the cluster is meant to vanish on reload).
- **Browser support is feature-detected** (unkernel's `checkSupport()`), not
  by user agent; the user agent only picks the message's wording.

## Conventions

- Prefer TypeScript for host code; keep guest scripts POSIX `sh`.
- Make only the change requested; don't refactor or "improve" unrelated code.
- `public/images/*.erofs`, `public/images/*.ext4` and `build/.cache/` are
  build artifacts — don't commit them.
