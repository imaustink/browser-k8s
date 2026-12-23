# browser-k8s

`<k8s-exercise>` puts a real Kubernetes cluster on any web page, set up for one
exercise. The learner gets a terminal on the cluster and a button that checks
their work. Nothing runs on a server: the cluster (k3s on Linux compiled to
WebAssembly) boots in the learner's browser tab.

## Use it

With a bundler:

```sh
npm install browser-k8s
```

```js
import "browser-k8s"; // registers <k8s-exercise>
```

Or from a CDN, with no build:

```html
<script src="https://cdn.jsdelivr.net/npm/browser-k8s@0.1" defer></script>
```

Then, on the page:

```html
<k8s-exercise src="exercises/scale-web.yaml"></k8s-exercise>
```

`src` is the exercise, a YAML file on your site:

```yaml
title: Scale the web Deployment
setup:
  manifests:
    - url: web.yaml            # relative to this file
  ready:
    - rollout: deployment/web
checks:
  - name: web runs 3 replicas
    field: deployment/web
    jsonpath: "{.status.readyReplicas}"
    equals: 3
    hint: kubectl scale deployment web --replicas=3
```

The exercise can also go inline, in a `<script type="text/yaml">` inside the
element. The lab downloads Linux, boots, starts Kubernetes and applies the
setup, showing each step, then turns green when the ready conditions hold
(about 35 seconds for one node on a fast machine). **Check my work** runs the
checks and lists each one with its hint.

Checks: a resource `exists`, a `rollout` finished, `pods` are Ready, a
`field`'s value, an `http` answer from inside the cluster, or any shell
command (`run`). The full format is in
[docs/exercises.md](https://github.com/imaustink/browser-k8s/blob/main/docs/exercises.md).

## Your own images

The cluster can't reach a registry (it reaches the internet only as far as a
web page can: GitHub's raw files, npm, PyPI) unless you run a relay (below),
so its images come in a file you serve next to the exercise. The package's command makes it, with no Docker:

```sh
npx browser-k8s images pack redis:7.4-alpine ghcr.io/acme/api:v3 ./my-app.tar -o images.tar
```

```yaml
images: [images.tar]       # in the exercise; or { url, nodes: [worker-1] }
```

Each node imports them at boot (pulled for `linux/arm64`), keeps them on the
learner's disk rather than in memory, and `image: redis:7.4-alpine` just
works. Or serve them as a static registry, which the nodes pull from when a
Pod needs an image:

```sh
npx browser-k8s images registry redis:7.4-alpine ghcr.io/acme/api:v3 -o registry
```

```yaml
registry: registry/        # in the exercise
```

Details in
[docs/exercises.md](https://github.com/imaustink/browser-k8s/blob/main/docs/exercises.md#images).

## The whole internet: a relay

Optionally, run a relay next to your site: a small Node server that makes
the cluster's requests for it. Then the nodes reach every site, not only
those that allow web pages, and any image is pulled live from Docker Hub,
ghcr.io and the rest when a Pod needs it.

```sh
npx browser-k8s relay --origin https://browser-k8s.kurpuis.com   # listens on 8787
```

```html
<k8s-exercise src="exercise.yaml" relay="https://relay.example.com/"></k8s-exercise>
```

The requests come from the lab, so `--origin` is the lab's origin: the
hosted lab's, as above, or yours if you host the lab (the `lab` attribute),
which keeps other sites that embed the hosted lab from using your relay. It
reaches only public addresses on ports 80 and 443 (`--allow-host` narrows
it further). Run it behind HTTPS. To put it in your own Node server instead:

```js
import { createRelay } from "browser-k8s/relay";
const relay = createRelay({ origins: ["https://lab.example.com"] });
// http.createServer((req, res) => req.url === "/relay" ? relay(req, res) : ...)
```

## Attributes, events and methods

| Attribute | |
| --- | --- |
| `src` | the exercise file, relative to the page (or put it inline) |
| `height` | pixels or any CSS length (default `560px`) |
| `lab` | the lab page (default: the hosted lab, `https://browser-k8s.kurpuis.com/exercise.html`) |
| `relay` | a relay's URL (`browser-k8s relay`): the cluster reaches every site and pulls images live |

| Event | `detail` |
| --- | --- |
| `k8s-exercise-status` | `{ state, label, error? }`, `state` being `working`, `ready`, `failed` or `unsupported` |
| `k8s-exercise-ready` | the cluster is set up |
| `k8s-exercise-validated` | `{ passed, total, failed, results: [{ name, passed, detail, hint }] }` |

```js
const lab = document.querySelector("k8s-exercise");
lab.addEventListener("k8s-exercise-validated", (e) => {
  if (e.detail.passed) markLessonComplete();
});
await lab.validate(); // as the button would; rejects until the lab is ready
```

TypeScript types come with the package: `document.querySelector("k8s-exercise")`
is a `K8sExerciseElement`.

## Browsers

The lab needs WebAssembly JSPI and a cross-origin isolated page. Chrome and
Edge 137+ run it inline on any site. Firefox 153+ and Safari 27+ run it
inline when your page sends COOP and COEP headers; otherwise the lab offers
to open in its own window, whose results don't come back to your page
(`state` is `unsupported`). Details are in
[docs/exercises.md](https://github.com/imaustink/browser-k8s/blob/main/docs/exercises.md#browsers-and-hosting).

## License

MIT: free to use, change and sell, for education or commercial work. See
LICENSE.
