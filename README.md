# browser-k8s

Run a real (but gutted) Kubernetes control plane **inside a browser tab**.

A user types `kubectl` into an in-page terminal. Those commands run inside an
x86 Linux VM emulated by [v86](https://github.com/copy/v86), talking to a real
`kube-apiserver` backed by SQLite (via [kine](https://github.com/k3s-io/kine))
instead of etcd. A real `kubelet` + `containerd` run inside the VM, so pods
actually execute containers on a genuine node.

No server-side infrastructure. The whole cluster — control plane and a real
container-running node — boots unattended inside a single browser tab. See
[plan.md](plan.md) for the original design and [docs/how-it-works.md](docs/how-it-works.md)
for the architecture.

## Repository layout

| Path                | What it is                                                        |
| ------------------- | ---------------------------------------------------------------- |
| `index.html`, `src/`| The web frontend: v86 emulator + xterm.js terminal               |
| `server/`           | Zero-dep static server that sends the required COOP/COEP headers |
| `scripts/`          | `setup-assets.mjs` copies v86 runtime files into `public/v86/`   |
| `build/`            | Pipeline that builds the Alpine + Kubernetes guest image          |
| `public/images/`    | Where guest disk images / snapshots are served from              |

## Quick start (frontend)

```sh
npm install            # also copies v86 assets into public/v86/
cp .env.example .env.local   # then point VITE_IMAGE_URL at a guest image
npm run dev            # http://localhost:5173
```

`npm run dev` and `npm start` both serve with the cross-origin isolation
headers v86 needs for `SharedArrayBuffer`:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

You need a guest image in `public/images/`. To verify the emulator + terminal
plumbing, drop in any small v86-compatible Linux ISO as `linux.iso` (see
[public/images/README.md](public/images/README.md)). For the actual
Kubernetes node image, run the [build pipeline](build/README.md).

### Production

```sh
npm run build          # typecheck + bundle into dist/
npm start              # serves dist/ on :8080 with COOP/COEP headers
```

## Building the Kubernetes node image

The full pipeline (binaries → Alpine rootfs → bootable image)
lives in [build/](build/):

```sh
cd build && ./build-image.sh
```

Then capture a boot snapshot via the toolbar's **Save snapshot** button so the
page loads in seconds instead of cold-booting. Details and the two boot modes
(9p filesystem vs. raw disk) are documented in [build/README.md](build/README.md).

## Toolbar

- **Save snapshot** — capture the running VM state as `preboot.bin` (used for
  fast boot; serve it and set `VITE_INITIAL_STATE=/preboot.bin`).
- **Restore** — load a previously saved snapshot.
- **Reset** — reboot the VM.

## What works / what doesn't

Works: `kubectl apply/get/describe/delete/explain`, namespaces, RBAC,
ConfigMaps/Secrets/Services (stored), Deployments/ReplicaSets/Jobs (real Pods
run on the node), `scale`, `rollout`, and `kubectl logs`/`exec` against the real
kubelet.

Doesn't: `kubectl port-forward`. Resource limits are stored and visible; CPU CFS
quota is disabled (the emulated kernel lacks `CONFIG_CFS_BANDWIDTH`).
