# Exercises: a Kubernetes lab on your training site

`<k8s-exercise>` puts a real Kubernetes cluster on any web page, set up for
one exercise. The learner gets a terminal on the cluster and a button that
checks their work. Nothing runs on a server: the cluster boots in the
learner's browser tab, as in the main app.

```html
<script src="https://browser-k8s.kurpuis.com/embed.js" defer></script>

<k8s-exercise src="exercises/scale-web.yaml"></k8s-exercise>
```

Or from npm, for a site with a bundler (the package's
[README](../packages/browser-k8s/README.md) has more):

```sh
npm install browser-k8s
```

```js
import "browser-k8s"; // registers <k8s-exercise>, with TypeScript types
```

The lab goes through four steps, and its header shows which one it's on, with
a timer: it downloads Linux, boots the VMs, starts Kubernetes, then runs the
exercise's setup. It then waits until the exercise's ready conditions hold.
When they do, the indicator turns green and the terminal opens. Ready takes
about 35 seconds for one node on a fast machine. **Check my work** runs the
exercise's checks and lists each one, passed or failed, with its hint.

[`public/examples/`](../public/examples/) holds a complete example: a page
(`exercise.html`), its exercise (`scale-web.yaml`) and a manifest (`web.yaml`).
With `npm run dev` it is at http://localhost:5173/examples/exercise.html.

## The exercise file

```yaml
title: Scale and expose a Deployment
nodes: cp:2:2048                 # optional; the launcher's format, e.g. cp:2:2048,w:2:1024
addons: [ingress, storage]       # optional; any of loadbalancer, ingress, gateway (both
                                 # Traefik, which needs the load balancer, so they turn it
                                 # on), metrics, storage. See the README.
namespace: default               # optional; the default namespace for every check
images: [images.tar]             # optional; your images (see Images below)
registry: registry/              # optional; a static registry (see Images below)

setup:
  manifests:                     # applied in order with kubectl apply
    - url: web.yaml              # relative to the exercise file
    - |                          # or inline
      apiVersion: v1
      kind: ConfigMap
      metadata: { name: settings }
      data: { mode: training }
  run:                           # shell commands on the first node, after the manifests
    - kubectl label node control-plane-1 tier=web
  ready:                         # wait for these (the same forms as checks)
    - rollout: deployment/web
  timeout: 300                   # seconds, for all of the ready conditions

validate:
  label: Check my work           # the button's text

checks:
  - name: The web Deployment runs 3 replicas
    field: deployment/web
    jsonpath: "{.status.readyReplicas}"
    equals: 3
    hint: kubectl scale deployment web --replicas 3
  - pods: app=web
    count: 3
  - name: The Service answers on its NodePort
    run: curl -s localhost:$(kubectl get svc web -o jsonpath='{.spec.ports[0].nodePort}')
    expect:
      contains: Welcome to nginx
```

Mistakes in the file show up in the lab itself, with the field at fault, for
example `checks[2]: give exactly one of exists, rollout, pods, field, http, run`.

### Checks

A check is one of these forms. Ready conditions use the same forms.

| Form | Passes when |
| --- | --- |
| `exists: deployment/web` | the resource exists |
| `rollout: deployment/web` | a Deployment, StatefulSet or DaemonSet has finished rolling out |
| `pods: app=web`, `count: 3` | at least `count` Pods (default 1) that match the label selector are Ready |
| `field: service/web`, `jsonpath: "{.spec.type}"`, then `equals`, `contains` or `matches` (a regular expression) | the field has that value |
| `http: http://web.default`, `status: 200`, `contains: TEXT` | curl from the node gets that status (default 200) and text |
| `run: COMMAND`, `expect: { exitCode, contains, matches }` | any shell command exits with `exitCode` (default 0), and its output contains or matches the text |

Every check can also have:

| Option | What it does |
| --- | --- |
| `name` | what the learner sees; a default is made from the check |
| `hint` | shown when the check fails |
| `namespace` | overrides the exercise's namespace |
| `node` | the node to run on (default: the first one, `control-plane-1`) |
| `timeout` | seconds (default 20) |

