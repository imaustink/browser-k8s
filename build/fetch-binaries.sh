#!/usr/bin/env sh
# Downloads the static binaries baked into the k8s node image.
#
# Output: build/bin/{kube-apiserver,kubectl,kine}
set -eu

K8S_VERSION="${K8S_VERSION:-v1.29.3}"
KINE_VERSION="${KINE_VERSION:-v0.11.4}"
ARCH="${ARCH:-amd64}"

here="$(cd "$(dirname "$0")" && pwd)"
out="$here/bin"
mkdir -p "$out"

fetch() {
  url="$1"; dest="$2"
  echo ">> $dest"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 -o "$dest" "$url"
  else
    wget -O "$dest" "$url"
  fi
  chmod +x "$dest"
}

# Official Kubernetes binaries (https://kubernetes.io/releases/download/).
fetch "https://dl.k8s.io/${K8S_VERSION}/bin/linux/${ARCH}/kube-apiserver" "$out/kube-apiserver"
fetch "https://dl.k8s.io/${K8S_VERSION}/bin/linux/${ARCH}/kube-controller-manager" "$out/kube-controller-manager"
fetch "https://dl.k8s.io/release/${K8S_VERSION}/bin/linux/${ARCH}/kubectl" "$out/kubectl"

# kine: the etcd-shim that lets kube-apiserver talk to SQLite.
fetch "https://github.com/k3s-io/kine/releases/download/${KINE_VERSION}/kine-${ARCH}" "$out/kine"

echo "Done. Binaries in $out"
