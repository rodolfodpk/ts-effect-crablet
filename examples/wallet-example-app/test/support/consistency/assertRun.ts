// Fails a test on a run that breaks a consistency rule, and keeps the run in a file: how its clients interleaved cannot be repeated, and `checkRun` can be
// run on the file again (`runFromJson`).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkRun } from "./checkRun.ts";
import { runToJson, type Run } from "./History.ts";

export const assertRun = (run: Run): void => {
  const violations = checkRun(run);
  if (violations.length === 0) return;
  const file = path.join(mkdtempSync(path.join(tmpdir(), "crablet-run-")), "run.json");
  writeFileSync(file, runToJson(run));
  assert.fail(`${violations.length} violations; the run is in ${file}\n${violations.slice(0, 10).map((v) => `${v.rule}: ${v.detail}`).join("\n")}`);
};
