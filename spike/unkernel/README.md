# Spike: unkernel instead of v86, and memory past 4 GiB

Question: can browser-k8s move from v86 (capped at 1792 MiB, i686 only) to
[unkernel](https://github.com/pithings/unkernel) (Linux 7.3 compiled to
WebAssembly, running aarch64 userland), and how far can guest memory go?

Tested 2026-12-09 on an M-series Mac (16 cores, 128 GB), unkernel
`0.3.0-261208-e33fa0c`, k3s `v1.37.2+k3s1` (arm64), Debian guest, 2 CPUs,
Node 24.21 and headless Google Chrome 158.

## Answers

| Question | Answer |
| --- | --- |
| Does k3s run on unkernel? | Yes. Real node, CoreDNS, containerd, our nginx demo; `kubectl logs` and `exec` work. Needs the SMP kernel (cpuset controller), so 2+ CPUs. |
| In the browser? | Yes, in Chrome 158 at 4 GiB (lowered kernel) and at 16 GiB (wasm64 kernel). |
| Faster than v86? | Much. Node Ready in 23–34 s and the demo pod running about 50–60 s after boot, against "~90 s" to the apiserver on v86 (docs/how-it-works.md). |
| Usable memory, stock npm bundle | Up to 4 GiB (lowered kernel; the runtime refuses more than 65536 pages). 4096 MiB request gives 4005 MiB `MemTotal`. |
| Usable memory, self-built wasm64 kernel | Up to 16 GiB. Verified by committing 13 GiB of random data in the guest (Node and Chrome) with the cluster still serving. |
| Can it go past 16 GiB? | No. Chrome rejects 17 GiB: "value 278528 is above the upper bound 262144". The kernel is also linked with `--max-memory=2^34`. |
| Can it stay offline / serverless like today? | Yes. With every guest connection refused, k3s came up from its air-gap image bundle and ran nginx from a local OCI tarball with `imagePullPolicy: Never`; zero egress attempts. |
| Do we need more than 1792 MiB? | Not for small demos: 100 idle nginx pods fit in 1792 MiB (291 MiB left; about 9–10 MiB per pod). At 4 GiB, 100 pods left 2.5 GiB free and kubelet's 110-pod cap binds first. Extra memory matters for real workloads. |
| Safari? | **No.** unkernel needs JSPI (Chrome/Edge 137+, Firefox 153+, Safari 27+). Safari 26.6 has none, so neither kernel runs there. v86 works in Safari today. |
| Images | arm64 images run unmodified (`uname -m` in the pod: `aarch64`). The 386-only constraint goes away. |

## Measurements

All with 2 CPUs. "Ready" = `k3s server` start to node Ready; "demo" = `kubectl apply` to rollout complete.

| Run | Kernel | Memory | Ready | CoreDNS | Demo | Fill test |
| --- | --- | --- | --- | --- | --- | --- |
| Node | lowered (bundle) | 4 GiB | 28 s | +20 s | 10 s | 2.5 GiB OK, host RSS 4.2 GiB |
| Chrome 158 | lowered (bundle) | 4 GiB | 23 s | +16 s | 5 s | 2.5 GiB OK, Chrome +4.0 GiB |
| Node | wasm64 (self-built) | 8 GiB | 34 s | +20 s | 10 s | 6 GiB OK, host RSS 7.6 GiB |
| Node | wasm64 (self-built) | 16 GiB | 33 s | +20 s | 10 s | 13 GiB OK (RSS 5.5 GiB: the macOS compressor held part of it; no swap) |
| Chrome 158 | wasm64 (self-built) | 16 GiB | 28 s | +17 s | 6 s | 13 GiB OK, Chrome +13.7 GiB |
| Node, air-gapped | lowered | 4 GiB | 28 s | +14 s | 3 s | 0 egress attempts |

wasm64 and lowered run at about the same speed, as unkernel's own notes say.
Logs are in `results/`.

## What it takes

- **Up to 4 GiB:** the stock npm package. Load the bundle with
  `loadKernelModule(url, { smp: true })`, or `cpus: 2` silently falls back
  to one CPU and k3s refuses to start (no cpuset). In a worker
  (`worker: true`, implied by `cpus > 1` on the web), pass the network as a
  spec (`{ kind: "net", backend: { kind: "wisp", servers } }`), not a backend
  object.
- **4–16 GiB:** build the SMP kernel yourself (`kernel-build/`): Debian
  trixie, clang/lld 22 from apt.llvm.org, Zig 0.16, Node ≥ 24 with JSPI
  (24.11 fails setup.sh's check), then `zig build -Dkwemu-jit=true`,
  `kernel/build.sh toolchain`, `kernel/build.sh smp`. About 25 minutes in a
  7-CPU ferry pod. Output `vendor/build/kernel-smp/vmlinux` (12.8 MB,
  memory64). Boot it with the bundle's initramfs and command line
  (`bundledBoot(bundle).initrd/.cmdline`); `moduleIsMemory64()` picks the
  memory type, so no runtime changes are needed. setup.sh only accepts ELF
  tools, so this must run on Linux.
- **Offline:** ship `k3s-arm64` (71 MiB), the k3s air-gap images
  (`k3s-airgap-images-arm64.tar.zst`, 179 MiB; could be trimmed to
  pause + coredns) and our app images as OCI tarballs, dropped into
  `/var/lib/rancher/k3s/agent/images/`. In the page that would be an HTTP
  disk (Range requests) rather than a host mount. Keep k3s's data dir on a
  data disk (OPFS) rather than tmpfs, or every unpacked image sits in RAM
  (about 600 MiB with the full air-gap bundle).

## Recommendation

1. Port to unkernel on the stock lowered SMP bundle with a 2 GiB default and
   an option up to 4 GiB. It is faster, runs arm64 images, and measured
   memory needs show 2 GiB is plenty for the demo workloads.
2. Decide on Safari before committing. Losing Safari until Safari 27 is the
   real cost of this move, not memory.
3. Offer 4–16 GiB later as an opt-in "large node", serving the self-built
   wasm64 kernel when `checkSupport().memory64` is true. It works, but it
   means building and pinning our own kernel, and a guest that fills its
   memory keeps that much host RAM until the tab closes (no balloon).

## Files

- `k3s-spike.mjs`: Node harness: boot, install k3s, demo, fill. `node k3s-spike.mjs MEM CPUS [kernel.wasm|bundled] FILL_MIB`
- `airgap.mjs`: the same with no egress, k3s and images from a host dir.
- `density.mjs`: scale nginx in steps of 10 until not Ready or low memory.
- `serve.mjs`, `web/index.html`, `drive.mjs`: browser test (COOP/COEP static server with Range and a Wisp endpoint; page; Playwright driver for system Chrome). `node serve.mjs`, then `node drive.mjs "?mem=4096&cpus=2" 2500`.
- `kernel-build/`: the ferry pod and script that built the wasm64 SMP kernel.
