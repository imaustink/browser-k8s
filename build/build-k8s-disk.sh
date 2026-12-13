#!/usr/bin/env bash
# Builds the k8s disk: a read-only ext4 image the page attaches to the guest
# (as an HTTP disk, read lazily with Range requests) and the guest mounts at
# /mnt/k8s. It holds everything the cluster needs, so nothing is ever fetched
# from the network at run time:
#
#   k3s                  the k3s binary (linux/arm64)
#   images/*.tar         offline container images k3s imports at start
#   bin/, manifests/,    the boot script, k8s-ready, web-demo and its
#   profile.sh           manifest, the shell profile (build/guest/)
#   bin/tapbridge        the guest side of the network between nodes
#                        (build/tapbridge, Go)
#
# Needs: curl, sha256sum (or shasum), crane (go-containerregistry), go, mke2fs
# (e2fsprogs >= 1.43, for -d). Runs on Linux and macOS; no Docker.
#
#   build/build-k8s-disk.sh [out.ext4]        default public/images/k8s.ext4
#
# Environment: K3S_VERSION, CRANE (path to crane), EXTRA_IMAGES (more image
# refs, space-separated, pulled for linux/arm64).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/public/images/k8s.ext4}"
K3S_VERSION="${K3S_VERSION:-v1.37.2+k3s1}"
CRANE="${CRANE:-crane}"
PLATFORM=linux/arm64

# The images k3s itself needs with traefik, servicelb, metrics-server and
# local-storage disabled (see k3s-images.txt in the k3s release), plus the
# images offered to users. Keep tags off :latest: the default pull policy for
# :latest is Always, which fails offline; any other tag is IfNotPresent and
# uses the local copy.
IMAGES=(
	"docker.io/rancher/mirrored-pause:3.10.2"
	"docker.io/rancher/mirrored-coredns-coredns:1.14.7"
	"docker.io/library/nginx:alpine"
	"docker.io/library/busybox:1.37"
	${EXTRA_IMAGES:-}
)

command -v "$CRANE" >/dev/null || { echo "crane not found: go install github.com/google/go-containerregistry/cmd/crane@latest (or set CRANE)" >&2; exit 1; }
MKE2FS="$(command -v mke2fs || ls /opt/homebrew/opt/e2fsprogs/sbin/mke2fs /usr/local/opt/e2fsprogs/sbin/mke2fs 2>/dev/null | head -n 1 || true)"
command -v go >/dev/null || { echo "go not found (it builds tapbridge, the guest side of the nodes' network)" >&2; exit 1; }
[ -x "$MKE2FS" ] || { echo "mke2fs not found (e2fsprogs: apt install e2fsprogs / brew install e2fsprogs)" >&2; exit 1; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

cache="$root/build/.cache"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$cache" "$stage/images" "$stage/bin" "$stage/manifests" "$(dirname "$out")"

# k3s, checked against the release's checksums.
rel="https://github.com/k3s-io/k3s/releases/download/${K3S_VERSION//+/%2B}"
k3s="$cache/k3s-arm64-$K3S_VERSION"
if [ ! -s "$k3s" ]; then
	echo "fetching k3s $K3S_VERSION (arm64)"
	curl -fsSL -o "$k3s.tmp" "$rel/k3s-arm64"
	want="$(curl -fsSL "$rel/sha256sum-arm64.txt" | awk '$2 == "k3s-arm64" { print $1 }')"
	have="$(sha256 "$k3s.tmp" | cut -d' ' -f1)"
	[ -n "$want" ] && [ "$want" = "$have" ] || { echo "k3s: checksum mismatch ($have, want $want)" >&2; exit 1; }
	mv "$k3s.tmp" "$k3s"
fi
install -m 755 "$k3s" "$stage/k3s"

# Images, as docker-archive tarballs (compressed layers) with their tags (k3s imports them into
# containerd's k8s.io namespace under these names).
for ref in "${IMAGES[@]}"; do
	name="$(echo "$ref" | sed 's#^docker.io/##; s#[/:]#_#g')"
	tar="$cache/$name.tar"
	if [ ! -s "$tar" ]; then
		echo "pulling $ref ($PLATFORM)"
		"$CRANE" pull --platform "$PLATFORM" --format tarball "$ref" "$tar.tmp"
		mv "$tar.tmp" "$tar"
	fi
	cp "$tar" "$stage/images/$name.tar"
done

echo "building tapbridge (linux/arm64)"
(cd "$root/build/tapbridge" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$stage/bin/tapbridge" .)
install -m 755 "$root/build/guest/k8s-boot" "$root/build/guest/k8s-ready" "$root/build/guest/web-demo" "$stage/bin/"
install -m 644 "$root/build/guest/web-demo.yaml" "$root/build/guest/web-demo.html" "$stage/manifests/"
install -m 644 "$root/build/guest/profile.sh" "$stage/"
echo "$K3S_VERSION" > "$stage/k3s-version"

# Size: the contents plus 8% and 16 MiB for metadata. No journal and no
# reserved blocks: the guest mounts it read-only.
kib="$(du -sk "$stage" | cut -f1)"
size=$(( (kib * 108 / 100 + 16384) / 1024 ))
rm -f "$out"
"$MKE2FS" -q -t ext4 -L k8sdisk -O ^has_journal -m 0 -E root_owner=0:0 -d "$stage" "$out" "${size}M"
echo "wrote $out ($(du -h "$out" | cut -f1), ${size} MiB): k3s $K3S_VERSION, ${#IMAGES[@]} images"
