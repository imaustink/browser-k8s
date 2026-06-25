#!/usr/bin/env bash
# Builds the bootable 32-bit (linux/386) Alpine + Kubernetes image for v86 and
# emits the v86 9p filesystem (basefs JSON + content-addressed flat directory)
# into public/images/v86-k8s/, which the browser frontend boots.
#
# Requirements: Docker (with linux/386 emulation), python3 (>=3.14 for builtin
# zstd, otherwise `pip install zstandard`).
#
# The linux/386 control-plane binaries must already be staged in ./bin/ (see
# the repo's build/fetch-binaries.sh / cross-compile notes). They are large and
# git-ignored.
set -euo pipefail
cd "$(dirname "$0")"

PLATFORM=linux/386
IMAGE_NAME=browser-k8s-386
CONTAINER_NAME=browser-k8s-386-export

REPO_ROOT=$(cd ../.. && pwd)
OUT_DIR="$REPO_ROOT/public/images/v86-k8s"
ROOTFS_TAR="$(pwd)/rootfs.tar"
FS_JSON="$OUT_DIR/fs.json"
FLAT_DIR="$OUT_DIR/rootfs-flat"

echo "==> Checking staged linux/386 binaries"
for b in kube-apiserver kube-controller-manager kube-scheduler kubelet kine kubectl; do
    [ -f "bin/$b" ] || { echo "ERROR: missing bin/$b (build the linux/386 binaries first)"; exit 1; }
done

echo "==> Checking offline container images"
for t in pause-386.tar busybox-386.tar nginx-386.tar; do
    [ -f "images/$t" ] || { echo "ERROR: missing images/$t (run ./build-images.sh first)"; exit 1; }
done

echo "==> Staging guest-init.sh into build context"
cp "$REPO_ROOT/build/guest-init.sh" ./guest-init.sh

echo "==> Building $IMAGE_NAME ($PLATFORM)"
docker build . --platform "$PLATFORM" --rm --tag "$IMAGE_NAME"

echo "==> Exporting rootfs"
docker rm "$CONTAINER_NAME" >/dev/null 2>&1 || true
docker create --platform "$PLATFORM" -t -i --name "$CONTAINER_NAME" "$IMAGE_NAME" >/dev/null
docker export "$CONTAINER_NAME" -o "$ROOTFS_TAR"
docker rm "$CONTAINER_NAME" >/dev/null

echo "==> Generating v86 9p filesystem into $OUT_DIR"
mkdir -p "$OUT_DIR" "$FLAT_DIR"
python3 tools/fs2json.py --zstd --out "$FS_JSON" "$ROOTFS_TAR"
python3 tools/copy-to-sha256.py --zstd "$ROOTFS_TAR" "$FLAT_DIR"

rm -f "$ROOTFS_TAR" ./guest-init.sh

echo "==> Done."
echo "    basefs : public/images/v86-k8s/fs.json"
echo "    baseurl: public/images/v86-k8s/rootfs-flat/"
du -sh "$OUT_DIR" 2>/dev/null || true
