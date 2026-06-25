#!/usr/bin/env bash
# Build the browser-k8s guest disk image end to end.
#
#   1. fetch static binaries (kube-apiserver, kubectl, kine)
#   2. build the Alpine rootfs via Docker
#   3. export the rootfs and pack it into a raw ext4 disk image for v86
#
# Requirements on the host: docker, and (for step 4) a Linux environment with
# mke2fs/e2cp OR genext2fs. On macOS run step 4 inside a Linux container — see
# README.md. The script tries genext2fs first, then falls back to printing
# manual instructions.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
out_img="$here/k8s-node.img"
img_size_mb="${IMG_SIZE_MB:-512}"

echo "==> [1/3] fetching control-plane binaries"
sh "$here/fetch-binaries.sh"

echo "==> [2/3] building Alpine rootfs image"
docker build -f "$here/Dockerfile.rootfs" -t browser-k8s-rootfs "$here"

echo "==> exporting rootfs tarball"
cid="$(docker create browser-k8s-rootfs)"
trap 'docker rm -f "$cid" >/dev/null 2>&1 || true' EXIT
rm -rf "$here/rootfs" && mkdir -p "$here/rootfs"
docker export "$cid" | tar -x -C "$here/rootfs"

echo "==> [3/3] packing raw ext4 image ($img_size_mb MB)"
if command -v genext2fs >/dev/null 2>&1; then
  genext2fs -b $((img_size_mb * 1024)) -d "$here/rootfs" "$out_img"
  echo "==> wrote $out_img"
  echo "    Copy it to public/images/ and set VITE_IMAGE_TYPE=hda VITE_IMAGE_URL=/images/$(basename "$out_img")"
else
  cat <<EOF
genext2fs not found. Finish packing manually on a Linux host:

  dd if=/dev/zero of="$out_img" bs=1M count=$img_size_mb
  mkfs.ext4 -d "$here/rootfs" "$out_img"

Then copy "$out_img" into ../public/images/ and configure the frontend
(VITE_IMAGE_TYPE=hda, VITE_IMAGE_URL=/images/$(basename "$out_img")).

Note: booting a raw ext4 hda in v86 also needs a kernel. The simplest path
is the 9p "filesystem" mode — see README.md, which avoids building a disk
image at all by serving the flat rootfs tree to v86 directly.
EOF
fi
