#!/bin/sh
# Guest-side boot script. Runs inside the Alpine VM (PID 1's child).
#
# Brings up: kine (etcd shim over SQLite) -> kube-apiserver ->
# kube-controller-manager -> kube-scheduler -> kubelet (real containerd node).
# kube-apiserver runs with AlwaysAllow authorization and a single static admin
# bearer token (anonymous auth is silently disabled by AlwaysAllow, so we must
# authenticate). This is a single-tenant, throwaway, browser-local cluster.
set -e

PKI=/etc/kubernetes/pki
KUBECONFIG_FILE=/etc/kubernetes/admin.conf
TOKEN_FILE=/etc/kubernetes/token.csv
READY_SENTINEL=/run/k8s-ready
WEB_DEMO_LOG=/var/log/web-demo.log
export KUBECONFIG="$KUBECONFIG_FILE"

# Clear any stale readiness sentinel from a previous boot. guest-init drops this
# file once the node is Ready and the default namespace exists; the autologin
# shell's profile auto-runs `k8s-ready`, which waits on it, so the user sees a
# live "waiting..." that resolves into `kubectl get nodes` without polling.
rm -f "$READY_SENTINEL" 2>/dev/null || true

mkdir -p /var/lib/kine "$PKI"

# v86's Alpine image doesn't start networking, so bring up the loopback
# interface (all control-plane components talk over 127.0.0.1) and set a valid
# hostname (kube-apiserver uses it as a label on its identity Lease, and
# "(none)" is rejected as an invalid label value). Harmless under Docker, where
# loopback is already up. The `|| true` chain tolerates missing ifconfig/ip.
ifconfig lo up 2>/dev/null || ip link set lo up 2>/dev/null || true
hostname "${NODE_NAME:-browser-node}" 2>/dev/null || true

# Quiet the kernel console. The serial terminal is the user's interactive shell,
# so runtime printk messages (e.g. the br_netfilter / bridge-firewalling notices
# emitted when the CNI bridge comes up) corrupt the cursor/prompt. Drop the
# console loglevel to 1 (KERN_EMERG only). Harmless/best-effort under Docker.
dmesg -n 1 2>/dev/null || true

# --- one-time PKI + service-account keys ---------------------------------
if [ ! -f "$PKI/sa.key" ]; then
  echo "[boot] generating service-account keypair"
  openssl genrsa -out "$PKI/sa.key" 2048
  openssl rsa -in "$PKI/sa.key" -pubout -out "$PKI/sa.pub"
fi

if [ ! -f "$PKI/apiserver.crt" ]; then
  echo "[boot] generating self-signed serving cert"
  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "$PKI/apiserver.key" -out "$PKI/apiserver.crt" \
    -days 3650 -subj "/CN=kube-apiserver" \
    -addext "subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:kubernetes,DNS:kubernetes.default"
fi

# --- static admin token (AlwaysAllow needs an authenticated user) ---------
if [ ! -f "$TOKEN_FILE" ]; then
  echo "[boot] generating admin token"
  TOKEN=$(openssl rand -hex 16)
  # format: token,user,uid,"group1,group2"
  echo "$TOKEN,admin,admin,system:masters" > "$TOKEN_FILE"
else
  TOKEN=$(cut -d, -f1 "$TOKEN_FILE")
fi

# --- kubeconfig (admin token, insecure-skip-tls) --------------------------
if [ ! -f "$KUBECONFIG_FILE" ]; then
  cat > "$KUBECONFIG_FILE" <<EOF
apiVersion: v1
kind: Config
clusters:
- name: browser-k8s
  cluster:
    server: https://127.0.0.1:6443
    insecure-skip-tls-verify: true
contexts:
- name: browser-k8s
  context:
    cluster: browser-k8s
    user: admin
current-context: browser-k8s
users:
- name: admin
  user:
    token: ${TOKEN}
EOF
fi

# --- kine: etcd API backed by SQLite -------------------------------------
echo "[boot] starting kine"
/usr/local/bin/kine \
  --endpoint "sqlite:///var/lib/kine/kine.db" \
  --listen-address "tcp://127.0.0.1:2379" &

