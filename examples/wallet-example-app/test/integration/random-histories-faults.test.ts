// Runs under Node (Testcontainers). Scenarios K03 to K07, K09 and K12 to K15 of docs/history/plans/resilience-tests.md, and their part of K16: random requests from
// many clients over a few wallets while locks, sessions, connections, processes and Postgres itself fail, and every consistency rule checked on the whole
// history. `historyTests.ts` says how to repeat them.
import { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { startDurableTestDb, type DurableTestDb } from "@crablet/test-support/DurableTestDb";
import { applyAppMigrations } from "../support/applyAppMigrations.ts";
import { commitsNotDurable, cursorOfPositionOnly, noIdempotencyCheck, noTriggerBackstop, readsDoNotWait } from "../support/consistency/breaks.ts";
import type { Run } from "../support/consistency/History.ts";
import { count, everyAnswer, historyTests, SEED } from "../support/consistency/historyTests.ts";
import {
  brokenPart, chainCut, crashes, deliveries, deliveriesOf, leaderChanges, otherLockOrder, processesKilled, processOf, readsInTurn, serverArgs, sessionsEnded,
  silentConnections, SILENCES, viewWatchedUnderFaults
} from "../support/consistency/scenarios.ts";

let db: TestDb;
let durable: DurableTestDb;
before(async () => {
  db = await startTestDb({ postgresArgs: serverArgs });
  await applyAppMigrations(db.connInfo);
  durable = await startDurableTestDb({ postgresArgs: serverArgs });
  await applyAppMigrations(durable.connInfo);
}, { timeout: 180_000 });
after(async () => {
  await db.stop();
  await durable.stop();
});

const someUnanswered = (atLeast: number) => (run: Run) => {
  everyAnswer(run);
  assert.ok(count(run, "unknown") >= atLeast, `only ${count(run, "unknown")} requests lost their answer`);
};
// One request in five is a read, so about 64 of the fewest a run has; "no such wallet" is an answer too.
const readsAnswered = (run: Run) => { assert.ok(run.reads.filter((r) => r.result !== "unavailable").length >= 30, "few reads were answered"); };
const manyOpenings = (run: Run) => { assert.ok(run.log.filter((e) => e.type === "WalletOpened").length >= 30, "few wallets were opened"); };

// One after the other: a transaction that a fault leaves open holds back the views of every database on the server.
describe(`random histories under faults (seed ${SEED})`, { concurrency: 1 }, () => {
  const { finds, holds } = historyTests(() => db.connInfo);
  const onDurable = historyTests(() => durable.connInfo);
  const crash = crashes(async () => {
    await durable.crash();
    await durable.up();
  });

  holds("K03", "transactions that take the locks in another order", otherLockOrder, someUnanswered(1));
  holds("K04", "sessions end at random", sessionsEnded, someUnanswered(5));
  holds("K05", "connections go silent and the clients repeat", silentConnections, someUnanswered(SILENCES / 2));
  holds("K06", "a process that answers is killed", processesKilled, someUnanswered(5));
  onDurable.holds("K07", "Postgres crashes and recovers", crash, someUnanswered(5));
  holds("K09", "the view at every moment, while its leader changes and its connections go silent", viewWatchedUnderFaults, (run) => {
    assert.ok(new Set(run.samples.map((s) => s.cursor.position)).size > 20, "the view was not seen while it moved");
  });
  holds("K12", "read through another process while the views' leader is killed", leaderChanges(processOf("api")), readsAnswered);
  holds("K13", "read through both processes in turn while the views' leader is killed", readsInTurn, readsAnswered);
  holds("K14", "what the automation and the outbox are given, while their leaders are killed", deliveries, manyOpenings);
  holds("K15", "a command, the automation's command and the view, cut between the steps", chainCut, manyOpenings);

  finds({ what: "K05 with no idempotency check", rule: "idempotency", prepare: noIdempotencyCheck }, silentConnections);
  onDurable.finds({ what: "K07 with commits that are not on disk when they are confirmed", rule: "answers", about: /not in the log/, prepare: commitsNotDurable }, crash);
  const waiting = readsDoNotWait();
  finds({ what: "K12 with reads that do not wait", rule: "reads are not stale", client: waiting }, leaderChanges(brokenPart("api", waiting)));
  const byPosition = cursorOfPositionOnly();
  finds({ what: "K14 with a cursor of position only", rule: "delivery", about: /^outbox/, client: byPosition }, deliveriesOf(byPosition));
  finds({
    what: "K15 with an automation that does not recognise a repeat", rule: "idempotency", about: /welcomed/,
    prepare: async (at) => { await noIdempotencyCheck(at); await noTriggerBackstop(at); }
  }, chainCut);
});
