# build/

Builds the **k8s disk** (`public/images/k8s.ext4`): a read-only ext4 image the
page attaches to the guest and the guest mounts at `/mnt/k8s`. It holds
everything the cluster needs, so nothing is fetched from the network at run
time.

| On the disk          | From                                                     |
| -------------------- | -------------------------------------------------------- |
| `k3s`                | the k3s release (`linux/arm64`), checked against its SHA-256 |
| `images/*.tar`       | container images pulled for `linux/arm64` with `crane`   |
| `bin/k8s-boot`       | [guest/k8s-boot](guest/k8s-boot): starts the cluster     |
| `bin/k8s-ready`      | [guest/k8s-ready](guest/k8s-ready): waits for it, in the terminal |
| `bin/web-demo`       | [guest/web-demo](guest/web-demo): deploys the nginx demo |
| `manifests/`         | [guest/web-demo.yaml](guest/web-demo.yaml)               |
| `profile.sh`         | [guest/profile.sh](guest/profile.sh): `KUBECONFIG`, `k` alias, completion |

The other two guest assets are not built here: the kernel comes from the
`unkernel` npm package, and Debian (`public/images/debian.erofs`, the guest's
root) from unkernel's GitHub release (`npm run setup`).

## Build

```sh
npm run build:disk        # = build/build-k8s-disk.sh [out.ext4]
```

Needs `curl`, `crane` and `mke2fs` (e2fsprogs 1.43+). No Docker, and it runs
on Linux or macOS:

```sh
go install github.com/google/go-containerregistry/cmd/crane@latest   # or brew install crane
brew install e2fsprogs                                                # macOS; apt install e2fsprogs on Debian/Ubuntu
```

Downloads are cached in `build/.cache/`. Environment: `K3S_VERSION`, `CRANE`
(path to crane), `EXTRA_IMAGES` (more image references, space-separated).

## What happens at boot

1. The page boots unkernel with Debian as the root and the k8s disk as a
   second disk, both read lazily over HTTP. The guest has no network device.
2. It runs `mount -o ro -L k8sdisk /mnt/k8s && /mnt/k8s/bin/k8s-boot` as root.
3. `k8s-boot` links `k3s` (and `kubectl`, `crictl`, `ctr`, which are k3s
   itself) into `/usr/local/bin`, adds a dummy interface with a default route
   (k3s won't start without one), puts k3s's data directory on a tmpfs, links
   the images into `/var/lib/rancher/k3s/agent/images/` (k3s imports them at
   start), and starts `k3s server` in the background.
4. Once the node is Ready it runs `web-demo` and drops `/run/k8s-ready`. The
   page polls for that file; the terminal's `k8s-ready` waits on it too. If
   k3s exits, it drops `/run/k8s-failed` instead.

Logs in the guest: `/var/log/k8s-boot.log` (the steps) and
`/var/log/k3s.log` (k3s itself).

## Testing a change

```sh
npm run build:disk && npm run test:boot
```

`test:boot` ([scripts/boot-test.mjs](../scripts/boot-test.mjs)) boots the same
kernel, Debian image and k8s disk in Node, with no network, does what the page
does, and checks that the node is Ready, the demo answers on its NodePort, and
a busybox Pod runs. Then reload the page for the real thing.

## Version pins

- k3s: `K3S_VERSION` in [build-k8s-disk.sh](build-k8s-disk.sh). The image list
  there must include the pause and CoreDNS images that version uses (see
  `k3s-images.txt` in its release).
- unkernel (kernel and Debian image): the exact version in
  [package.json](../package.json). Bumping it changes both.
