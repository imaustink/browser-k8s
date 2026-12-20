// @vitest-environment jsdom
// The npm package: its embed.js is public/embed.js with the hosted lab as the
// default, it works as an ES module import, and its types describe the element.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { HOSTED_LAB, packageEmbed } from "../scripts/build-package.mjs";
import type { K8sExerciseElement, K8sExerciseResult } from "../packages/browser-k8s/embed";

const EMBED = readFileSync(resolve(__dirname, "../public/embed.js"), "utf8");
const pkg = JSON.parse(readFileSync(resolve(__dirname, "../packages/browser-k8s/package.json"), "utf8"));

describe("the npm package", () => {
  it("is named browser-k8s and ships embed.js with its types", () => {
    expect(pkg.name).toBe("browser-k8s");
    expect(pkg.private).toBeUndefined();
    expect(pkg.files).toEqual(["embed.js", "embed.d.ts", "cli.mjs", "relay.mjs", "relay.d.mts", "LICENSE"]);
    expect(pkg.bin).toEqual({ "browser-k8s": "cli.mjs" });
    expect(pkg.license).toBe("MIT");
    expect(pkg.exports["."]).toEqual({ types: "./embed.d.ts", default: "./embed.js" });
  });

  it("changes only the default lab", () => {
    const out = packageEmbed(EMBED);
    const changed = out.split("\n").filter((l, i) => l !== EMBED.split("\n")[i]);
    expect(changed).toEqual([`  const defaultLab = ${JSON.stringify(HOSTED_LAB)};`]);
    expect(packageEmbed(EMBED, "https://lab.example/x.html")).toContain('"https://lab.example/x.html"');
  });

  it("refuses a source without exactly one marked line", () => {
    expect(() => packageEmbed("const x = 1;")).toThrow(/@default-lab/);
    const twice = EMBED.replace(/^.*@default-lab.*$/m, (l) => `${l}\n${l}`);
    expect(() => packageEmbed(twice)).toThrow(/@default-lab/);
  });

  it("registers <k8s-exercise> when imported as a module, opening the hosted lab", async () => {
    await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(packageEmbed(EMBED))}`);
    document.body.innerHTML = `<k8s-exercise><script type="text/yaml">title: x</script></k8s-exercise>`;
    const el = document.querySelector("k8s-exercise")!;
    expect(el.shadowRoot!.querySelector("iframe")!.getAttribute("src")).toBe(HOSTED_LAB);
    expect(el.state).toBe("loading");
  });

  it("types the element, its events and validate()", () => {
    expectTypeOf(document.querySelector("k8s-exercise")).toEqualTypeOf<K8sExerciseElement | null>();
    expectTypeOf<K8sExerciseElement["validate"]>().returns.resolves.toEqualTypeOf<K8sExerciseResult>();
    const el = document.createElement("k8s-exercise");
    el.addEventListener("k8s-exercise-validated", (e) => {
      expectTypeOf(e.detail.results[0].hint).toEqualTypeOf<string | undefined>();
    });
  });
});
