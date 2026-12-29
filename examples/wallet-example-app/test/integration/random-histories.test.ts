// Runs under Node (Testcontainers). Scenarios K01, K02, K08, K10 and K11 of docs/history/plans/resilience-tests.md, and their part of K16: random requests from many
// clients over a few wallets, with no fault, and every consistency rule checked on the whole history. `historyTests.ts` says how to repeat them.
import { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { applyAppMigrations } from "../support/applyAppMigrations.ts";
import { cursorCommitsApart, cursorOfPositionOnly, noWriterLocks } from "../support/consistency/breaks.ts";
import type { Run } from "../support/consistency/History.ts";
import { count, everyAnswer, historyTests, SEED } from "../support/consistency/historyTests.ts";
import { brokenPart, commands, processOf, readElsewhere, secondViewFromZero, serverArgs, twoProcesses, viewWatched } from "../support/consistency/scenarios.ts";

let db: TestDb;
before(async () => {
  db = await startTestDb({ postgresArgs: serverArgs });
  await applyAppMigrations(db.connInfo);
}, { timeout: 120_000 });
after(async () => { await db.stop(); });

const allAnswered = (run: Run) => {
  everyAnswer(run);
  assert.equal(count(run, "unknown"), 0, "with no fault, every request was answered");
};
const seenMoving = (run: Run) => { assert.ok(new Set(run.samples.map((s) => s.cursor.position)).size > 20, "the view was not seen while it moved"); };

// One after the other: a transaction that is open holds back the views of every database on the server.
describe(`random histories (seed ${SEED})`, { concurrency: 1 }, () => {
  const { finds, holds } = historyTests(() => db.connInfo);
  holds("K01", "every shape of command, one process", commands, allAnswered);
  holds("K02", "through two processes", twoProcesses, allAnswered);
  holds("K08", "the view at every moment", viewWatched(processOf("views")), seenMoving);
  holds("K10", "a second view starts from zero", secondViewFromZero, seenMoving);
  holds("K11", "written through one process and read through another", readElsewhere, allAnswered);

  finds({ what: "K01 with no writer locks", rule: "serial decisions", prepare: noWriterLocks }, commands);
  for (const [what, client] of [["K08 with a cursor of position only", cursorOfPositionOnly()], ["K08 with a cursor that commits apart from its batch", cursorCommitsApart()]] as const) {
    finds({ what, rule: "view is a prefix", client }, viewWatched(brokenPart("views", client)));
  }
});
