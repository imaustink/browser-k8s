#!/usr/bin/env bash
# Cross-compiles the linux/386 Kubernetes control-plane + node binaries that v86
# runs, with the version metadata stamped in. A plain `go build ./cmd/kubelet`
# omits the ldflags Kubernetes' own build injects, so `kubectl get node` reports
#   VERSION = v0.0.0-master+$Format:%H$
# This script sets the same -X version vars `hack/lib/version.sh` does, so the
# binaries report a real version (e.g. v1.29.3).
#
# Output: build/v86-image/bin/{kube-apiserver,kube-controller-manager,
#         kube-scheduler,kubelet}
#
# Requirements: Docker (with linux/386 emulation), git.
# kine (needs CGO) and kubectl (official 386 release) are built
# elsewhere — see build/v86-image/build-images.sh and docs/how-it-works.md.
set -euo pipefail
cd "$(dirname "$0")"

K8S_VERSION="${K8S_VERSION:-v1.29.3}"
GO_IMAGE="${GO_IMAGE:-golang:1.22}"   # match k8s v1.29's toolchain
OUT_DIR="$(cd v86-image/bin && pwd)"
SRC_DIR="${K8S_SRC_DIR:-$PWD/.k8s-src}"

# --- fetch source at the pinned tag ----------------------------------------
if [ ! -d "$SRC_DIR/.git" ]; then
  echo "==> Cloning kubernetes $K8S_VERSION into $SRC_DIR"
  git clone --depth 1 --branch "$K8S_VERSION" \
    https://github.com/kubernetes/kubernetes.git "$SRC_DIR"
fi

# --- derive the version vars (same ones hack/lib/version.sh stamps) ---------
GIT_COMMIT="$(git -C "$SRC_DIR" rev-parse HEAD)"
GIT_MAJOR="$(printf '%s' "$K8S_VERSION" | sed -E 's/^v([0-9]+)\..*/\1/')"
GIT_MINOR="$(printf '%s' "$K8S_VERSION" | sed -E 's/^v[0-9]+\.([0-9]+)\..*/\1/')"
BUILD_DATE="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"

# Set on the same four symbol paths kube::version::ldflags uses. k8s vendors
# client-go and component-base, so the version vars live under BOTH the plain
# import path AND the k8s.io/kubernetes/vendor/... path depending on how the
# linker resolves the vendored package; setting all four guarantees a hit.
make_ldflags() {
  local pkg
  local flags="-s -w"
  for pkg in \
    k8s.io/kubernetes/vendor/k8s.io/component-base/version \
    k8s.io/kubernetes/vendor/k8s.io/client-go/pkg/version \
    k8s.io/component-base/version \
    k8s.io/client-go/pkg/version; do
    flags="$flags -X ${pkg}.gitVersion=${K8S_VERSION}"
    flags="$flags -X ${pkg}.gitCommit=${GIT_COMMIT}"
    flags="$flags -X ${pkg}.gitTreeState=clean"
    flags="$flags -X ${pkg}.gitMajor=${GIT_MAJOR}"
    flags="$flags -X ${pkg}.gitMinor=${GIT_MINOR}"
    flags="$flags -X ${pkg}.buildDate=${BUILD_DATE}"
  done
  printf '%s' "$flags"
}
LDFLAGS="$(make_ldflags)"

echo "==> Building linux/386 binaries ($K8S_VERSION, commit ${GIT_COMMIT:0:12})"
mkdir -p "$OUT_DIR"
for cmd in kube-apiserver kube-controller-manager kube-scheduler kubelet; do
  echo ">> $cmd"
  docker run --rm \
    -v "$SRC_DIR":/src -v "$OUT_DIR":/out -w /src \
    -e GOOS=linux -e GOARCH=386 -e CGO_ENABLED=0 \
    "$GO_IMAGE" \
    go build -ldflags="$LDFLAGS" -o "/out/$cmd" "./cmd/$cmd"
done

echo "==> Done. Stamped binaries in $OUT_DIR"
echo "    Verify with: ./$cmd --version   (e.g. kubelet --version)"
