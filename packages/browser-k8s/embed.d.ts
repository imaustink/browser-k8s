/**
 * browser-k8s: the <k8s-exercise> element. Importing this module registers it.
 *
 *   import "browser-k8s";
 *
 * See https://github.com/imaustink/browser-k8s/blob/main/docs/exercises.md
 */

/** What the lab is doing. `loading` until its first status message. */
export type K8sExerciseState = "loading" | "working" | "ready" | "failed" | "unsupported";

/** `detail` of `k8s-exercise-status` and `k8s-exercise-ready`. */
export interface K8sExerciseStatus {
  type: "k8s-exercise/status";
  state: Exclude<K8sExerciseState, "loading">;
  /** What the lab's indicator says, e.g. "Starting Kubernetes" or "Ready". */
  label: string;
  error?: string;
}

/** One check, as the results panel lists it. */
export interface K8sExerciseCheckResult {
  name: string;
  passed: boolean;
  detail: string;
  hint?: string;
}

/** `detail` of `k8s-exercise-validated`, and what `validate()` resolves with. */
export interface K8sExerciseResult {
  type: "k8s-exercise/result";
  passed: boolean;
  total: number;
  failed: number;
  results: K8sExerciseCheckResult[];
}

export interface K8sExerciseEventMap extends HTMLElementEventMap {
  "k8s-exercise-status": CustomEvent<K8sExerciseStatus>;
  "k8s-exercise-ready": CustomEvent<K8sExerciseStatus>;
  "k8s-exercise-validated": CustomEvent<K8sExerciseResult>;
}

/**
 * `<k8s-exercise src="exercise.yaml">`, or with the exercise inline in a
 * `<script type="text/yaml">` child. Attributes: `src`, `height` (pixels or
 * any CSS length, default 560px), `lab` (the lab page, default the hosted one),
 * `relay` (a relay's URL: `browser-k8s relay`, which lets the cluster reach
 * any site and pull images live).
 */
export interface K8sExerciseElement extends HTMLElement {
  readonly state: K8sExerciseState;
  /** Run the exercise's checks, as the lab's button would. Rejects until the lab is ready. */
  validate(): Promise<K8sExerciseResult>;

  addEventListener<K extends keyof K8sExerciseEventMap>(
    type: K,
    listener: (this: K8sExerciseElement, ev: K8sExerciseEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
  removeEventListener<K extends keyof K8sExerciseEventMap>(
    type: K,
    listener: (this: K8sExerciseElement, ev: K8sExerciseEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void;
}

declare global {
  interface HTMLElementTagNameMap {
    "k8s-exercise": K8sExerciseElement;
  }
}
