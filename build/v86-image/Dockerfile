# 32-bit Alpine rootfs for v86 (browser x86 emulator, which is 386-only).
# Boots a real Linux node-in-a-browser-tab and auto-starts the Kubernetes
# control plane (kine + kube-apiserver + kube-controller-manager + kube-scheduler)
# plus a REAL node: containerd + runc + a real kubelet running real containers,
# all on linux/386. Based on copy/v86's tools/docker/alpine recipe.
FROM docker.io/i386/alpine:3.21.0

# `virt` is the smallest Alpine kernel flavour and is enough for v86's 9p root.
ENV KERNEL=virt

# Base system, a serial getty, the control plane's runtime deps, and a real
# container runtime. Alpine's 32-bit x86 port ships containerd/runc/CNI, which is
# what lets a genuine kubelet run real containers inside the emulated 386.
RUN apk add --no-cache \
        openrc alpine-base agetty alpine-conf \
        linux-${KERNEL} linux-firmware-none \
        openssl ca-certificates \
        containerd containerd-ctr runc crun cni-plugins cni-plugin-flannel cri-tools \
        iproute2 

# Auto-login root on tty1 and on the serial console (ttyS0) that v86 wires to
# xterm.js. No password for this throwaway, browser-local VM.
RUN sed -i 's/getty 38400 tty1/agetty --autologin root tty1 linux/' /etc/inittab \
 && echo 'ttyS0::respawn:/sbin/agetty --autologin root -s ttyS0 115200 vt100' >> /etc/inittab \
 && echo "root:" | chpasswd \
 && setup-hostname browser-node

# Standard Alpine init services (from the Alpine-in-a-chroot wiki).
RUN for i in devfs dmesg mdev hwdrivers; do rc-update add $i sysinit; done \
 && for i in hwclock modules sysctl hostname syslog bootmisc; do rc-update add $i boot; done \
 && rc-update add killprocs shutdown

# Control-plane + node binaries (linux/386) and the boot script.
COPY bin/kube-apiserver          /usr/local/bin/kube-apiserver
COPY bin/kube-controller-manager /usr/local/bin/kube-controller-manager
COPY bin/kube-scheduler          /usr/local/bin/kube-scheduler
COPY bin/kubelet                 /usr/local/bin/kubelet
COPY bin/kine                    /usr/local/bin/kine
COPY bin/kubectl                 /usr/local/bin/kubectl
COPY guest-init.sh               /usr/local/bin/guest-init.sh
COPY files/k8s-ready             /usr/local/bin/k8s-ready
COPY files/web-demo              /usr/local/bin/web-demo
COPY files/web-deployment.yaml   /etc/kubernetes/demo/web-deployment.yaml
COPY k8s.initd                   /etc/init.d/k8s
RUN chmod +x /usr/local/bin/* /etc/init.d/k8s \
 && rc-update add k8s default

# --- pre-generate PKI, SA keys, admin token + kubeconfig ----------------
# Doing this here (during `docker build`, which runs under fast qemu-user 386
# emulation) instead of in guest-init.sh at boot saves the emulated 386 CPU in
# v86 from running two RSA-2048 keygens + a self-signed cert on every cold boot,
# which is one of the slowest parts of startup. guest-init.sh's `if [ ! -f ]`
# guards detect these files and skip regeneration, so the logic stays identical
# and the shared amd64 Docker path (which has no baked PKI) still generates at
# runtime as before. Static keys are fine for a throwaway, browser-local cluster.
RUN PKI=/etc/kubernetes/pki \
 && mkdir -p "$PKI" \
 && openssl genrsa -out "$PKI/sa.key" 2048 \
 && openssl rsa -in "$PKI/sa.key" -pubout -out "$PKI/sa.pub" \
 && openssl req -x509 -newkey rsa:2048 -nodes \
        -keyout "$PKI/apiserver.key" -out "$PKI/apiserver.crt" \
        -days 3650 -subj "/CN=kube-apiserver" \
        -addext "subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:kubernetes,DNS:kubernetes.default" \
 && TOKEN=$(openssl rand -hex 16) \
 && printf '%s,admin,admin,system:masters\n' "$TOKEN" > /etc/kubernetes/token.csv \
 && printf 'apiVersion: v1\nkind: Config\nclusters:\n- name: browser-k8s\n  cluster:\n    server: https://127.0.0.1:6443\n    insecure-skip-tls-verify: true\ncontexts:\n- name: browser-k8s\n  context:\n    cluster: browser-k8s\n    user: admin\ncurrent-context: browser-k8s\nusers:\n- name: admin\n  user:\n    token: %s\n' "$TOKEN" > /etc/kubernetes/admin.conf

# --- real container runtime wiring --------------------------------------
# containerd config: the v86 root is served over 9p, which does NOT support an
# overlayfs upperdir, so the image snapshotter must be the plain "native" one.
# The sandbox ("pause") image is our own 386 build, since upstream pause has no
# 386 variant. CNI's default bin_dir is /opt/cni/bin, so symlink Alpine's path.
COPY files/10-browserbridge.conflist /etc/cni/net.d/10-browserbridge.conflist
COPY images/pause-386.tar            /var/lib/browser-k8s-images/pause-386.tar
COPY images/busybox-386.tar          /var/lib/browser-k8s-images/busybox-386.tar
COPY images/nginx-386.tar            /var/lib/browser-k8s-images/nginx-386.tar
RUN mkdir -p /etc/containerd /opt/cni \
 && ln -sf /usr/libexec/cni /opt/cni/bin \
 && containerd config default > /etc/containerd/config.toml \
 && sed -i "s#snapshotter = 'overlayfs'#snapshotter = 'native'#" /etc/containerd/config.toml \
 && sed -i "s#sandbox = 'registry.k8s.io/pause:3.10'#sandbox = 'docker.io/browser-k8s/pause:386'#" /etc/containerd/config.toml \
 && sed -i "s#BinaryName = ''#BinaryName = '/usr/bin/crun'#" /etc/containerd/config.toml \
 && mkdir -p /var/lib/containerd /var/lib/kubelet /run/containerd

# Convenience for interactive shells. The trailing block auto-runs `k8s-ready`
# at login while the control plane is still coming up, so the user is shown a
# live "waiting..." line that resolves into `kubectl get nodes` the moment the
# node is available — no manual polling. Gated to interactive terminals so it
# stays interruptible (Ctrl-C) and never blocks non-interactive shells; skipped
# entirely once /run/k8s-ready exists.
RUN printf 'export KUBECONFIG=/etc/kubernetes/admin.conf\nexport PATH=$PATH:/usr/local/bin\nexport CONTAINER_RUNTIME_ENDPOINT=unix:///run/containerd/containerd.sock\nalias k=kubectl\nalias k8s-logs="tail -n +1 -f /var/log/k8s-boot.log"\n' \
        > /etc/profile.d/k8s.sh \
 && printf 'if [ ! -e /run/k8s-ready ]; then\n  case $- in\n    *i*) [ -t 0 ] && k8s-ready ;;\n  esac\nfi\n' \
        >> /etc/profile.d/k8s.sh

# Generate an initramfs that contains the 9p modules so the kernel can mount its
# root over virtio-9p (v86 serves the rootfs to the guest over 9p).
RUN mkinitfs -F "base virtio 9p" $(cat /usr/share/kernel/${KERNEL}/kernel.release)
