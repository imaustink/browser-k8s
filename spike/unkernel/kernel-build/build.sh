#!/bin/bash
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq wget curl gnupg lsb-release ca-certificates git cmake ninja-build gcc g++ make flex bison bc m4 python3 tar gzip bzip2 xz-utils zstd coreutils e2fsprogs patch perl libelf-dev libssl-dev cpio rsync kmod file >/dev/null
# clang/llvm 22 from apt.llvm.org
wget -qO /tmp/llvm.sh https://apt.llvm.org/llvm.sh && chmod +x /tmp/llvm.sh && /tmp/llvm.sh 22 >/dev/null
apt-get install -y -qq clang-22 lld-22 llvm-22 >/dev/null
for t in clang clang++ ld.lld llvm-ar llvm-nm llvm-objcopy llvm-objdump llvm-ranlib llvm-readelf llvm-strip; do ln -sf $(readlink -f /usr/bin/$t-22) /usr/local/bin/$t; done
# node 24
curl -fsSL https://nodejs.org/dist/v24.11.1/node-v24.11.1-linux-arm64.tar.xz | tar -xJ -C /opt && ln -sf /opt/node-v24.11.1-linux-arm64/bin/node /usr/local/bin/node
# zig 0.16
ZV=$(curl -fsSL https://ziglang.org/download/index.json | python3 -c 'import json,sys; d=json.load(sys.stdin); print(sorted([k for k in d if k.startswith("0.16")])[-1])')
curl -fsSL $(curl -fsSL https://ziglang.org/download/index.json | python3 -c "import json,sys; print(json.load(sys.stdin)['$ZV']['aarch64-linux']['tarball'])") | tar -xJ -C /opt
ln -sf /opt/zig-*/zig /usr/local/bin/zig
zig version
cd /root && [ -d unkernel ] || git clone -q https://github.com/pithings/unkernel.git
cd unkernel && git checkout -q e33fa0c
./setup.sh --check || true
zig build -Dkwemu-jit=true
JOBS=7 kernel/build.sh toolchain
JOBS=7 kernel/build.sh smp
ls -la vendor/build/kernel-smp/vmlinux* vendor/build/kwemu-smp 2>&1 | head
echo BUILD-DONE
