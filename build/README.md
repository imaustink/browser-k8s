# build/

Builds the **k8s disk** (`public/images/k8s.ext4`): a read-only ext4 image the
page attaches to the guest and the guest mounts at `/mnt/k8s`. It holds
everything the cluster needs, so nothing is fetched from the network at run
time.

| On the disk          | From                                                     |
| -------------------- | -------------------------------------------------------- |
| `k3s`                | the k3s release (`linux/arm64`), checked against its SHA-256 |
| `images/*.tar`       | container images pulled for `linux/arm64` with `crane`   |
| `bin/k8s-boot`       | [guest/k8s-boot](guest/k8s-boot): starts this node's part of the cluster |
| `bin/tapbridge`      | [tapbridge/](tapbridge/main.go) (Go, built for `linux/arm64`): bridges `tap0` to the page, the network between nodes |
| `bin/egress`         | [egress/](egress/main.go) (Go, `linux/arm64`): DNS, TLS and HTTP to the page's `fetch()`, the way out; and the containers' base spec |
| `bin/k8s-ready`      | [guest/k8s-ready](guest/k8s-ready): waits for it, in the terminal |
| `bin/web-demo`       | [guest/web-demo](guest/web-demo): deploys the nginx demo |
| `manifests/`         | [guest/web-demo.yaml](guest/web-demo.yaml), and [guest/web-demo.html](guest/web-demo.html): the page nginx serves, a template filled in with the Pod and node |
| `profile.sh`         | [guest/profile.sh](guest/profile.sh): `KUBECONFIG`, `k` alias, completion |

The other guest assets are not built here: the kernel comes from the
`unkernel` npm package, and Debian (`public/images/debian.erofs`, the guest's
root) from unkernel's GitHub release (`npm run setup`). The exception is the
kernel for nodes past 4 GiB (see "The wasm64 kernel" below).

## Build

```sh
npm run build:disk        # = build/build-k8s-disk.sh [out.ext4]
```

Needs `curl`, `crane`, Go (for tapbridge and egress) and `mke2fs` (e2fsprogs 1.43+). No
Docker, and it runs on Linux or macOS:

```sh
brew install go                                                       # or https://go.dev/dl/
go install github.com/google/go-containerregistry/cmd/crane@latest   # or brew install crane
brew install e2fsprogs                                                # macOS; apt install e2fsprogs on Debian/Ubuntu
```

Downloads are cached in `build/.cache/`. Environment: `K3S_VERSION`, `CRANE`
(path to crane), `EXTRA_IMAGES` (more image references, space-separated).

## What happens at boot

1. The page boots one unkernel instance per node, each with Debian as the root
   and the k8s disk as a second disk, both read lazily over HTTP. No guest has
   a network device to the outside.
2. In each, it runs `mount -o ro -L k8sdisk /mnt/k8s && /mnt/k8s/bin/k8s-boot`
   as root, with the node's part in the environment (`K8S_NODE`, `K8S_ROLE`
   `server` or `agent`, `K8S_IP`, `K8S_SERVER`, `K8S_NODES`, `K8S_ETCD`,
   `K8S_AFTER`; the top of [guest/k8s-boot](guest/k8s-boot) lists them all).
3. `k8s-boot` links `k3s` (and `kubectl`, `crictl`, `ctr`, which are k3s
   itself) into `/usr/local/bin`, creates `tap0` with the node's address and
   starts `tapbridge` on it (or, with no address, adds a dummy interface: k3s
   won't start without a default route), puts k3s's data directory on a tmpfs,
   links the images into `/var/lib/rancher/k3s/agent/images/` (k3s imports
   them at start), and starts `k3s server` or `k3s agent` in the background.
4. Once the node is Ready it drops `/run/k8s-ready`; the first control-plane
   node waits for every node and runs `web-demo` first. The page polls for
   that file; the terminal's `k8s-ready` waits on it too. If k3s exits, it
   drops `/run/k8s-failed` instead.

Logs in the guest: `/var/log/k8s-boot.log` (the steps), `/var/log/k3s.log`
(k3s itself), `/var/log/tapbridge.log` and `/var/log/egress.log`.

## Testing a change

```sh
npm run build:disk && npm run test:boot && npm run test:cluster
```

`test:boot` ([scripts/boot-test.mjs](../scripts/boot-test.mjs)) boots the same
kernel, Debian image and k8s disk in Node, with no network, does what the page
does, and checks that the node is Ready, the demo answers on its NodePort, and
a busybox Pod runs. `test:cluster`
([scripts/cluster-test.mjs](../scripts/cluster-test.mjs)) boots several nodes
in one Node process, joined over the same switch as the page
(`-- cp:2:2048,cp:2:2048,cp:2:2048,w:2:1024` for etcd), and checks every node
Ready, Pods across nodes, DNS, the NodePort on every node, and `logs`/`exec`
on a worker. Then reload the page for the real thing.

## Version pins

- k3s: `K3S_VERSION` in [build-k8s-disk.sh](build-k8s-disk.sh). The image list
  there must include the pause and CoreDNS images that version uses (see
  `k3s-images.txt` in its release).
- unkernel (kernel and Debian image): the exact version in
  [package.json](../package.json). Bumping it changes both.

## The wasm64 kernel

The npm package's kernel is lowered to 32-bit memory: at most 4 GiB a node.
unkernel's runtime also boots a kernel built for 64-bit memory (memory64, up
to the browsers' 16 GiB), but unkernel doesn't publish one, so
[kernel/](kernel/) builds it:

| File | Does |
| --- | --- |
| [kernel/build-kernel64.sh](kernel/build-kernel64.sh) | builds unkernel's SMP kernel for memory64 at a given unkernel commit (Linux only; about 25 minutes on 7 CPUs; `INSTALL_DEPS=1` installs clang 22, Node 24 and Zig 0.16 with apt) |
| [kernel/bundle-kernel64.mjs](kernel/bundle-kernel64.mjs) | adds the npm bundle's initramfs, command line and data disk template to it, so it boots like the bundled kernel |
| [kernel/check-kernel64.mjs](kernel/check-kernel64.mjs) | checks the result and boots it in Node at 6 GiB |

CI does all three ([kernel64.yml](../.github/workflows/kernel64.yml)) when the
pinned unkernel changes, for the commit in its version
(`0.3.0-261208-e33fa0c` is `e33fa0c`), and publishes `unkernel64.wasm` as the
release `kernel64-v<unkernel version>`. `npm run setup` downloads it into
`public/images/` if that release exists; without it, nodes stay at 4 GiB.
After upgrading unkernel, the deploy that the workflow starts picks up the new
kernel.

To build it on a Mac, in a throwaway [ferry](https://github.com/imaustink/ferry) cluster:

```sh
ferry -p kernel64 up --disposable
export KUBECONFIG="$(ferry -p kernel64 kubeconfig)"
kubectl apply -f build/kernel/pod.yaml && kubectl wait --for=condition=Ready pod/kernel64-build
kubectl cp build/kernel/build-kernel64.sh kernel64-build:/root/
kubectl exec kernel64-build -- env INSTALL_DEPS=1 JOBS=7 bash /root/build-kernel64.sh e33fa0c /root/out
kubectl cp kernel64-build:/root/out/vmlinux64-smp.wasm vmlinux64-smp.wasm
node build/kernel/bundle-kernel64.mjs vmlinux64-smp.wasm public/images/unkernel64.wasm
node build/kernel/check-kernel64.mjs public/images/unkernel64.wasm
ferry -p kernel64 down --purge && ferry profile rm kernel64
```
