// Runs under Node (Testcontainers). Scenarios S06 to S13 and S25 to S30 of docs/history/plans/resilience-tests.md: one connection of the views' process goes
// silent at a given statement, and every other one works, the leader's included, so no other process takes over. `today` is what the code does as it is.
// A view stands for every module in S25 to S30, the statements of the engine they share.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import * as Schema from "effect/Schema";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import type { SilenceRule } from "@crablet/test-support/FaultProxy";
import { runWith } from "@crablet/test-support/RunWith";
import { assertOutcome, copyDatabase, runSilentConnection, type ExpectedOutcome } from "@crablet/test-support/SilentConnection";
import { EventStore, EventStoreLive, type StoredEvent } from "@crablet/eventstore";
import { defineEvent } from "@crablet/eventstore/Event";
import { ProcessConnectionsLive } from "@crablet/eventstore/ProcessConnections";
import { viewsOf } from "../fixtures/viewsOf.ts";
import { makeViewsProcessor } from "../../src/ViewsProcessor.ts";
import { makeTransactionalViewProjector, type ViewProjector } from "../../src/ViewProjector.ts";
import { viewSubscriptionOf } from "../../src/ViewSubscription.ts";

const VIEW = "silent-view";
const Happened = defineEvent("SilentHappened", { schema: Schema.Struct({ n: Schema.Number }), tags: () => ({}) });

let db: TestDb;
before(async () => {
  // the server ends a transaction whose client went silent, as an operator is asked to configure it
  db = await startTestDb({ postgresArgs: ["-c", "idle_in_transaction_session_timeout=1000", "-c", "max_connections=300"] });
}, { timeout: 120_000 });
after(async () => { await db.stop(); });

const pgLayer = (at: ConnInfo) => PgClient.layer({ host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) });

interface Scenario {
  readonly id: string;
  readonly at: string;
  readonly rule: SilenceRule | null;
  readonly today: ExpectedOutcome;
  // The batch under which the connection goes silent fails, once.
  readonly fails?: true;
  readonly projector?: "plain" | "transactional";
}
const stuck = { recovers: false, stops: false };
const APPLY = /INSERT INTO silent_view/;
const scenarios: ReadonlyArray<Scenario> = [
  { id: "control", at: "no statement", rule: null, today: { recovers: true, stops: true } },
  { id: "S06", at: "BEGIN", rule: { statement: /^BEGIN/, side: "request" }, today: stuck },
  { id: "S07", at: "the projector's statement", rule: { statement: APPLY, side: "request" }, today: { recovers: false, stops: true } },
  { id: "S08", at: "the cursor's move", rule: { statement: /UPDATE crablet_view_progress SET last_position/, side: "request" }, today: { recovers: false, stops: true } },
  { id: "S09", at: "the COMMIT, which never arrives", rule: { statement: /^COMMIT/, after: APPLY, side: "request" }, today: stuck },
  { id: "S10", at: "the answer to the COMMIT", rule: { statement: /^COMMIT/, after: APPLY, side: "answer" }, today: stuck },
  { id: "S11", at: "the ROLLBACK after the projector failed", rule: { statement: /^ROLLBACK$/, after: APPLY, side: "request" }, fails: true, today: stuck },
  { id: "S12", at: "RELEASE SAVEPOINT", rule: { statement: /^RELEASE SAVEPOINT/, side: "request" }, projector: "transactional", today: stuck },
  { id: "S13", at: "ROLLBACK TO SAVEPOINT", rule: { statement: /^ROLLBACK TO SAVEPOINT/, side: "request" }, projector: "transactional", fails: true, today: stuck },
  { id: "S25", at: "reading the status", rule: { statement: /^SELECT status FROM/, side: "request" }, today: { recovers: false, stops: true } },
  { id: "S26", at: "registering the processor", rule: { statement: /^INSERT INTO crablet_view_progress/, side: "request" }, today: { recovers: false, stops: true } },
  { id: "S27", at: "reading the cursor", rule: { statement: /^SELECT last_position/, side: "request" }, today: { recovers: false, stops: true } },
  { id: "S28", at: "fetching the events", rule: { statement: /FROM crablet_events e WHERE/, side: "request" }, today: { recovers: false, stops: true } },
  { id: "S29", at: "recording an error", rule: { statement: /SET error_count = error_count \+ 1/, side: "request" }, fails: true, today: { recovers: false, stops: true } },
  { id: "S30", at: "resetting the error count", rule: { statement: /SET error_count = 0/, side: "request" }, today: { recovers: false, stops: true } }
];

const run = async (scenario: Scenario) => {
  const connInfo = await copyDatabase(db.connInfo, `silent_${scenario.id.toLowerCase()}`);
  const direct = runWith(() => Layer.provideMerge(EventStoreLive, pgLayer(connInfo)));
  await direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`CREATE TABLE silent_view (id bigint GENERATED ALWAYS AS IDENTITY, n int NOT NULL)`));
  const applied = () =>
    direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ n: number }>`SELECT n FROM silent_view ORDER BY id`)).then((rows) => rows.map((row) => row.n));

  let given = 0;
  let failNext = false;
  const apply = (event: StoredEvent, sql: SqlClient.SqlClient) =>
    Effect.gen(function* () {
      const { n } = yield* Happened.decodeStored(event);
      yield* sql`INSERT INTO silent_view (n) VALUES (${n})`;
      if (failNext) {
        failNext = false;
        return yield* Effect.fail(new Error("the projector fails once"));
      }
    });
  const plain = Effect.map(SqlClient.SqlClient, (sql): ViewProjector => ({
    viewName: VIEW,
    handle: (events) => Effect.as(Effect.forEach(events, (event) => apply(event, sql), { discard: true }), events.length)
  }));

  const start = async (at: ConnInfo) => {
    const runtime = ManagedRuntime.make(Layer.provideMerge(Layer.merge(EventStoreLive, ProcessConnectionsLive), pgLayer(at)));
    const handle = await runtime.runPromise(
      Effect.gen(function* () {
        const projector = yield* scenario.projector === "transactional" ? makeTransactionalViewProjector(VIEW, apply) : plain;
        return yield* makeViewsProcessor({
          config: { pollingIntervalMs: 100, backoffEnabled: false, leaderElectionRetryIntervalMs: 200 },
          views: viewsOf([projector], [viewSubscriptionOf(VIEW, { eventTypes: new Set([Happened.type]) })]),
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
    give: async () => { await direct.run(Effect.flatMap(EventStore, (store) => store.append([Happened({ n: ++given })]))); },
    allHandled: async () => new Set(await applied()).size === given,
    beforeFault: () => { failNext = scenario.fails === true; }
  });
  console.log(`DIAG ${scenario.id} view, ${scenario.at}: recovered ${outcome.recoveredMs ?? "no"}, stopped ${outcome.stoppedMs ?? "no"}`);
  // whatever happened: each event once, in order, and the view did not give up
  assert.deepEqual(await applied(), [1, 2, 3]);
  const status = await direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ status: string }>`SELECT status FROM crablet_view_progress WHERE view_name = ${VIEW}`));
  assert.deepEqual(status.map((row) => row.status), ["ACTIVE"]);
  return outcome;
};

describe("one connection of a view's process goes silent (S06 to S13, S25 to S30)", { concurrency: scenarios.length }, () => {
  for (const scenario of scenarios) {
    it(`${scenario.id}: at ${scenario.at}`, { timeout: 120_000 }, async () => { assertOutcome(await run(scenario), scenario.today); });
  }
});
