#!/usr/bin/env bash
# Builds the k8s disk: a read-only ext4 image the page attaches to the guest
# (as an HTTP disk, read lazily with Range requests) and the guest mounts at
# /mnt/k8s. It holds everything the cluster needs, so nothing is ever fetched
# from the network at run time:
#
#   k3s                  the k3s binary (linux/arm64)
#   images/*.tar         offline container images k3s imports at start
#   images/addons/NAME/  the images of an optional add-on (traefik, for
#                        Ingress and the Gateway API; metrics; storage),
#                        imported only when it is on
#   addons/              the add-ons' manifests (build/guest/addons/), and
#                        the Gateway API's CRDs (gateway-api-crds.yaml)
#   bin/, manifests/,    the boot script, k8s-ready, web-demo and its
#   profile.sh           manifest, the shell profile (build/guest/)
#   bin/tapbridge        the guest side of the network between nodes
#                        (build/tapbridge, Go)
#   bin/egress           the node's way out, through the page's fetch()
#                        (build/egress, Go)
#
# Needs: curl, sha256sum (or shasum), crane (go-containerregistry), go, mke2fs
# (e2fsprogs >= 1.43, for -d). Runs on Linux and macOS; no Docker.
#
#   build/build-k8s-disk.sh [out.ext4]        default public/images/k8s.ext4
#
# Next to it, it also writes k8sdata.kws.gz: the template for each node's data
# disk, where containerd keeps its images (build/make-data-template.mjs).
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
# The add-ons' images (k8s-boot links them only when the add-on is on), at the
# tags k3s's own manifests and k3s-images.txt name: Traefik for Ingress and the
# Gateway API (build/guest/addons/traefik.yaml names its tag), metrics-server,
# and local-path-provisioner (whose helper Pods run the base set's busybox,
# build/guest/addons/local-storage.yaml). The load
# balancer add-on needs none: it is a script (build/guest/lb-controller).
ADDON_IMAGES=(
	"traefik docker.io/rancher/mirrored-library-traefik:3.7.15"
	"metrics docker.io/rancher/mirrored-metrics-server:v0.9.0"
	"storage docker.io/rancher/local-path-provisioner:v0.0.37"
)
# The Gateway API's CRDs, standard channel. k3s ships them as a Helm chart
# (gateway-api-crd), which needs klipper-helm; this is the same version as
# plain YAML, checked against this hash.
GATEWAY_API_VERSION=v1.6.3
GATEWAY_API_SHA256=356c2b8e286a964dc20995435659ad1095386329974793af10bbfe3eff977fe5

command -v "$CRANE" >/dev/null || { echo "crane not found: go install github.com/google/go-containerregistry/cmd/crane@latest (or set CRANE)" >&2; exit 1; }
MKE2FS="$(command -v mke2fs || ls /opt/homebrew/opt/e2fsprogs/sbin/mke2fs /usr/local/opt/e2fsprogs/sbin/mke2fs 2>/dev/null | head -n 1 || true)"
command -v go >/dev/null || { echo "go not found (it builds tapbridge, the guest side of the nodes' network)" >&2; exit 1; }
[ -x "$MKE2FS" ] || { echo "mke2fs not found (e2fsprogs: apt install e2fsprogs / brew install e2fsprogs)" >&2; exit 1; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

cache="$root/build/.cache"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$cache" "$stage/images" "$stage/bin" "$stage/manifests" "$stage/addons" "$(dirname "$out")"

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
pull() { # ref dir
	local name tar
	name="$(echo "$1" | sed 's#^docker.io/##; s#[/:]#_#g')"
	tar="$cache/$name.tar"
	if [ ! -s "$tar" ]; then
		echo "pulling $1 ($PLATFORM)"
		"$CRANE" pull --platform "$PLATFORM" --format tarball "$1" "$tar.tmp"
		mv "$tar.tmp" "$tar"
	fi
	mkdir -p "$2"
	cp "$tar" "$2/$name.tar"
}
for ref in "${IMAGES[@]}"; do pull "$ref" "$stage/images"; done
for entry in "${ADDON_IMAGES[@]}"; do pull "${entry#* }" "$stage/images/addons/${entry%% *}"; done

crds="$cache/gateway-api-$GATEWAY_API_VERSION-standard-install.yaml"
if [ ! -s "$crds" ]; then
	echo "fetching the Gateway API CRDs ($GATEWAY_API_VERSION)"
	curl -fsSL -o "$crds.tmp" "https://github.com/kubernetes-sigs/gateway-api/releases/download/$GATEWAY_API_VERSION/standard-install.yaml"
	have="$(sha256 "$crds.tmp" | cut -d' ' -f1)"
	[ "$have" = "$GATEWAY_API_SHA256" ] || { echo "Gateway API CRDs: checksum mismatch ($have, want $GATEWAY_API_SHA256)" >&2; exit 1; }
	mv "$crds.tmp" "$crds"
fi
install -m 644 "$crds" "$stage/addons/gateway-api-crds.yaml"

echo "building tapbridge (linux/arm64)"
(cd "$root/build/tapbridge" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$stage/bin/tapbridge" .)
echo "building egress (linux/arm64)"
(cd "$root/build/egress" && GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$stage/bin/egress" .)
install -m 755 "$root/build/guest/k8s-boot" "$root/build/guest/k8s-ready" "$root/build/guest/web-demo" "$root/build/guest/lb-controller" "$stage/bin/"
install -m 644 "$root/build/guest/web-demo.yaml" "$root/build/guest/web-demo.html" "$root/build/guest/addons/web-demo-ingress.yaml" "$root/build/guest/addons/web-demo-httproute.yaml" "$stage/manifests/"
install -m 644 "$root/build/guest/addons/traefik.yaml" "$root/build/guest/addons/traefik-ingress.yaml" "$root/build/guest/addons/gateway.yaml" \
	"$root/build/guest/addons/metrics-server.yaml" "$root/build/guest/addons/local-storage.yaml" "$stage/addons/"
install -m 644 "$root/build/guest/profile.sh" "$stage/"
echo "$K3S_VERSION" > "$stage/k3s-version"

# Size: the contents plus 8% and 16 MiB for metadata. No journal and no
# reserved blocks: the guest mounts it read-only.
kib="$(du -sk "$stage" | cut -f1)"
size=$(( (kib * 108 / 100 + 16384) / 1024 ))
rm -f "$out"
"$MKE2FS" -q -t ext4 -L k8sdisk -O ^has_journal -m 0 -E root_owner=0:0 -d "$stage" "$out" "${size}M"
echo "wrote $out ($(du -h "$out" | cut -f1), ${size} MiB): k3s $K3S_VERSION, ${#IMAGES[@]} images, ${#ADDON_IMAGES[@]} add-on images"
MKE2FS="$MKE2FS" node "$root/build/make-data-template.mjs" "$(dirname "$out")/k8sdata.kws.gz"
