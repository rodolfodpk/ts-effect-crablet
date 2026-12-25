// Runs under Node (Testcontainers). Scenarios L07 to L09 of docs/history/plans/resilience-tests.md: the database answers late while an automation works, and each
// wait has a limit. When the fault is over, does the work go on by itself? Whatever happens, each effect is there once, in order.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import * as Schema from "effect/Schema";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import {
  assertLate, fillPool, holdWriterLock, LATE_POOL, LATE_POSTGRES_ARGS, maxErrorsFor, runLateDatabase, runWithinLimits, SLOW_ENOUGH_S, TOO_SLOW_S, type Fault
} from "@crablet/test-support/LateDatabase";
import { runWith } from "@crablet/test-support/RunWith";
import { copyDatabase } from "@crablet/test-support/SilentConnection";
import { EventStore, EventStoreLive } from "@crablet/eventstore";
import { ProcessConnectionsLive } from "@crablet/eventstore/ProcessConnections";
import { CommandExecutorLive } from "@crablet/commands";
import { defineCommand, emit } from "@crablet/commands/Command";
import { CommandAuditStoreLive } from "@crablet/commands/CommandAuditStore";
import { defineAutomation } from "../../src/AutomationHandler.ts";
import { makeAutomationsProcessor } from "../../src/AutomationsProcessor.ts";
import { OrderConfirmed, triggers } from "../fixtures/order-automations.ts";

const AUTOMATION = "late-automation";
const OrderPlaced = triggers["right-key"];

let db: TestDb;
before(async () => { db = await startTestDb({ postgresArgs: LATE_POSTGRES_ARGS }); }, { timeout: 120_000 });
after(async () => { await db.stop(); });

const connection = (at: ConnInfo) => ({ host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) });

const setup = async (name: string, maxErrors: number, eventTimeoutMs?: number | undefined) => {
  const connInfo = await copyDatabase(db.connInfo, name);
  const direct = runWith(() => Layer.provideMerge(EventStoreLive, PgClient.layer(connection(connInfo))));
  // how long the statement that is made slow runs, in seconds
  let slowS = 0;
  const given: Array<string> = [];
  const effects = () =>
    direct
      .run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ id: string }>`SELECT data->>'orderId' AS id FROM crablet_events WHERE type = ${OrderConfirmed.type} ORDER BY transaction_id, position`))
      .then((rows) => rows.map((row) => row.id));
  const expected = () => given;
  const allHandled = async () => (await effects()).length >= given.length;
  const give = async () => {
    const orderId = `order-${given.length + 1}`;
    given.push(orderId);
    await direct.run(Effect.flatMap(EventStore, (store) => store.append([OrderPlaced({ orderId })])));
  };

  const start = async () => {
    const runtime = ManagedRuntime.make(
      Layer.provideMerge(CommandExecutorLive, Layer.mergeAll(EventStoreLive, CommandAuditStoreLive, ProcessConnectionsLive)).pipe(
        Layer.provideMerge(PgClient.layer({ ...connection(connInfo), ...LATE_POOL }))
      )
    );
    const handle = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const Confirm = defineCommand({
          name: "late_confirm",
          input: Schema.Struct({ orderId: Schema.String }),
          idempotentBy: (c) => OrderConfirmed.where({ order_id: c.orderId }),
          resolve: () => Effect.asVoid(sql`SELECT pg_sleep(${slowS})`),
          decide: (_, c) => emit(OrderConfirmed(c))
        });
        return yield* makeAutomationsProcessor({
          config: {
            pollingIntervalMs: 100, batchSize: 10, backoffEnabled: false, backoffThreshold: 3, backoffMultiplier: 2, backoffMaxSeconds: 1, leaderElectionRetryIntervalMs: 200, maxErrors, eventTimeoutMs
          },
          automations: [defineAutomation(AUTOMATION, Confirm).on(OrderPlaced, (d) => ({ orderId: d.orderId }))],
          instanceId: name
        });
      })
    );
    await runtime.runPromise(handle.service.start);
    return {
      run: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => runtime.runPromise(effect),
      resume: () => runtime.runPromise(handle.service.resume(AUTOMATION)),
      stop: () => runtime.runPromise(handle.service.stop),
      dispose: () => runtime.dispose()
    };
  };
  const progress = async () => {
    const [row] = await direct.run(
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ errors: number; status: string }>`SELECT error_count AS errors, status FROM crablet_automation_progress`)
    );
    return { errors: row?.errors ?? 0, gaveUp: row?.status === "FAILED" };
  };
  const slow = (seconds: number) => { slowS = seconds; };
  return { connInfo, start, give, allHandled, effects, expected, progress, slow };
};

const faults: ReadonlyArray<{ readonly id: string; readonly fault: Fault; readonly what: string }> = [
  { id: "L07", fault: "lock", what: "another writer holds the lock its command's append needs" },
  { id: "L08", fault: "slow", what: "a slow statement" },
  { id: "L09", fault: "pool", what: "a full pool" }
];

describe("the database answers late while an automation works (L07 to L09)", { concurrency: true }, () => {
  for (const { fault, id, what } of faults) {
    for (const length of ["short", "long"] as const) {
      it(`${id}: ${what}, ${length === "short" ? "for a while" : "for long"}`, { timeout: 90_000 }, async () => {
        const t = await setup(`late_${fault}_${length}`, maxErrorsFor(length));
        let resume = async () => {};
        const outcome = await runLateDatabase({
          ...t,
          length,
          resume: () => resume(),
          begin: async (processor: Awaited<ReturnType<typeof t.start>>) => {
            resume = processor.resume;
            if (fault === "pool") return fillPool(processor.run);
            if (fault === "lock") return holdWriterLock(t.connInfo, OrderConfirmed.type, "order_id=order-2");
            t.slow(TOO_SLOW_S);
            return async () => { t.slow(0); };
          }
        });
        console.log(`DIAG ${id} automation, ${what}, ${length}: counted ${outcome.counted}, gave up ${outcome.gaveUp}, recovered ${outcome.recoveredMs ?? "no"}`);
        assert.deepEqual(await t.effects(), t.expected());
        assertLate(outcome);
      });
    }
  }

  // The command would be tried four times, for 2 s in all (`LOCK_MS` is 0.5 s). The limit ends it before, and that would count toward `maxErrors`.
  it("L07: the same lock for long, with a limit that its retries do not fit in: it stops trying in time, so nothing is counted", { timeout: 90_000 }, async () => {
    const t = await setup("late_lock_short_limit", maxErrorsFor("long"), 1_800);
    const outcome = await runLateDatabase({
      ...t, length: "long", resume: async () => {}, begin: () => holdWriterLock(t.connInfo, OrderConfirmed.type, "order_id=order-2")
    });
    assert.deepEqual(await t.effects(), t.expected());
    assertLate(outcome);
  });

  it("control: late and within the limits, it works and nothing is counted as a failure", { timeout: 60_000 }, async () => {
    const t = await setup("late_within", maxErrorsFor("long"));
    await runWithinLimits({ ...t, slow: () => t.slow(SLOW_ENOUGH_S) });
    assert.deepEqual(await t.effects(), t.expected());
  });
});
