// Runs under Node (Testcontainers). Scenarios L10 to L12 of docs/history/plans/resilience-tests.md: the database answers late while the deadlines processor works, and each
// wait has a limit. When the fault is over, does the work go on by itself? Whatever happens, each effect is there once, in order.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DateTime, Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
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
import { CommandAuditStoreLive } from "@crablet/commands/CommandAuditStore";
import { DeadlineFired } from "@crablet/commands/Deadline";
import { deadline, defineCommand, emit } from "@crablet/commands/Domain";
import { DEADLINES_PROCESSOR_ID } from "../../src/DeadlinesModule.ts";
import { makeDeadlinesProcessor } from "../../src/DeadlinesProcessor.ts";
import { SeatReleased } from "../fixtures/seat-deadlines.ts";

// Gives a seat back, after `first`.
const releaseAfter = (first: Effect.Effect<void, SqlError>) =>
  defineCommand({
    name: "late_release",
    input: Schema.Struct({ seatId: Schema.String }),
    idempotentBy: (c) => SeatReleased.where({ seat_id: c.seatId }),
    resolve: () => first,
    decide: (_, c) => emit(SeatReleased(c))
  });

let db: TestDb;
before(async () => { db = await startTestDb({ postgresArgs: LATE_POSTGRES_ARGS }); }, { timeout: 120_000 });
after(async () => { await db.stop(); });

const connection = (at: ConnInfo) => ({ host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) });

const setup = async (name: string, maxErrors: number, fireTimeoutMs?: number | undefined) => {
  const connInfo = await copyDatabase(db.connInfo, name);
  const direct = runWith(() => Layer.provideMerge(EventStoreLive, PgClient.layer(connection(connInfo))));
  // how long the statement that is made slow runs, in seconds
  let slowS = 0;
  const given: Array<string> = [];
  const effects = () =>
    direct
      .run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ id: string }>`SELECT data->>'seatId' AS id FROM crablet_events WHERE type = ${SeatReleased.type} ORDER BY transaction_id, position`))
      .then((rows) => rows.map((row) => row.id));
  const expected = () => given;
  const fired = () =>
    direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ n: number }>`SELECT count(*)::int AS n FROM crablet_events WHERE type = ${DeadlineFired.type}`)).then((rows) => rows[0]?.n ?? 0);
  const allHandled = async () => (await effects()).length >= given.length && (await fired()) >= given.length;
  const give = async () => {
    const seatId = `seat-${given.length + 1}`;
    given.push(seatId);
    await direct.run(Effect.flatMap(EventStore, (store) => store.append([deadline(releaseAfter(Effect.void), { seatId }, { at: DateTime.nowUnsafe() })])));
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
        return yield* makeDeadlinesProcessor({
          commands: [releaseAfter(Effect.suspend(() => Effect.asVoid(sql`SELECT pg_sleep(${slowS})`)))],
          config: { pollingIntervalMs: 100, leaderElectionRetryIntervalMs: 200, maxErrors, fireTimeoutMs },
          instanceId: name
        });
      })
    );
    await runtime.runPromise(handle.service.start);
    return {
      run: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => runtime.runPromise(effect),
      resume: () => runtime.runPromise(handle.service.resume(DEADLINES_PROCESSOR_ID)),
      stop: () => runtime.runPromise(handle.service.stop),
      dispose: () => runtime.dispose()
    };
  };
  const progress = async () => {
    const [row] = await direct.run(
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ errors: number; status: string }>`SELECT error_count AS errors, status FROM crablet_deadline_progress`)
    );
    return { errors: row?.errors ?? 0, gaveUp: row?.status === "FAILED" };
  };
  const slow = (seconds: number) => { slowS = seconds; };
  return { connInfo, start, give, allHandled, effects, expected, progress, slow };
};

const faults: ReadonlyArray<{ readonly id: string; readonly fault: Fault; readonly what: string }> = [
  { id: "L10", fault: "lock", what: "another writer holds the lock its command's append needs" },
  { id: "L11", fault: "slow", what: "a slow statement" },
  { id: "L12", fault: "pool", what: "a full pool" }
];

describe("the database answers late while a deadline fires (L10 to L12)", { concurrency: true }, () => {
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
            if (fault === "lock") return holdWriterLock(t.connInfo, SeatReleased.type, "seat_id=seat-2");
            t.slow(TOO_SLOW_S);
            return async () => { t.slow(0); };
          }
        });
        console.log(`DIAG ${id} deadline, ${what}, ${length}: counted ${outcome.counted}, gave up ${outcome.gaveUp}, recovered ${outcome.recoveredMs ?? "no"}`);
        assert.deepEqual(await t.effects(), t.expected());
        assertLate(outcome);
      });
    }
  }

  // The command would be tried four times, for 2 s in all (`LOCK_MS` is 0.5 s). The limit ends it before, and that would count toward `maxErrors`.
  it("L10: the same lock for long, with a limit that its retries do not fit in: it stops trying in time, so nothing is counted", { timeout: 90_000 }, async () => {
    const t = await setup("late_lock_short_limit", maxErrorsFor("long"), 1_800);
    const outcome = await runLateDatabase({
      ...t, length: "long", resume: async () => {}, begin: () => holdWriterLock(t.connInfo, SeatReleased.type, "seat_id=seat-2")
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
