// Runs under Node (Testcontainers). What a client of the command API is told when the database is late (ADR-0060, decision 6): 503 with `Retry-After` for a lock or a
// statement that the server's limits ended, when nothing was applied; the generic 500 for a full pool, which cannot be told from a lost COMMIT; 409 for a stale decision.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Context, Deferred, Effect, Fiber, Layer, Redacted } from "effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { NodeHttpServer } from "@effect/platform-node";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { runWith } from "@crablet/test-support/RunWith";
import { EventStore, EventStoreLive } from "@crablet/eventstore";
import { defineEvent } from "@crablet/eventstore/Event";
import { CommandAuditStoreLive } from "@crablet/commands/CommandAuditStore";
import { CommandExecutorLive } from "@crablet/commands";
import { defineCommand, emit } from "@crablet/commands/Command";
import { defineContract } from "@crablet/commands/Contract";
import { defineModel } from "@crablet/commands/Model";
import { makeCommandApi } from "../../src/CommandApi.ts";
import { makeCommandApiLive } from "../../src/CommandApiLive.ts";

let db: TestDb;
before(async () => { db = await startTestDb(); }, { timeout: 60_000 });
after(async () => { await db.stop(); });

const Noted = defineEvent("DL_Noted", { schema: Schema.Struct({ id: Schema.String, noteId: Schema.String }), tags: (d) => ({ topic_id: d.id, note_id: d.noteId }) });
const Notes = defineModel({ by: "topic_id", initial: () => ({ count: 0 }) }).on(Noted, (s) => ({ count: s.count + 1 }));
const contract = defineContract({ name: "note", input: Schema.Struct({ id: Schema.String, noteId: Schema.String }) });
const contracts = [contract];

// The server's limits come with the connection here, and each command is tried once, so the test takes seconds.
const app = (pool: { readonly maxConnections?: number; readonly acquireTimeout?: number } = {}) =>
  Layer.provideMerge(CommandExecutorLive, Layer.mergeAll(EventStoreLive, CommandAuditStoreLive)).pipe(
    Layer.provideMerge(
      PgClient.layer({
        host: db.connInfo.host, port: db.connInfo.port, database: db.connInfo.database, username: db.connInfo.username, password: Redacted.make(db.connInfo.password),
        startupParameters: { lock_timeout: "300", statement_timeout: "900", deadlock_timeout: "100" },
        ...pool
      })
    )
  );
const { run } = runWith(() => app());
const { run: runOnePooled } = runWith(() => app({ maxConnections: 1, acquireTimeout: 300 }));

// `sleepS`: how long the command's transaction sleeps, in seconds, after its model is chosen and before it is read.
const serving = Effect.fnUntraced(function* (sleepS: number) {
  const sql = yield* SqlClient.SqlClient;
  const note = defineCommand({
    ...contract,
    retries: 0,
    idempotentBy: (c) => Noted.where({ note_id: c.noteId }),
    resolve: () => Effect.asVoid(sql`SELECT pg_sleep(${sleepS})`),
    model: (c) => Notes.of({ id: c.id }),
    decide: (_, c) => emit(Noted(c))
  });
  const context = yield* Layer.build(Layer.provideMerge(HttpRouter.serve(makeCommandApiLive(contracts, { note })), NodeHttpServer.layer(createServer, { port: 0 })));
  const address = Context.get(context, HttpServer.HttpServer).address;
  const baseUrl = `http://localhost:${address._tag === "UnixPathAddress" ? 0 : address.port}`;
  const post = (input: typeof contract.input.Type) =>
    Effect.promise(async () => {
      const response = await fetch(`${baseUrl}/api/commands/note`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
      const body: unknown = await response.json();
      return { status: response.status, retryAfter: response.headers.get("retry-after"), contentType: response.headers.get("content-type"), body };
    });
  return { baseUrl, post };
});

// Runs `inside` while another transaction holds the writer lock of `id`, and then lets it go.
const whileLocked = <A, E, R>(id: string, inside: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* EventStore;
    const held = yield* Deferred.make<void>();
    const letGo = yield* Deferred.make<void>();
    const holder = yield* Effect.forkChild(
      store.withWakeups(
        sql.withTransaction(Effect.andThen(store.append([Noted({ id, noteId: `held-${id}` })]), Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(letGo))))
      )
    );
    yield* Deferred.await(held);
    const result = yield* inside;
    yield* Deferred.succeed(letGo, undefined);
    yield* Fiber.join(holder);
    return result;
  });

