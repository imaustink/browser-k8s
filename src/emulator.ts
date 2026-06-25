import type { EmulatorConfig } from "./config";
import { toV86Options } from "./config";
import type { V86Instance } from "./v86";

/**
 * Construct a v86 emulator instance from the high-level config.
 * Throws a descriptive error if libv86.js failed to load.
 */
export function createEmulator(cfg: EmulatorConfig): V86Instance {
  const V86 = window.V86;
  if (!V86) {
    throw new Error(
      "libv86.js did not load. Run `npm run setup` to copy v86 assets into public/v86/.",
    );
  }

  if (!window.crossOriginIsolated) {
    // v86 needs SharedArrayBuffer; without isolation it will throw obscurely.
    throw new Error(
      "Page is not cross-origin isolated. Ensure the server sends " +
        "Cross-Origin-Opener-Policy: same-origin and " +
        "Cross-Origin-Embedder-Policy: require-corp.",
    );
  }

  return new V86(toV86Options(cfg));
}

/** Trigger a browser download of an ArrayBuffer as a file. */
export function downloadBlob(data: ArrayBuffer, filename: string): void {
  const blob = new Blob([data], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
