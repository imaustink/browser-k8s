# 1. Start a pod that prints output continuously
kubectl run logtest --image=docker.io/i386/busybox:latest --image-pull-policy=Never \
  --command -- sh -c 'echo HELLO; i=0; while true; do echo tick-$i; i=$((i+1)); sleep 5; done'

# 2. Wait until it's Running
kubectl get pod logtest -o wide

# 3. See the logs
kubectl logs logtest

# stream live:
kubectl logs -f logtest

# last 5 lines only:
kubectl logs logtest --tail=5



kubectl run web --image=docker.io/browser-k8s/nginx:386 --image-pull-policy=Never
kubectl get pod web -o wide
kubectl wait --for=condition=Ready pod/web --timeout=120s
wget -qO- http://10.244.0.2/
