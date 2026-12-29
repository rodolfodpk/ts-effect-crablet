// Runs under Node (Testcontainers). Scenarios L01 to L03 of docs/history/plans/resilience-tests.md: what a command can wait for, with a limit on each: another
// writer's lock (`lock_timeout`), a statement that runs too long (`statement_timeout`), a free connection (the pool's `acquireTimeout`). Each one fails the
// command in time, with an error that says which it was, leaves no event, and leaves the client usable.
// The server's two are set on the role, as an operator would, so the clients are given nothing: they only connect after it.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Deferred, Effect, Fiber, Metric, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import * as Schema from "effect/Schema";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { EventStore } from "@crablet/eventstore";
import * as CommandMetrics from "@crablet/metrics-otel/CommandMetrics";
import * as LogPosition from "@crablet/eventstore/LogPosition";
import * as Crablet from "../support/CommandsLayer.ts";
import { runWith } from "@crablet/test-support/RunWith";
import { CommandExecutor } from "../../src/CommandExecutor.ts";
import { defineCommand, emit } from "../../src/Command.ts";
import { defineEvent } from "@crablet/eventstore/Event";

// Short, for the test's sake; the lock's is above `deadlock_timeout` (1 s), so that a deadlock is still reported as one.
const LOCK_TIMEOUT_MS = 1_500;
const STATEMENT_TIMEOUT_MS = 3_000;
const ACQUIRE_TIMEOUT_MS = 500;

let db: TestDb;
const connection = () => ({
  host: db.connInfo.host,
  port: db.connInfo.port,
  database: db.connInfo.database,
  username: db.connInfo.username,
  password: Redacted.make(db.connInfo.password)
});
const { run } = runWith(() => Crablet.layer(connection()));
const { run: runOnePooled } = runWith(() => Crablet.layer({ ...connection(), maxConnections: 1, acquireTimeout: ACQUIRE_TIMEOUT_MS }));

before(async () => {
  db = await startTestDb();
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`ALTER ROLE CURRENT_USER SET lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
      yield* sql.unsafe(`ALTER ROLE CURRENT_USER SET statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);
    })
  );
}, { timeout: 60_000 });
after(async () => {
  await db.stop();
});

const Touched = defineEvent("WL_Touched", { schema: Schema.Struct({ id: Schema.String }), tags: (d) => ({ account_id: d.id }) });
const RETRIES = 1;
const touch = defineCommand({ name: "wl_touch", input: Schema.Struct({ id: Schema.String }), retries: RETRIES, decide: (_, c) => emit(Touched({ id: c.id })) });
const lockRetries = Effect.map(Metric.value(Metric.withAttributes(CommandMetrics.lockTimeoutRetries, { command_type: touch.name })), (m) => m.count);

const touchedCount = (id: string) =>
  Effect.map(
    Effect.flatMap(EventStore, (store) =>
      store.project(Touched.where({ account_id: id }), LogPosition.zero(), [{ eventTypes: [], initialState: 0, transition: (n: number) => n + 1 }])
    ),
    (r) => r.state
  );

// What `effect` failed with (it must fail), and how long that took: the kind of database error, or the tag of any other.
const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const startedAt = Date.now();
    const error: unknown = yield* Effect.flip(effect);
    return { kind: kindOf(error), ms: Date.now() - startedAt };
  });
const kindOf = (error: unknown): string => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return String(error);
  if (error._tag === "SqlError" && "reason" in error) return kindOf(error.reason);
  return String(error._tag);
};

