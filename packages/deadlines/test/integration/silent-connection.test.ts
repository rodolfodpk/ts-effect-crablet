// Runs under Node (Testcontainers). Scenarios S19 to S23 of docs/history/plans/resilience-tests.md: one connection of the deadlines' process goes silent at a
// given statement, and every other one works, the leader's included, so no other process takes over. `today` is what the code does as it is.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DateTime, Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import type { SilenceRule } from "@crablet/test-support/FaultProxy";
import { runWith } from "@crablet/test-support/RunWith";
import { assertOutcome, copyDatabase, runSilentConnection, type ExpectedOutcome } from "@crablet/test-support/SilentConnection";
import { EventStore, EventStoreLive } from "@crablet/eventstore";
import { ProcessConnectionsLive } from "@crablet/eventstore/ProcessConnections";
import { CommandExecutorLive } from "@crablet/commands";
import { CommandAuditStoreLive } from "@crablet/commands/CommandAuditStore";
import { DeadlineFired } from "@crablet/commands/Deadline";
import { deadline } from "@crablet/commands/Domain";
import { makeDeadlinesProcessor } from "../../src/DeadlinesProcessor.ts";
import { ReleaseByKey, SeatReleased } from "../fixtures/seat-deadlines.ts";

let db: TestDb;
before(async () => {
  db = await startTestDb({ postgresArgs: ["-c", "idle_in_transaction_session_timeout=1000", "-c", "max_connections=300"] });
}, { timeout: 120_000 });
after(async () => { await db.stop(); });

const pgLayer = (at: ConnInfo) => PgClient.layer({ host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) });

interface Scenario {
  readonly id: string;
  readonly at: string;
  readonly rule: SilenceRule | null;
  readonly today: ExpectedOutcome;
}
const APPEND = /append_events/;
const RECORD = /DELETE FROM crablet_deadlines/;
const scenarios: ReadonlyArray<Scenario> = [
  { id: "control", at: "no statement", rule: null, today: { recovers: true, stops: true } },
  { id: "S19", at: "a statement of its command", rule: { statement: APPEND, side: "request" }, today: { recovers: true, stops: true } },
  { id: "S20", at: "the answer to its command's COMMIT", rule: { statement: /^COMMIT/, after: APPEND, side: "answer" }, today: { recovers: false, stops: false } },
  { id: "S21", at: "a statement that records the firing", rule: { statement: RECORD, side: "request" }, today: { recovers: false, stops: true } },
  { id: "S22", at: "the firing's COMMIT, which never arrives", rule: { statement: /^COMMIT/, after: RECORD, side: "request" }, today: { recovers: false, stops: false } },
  { id: "S23", at: "the answer to the firing's COMMIT", rule: { statement: /^COMMIT/, after: RECORD, side: "answer" }, today: { recovers: false, stops: false } }
];

const run = async (scenario: Scenario) => {
  const connInfo = await copyDatabase(db.connInfo, `silent_${scenario.id.toLowerCase()}`);
  const direct = runWith(() => Layer.provideMerge(EventStoreLive, pgLayer(connInfo)));
  const countOf = (type: string) =>
    direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ n: number }>`SELECT count(*)::int AS n FROM crablet_events WHERE type = ${type}`)).then((rows) => rows[0]?.n);
  const released = () =>
    direct
      .run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ id: string }>`SELECT data->>'seatId' AS id FROM crablet_events WHERE type = ${SeatReleased.type} ORDER BY transaction_id, position`))
      .then((rows) => rows.map((row) => row.id));
  const given: Array<string> = [];

  const start = async (at: ConnInfo) => {
    const runtime = ManagedRuntime.make(
      Layer.provideMerge(CommandExecutorLive, Layer.mergeAll(EventStoreLive, CommandAuditStoreLive, ProcessConnectionsLive)).pipe(Layer.provideMerge(pgLayer(at)))
    );
    const handle = await runtime.runPromise(
      makeDeadlinesProcessor({
        commands: [ReleaseByKey],
        config: { pollingIntervalMs: 100, leaderElectionRetryIntervalMs: 200, maxErrors: 5, fireTimeoutMs: 1_000 },
        instanceId: `silent-${crypto.randomUUID()}`
      })
    );
    await runtime.runPromise(handle.service.start);
    return { stop: () => runtime.runPromise(handle.service.stop), dispose: () => runtime.dispose() };
  };

  const outcome = await runSilentConnection({
    connInfo,
    rule: scenario.rule,
    start,
    give: async () => {
      const seatId = `seat-${given.length + 1}`;
      given.push(seatId);
      await direct.run(Effect.flatMap(EventStore, (store) => store.append([deadline(ReleaseByKey, { seatId }, { at: DateTime.nowUnsafe() })])));
    },
    allHandled: async () => new Set(await released()).size === given.length && (await countOf(DeadlineFired.type)) === given.length
  });
  console.log(`DIAG ${scenario.id} deadline, ${scenario.at}: recovered ${outcome.recoveredMs ?? "no"}, stopped ${outcome.stoppedMs ?? "no"}`);
  // whatever happened: each deadline has its effect once, in order, and one firing
  assert.deepEqual(await released(), given);
  assert.equal(await countOf(DeadlineFired.type), given.length);
  return outcome;
};

describe("one connection of the deadlines' process goes silent (S19 to S23)", { concurrency: scenarios.length }, () => {
  for (const scenario of scenarios) {
    it(`${scenario.id}: at ${scenario.at}`, { timeout: 120_000 }, async () => { assertOutcome(await run(scenario), scenario.today); });
  }
});
