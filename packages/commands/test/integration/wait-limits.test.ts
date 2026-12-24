// Runs under Node (Testcontainers). Scenarios L01 to L03 of docs/history/plans/resilience-tests.md: what a command can wait for, with a limit on each: another
// writer's lock (`lock_timeout`), a statement that runs too long (`statement_timeout`), a free connection (the pool's `acquireTimeout`). Each one fails the
// command in time, with an error that says which it was, leaves no event, and leaves the client usable.
// The server's two are set on the role, as an operator would, so the clients are given nothing: they only connect after it.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Deferred, Effect, Fiber, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import * as Schema from "effect/Schema";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { EventStore } from "@crablet/eventstore";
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
const touch = defineCommand({ name: "wl_touch", input: Schema.Struct({ id: Schema.String }), decide: (_, c) => emit(Touched({ id: c.id })) });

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
  it("L01: another writer's lock: LockTimeoutError, no event, and the command works once the lock is free", { timeout: 30_000 }, async () => {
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
        const failure = yield* failureOf(executor.run(touch, { id }));
        yield* Deferred.succeed(letGo, undefined);
        yield* Fiber.join(holder);
        const afterFailure = yield* touchedCount(id);
        yield* executor.run(touch, { id });
        return { failure, afterFailure, afterRepeat: yield* touchedCount(id) };
      })
    );
    assert.equal(r.failure.kind, "LockTimeoutError");
    assert.ok(r.failure.ms >= LOCK_TIMEOUT_MS - 50, `it waited for the lock: ${r.failure.ms} ms`);
    assert.equal(r.afterFailure, 1, "only the holder's event: the command that timed out left none");
    assert.equal(r.afterRepeat, 2, "the repeat appended once");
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
