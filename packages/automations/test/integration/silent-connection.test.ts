// Runs under Node (Testcontainers). Scenarios S14 to S18 of docs/history/plans/resilience-tests.md: one connection of the automations' process goes silent at a
// given statement, and every other one works, the leader's included, so no other process takes over. `today` is what the code does as it is.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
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
import type { AutomationHandler } from "../../src/AutomationHandler.ts";
import { makeAutomationsProcessor } from "../../src/AutomationsProcessor.ts";
import { automations, OrderConfirmed, triggers } from "../fixtures/order-automations.ts";

const automation = automations["right-key"];
const trigger = triggers["right-key"];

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
const scenarios: ReadonlyArray<Scenario> = [
  { id: "control", at: "no statement", rule: null, today: { recovers: true, stops: true } },
  { id: "S14", at: "a read of decide", rule: { statement: /^SELECT 'a read of decide'/, side: "request" }, today: { recovers: false, stops: true } },
  { id: "S15", at: "a statement of its command", rule: { statement: APPEND, side: "request" }, today: { recovers: false, stops: true } },
  { id: "S16", at: "its command's COMMIT, which never arrives", rule: { statement: /^COMMIT/, after: APPEND, side: "request" }, today: { recovers: false, stops: false } },
  { id: "S17", at: "the answer to its command's COMMIT", rule: { statement: /^COMMIT/, after: APPEND, side: "answer" }, today: { recovers: false, stops: false } },
  { id: "S18", at: "the cursor's move", rule: { statement: /UPDATE crablet_automation_progress SET last_position/, side: "request" }, today: { recovers: false, stops: true } }
];

const run = async (scenario: Scenario) => {
  const connInfo = await copyDatabase(db.connInfo, `silent_${scenario.id.toLowerCase()}`);
  const direct = runWith(() => Layer.provideMerge(EventStoreLive, pgLayer(connInfo)));
  const confirmed = () =>
    direct
      .run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ id: string }>`SELECT data->>'orderId' AS id FROM crablet_events WHERE type = ${OrderConfirmed.type} ORDER BY transaction_id, position`))
      .then((rows) => rows.map((row) => row.id));
  const given: Array<string> = [];

  const start = async (at: ConnInfo) => {
    const runtime = ManagedRuntime.make(
      Layer.provideMerge(CommandExecutorLive, Layer.mergeAll(EventStoreLive, CommandAuditStoreLive, ProcessConnectionsLive)).pipe(Layer.provideMerge(pgLayer(at)))
    );
    const handle = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // the automation, with a `decide` that reads the database first, as one written by hand may
        const reading: AutomationHandler<{ readonly orderId: string }, unknown, unknown> = {
          ...automation,
          decide: (event) => Effect.andThen(sql`SELECT 'a read of decide' AS what`, automation.decide(event))
        };
        return yield* makeAutomationsProcessor({
          config: {
            pollingIntervalMs: 100, batchSize: 10, backoffEnabled: false, backoffThreshold: 3, backoffMultiplier: 2, backoffMaxSeconds: 1, leaderElectionRetryIntervalMs: 200, maxErrors: 5
          },
          automations: [reading],
          instanceId: `silent-${crypto.randomUUID()}`
        });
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
      const orderId = `order-${given.length + 1}`;
      given.push(orderId);
      await direct.run(Effect.flatMap(EventStore, (store) => store.append([trigger({ orderId })])));
    },
    allHandled: async () => new Set(await confirmed()).size === given.length
  });
  console.log(`DIAG ${scenario.id} automation, ${scenario.at}: recovered ${outcome.recoveredMs ?? "no"}, stopped ${outcome.stoppedMs ?? "no"}`);
  // whatever happened: each trigger has its effect once, in order, and the automation did not give up
  assert.deepEqual(await confirmed(), given);
  const status = await direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ status: string }>`SELECT status FROM crablet_automation_progress`));
  assert.deepEqual(status.map((row) => row.status), ["ACTIVE"]);
  return outcome;
};

describe("one connection of an automation's process goes silent (S14 to S18)", { concurrency: scenarios.length }, () => {
  for (const scenario of scenarios) {
    it(`${scenario.id}: at ${scenario.at}`, { timeout: 120_000 }, async () => { assertOutcome(await run(scenario), scenario.today); });
  }
});
