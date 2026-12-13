# browser-k8s shell setup (/etc/profile.d/k8s.sh), installed by k8s-boot.
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
alias k=kubectl
if [ -n "${BASH_VERSION:-}" ] && [ -z "${K8S_COMPLETION:-}" ] && [ -e /run/k8s-ready ]; then
	K8S_COMPLETION=1
	. <(kubectl completion bash 2>/dev/null) 2>/dev/null && complete -o default -F __start_kubectl k
fi
# While the cluster is still starting, show its progress in a new shell.
if [ ! -e /run/k8s-ready ] && [ -z "${K8S_READY_SHOWN:-}" ]; then
	export K8S_READY_SHOWN=1
	case $- in *i*) [ -t 0 ] && k8s-ready ;; esac
fi
