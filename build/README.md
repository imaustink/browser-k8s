# Build pipeline: the Kubernetes node disk image

This turns a stripped `kube-apiserver` + `kine` into something
v86 can boot in the browser.

```
fetch-binaries.sh   -> build/bin/{kube-apiserver,kubectl,kine}
Dockerfile.rootfs   -> Alpine rootfs with everything baked in
build-image.sh      -> build/rootfs/ (flat tree) and build/k8s-node.img (ext4)
guest-init.sh       -> runs inside the guest: kine -> apiserver -> kubelet
```

## Quick start

```sh
cd build
./build-image.sh          # fetches binaries, builds rootfs
```

Then make the result available to the frontend (one of two ways below).

## Two ways to boot in v86

### A. 9p filesystem (recommended, no disk image to build)

v86 can boot a Linux kernel and mount a **flat filesystem tree** over 9p. This
skips disk-image creation entirely — you serve `build/rootfs/` plus an
`fs.json` index and a kernel/initrd.

1. Generate the flat fs + index from `build/rootfs/` using v86's
   `tools/fs2json.py` and `copy-to-sha256.py`
   (see <https://github.com/copy/v86/tree/master/tools>).
2. Serve the resulting `flat/` dir at `/images/k8s/` and `fs.json` alongside.
3. Configure the frontend:
   ```sh
   VITE_IMAGE_TYPE=filesystem
   VITE_FS_BASE_URL=/images/k8s/
   VITE_FS_JSON_URL=/images/k8s/fs.json
   VITE_CMDLINE="console=ttyS0 rw root=host9p rootfstype=9p rootflags=trans=virtio,cache=loose init=/etc/start-k8s"
   ```
   You also need a kernel — point `bzimage`/`initrd` at a v86-compatible Linux
   build (see the v86 image docs).

### B. Raw disk image

`build-image.sh` produces `k8s-node.img` (ext4) when `genext2fs` or
`mkfs.ext4 -d` is available (Linux host, or run the script inside a Linux
container on macOS). Copy it into `../public/images/` and set:

```sh
VITE_IMAGE_TYPE=hda
VITE_IMAGE_URL=/images/k8s-node.img
VITE_IMAGE_ASYNC=true     # stream large images via range requests
VITE_IMAGE_SIZE=<bytes>
```

## Fast boot with a snapshot

Cold-booting kube-apiserver inside v86 takes ~30–60s. Do it once, then capture
a snapshot so users load in seconds:

1. Boot the image in the browser, wait until `kubectl get nodes` shows
   `browser-node Ready`.
2. Click **Save snapshot** in the toolbar — this downloads `preboot.bin`.
3. Put `preboot.bin` in `../public/` and set `VITE_INITIAL_STATE=/preboot.bin`.

Subsequent loads resume from the ready state instead of cold-booting.

## Notes & caveats

- The cluster runs `--authorization-mode=AlwaysAllow --anonymous-auth=true`.
  It is single-tenant and browser-local; never expose it as a real cluster.
- Booting a custom rootfs in v86 still needs a compatible Linux kernel. The
  v86 project documents how to build/obtain kernels and images:
  <https://github.com/copy/v86#how-to-build-the-disk-images>.
