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
| `bin/k8s-ready`      | [guest/k8s-ready](guest/k8s-ready): waits for it, in the terminal |
| `bin/web-demo`       | [guest/web-demo](guest/web-demo): deploys the nginx demo |
| `manifests/`         | [guest/web-demo.yaml](guest/web-demo.yaml), and [guest/web-demo.html](guest/web-demo.html): the page nginx serves, a template filled in with the Pod and node |
| `profile.sh`         | [guest/profile.sh](guest/profile.sh): `KUBECONFIG`, `k` alias, completion |

The other two guest assets are not built here: the kernel comes from the
`unkernel` npm package, and Debian (`public/images/debian.erofs`, the guest's
root) from unkernel's GitHub release (`npm run setup`).

## Build

```sh
npm run build:disk        # = build/build-k8s-disk.sh [out.ext4]
```

Needs `curl`, `crane`, Go (for tapbridge) and `mke2fs` (e2fsprogs 1.43+). No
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
(k3s itself) and `/var/log/tapbridge.log`.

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
