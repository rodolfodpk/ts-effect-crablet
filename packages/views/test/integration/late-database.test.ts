// Runs under Node (Testcontainers). Scenarios L04 to L06 of docs/history/plans/resilience-tests.md: the database answers late while a view works, and each
// wait has a limit. When the fault is over, does the work go on by itself? Whatever happens, each effect is there once, in order.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import * as Schema from "effect/Schema";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import {
  assertLate, fillPool, holdLock, LATE_POOL, LATE_POSTGRES_ARGS, maxErrorsFor, runLateDatabase, runWithinLimits, SLOW_ENOUGH_S, TOO_SLOW_S, type Fault
} from "@crablet/test-support/LateDatabase";
import { runWith } from "@crablet/test-support/RunWith";
import { copyDatabase } from "@crablet/test-support/SilentConnection";
import { EventStore, EventStoreLive } from "@crablet/eventstore";
import { ProcessConnectionsLive } from "@crablet/eventstore/ProcessConnections";
import { defineEvent } from "@crablet/eventstore/Event";
import { viewsOf } from "../fixtures/viewsOf.ts";
import { makeViewsProcessor } from "../../src/ViewsProcessor.ts";
import type { ViewProjector } from "../../src/ViewProjector.ts";
import { viewSubscriptionOf } from "../../src/ViewSubscription.ts";

const VIEW = "late-view";
const Happened = defineEvent("LateHappened", { schema: Schema.Struct({ n: Schema.Number }), tags: () => ({}) });

let db: TestDb;
before(async () => { db = await startTestDb({ postgresArgs: LATE_POSTGRES_ARGS }); }, { timeout: 120_000 });
after(async () => { await db.stop(); });

const connection = (at: ConnInfo) => ({ host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) });

const setup = async (name: string, maxErrors: number, limits: Partial<typeof LATE_POOL> = LATE_POOL) => {
  const connInfo = await copyDatabase(db.connInfo, name);
  const direct = runWith(() => Layer.provideMerge(EventStoreLive, PgClient.layer(connection(connInfo))));
  // how long the statement that is made slow runs, in seconds
  let slowS = 0;
  let given = 0;
  await direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`CREATE TABLE late_view (id bigint GENERATED ALWAYS AS IDENTITY, n int NOT NULL)`));
  const effects = () =>
    direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ n: number }>`SELECT n FROM late_view ORDER BY id`)).then((rows) => rows.map((row) => row.n));
  const expected = () => Array.from({ length: given }, (_, i) => i + 1);
  const allHandled = async () => (await effects()).length >= given;
  const give = async () => { await direct.run(Effect.flatMap(EventStore, (store) => store.append([Happened({ n: ++given })]))); };

  const start = async () => {
    const runtime = ManagedRuntime.make(
      Layer.provideMerge(Layer.merge(EventStoreLive, ProcessConnectionsLive), PgClient.layer({ ...connection(connInfo), ...limits }))
    );
    const handle = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projector: ViewProjector = {
          viewName: VIEW,
          handle: (events) =>
            Effect.gen(function* () {
              yield* sql`SELECT pg_sleep(${slowS})`;
              for (const event of events) yield* sql`INSERT INTO late_view (n) VALUES (${(yield* Happened.decodeStored(event)).n})`;
              return events.length;
            })
        };
        return yield* makeViewsProcessor({
          config: { pollingIntervalMs: 100, backoffEnabled: false, leaderElectionRetryIntervalMs: 200, maxErrors },
          views: viewsOf([projector], [viewSubscriptionOf(VIEW, { eventTypes: new Set([Happened.type]) })]),
          instanceId: name
        });
      })
    );
    await runtime.runPromise(handle.service.start);
    return {
      run: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => runtime.runPromise(effect),
      resume: () => runtime.runPromise(handle.service.resume(VIEW)),
      stop: () => runtime.runPromise(handle.service.stop),
      dispose: () => runtime.dispose()
    };
  };
  const progress = async () => {
    const [row] = await direct.run(
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ errors: number; status: string }>`SELECT error_count AS errors, status FROM crablet_view_progress`)
    );
    return { errors: row?.errors ?? 0, gaveUp: row?.status === "FAILED" };
  };
  const slow = (seconds: number) => { slowS = seconds; };
  return { connInfo, start, give, allHandled, effects, expected, progress, slow };
};

const faults: ReadonlyArray<{ readonly id: string; readonly fault: Fault; readonly what: string; readonly counts: boolean }> = [
  { id: "L04", fault: "lock", what: "another session holds a lock on the view's table", counts: true },
  { id: "L05", fault: "slow", what: "a slow statement", counts: true },
  // the engine's own reads find no connection either, before the handler: nothing is counted
  { id: "L06", fault: "pool", what: "a full pool", counts: false }
];

describe("the database answers late while a view works (L04 to L06)", { concurrency: true }, () => {
  for (const { counts, fault, id, what } of faults) {
    for (const length of ["short", "long"] as const) {
      it(`${id}: ${what}, ${length === "short" ? "for a while" : "for as long as it takes to give up"}`, { timeout: 90_000 }, async () => {
        const t = await setup(`late_${fault}_${length}`, maxErrorsFor(length));
        let resume = async () => {};
        const outcome = await runLateDatabase({
          ...t,
          length,
          resume: () => resume(),
          begin: async (processor: Awaited<ReturnType<typeof t.start>>) => {
            resume = processor.resume;
            if (fault === "pool") return fillPool(processor.run);
            if (fault === "lock") return holdLock(t.connInfo, "LOCK TABLE late_view IN SHARE MODE");
            t.slow(TOO_SLOW_S);
            return async () => { t.slow(0); };
          }
        });
        console.log(`DIAG ${id} view, ${what}, ${length}: counted ${outcome.counted}, gave up ${outcome.gaveUp}, recovered ${outcome.recoveredMs ?? "no"}`);
        assert.deepEqual(await t.effects(), t.expected());
        assertLate(outcome, length, counts);
      });
    }
  }

  it("control: the same long lock with no limit on the wait: the view waits, counts nothing, and goes on by itself", { timeout: 60_000 }, async () => {
    const t = await setup("late_unlimited", maxErrorsFor("long"), {});
    const outcome = await runLateDatabase({ ...t, length: "long", resume: async () => {}, begin: () => holdLock(t.connInfo, "LOCK TABLE late_view IN SHARE MODE") });
    assert.deepEqual(await t.effects(), t.expected());
    assertLate(outcome, "long", false);
  });

  it("control: late and within the limits, it works and nothing is counted as a failure", { timeout: 60_000 }, async () => {
    const t = await setup("late_within", maxErrorsFor("long"));
    await runWithinLimits({ ...t, slow: () => t.slow(SLOW_ENOUGH_S) });
    assert.deepEqual(await t.effects(), t.expected());
  });
});