# wait for kine's etcd endpoint
i=0; while ! nc -z 127.0.0.1 2379; do
  i=$((i+1)); [ "$i" -gt "${KINE_TIMEOUT:-120}" ] && echo "[boot] WARN: kine slow to start, continuing" && break
  sleep 1
done

# --- kube-apiserver -------------------------------------------------------
# --kubelet-preferred-address-types=InternalIP,Hostname: there is no DNS in the
# VM, so the default (Hostname first) makes `kubectl logs`/`exec` fail with
# "lookup browser-node ... connection refused". Preferring the node's InternalIP
# (10.0.2.15) lets the apiserver reach the kubelet at 10.0.2.15:10250 directly.
echo "[boot] starting kube-apiserver"
/usr/local/bin/kube-apiserver \
  --etcd-servers=http://127.0.0.1:2379 \
  --service-cluster-ip-range=10.96.0.0/12 \
  --bind-address=127.0.0.1 \
  --secure-port=6443 \
  --advertise-address=127.0.0.1 \
  --authorization-mode=AlwaysAllow \
  --token-auth-file="$TOKEN_FILE" \
  --endpoint-reconciler-type=none \
  --tls-cert-file="$PKI/apiserver.crt" \
  --tls-private-key-file="$PKI/apiserver.key" \
  --service-account-key-file="$PKI/sa.pub" \
  --service-account-signing-key-file="$PKI/sa.key" \
  --service-account-issuer=https://kubernetes.default.svc \
  --disable-admission-plugins=ServiceAccount \
  --api-audiences=https://kubernetes.default.svc \
  --kubelet-preferred-address-types=InternalIP,Hostname &

# wait for the API to answer (readyz is served once the API is up). Under v86's
# emulated 386 the apiserver can take a while, so the timeout is generous and
# non-fatal: we still start the controllers + node, which retry.
# First wait for the TLS port to open with cheap busybox `nc`, so we don't spawn
# kubectl (a cold-starting 386 Go binary that steals CPU from the apiserver's own
# init) until there's a chance of success; then poll readyz at a slower interval.
i=0; while ! nc -z 127.0.0.1 6443; do
  i=$((i+1)); [ "$i" -gt "${READY_TIMEOUT:-900}" ] && echo "[boot] WARN: apiserver port slow to open, continuing" && break
  sleep 1
done
i=0; while ! /usr/local/bin/kubectl get --raw='/readyz' >/dev/null 2>&1; do
  i=$((i+1)); [ "$i" -gt "${READY_TIMEOUT:-300}" ] && echo "[boot] WARN: apiserver slow to become ready, continuing" && break
  sleep 3
done
echo "[boot] kube-apiserver ready"

# --- ensure the system namespaces exist -----------------------------------
# The apiserver normally creates default/kube-system/kube-public/kube-node-lease
# lazily via its internal bootstrap-controller post-start hook. On emulated 386
# that hook can lag well behind /readyz returning ok, so a `kubectl run` issued
# right after boot fails with `namespaces "default" not found`. Create them
# ourselves, idempotently, so the namespaces are present the moment the API is
# ready instead of racing an internal controller. `kubectl create` is a no-op
# (non-zero, swallowed) once the apiserver's own hook has already made them.
echo "[boot] ensuring system namespaces exist"
for ns in default kube-system kube-public kube-node-lease; do
  /usr/local/bin/kubectl get namespace "$ns" >/dev/null 2>&1 || \
    /usr/local/bin/kubectl create namespace "$ns" >/dev/null 2>&1 || true
done

# --- kube-controller-manager ---------------------------------------------
# Runs the controllers that turn higher-level objects into Pods (deployment,
# replicaset, job, ...). node-lifecycle/cloud/storage controllers are omitted
# so they don't fight our fake node or fail without real infrastructure.
echo "[boot] starting kube-controller-manager"
/usr/local/bin/kube-controller-manager \
  --kubeconfig="$KUBECONFIG_FILE" \
  --authentication-kubeconfig="$KUBECONFIG_FILE" \
  --authorization-kubeconfig="$KUBECONFIG_FILE" \
  --leader-elect=false \
  --bind-address=127.0.0.1 \
  --use-service-account-credentials=false \
  --service-account-private-key-file="$PKI/sa.key" \
  --root-ca-file="$PKI/apiserver.crt" \
  --controllers=nodelifecycle,deployment,replicaset,statefulset,daemonset,job,cronjob,namespace,serviceaccount,serviceaccount-token,garbagecollector,resourcequota,endpointslice,endpoint &

