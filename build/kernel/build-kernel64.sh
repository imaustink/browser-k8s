#!/bin/bash
# Builds unkernel's SMP kernel for 64-bit wasm memory (memory64), which lets a
# node have more than 4 GiB (up to 16 GiB, the browsers' memory64 ceiling).
# The npm package only ships the kernel lowered to 32-bit memory.
#
#   build/kernel/build-kernel64.sh <unkernel-commit> <out-dir>
#
# Writes <out-dir>/vmlinux64-smp.wasm: the bare kernel. bundle-kernel64.mjs
# then adds the npm bundle's initramfs and command line to it.
#
# Linux only (unkernel's setup only accepts ELF tools), arm64 or x86_64.
# About 25 minutes on 7 CPUs. With INSTALL_DEPS=1 it first installs the
# toolchain with apt (Debian trixie or Ubuntu 24.04): clang/lld 22 from
# apt.llvm.org, Node 24 and Zig 0.16. CI runs it on ubuntu-24.04-arm
# (.github/workflows/kernel.yml); locally, run it in a Linux pod
# (build/kernel/pod.yaml, see build/README.md).
set -euo pipefail

REF=${1:?usage: build-kernel64.sh <unkernel-commit> <out-dir>}
OUT=${2:?usage: build-kernel64.sh <unkernel-commit> <out-dir>}
WORK=${WORK:-$HOME/unkernel-build}
JOBS=${JOBS:-$(nproc)}
NODE_VERSION=${NODE_VERSION:-24.11.1}
SUDO=$([ "$(id -u)" = 0 ] && echo "" || echo sudo)

case "$(uname -m)" in
  aarch64 | arm64) ARCH=arm64; ZIG_ARCH=aarch64 ;;
  x86_64) ARCH=x64; ZIG_ARCH=x86_64 ;;
  *) echo "unsupported machine $(uname -m)" >&2; exit 1 ;;
esac

if [ "${INSTALL_DEPS:-0}" = 1 ]; then
  export DEBIAN_FRONTEND=noninteractive
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq wget curl gnupg lsb-release ca-certificates git cmake ninja-build gcc g++ make \
    flex bison bc m4 python3 tar gzip bzip2 xz-utils zstd coreutils e2fsprogs patch perl libelf-dev libssl-dev \
    cpio rsync kmod file >/dev/null
  wget -qO /tmp/llvm.sh https://apt.llvm.org/llvm.sh
  $SUDO bash /tmp/llvm.sh 22 >/dev/null
  $SUDO apt-get install -y -qq clang-22 lld-22 llvm-22 >/dev/null
  for t in clang clang++ ld.lld llvm-ar llvm-nm llvm-objcopy llvm-objdump llvm-ranlib llvm-readelf llvm-strip; do
    $SUDO ln -sf "$(readlink -f /usr/bin/$t-22)" /usr/local/bin/$t
  done
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$ARCH.tar.xz" | $SUDO tar -xJ -C /opt
  $SUDO ln -sf "/opt/node-v$NODE_VERSION-linux-$ARCH/bin/node" /usr/local/bin/node
  ZIG_URL=$(curl -fsSL https://ziglang.org/download/index.json | python3 -c "
import json, sys
d = json.load(sys.stdin)
v = sorted(k for k in d if k.startswith('0.16'))[-1]
print(d[v]['$ZIG_ARCH-linux']['tarball'])")
  curl -fsSL "$ZIG_URL" | $SUDO tar -xJ -C /opt
  $SUDO ln -sf "$(ls -d /opt/zig-*/ | head -1)zig" /usr/local/bin/zig
fi

echo "clang $(clang --version | head -1); node $(node --version); zig $(zig version)"

[ -d "$WORK/.git" ] || git clone -q https://github.com/pithings/unkernel.git "$WORK"
cd "$WORK"
git fetch -q origin
git checkout -q "$REF"
./setup.sh --check || true
zig build -Dkwemu-jit=true
JOBS=$JOBS kernel/build.sh toolchain
JOBS=$JOBS kernel/build.sh smp

mkdir -p "$OUT"
cp vendor/build/kernel-smp/vmlinux "$OUT/vmlinux64-smp.wasm"
ls -la "$OUT/vmlinux64-smp.wasm"
