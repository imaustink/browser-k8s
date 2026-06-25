# browser-k8s — Copilot instructions

A full Kubernetes cluster (control plane **and** a real container-running node)
that boots unattended inside a single browser tab. There is **no backend**: an
x86 PC is emulated in WebAssembly ([v86](https://github.com/copy/v86)), an Alpine
Linux i686 guest runs inside it, and real `kube-apiserver` / `kubelet` /
`containerd` / `runc` run inside that guest — all compiled for 32-bit x86.

Read [docs/how-it-works.md](../docs/how-it-works.md) first; it explains the whole
architecture and the bugs we already solved.

## Architecture (where things live)

- **Host app (runs in the browser):** TypeScript + Vite + xterm.js.
  - [src/emulator.ts](../src/emulator.ts) — boots the v86 machine.
  - [src/config.ts](../src/config.ts) — emulator config (RAM, boot mode, kernel cmdline).
  - [server/server.mjs](../server/server.mjs) — static server that sets COOP/COEP headers.
  - [scripts/setup-assets.mjs](../scripts/setup-assets.mjs) — stages v86 runtime + BIOS into `public/`.
- **Guest boot script:** [build/guest-init.sh](../build/guest-init.sh) — the single
  most important file. Brings up kine → apiserver → controller-manager →
  scheduler → node, in order. **It is SHARED by the amd64 Docker test path and
  the v86 path — every line must be safe in both** (guard host-specific bits with
  `|| true`).
- **v86 image pipeline:** [build/v86-image/](../build/v86-image/) — `Dockerfile`
  (Alpine i386 rootfs), `build-v86-image.sh` (builds + exports the 9p rootfs to
  `public/images/v86-k8s/`), `build-images.sh` (offline pause + busybox image
  tarballs), `k8s.initd` (OpenRC service that runs guest-init.sh).
- **386 binaries:** staged in `build/v86-image/bin/` (gitignored).

## Commands

- `npm run dev` — setup assets + Vite dev server (COOP/COEP configured).
- `npm run build` — `tsc --noEmit` typecheck + Vite build.
- `npm run typecheck` — TypeScript check only. **Run this after editing any `src/` file.**
- Rebuild the guest image after editing `guest-init.sh`, the `Dockerfile`, CNI/
  containerd config, or the 386 binaries:
  `cd build/v86-image && ./build-v86-image.sh`
  (output is ~300 MB into `public/images/v86-k8s/`, which is gitignored).
- There is **no unit/e2e test suite** in this repo. Validation is done by booting
  the image in the browser and running `kubectl` commands (see below).

## How to validate a guest change

The control plane on emulated 386 takes ~1–2 min to become ready; full boot to
`browser-node Ready` is ~75–90 s after that. To test:

1. Rebuild the image (above).
2. Reload the browser tab (`http://localhost:5173/`) for a clean boot, or use the
   "Reset" button.
3. In the VM's serial terminal: `kubectl get nodes`, then
   `kubectl run test --image=docker.io/i386/busybox --image-pull-policy=Never --command -- sh -c 'uname -a; sleep 3600'`.
4. `kubectl logs` / `kubectl exec` work on the real node (the apiserver dials the
   kubelet at its InternalIP — see the gotcha below). `crictl logs <id>` inside
   the VM is still useful for low-level debugging, after
   `export CONTAINER_RUNTIME_ENDPOINT=unix:///run/containerd/containerd.sock`.

## Hard-won gotchas — DON'T regress these

- **32-bit only.** v86 is 386. All Go binaries are built `GOOS=linux GOARCH=386`
  inside a `golang:1.22` container (matches k8s v1.29's toolchain). `kine` is the
  exception: it **must** be built with `CGO_ENABLED=1` on musl, or SQLite is
  disabled at runtime.
- **Loopback is down** in v86's Alpine and the control plane talks over
  `127.0.0.1`. guest-init.sh brings `lo` up and sets the hostname; keep that.
- **9p root can't do overlayfs** → containerd uses the **`native`** snapshotter
  (set in the Dockerfile via `sed` on the generated config).
- **`ctr` is in the `containerd-ctr` apk package**, not `containerd`. Without it,
  offline image import silently fails and containerd tries (and fails) to pull
  from a registry.
- **No 386 `pause` image upstream** → we build our own ([build/pause/pause.go](../build/pause/pause.go)).
- **kubelet rejects a loopback `--node-ip`** → `eth0` gets a static `10.0.2.15`.
- **`nodelifecycle` controller is required** to clear kubelet's not-ready taint
  (it's in the controller-manager `--controllers` list).
- **The `virt` kernel has no `CONFIG_CFS_BANDWIDTH`**, so cgroup v2 has no
  `cpu.max`. kubelet runs with **`--cpu-cfs-quota=false`** or every workload
  container dies with `cpu.max: no such file or directory` (exit 128). Do not
  remove this flag.
- **`kubectl logs`/`exec` need the apiserver to reach the kubelet by IP.** There's
  no DNS in the VM, so the apiserver runs with
  **`--kubelet-preferred-address-types=InternalIP,Hostname`**; without it, logs/exec
  fail with `lookup browser-node ... connection refused`. Keep `eth0`'s static IP
  and this flag together.
- Workload images are baked in as tarballs and imported at boot; Pods use
  `imagePullPolicy: Never` (no registry is reachable from the tab). Available
  images: `docker.io/i386/busybox:latest`, `docker.io/browser-k8s/nginx:386`,
  and `docker.io/browser-k8s/pause:386` (the sandbox). To add another, drop a
  build into [build/v86-image/build-images.sh](../build/v86-image/build-images.sh),
  `COPY` its tar in the Dockerfile, add a `ctr ... images tag` line in
  guest-init.sh, then rebuild both images.

## Conventions

- Prefer TypeScript for host code. Keep `guest-init.sh` POSIX `sh` (busybox), not bash.
- Make only the change requested; don't refactor or "improve" unrelated code, and
  don't add comments/docs to code you didn't change.
- Keep `guest-init.sh` safe for both the Docker and v86 paths.
- `public/images/v86-k8s/`, `build/v86-image/bin/`, `build/v86-image/images/`, and
  the copied `guest-init.sh` are gitignored — don't commit them.
