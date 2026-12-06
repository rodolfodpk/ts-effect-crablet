// The documentation has one map, docs/README.md, and every guide, concept page and reference page is on it. The folder indexes (docs/guides/README.md,
// docs/reference/README.md) point to the map instead of listing the pages again, so a new page is added to one list; this fails when it is added to none.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const mapFile = path.join(root, "docs/README.md");
const map = readFileSync(mapFile, "utf8");

// The pages the map links to, as paths from the repository root.
const linked = new Set(
  [...map.matchAll(/\]\(([^)#\s]+\.md)(?:#[^)]*)?\)/gu)].map((m) => path.relative(root, path.resolve(path.dirname(mapFile), m[1]!)).split(path.sep).join("/"))
);

const pagesIn = (folder: string): ReadonlyArray<string> =>
  (readdirSync(path.join(root, folder), { recursive: true }) as Array<string>)
    .map((f) => `${folder}/${f.split(path.sep).join("/")}`)
    .filter((f) => f.endsWith(".md") && path.basename(f) !== "README.md")
    .sort();

describe("docs/README.md lists every page", () => {
  for (const folder of ["docs/guides", "docs/concepts", "docs/reference"]) {
    test(`${folder}: every page is on the map`, () => {
      const pages = pagesIn(folder);
      expect(pages.length).toBeGreaterThan(0);
      expect(pages.filter((p) => !linked.has(p))).toEqual([]);
    });
  }
});
