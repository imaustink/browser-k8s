/*! coi-serviceworker v0.1.7 - Guido Zuidhof and contributors, licensed under MIT */
//
// GitHub Pages (and most static hosts) cannot send the
// Cross-Origin-Opener-Policy / Cross-Origin-Embedder-Policy response headers
// that v86 needs to get a cross-origin-isolated context (required for
// SharedArrayBuffer). This service worker re-serves every response with those
// headers injected, then reloads the page once so the isolated context takes
// effect. On a host that already sends the headers (our Vite dev server and
// server/server.mjs) the page is already isolated and this is a no-op.
//
// browser-k8s change: it also adds Document-Isolation-Policy, which isolates
// a page inside an iframe on a site that isn't isolated itself (Chrome and
// Edge), so the exercise lab (exercise.html, embed.js) runs on any site.
let coepCredentialless = false;
if (typeof window === "undefined") {
    self.addEventListener("install", () => self.skipWaiting());
    self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

    self.addEventListener("message", (ev) => {
        if (!ev.data) {
            return;
        } else if (ev.data.type === "deregister") {
            self.registration
                .unregister()
                .then(() => self.clients.matchAll())
                .then((clients) => {
                    clients.forEach((client) => client.navigate(client.url));
                });
        } else if (ev.data.type === "coepCredentialless") {
            coepCredentialless = ev.data.value;
        }
    });

    self.addEventListener("fetch", function (event) {
        const r = event.request;
        if (r.cache === "only-if-cached" && r.mode !== "same-origin") {
            return;
        }

        const request =
            coepCredentialless && r.mode === "no-cors"
                ? new Request(r, { credentials: "omit" })
                : r;
        event.respondWith(
            fetch(request)
                .then((response) => {
                    if (response.status === 0) {
                        return response;
                    }

                    const newHeaders = new Headers(response.headers);
                    newHeaders.set(
                        "Cross-Origin-Embedder-Policy",
                        coepCredentialless ? "credentialless" : "require-corp",
                    );
                    if (!coepCredentialless) {
                        newHeaders.set("Cross-Origin-Resource-Policy", "cross-origin");
                    }
                    newHeaders.set("Cross-Origin-Opener-Policy", "same-origin");
                    newHeaders.set("Document-Isolation-Policy", "isolate-and-require-corp");

                    return new Response(response.body, {
                        status: response.status,
                        statusText: response.statusText,
                        headers: newHeaders,
                    });
                })
                .catch((e) => console.error(e)),
        );
    });
} else {
    (() => {
        const reloadedBySelf = window.sessionStorage.getItem("coiReloadedBySelf");
        window.sessionStorage.removeItem("coiReloadedBySelf");
        const coepDegrading = reloadedBySelf == "coepdegrade";

        // You can customize the behavior of this script through a global `coi` variable.
        const coi = {
            shouldRegister: () => !reloadedBySelf,
            shouldDeregister: () => false,
            coepCredentialless: () => true,
            coepDegrade: () => true,
            doReload: () => window.location.reload(),
            quiet: false,
            ...window.coi,
        };

        const n = navigator;
        const controlling = n.serviceWorker && n.serviceWorker.controller;

        // Record the failure if the page is served by serviceWorker.
        if (controlling && !window.crossOriginIsolated) {
            window.sessionStorage.setItem("coiCoepHasFailed", "true");
        }
        const coepHasFailed = window.sessionStorage.getItem("coiCoepHasFailed");

        if (controlling) {
            // Reload only on the first failure.
            const reloadToDegrade =
                coi.coepDegrade() && !(coepDegrading || window.crossOriginIsolated);
            n.serviceWorker.controller.postMessage({
                type: "coepCredentialless",
                value:
                    reloadToDegrade || (coepHasFailed && coi.coepDegrade())
                        ? false
                        : coi.coepCredentialless(),
            });
            if (reloadToDegrade) {
                !coi.quiet && console.log("Reloading page to degrade COEP.");
                window.sessionStorage.setItem("coiReloadedBySelf", "coepdegrade");
                coi.doReload("coepdegrade");
            }

            if (coi.shouldDeregister()) {
                n.serviceWorker.controller.postMessage({ type: "deregister" });
            }
        }

        // If we're already coi: do nothing. Otherwise, reload after registering.
        if (!window.crossOriginIsolated && coi.shouldRegister()) {
            if (!window.isSecureContext) {
                !coi.quiet &&
                    console.log(
                        "COOP/COEP Service Worker not registered, a secure context is required.",
                    );
            } else if (n.serviceWorker) {
                n.serviceWorker.register(window.document.currentScript.src).then(
                    (registration) => {
                        !coi.quiet &&
                            console.log("COOP/COEP Service Worker registered", registration.scope);

                        registration.addEventListener("updatefound", () => {
                            !coi.quiet &&
                                console.log(
                                    "Reloading page to make use of updated COOP/COEP Service Worker.",
                                );
                            window.sessionStorage.setItem("coiReloadedBySelf", "updatefound");
                            coi.doReload();
                        });

                        // If the registration is active, but it's not controlling the page
                        if (registration.active && !n.serviceWorker.controller) {
                            !coi.quiet &&
                                console.log("Reloading page to make use of COOP/COEP Service Worker.");
                            window.sessionStorage.setItem("coiReloadedBySelf", "notcontrolling");
                            coi.doReload();
                        }
                    },
                    (err) => {
                        !coi.quiet &&
                            console.error("COOP/COEP Service Worker failed to register:", err);
                    },
                );
            } else {
                !coi.quiet &&
                    console.error(
                        "COOP/COEP Service Worker not registered, perhaps due to private mode.",
                    );
            }
        }
    })();
}
