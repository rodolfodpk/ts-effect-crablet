// The mutation run's exclusions name files that exist. An exclusion that names a moved file stops excluding it, silently: in #81 the command audit
// store moved from eventstore to commands, its database-bound mutants came back into tier 1 as "no coverage", and the weekly gate failed a week later.
// Read as text: the config is a .mjs module with no types.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const text = readFileSync(path.join(root, "tools/mutation/stryker.config.mjs"), "utf8");
// the list mapped to `!packages/${f}`
const list = /\.\.\.\[([\s\S]*?)\]\.map\(\(f\) => `!packages\/\$\{f\}`\)/u.exec(text)?.[1] ?? "";
const excluded = [...list.matchAll(/"([^"]+)"/gu)].map((m) => `packages/${m[1]}`);

describe("the mutation run's exclusions", () => {
  test("there are some (so this cannot pass vacuously)", () => {
    expect(excluded.length).toBeGreaterThan(5);
  });

  test("each names a file that exists", () => {
    expect(excluded.filter((f) => !existsSync(path.join(root, f)))).toEqual([]);
  });
});
