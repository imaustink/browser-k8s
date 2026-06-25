#!/usr/bin/env bash
# Builds the offline container images the in-browser node runs, since v86 has no
# practical path to a real registry. Two tiny linux/386 images are produced as
# docker-archive tarballs and later imported into the guest's containerd:
#
#   images/pause-386.tar     our own sandbox "pause" (no upstream 386 variant)
#   images/busybox-386.tar   i386/busybox, a real workload to actually run
#   images/nginx-386.tar     our own nginx (Alpine 386), a real long-running server
#
# Requirements: Docker with linux/386 emulation.
set -euo pipefail
cd "$(dirname "$0")"

PLATFORM=linux/386
OUT=images
mkdir -p "$OUT"

PAUSE_REF=browser-k8s/pause:386
BUSYBOX_REF=docker.io/i386/busybox:latest
NGINX_REF=browser-k8s/nginx:386

echo "==> Building pause ($PLATFORM)"
ctx=$(mktemp -d)
GOOS=linux GOARCH=386 CGO_ENABLED=0 docker run --rm \
    -e GOOS=linux -e GOARCH=386 -e CGO_ENABLED=0 \
    -v "$(cd ../pause && pwd):/src" -v "$ctx:/out" -w /src golang:1.22 \
    go build -ldflags="-s -w" -o /out/pause ./pause.go
cat > "$ctx/Dockerfile" <<'EOF'
FROM scratch
COPY pause /pause
ENTRYPOINT ["/pause"]
EOF
docker build "$ctx" --platform "$PLATFORM" --provenance=false -t "$PAUSE_REF" >/dev/null
docker save "$PAUSE_REF" -o "$OUT/pause-386.tar"
rm -rf "$ctx"

echo "==> Pulling busybox ($PLATFORM)"
docker pull --platform "$PLATFORM" "$BUSYBOX_REF" >/dev/null
docker save "$BUSYBOX_REF" -o "$OUT/busybox-386.tar"

echo "==> Building nginx ($PLATFORM)"
docker build nginx --platform "$PLATFORM" --provenance=false -t "$NGINX_REF" >/dev/null
docker save "$NGINX_REF" -o "$OUT/nginx-386.tar"

echo "==> Done."
ls -la "$OUT"