Checks run as root on a node, through the same `kubectl` the learner uses, so
`run` can do anything a shell can. A plain string is a `run` check.

### Images

The cluster reaches the internet only as far as a web page can (see "The
internet" below), and no registry allows that. Out of the box, Pods can use
the images on the k8s disk: `nginx:alpine` and `busybox:1.37`. With a relay
(below), images are also pulled live from their registries.

For your own, package them into one file with the npm package's command and
serve it next to the exercise:

```sh
npx browser-k8s images pack redis:7.4-alpine ghcr.io/acme/api:v3 ./my-app.tar -o images.tar
npx browser-k8s images ls images.tar
```

It pulls each reference for `linux/arm64` (the nodes' platform; an image with
no arm64 build is refused), with no Docker. A `.tar` argument is an image you
already have: from `docker save`, `podman save`, `crane pull`, or
`ferry image build --export` (built for arm64). Private registries: log in
with `docker login`, or set `BROWSER_K8S_AUTH="host=user:token"`.

Then name the file in the exercise:

```yaml
images:
  - images.tar                   # relative to the exercise; every node gets it
  - url: big.tar                 # or only some nodes
    nodes: [worker-1]
```

Each node imports its images at boot, before Kubernetes runs anything, so
`image: redis:7.4-alpine` just works. The images go to the node's store on
the learner's disk (the browser's origin private file system), not its
memory. The unpacked file stays there for the next visit, so it is read and
unpacked only once.
In a private window, or in a second tab of the same cluster, the store is in
memory instead.

Use a tag other than `latest`: Kubernetes always pulls `:latest` (the pull
policy `Always`), which fails unless a static registry has it. Any other tag
uses the local copy.

The lab reads the file itself, in ranges, from the exercise's site: if that
isn't the lab's own origin, serve it with `Access-Control-Allow-Origin` (GitHub
Pages does).

#### A static registry

The other way to bring images: serve them as files that act like a registry,
and the nodes pull each image when a Pod needs it, rather than importing every
image at boot. Better for many images, or big ones only some exercises use.

```sh
npx browser-k8s images registry redis:7.4-alpine ghcr.io/acme/api:v3 -o registry
```

```yaml
registry: registry/              # relative to the exercise
```

Every node uses it as a mirror for Docker Hub, ghcr.io, quay.io,
registry.k8s.io, gcr.io and public ECR, so `image: ghcr.io/acme/api:v3`
pulls from it. Layers shared by several images are stored once. Serve it
with `Access-Control-Allow-Origin` if it isn't on the lab's origin. A pulled
image is in containerd's store, which starts over at each boot.

### The internet

The nodes' HTTP and HTTPS requests, and their Pods', are made by the page
with `fetch()`. So they reach the sites that allow web pages to: GitHub's raw
files (`kubectl apply -f https://raw.githubusercontent.com/...` works), npm's
registry, PyPI. Other sites (most registries, Linux package mirrors) answer
with a 502 whose body says why. The node and its Pods trust the certificates
this takes, with no setup. Only ports 80 and 443. `egress: false` in the
exercise turns it off.

#### A relay

If your site runs a relay, the cluster gets the whole internet: Docker Hub
and every other registry (any image, pulled live when a Pod needs it), Linux
package mirrors, any API. A relay is a small Node server that makes the
nodes' requests for them:

```sh
npx browser-k8s relay --origin https://lab.example.com --port 8787
```

```html
<k8s-exercise src="exercise.yaml" relay="https://relay.example.com/"></k8s-exercise>
```

`--origin` is the lab's origin, where `exercise.html` is served, not the
training site's: the element passes the relay's URL to the lab, and the
requests come from the lab. With the hosted lab that is
`https://browser-k8s.kurpuis.com`, which any site can embed, so any site that
knows your relay's URL could use it; host the lab yourself (`npm run build`,
`dist/`) for a relay only your site uses. Run it behind HTTPS. A static registry still
comes first: what it has is pulled from it. A relay reaches only public
addresses on ports 80 and 443, and `--allow-host` narrows it to the sites
an exercise needs (`--allow-host '*.docker.io' --allow-host
production.cloudflare.docker.com --allow-host '*.r2.cloudflarestorage.com'`
for Docker Hub; its blob hosts change, so check the domains Docker's docs
list for firewalls). The
relay sees the cluster's HTTPS decrypted, so the training site should run its
own. See the README's "Through a relay".

