// The image packager (packages/browser-k8s/cli.mjs), offline: references,
// and the file format k8s-boot reads (a tar whose first member is the list).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error: plain JavaScript, no types
import { INDEX_NAME, archiveNames, list, pack, parseRef, readTar } from "../packages/browser-k8s/cli.mjs";

const dir = mkdtempSync(join(tmpdir(), "images-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("parseRef", () => {
  it("reads references as Docker does", () => {
    expect(parseRef("nginx:1.27")).toMatchObject({ registry: "docker.io", repo: "library/nginx", tag: "1.27", name: "docker.io/library/nginx:1.27" });
    expect(parseRef("bitnami/redis")).toMatchObject({ registry: "docker.io", repo: "bitnami/redis", tag: "latest" });
    expect(parseRef("ghcr.io/acme/api:v3")).toMatchObject({ registry: "ghcr.io", repo: "acme/api", tag: "v3" });
    expect(parseRef("localhost:5001/app:dev")).toMatchObject({ registry: "localhost:5001", repo: "app", tag: "dev" });
    const d = `sha256:${"a".repeat(64)}`;
    expect(parseRef(`quay.io/x/y@${d}`)).toMatchObject({ registry: "quay.io", repo: "x/y", tag: undefined, digest: d });
  });

  it("refuses what isn't a reference", () => {
    expect(() => parseRef("Not An Image")).toThrow(/not an image reference/);
  });
});

/** A tiny docker-archive, as docker save writes one. */
function fakeArchive(path: string, tag: string) {
  const src = join(dir, `src-${Math.random()}`);
  execFileSync("mkdir", ["-p", src]);
  writeFileSync(join(src, "config.json"), "{}");
  writeFileSync(join(src, "manifest.json"), JSON.stringify([{ Config: "config.json", RepoTags: [tag], Layers: [] }]));
  execFileSync("tar", ["-cf", path, "-C", src, "config.json", "manifest.json"]);
}

describe("pack and list", () => {
  it("writes a tar that starts with the list, then the archives, padded to 4 KiB", async () => {
    const a = join(dir, "a.tar");
    const b = join(dir, "b.tar");
    fakeArchive(a, "docker.io/acme/a:1");
    fakeArchive(b, "ghcr.io/acme/b:2");
    expect(archiveNames(a)).toEqual(["docker.io/acme/a:1"]);
    const out = join(dir, "images.tar");
    await pack([a, b], out, () => {});
    const members = readTar(out);
    expect(members[0].name).toBe(INDEX_NAME);
    expect(members.slice(1).map((m: { name: string }) => m.name)).toEqual(["images/a.tar", "images/b.tar"]);
    expect(list(out).map((e: { names: string[] }) => e.names)).toEqual([["docker.io/acme/a:1"], ["ghcr.io/acme/b:2"]]);
    // GNU or BSD tar reads it, and the member it holds is the archive as given.
    expect(execFileSync("tar", ["-tf", out], { encoding: "utf8" }).trim().split("\n")).toEqual([INDEX_NAME, "images/a.tar", "images/b.tar"]);
    const { size } = await import("node:fs").then((fs) => fs.statSync(out));
    expect(size % 4096).toBe(0);
    // k8s-boot checks the first 22 bytes of the disk.
    const head = (await import("node:fs")).readFileSync(out).subarray(0, 22).toString();
    expect(head).toBe("browser-k8s-images.txt");
  });

  it("refuses a file that isn't an image archive", async () => {
    const junk = join(dir, "junk.tar");
    execFileSync("tar", ["-cf", junk, "-C", dir, "a.tar"]);
    await expect(pack([junk], join(dir, "x.tar"), () => {})).rejects.toThrow(/not an image archive/);
  });
});