const notes = (noteId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => Effect.map(sql<{ n: number }>`SELECT count(*)::int AS n FROM crablet_events WHERE tags @> ARRAY[${`note_id=${noteId}`}]`, (rows) => rows[0]?.n));

const LATE = {
  status: 503, retryAfter: "1", contentType: "application/problem+json",
  body: {
    type: "urn:crablet:problem:command-api:database-late", title: "Service Unavailable", status: 503,
    detail: "The database took too long. The command was not applied: send it again.", retryAfterSeconds: 1
  }
};

describe("the command API while the database is late", () => {
  it("another writer's lock: 503 with Retry-After, nothing applied, and the same request then succeeds; the derived client reads it as its own problem", { timeout: 30_000 }, async () => {
    const [id, noteId] = [crypto.randomUUID(), crypto.randomUUID()];
    const r = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const { baseUrl, post } = yield* serving(0);
          const client = yield* HttpApiClient.make(makeCommandApi("/api/commands", contracts), { baseUrl }).pipe(Effect.provide(FetchHttpClient.layer));
          const [late, typed] = yield* whileLocked(
            id,
            Effect.all([post({ id, noteId }), Effect.flip(client.commands.execute_note({ payload: { id, noteId } }))])
          );
          return { late, typed, applied: yield* notes(noteId), repeated: yield* post({ id, noteId }), then: yield* notes(noteId) };
        })
      )
    );
    assert.deepEqual(r.late, LATE);
    assert.ok("retryAfterSeconds" in r.typed, String(r.typed));
    assert.equal(r.typed.retryAfterSeconds, 1);
    assert.equal(r.applied, 0);
    assert.equal(r.repeated.status, 201);
    assert.equal(r.then, 1);
  });

  it("a statement that runs too long: the same 503", { timeout: 30_000 }, async () => {
    const [id, noteId] = [crypto.randomUUID(), crypto.randomUUID()];
    const r = await run(Effect.scoped(Effect.gen(function* () {
      const { post } = yield* serving(20);
      return { late: yield* post({ id, noteId }), applied: yield* notes(noteId) };
    })));
    assert.deepEqual(r.late, LATE);
    assert.equal(r.applied, 0);
  });

  it("a full pool: the generic 500, with no Retry-After", { timeout: 30_000 }, async () => {
    const r = await runOnePooled(Effect.scoped(Effect.gen(function* () {
      const { post } = yield* serving(0);
      const id = crypto.randomUUID();
      return yield* whileLocked(id, post({ id: `other-${id}`, noteId: crypto.randomUUID() }));
    })));
    assert.equal(r.status, 500);
    assert.equal(r.retryAfter, null);
  });

  it("a decision that went stale is still a 409, with no Retry-After", { timeout: 30_000 }, async () => {
    const id = crypto.randomUUID();
    const answers = await run(Effect.scoped(Effect.gen(function* () {
      const { post } = yield* serving(0.1);
      return yield* Effect.all(Array.from({ length: 4 }, () => post({ id, noteId: crypto.randomUUID() })), { concurrency: "unbounded" });
    })));
    const refused = answers.filter((a) => a.status !== 201);
    assert.ok(refused.length > 0, "no decision went stale");
    for (const answer of refused) {
      assert.equal(answer.status, 409);
      assert.equal(answer.retryAfter, null);
    }
  });
});