# --- kube-scheduler -------------------------------------------------------
# A real scheduler assigns Pods to the node; the kubelet then runs them.
if [ -x /usr/local/bin/kube-scheduler ]; then
  echo "[boot] starting kube-scheduler"
  /usr/local/bin/kube-scheduler \
    --kubeconfig="$KUBECONFIG_FILE" \
    --authentication-kubeconfig="$KUBECONFIG_FILE" \
    --authorization-kubeconfig="$KUBECONFIG_FILE" \
    --leader-elect=false \
    --bind-address=127.0.0.1 &
fi

# --- node: real kubelet + containerd --------------------------------------
if [ -x /usr/local/bin/kubelet ] && command -v containerd >/dev/null 2>&1; then
  echo "[boot] starting REAL node (containerd + kubelet)"

  # Kubelet needs cgroups; the v86 kernel/OpenRC doesn't mount them for us.
  mountpoint -q /sys/fs/cgroup 2>/dev/null || \
    mount -t cgroup2 none /sys/fs/cgroup 2>/dev/null || true
  # The CNI bridge plugin needs bridge + veth; load them if they're modules.
  for m in bridge veth br_netfilter; do modprobe "$m" 2>/dev/null || true; done
  mkdir -p /var/lib/containerd /var/lib/kubelet /run/containerd /etc/cni/net.d

  # Back containerd's state dir with tmpfs (RAM). The root is served over 9p, so
  # every snapshotter file op is an emulated virtio syscall, and the `native`
  # snapshotter copies the whole image rootfs on each container create. Doing
  # that in RAM instead of over 9p markedly cuts container start time. The
  # offline images are re-imported below on every boot, so starting empty is
  # fine. Best-effort: under amd64 Docker `mount` may be denied, in which case
  # we fall back to the 9p/disk-backed dir via `|| true`.
  mount -t tmpfs -o size=768m tmpfs /var/lib/containerd 2>/dev/null || true

  # kubelet refuses a loopback --node-ip, so give eth0 a static address. It does
  # not need to route anywhere; it's only the node's InternalIP identity.
  NODE_IP="${NODE_IP:-10.0.2.15}"
  ip addr add "$NODE_IP/24" dev eth0 2>/dev/null || ifconfig eth0 "$NODE_IP" netmask 255.255.255.0 2>/dev/null || true
  ip link set eth0 up 2>/dev/null || ifconfig eth0 up 2>/dev/null || true

  # The browser hosts a virtual peer on this LAN (10.0.2.2) and reaches Pod IPs
  # by routing through this node, so host->Pod packets must be forwarded. Pods
  # reply via their cni0 gateway back out eth0; no NAT is needed since the host
  # peer's address is directly reachable. Best-effort on locked-down hosts.
  echo 1 > /proc/sys/net/ipv4/ip_forward 2>/dev/null || sysctl -w net.ipv4.ip_forward=1 2>/dev/null || true

  echo "[boot] starting containerd"
  containerd --config /etc/containerd/config.toml >/var/log/containerd.log 2>&1 &
  i=0; while [ ! -S /run/containerd/containerd.sock ]; do
    i=$((i+1)); [ "$i" -gt "${CONTAINERD_TIMEOUT:-120}" ] && echo "[boot] WARN: containerd slow to start, continuing" && break
    sleep 1
  done

  # Pre-load the offline images (no registry is reachable from the browser VM).
  # ctr ships in Alpine's separate containerd-ctr package.
  for tar in /var/lib/browser-k8s-images/*.tar; do
    [ -f "$tar" ] || continue
    echo "[boot] importing $(basename "$tar")"
    ctr -n k8s.io images import "$tar" || echo "[boot] WARN: import $tar failed"
  done
  # Normalise to the fully-qualified docker.io refs the sandbox/pod configs use,
  # in case ctr kept the short form (no-op when already canonical).
  ctr -n k8s.io images tag browser-k8s/pause:386 docker.io/browser-k8s/pause:386 2>/dev/null || true
  ctr -n k8s.io images tag i386/busybox:latest docker.io/i386/busybox:latest 2>/dev/null || true
  ctr -n k8s.io images tag browser-k8s/nginx:386 docker.io/browser-k8s/nginx:386 2>/dev/null || true

  echo "[boot] starting kubelet"
  # cgroups-per-qos + node-allocatable enforcement are disabled to keep kubelet
  # robust on this minimal, emulated node. node IP is loopback (single node).
  # --cpu-cfs-quota=false: the Alpine 'virt' kernel is built without
  # CONFIG_CFS_BANDWIDTH, so the cgroup v2 'cpu.max' file does not exist. Without
  # this flag kubelet/containerd ask runc to write cpu.max and every workload
  # container dies with "cpu.max: no such file or directory" (exit 128).
  /usr/local/bin/kubelet \
    --kubeconfig="$KUBECONFIG_FILE" \
    --container-runtime-endpoint=unix:///run/containerd/containerd.sock \
    --hostname-override="${NODE_NAME:-browser-node}" \
    --node-ip="$NODE_IP" \
    --pod-infra-container-image=docker.io/browser-k8s/pause:386 \
    --cgroup-driver=cgroupfs \
    --cgroups-per-qos=false \
    --enforce-node-allocatable="" \
    --fail-swap-on=false \
    --max-pods=10 \
    --eviction-hard="" \
    --cpu-cfs-quota=false \
    --register-node=true \
    --v=0 &
else
  echo "[boot] WARN: kubelet/containerd not found; no node will register"
fi

# --- wait until the cluster is actually usable ----------------------------
# The components above are all backgrounded, so without this the boot script
# would immediately tell the user to run kubectl while the node is still
# registering and the bootstrap "default" namespace may not exist yet. Running
# kubectl that early either fails to connect or connects to an empty cluster.
# Block here on the two things a first `kubectl` actually needs: the default
# namespace existing, and the node reporting Ready. Both polls are non-fatal
# (bounded by NODE_READY_TIMEOUT) so a slow emulated boot still drops to a
# shell instead of hanging forever.
NODE_NAME="${NODE_NAME:-browser-node}"

echo "[boot] waiting for the default namespace"
i=0; while ! /usr/local/bin/kubectl get namespace default >/dev/null 2>&1; do
  i=$((i+1)); [ "$i" -gt "${NODE_READY_TIMEOUT:-300}" ] && echo "[boot] WARN: default namespace not seen, continuing" && break
  sleep 3
done

echo "[boot] waiting for node/$NODE_NAME to be Ready"
i=0; while [ "$(/usr/local/bin/kubectl get node "$NODE_NAME" \
    -o 'jsonpath={.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)" != "True" ]; do
  i=$((i+1)); [ "$i" -gt "${NODE_READY_TIMEOUT:-300}" ] && echo "[boot] WARN: node not Ready, continuing" && break
  sleep 3
done

echo ""
echo "==================================================================="
echo "  browser-k8s is READY"
echo "  node/$NODE_NAME is Ready and the default namespace exists."
echo "  Try: kubectl get nodes"
echo "==================================================================="
echo ""

# Auto-deploy the baked-in web demo now that the node is Ready, so the cluster
# comes up with a running workload instead of an empty default namespace. The
# script is idempotent (kubectl apply + rollout wait) and best-effort: any
# failure is non-fatal so the user still drops to a usable shell. Guarded by -x
# so the amd64 Docker path (which doesn't ship /usr/local/bin/web-demo) skips it.
# Output is tee'd to WEB_DEMO_LOG (in addition to this boot log) so `k8s-ready`
# can replay it on its fast path, where the live boot-log tail is skipped and the
# user would otherwise never see the demo's pod list / access hint.
if [ -x /usr/local/bin/web-demo ]; then
  echo "[boot] running web-demo"
  /usr/local/bin/web-demo 2>&1 | tee "$WEB_DEMO_LOG" || true
fi

# Signal readiness to the user's interactive shell: drop the sentinel file that
# `k8s-ready` (auto-run from the login profile) is polling for, so its live
# "waiting..." line resolves and it prints `kubectl get nodes`.
: > "$READY_SENTINEL" 2>/dev/null || true
wait