describe("what a command waits for has a limit", () => {
  it("L01: another writer's lock: tried again, then LockTimeoutError, no event, and the command works once the lock is free", { timeout: 30_000 }, async () => {
    const id = crypto.randomUUID();
    const r = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* EventStore;
        const executor = yield* CommandExecutor;
        const held = yield* Deferred.make<void>();
        const letGo = yield* Deferred.make<void>();
        // An application transaction that appended for the same account and stays open: it holds the account's writer lock.
        const holder = yield* Effect.forkChild(
          store.withWakeups(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* store.append([Touched({ id })]);
                yield* Deferred.succeed(held, undefined);
                yield* Deferred.await(letGo);
              })
            )
          )
        );
        yield* Deferred.await(held);
        const before = yield* lockRetries;
        const failure = yield* failureOf(executor.run(touch, { id }));
        const retried = (yield* lockRetries) - before;
        yield* Deferred.succeed(letGo, undefined);
        yield* Fiber.join(holder);
        const afterFailure = yield* touchedCount(id);
        yield* executor.run(touch, { id });
        return { failure, retried, afterFailure, afterRepeat: yield* touchedCount(id) };
      })
    );
    assert.equal(r.failure.kind, "LockTimeoutError", "not a Conflict: nothing was stale");
    assert.equal(r.retried, RETRIES);
    assert.ok(r.failure.ms >= (LOCK_TIMEOUT_MS - 50) * (RETRIES + 1), `it waited for the lock each time: ${r.failure.ms} ms`);
    assert.equal(r.afterFailure, 1, "only the holder's event: the command that timed out left none");
    assert.equal(r.afterRepeat, 2, "the repeat appended once");
  });

  it("a lock that is let go after the first wait ran out: the command is done, once, and its caller sees no error", { timeout: 30_000 }, async () => {
    const id = crypto.randomUUID();
    const r = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* EventStore;
        const executor = yield* CommandExecutor;
        const held = yield* Deferred.make<void>();
        const before = yield* lockRetries;
        // held until the command was tried again, not for a time: a busy machine changes nothing
        const triedAgain = Effect.gen(function* () {
          while ((yield* lockRetries) === before) yield* Effect.sleep("20 millis");
        });
        const holder = yield* Effect.forkChild(
          store.withWakeups(sql.withTransaction(Effect.andThen(store.append([Touched({ id })]), Effect.andThen(Deferred.succeed(held, undefined), triedAgain))))
        );
        yield* Deferred.await(held);
        const result = yield* executor.run(touch, { id });
        yield* Fiber.join(holder);
        return { result, retried: (yield* lockRetries) - before, count: yield* touchedCount(id) };
      })
    );
    assert.equal(r.result.wasIdempotent, false);
    assert.equal(r.retried, 1);
    assert.equal(r.count, 2, "the holder's event and the command's, once each");
  });

  it("L02: a statement that runs too long: StatementTimeoutError, no event, and the client works on", { timeout: 30_000 }, async () => {
    const id = crypto.randomUUID();
    const r = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const executor = yield* CommandExecutor;
        // The slow statement runs in the command's own transaction (`resolve` runs inside it).
        const slow = defineCommand({
          name: "wl_slow",
          input: Schema.Struct({ id: Schema.String }),
          resolve: () => Effect.asVoid(sql`SELECT pg_sleep(20)`),
          decide: (_, c) => emit(Touched({ id: c.id }))
        });
        const failure = yield* failureOf(executor.run(slow, { id }));
        const afterFailure = yield* touchedCount(id);
        yield* executor.run(touch, { id });
        return { failure, afterFailure, afterRepeat: yield* touchedCount(id) };
      })
    );
    assert.equal(r.failure.kind, "StatementTimeoutError");
    assert.ok(r.failure.ms >= STATEMENT_TIMEOUT_MS - 50 && r.failure.ms < 15_000, `ended by the server, not by the statement: ${r.failure.ms} ms`);
    assert.equal(r.afterFailure, 0);
    assert.equal(r.afterRepeat, 1);
  });

  it("L03: a full pool: ConnectionError, no event, and the command works once a connection is free", { timeout: 30_000 }, async () => {
    const id = crypto.randomUUID();
    const r = await runOnePooled(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const executor = yield* CommandExecutor;
        const held = yield* Deferred.make<void>();
        const letGo = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(sql.withTransaction(Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(letGo))));
        yield* Deferred.await(held);
        const failure = yield* failureOf(executor.run(touch, { id }));
        yield* Deferred.succeed(letGo, undefined);
        yield* Fiber.join(holder);
        const afterFailure = yield* touchedCount(id);
        yield* executor.run(touch, { id });
        return { failure, afterFailure, afterRepeat: yield* touchedCount(id) };
      })
    );
    assert.equal(r.failure.kind, "ConnectionError");
    assert.ok(r.failure.ms >= ACQUIRE_TIMEOUT_MS - 50 && r.failure.ms < 5_000, `it waited for a connection: ${r.failure.ms} ms`);
    assert.equal(r.afterFailure, 0);
    assert.equal(r.afterRepeat, 1);
  });
});
