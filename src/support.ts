import { checkSupport } from "unkernel";

/**
 * Whether this browser can run the guest, and if not, what to tell the user.
 *
 * unkernel needs WebAssembly JSPI (JavaScript Promise Integration): Chrome and
 * Edge 137+, Firefox 153+, Safari 27+. Safari 26 and older have no JSPI, so
 * they get their own message. The check is on the feature, not the browser
 * name: Safari 27 has JSPI and runs browser-k8s (tested in WebKit 27.2).
 * The SMP kernel k3s needs also runs every CPU in a worker on shared memory,
 * which needs a cross-origin-isolated page.
 */
export interface Support {
  ok: boolean;
  title: string;
  detail: string;
  problems: string[];
}

/** Safari (desktop or iOS), or any iOS browser: all of them are WebKit. */
export function isSafari(): boolean {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const safari = /Safari\//.test(ua) && !/Chrome\/|Chromium\/|CriOS\/|Edg\/|EdgiOS\/|FxiOS\/|Firefox\//.test(ua);
  return ios || safari;
}

export async function detectSupport(): Promise<Support> {
  const report = await checkSupport().catch((e: unknown) => ({
    ok: false,
    problems: [e instanceof Error ? e.message : String(e)],
  }));
  const problems = [...report.problems];
  if (!window.crossOriginIsolated) {
    problems.push("the page is not cross-origin isolated (no SharedArrayBuffer for the guest's CPUs)");
  }
  if (report.ok && problems.length === 0) return { ok: true, title: "", detail: "", problems };

  if (isSafari()) {
    return {
      ok: false,
      title: "This version of Safari isn't supported",
      detail:
        "browser-k8s runs Linux compiled to WebAssembly, which needs WebAssembly JSPI. " +
        "Safari 26 and earlier don't have it, and every browser on iPhone and iPad uses Safari's engine. " +
        "Please open this page in Chrome or Edge (137 or newer) or Firefox (153 or newer) on a desktop, " +
        "or update to Safari 27.",
      problems,
    };
  }
  return {
    ok: false,
    title: "This browser can't run browser-k8s",
    detail:
      "browser-k8s runs Linux compiled to WebAssembly, which needs WebAssembly JSPI. " +
      "Please use an up-to-date Chrome or Edge (137 or newer) or Firefox (153 or newer).",
    problems,
  };
}
