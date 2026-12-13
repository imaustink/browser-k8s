// Writes the npm package's embed.js (packages/browser-k8s/) from
// public/embed.js. The one change: the default lab. The site's copy is served
// next to exercise.html and finds it there; the package's copy is bundled or
// served from a CDN, so it names the hosted lab. It also copies the LICENSE in.
//
//   node scripts/build-package.mjs [lab URL]
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

export const HOSTED_LAB = "https://imaustink.github.io/browser-k8s/exercise.html";

export function packageEmbed(source, lab = HOSTED_LAB) {
  const lines = source.split("\n");
  const at = lines.findIndex((l) => l.includes("// @default-lab"));
  if (at < 0 || lines.findLastIndex((l) => l.includes("// @default-lab")) !== at)
    throw new Error("public/embed.js needs exactly one line marked // @default-lab");
  lines[at] = `  const defaultLab = ${JSON.stringify(lab)};`;
  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = new URL("../", import.meta.url);
  const out = new URL("packages/browser-k8s/embed.js", root);
  writeFileSync(out, packageEmbed(readFileSync(new URL("public/embed.js", root), "utf8"), process.argv[2]));
  copyFileSync(new URL("LICENSE", root), new URL("packages/browser-k8s/LICENSE", root));
  console.log(`wrote ${out.pathname} and the LICENSE beside it`);
}