## The element

| Attribute | |
| --- | --- |
| `src` | the exercise file, relative to the page. Or put it inline: `<script type="text/yaml">…</script>` inside the element (indentation is removed) |
| `height` | the lab's height: a number of pixels or any CSS length (default `560px`) |
| `lab` | the lab page, if it isn't `exercise.html` next to `embed.js` (from npm, the default is the hosted lab, https://browser-k8s.kurpuis.com/exercise.html) |
| `relay` | a relay's URL (`browser-k8s relay`), relative to the page: the cluster reaches every site through it and pulls images live (see "A relay") |

The page fetches the exercise file and any manifests given by `url`. They're on
the training site, so they need no CORS.

Events, bubbling from the element. Each event's `detail` is the lab's message:

| Event | `detail` |
| --- | --- |
| `k8s-exercise-status` | `{ state, label, error? }`. `state` is `working`, `ready`, `failed` or `unsupported` |
| `k8s-exercise-ready` | the cluster is set up |
| `k8s-exercise-validated` | `{ passed, total, failed, results: [{ name, passed, detail, hint }] }` |

`el.state` holds the last state. `el.validate()` runs the checks as the button
does, and resolves with the same object as `k8s-exercise-validated`. With it a
course can mark a lesson complete:

```js
lab.addEventListener("k8s-exercise-validated", (e) => {
  if (e.detail.passed) markComplete("lesson-3");
});
```

## Browsers and hosting

The cluster's CPUs share memory, so the lab needs a page that is
*cross-origin isolated*. Where the lab can get one depends on the browser and
on the training site's headers:

| Training site | Chrome, Edge | Firefox, Safari |
| --- | --- | --- |
| Any site, no special headers | inline | a button opens the lab in its own window |
| Sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` | inline | inline, if the lab is served with headers (below) |

- **Inline on any site (Chrome, Edge).** The lab's service worker adds
  `Document-Isolation-Policy: isolate-and-require-corp` to its own page. That
  isolates the lab's iframe whatever the page around it does. It works on
  GitHub Pages: the first visit loads the page twice while the worker
  installs.
- **Its own window (Firefox, Safari, without the headers).** The lab shows
  "Open lab in a new window". The exercise, with its manifests, travels in the
  new window's URL, so the window needs nothing from the training site. Its
  results stay in that window: the training site gets no
  `k8s-exercise-validated` from it. The element's state is `unsupported`.
- **Inline everywhere.** If the training site sends COOP and COEP, every
  browser isolates the page, and the lab's iframe with it
  (`allow="cross-origin-isolated"` is set). The lab's own responses then need
  `Cross-Origin-Embedder-Policy: require-corp` and
  `Cross-Origin-Resource-Policy: cross-origin` from the server on the first
  load, which GitHub Pages can't send. Host the lab on Cloudflare Pages or
  Netlify, which read [`public/_headers`](../public/_headers), or serve
  `dist/` with `npm start`. Or serve it from the training site's own origin.
  COEP also applies to everything else on the training site: images, fonts
  and scripts from other origins need CORS or CORP headers.

The browsers need JSPI too (Chrome and Edge 137+, Firefox 153+, Safari 27+).
Older browsers get the same unsupported message as the main app.

## Running the lab without the element

`exercise.html?src=URL` opens the lab on its own with an exercise file. A file
on another origin needs CORS. Inside any iframe, without `src`, the lab asks
its parent for the exercise: it posts `{ type: "k8s-exercise/hello" }` and
waits for `{ type: "k8s-exercise/config", yaml }`. This is the protocol
`embed.js` speaks; [`src/exercise/main.ts`](../src/exercise/main.ts) documents
the rest.

## Testing

```sh
npm run build
npm run test:exercise    # Chrome inline (solves the exercise), Firefox's window,
                         # and Firefox and WebKit inline on an isolated site
```
