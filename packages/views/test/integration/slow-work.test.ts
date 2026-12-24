// Runs under Node (Testcontainers). Scenarios H01 and H03 of docs/history/plans/resilience-tests.md: the database is well and the projector's own work is what
// takes long. One that never ends must not hold its view for ever, nor the other views; and healthy work that is slower than its limit shows what the limit costs.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import * as Schema from "effect/Schema";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import { runWith } from "@crablet/test-support/RunWith";
import { copyDatabase, endedWithin } from "@crablet/test-support/SilentConnection";
import { EventStore, EventStoreLive } from "@crablet/eventstore";
import { defineEvent } from "@crablet/eventstore/Event";
import { ProcessConnectionsLive } from "@crablet/eventstore/ProcessConnections";
import { viewsOf } from "../fixtures/viewsOf.ts";
import { makeViewsProcessor } from "../../src/ViewsProcessor.ts";
import type { ViewProjector } from "../../src/ViewProjector.ts";
import { viewSubscriptionOf } from "../../src/ViewSubscription.ts";

const LIMIT_MS = 1_000;
const MAX_ERRORS = 3;
const Happened = defineEvent("SlowWorkHappened", { schema: Schema.Struct({ n: Schema.Number }), tags: () => ({}) });

let db: TestDb;
before(async () => { db = await startTestDb({ postgresArgs: ["-c", "max_connections=300"] }); }, { timeout: 120_000 });
after(async () => { await db.stop(); });

const pgLayer = (at: ConnInfo) => PgClient.layer({ host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const becomes = async (check: () => Promise<boolean>, ms: number): Promise<number | null> => {
  const from = Date.now();
  while (Date.now() - from < ms) {
    if (await check()) return Date.now() - from;
    await sleep(25);
  }
  return null;
};

// Two views of one module: "slow", whose work on each event is `work`, and "healthy".
const setup = async (name: string, work: (n: number) => Effect.Effect<void>) => {
  const connInfo = await copyDatabase(db.connInfo, name);
  const direct = runWith(() => Layer.provideMerge(EventStoreLive, pgLayer(connInfo)));
  const sql = <A extends object>(text: string) => direct.run(Effect.flatMap(SqlClient.SqlClient, (client) => client.unsafe<A>(text)));
  await sql("CREATE TABLE slow_work (id bigint GENERATED ALWAYS AS IDENTITY, view text NOT NULL, n int NOT NULL)");
  const projector = (viewName: string, client: SqlClient.SqlClient, before: (n: number) => Effect.Effect<void>): ViewProjector => ({
    viewName,
    handle: (events) =>
      Effect.as(
        Effect.forEach(events, (event) =>
          Effect.gen(function* () {
            const { n } = yield* Happened.decodeStored(event);
            yield* before(n);
            yield* client`INSERT INTO slow_work (view, n) VALUES (${viewName}, ${n})`;
          }), { discard: true }),
        events.length
      )
  });
  const start = async (batchSize: number) => {
    const runtime = ManagedRuntime.make(Layer.provideMerge(Layer.merge(EventStoreLive, ProcessConnectionsLive), pgLayer(connInfo)));
    const handle = await runtime.runPromise(
      Effect.flatMap(SqlClient.SqlClient, (client) => {
        const projectors = [projector("slow", client, work), projector("healthy", client, () => Effect.void)];
        return makeViewsProcessor({
          config: { pollingIntervalMs: 50, backoffEnabled: false, leaderElectionRetryIntervalMs: 200, batchTimeoutMs: LIMIT_MS, maxErrors: MAX_ERRORS, batchSize },
          views: viewsOf(projectors, projectors.map((p) => viewSubscriptionOf(p.viewName, { eventTypes: new Set([Happened.type]) }))),
          instanceId: `${name}-${batchSize}`
        });
      })
    );
    await runtime.runPromise(handle.service.start);
    return { resume: () => runtime.runPromise(handle.service.resume("slow")), stop: () => runtime.runPromise(handle.service.stop).finally(() => runtime.dispose()) };
  };
  const give = (...ns: ReadonlyArray<number>) => direct.run(Effect.flatMap(EventStore, (store) => store.append(ns.map((n) => Happened({ n })))));
  const applied = (view: "slow" | "healthy") => sql<{ n: number }>(`SELECT n FROM slow_work WHERE view = '${view}' ORDER BY id`).then((rows) => rows.map((row) => row.n));
  const progress = async () => (await sql<{ status: string; errors: number; last: string | null }>("SELECT status, error_count AS errors, last_error AS last FROM crablet_view_progress WHERE view_name = 'slow'"))[0];
  const gaveUp = async () => (await progress())?.status === "FAILED";
  const hasApplied = (view: "slow" | "healthy", count: number) => async () => (await applied(view)).length >= count;
  return { start, give, applied, progress, gaveUp, hasApplied };
};

describe("a projector whose own work is slow (H01, H03)", { concurrency: true }, () => {
  it("H01: one that hangs once is cut off, and its batch is applied at the next try", { timeout: 60_000 }, async () => {
    let hung = 0;
    const t = await setup("slow_once", (n) => Effect.suspend(() => (n === 2 && hung++ === 0 ? Effect.never : Effect.void)));
    const app = await t.start(10);
    try {
      await t.give(1);
      assert.ok((await becomes(t.hasApplied("slow", 1), 10_000)) !== null);
      await t.give(2);
      const tookMs = await becomes(t.hasApplied("slow", 2), 10_000);
      console.log(`DIAG H01 once: applied after ${tookMs ?? "no"}`);
      assert.ok(tookMs !== null && tookMs >= LIMIT_MS * 0.9);
      assert.deepEqual(await t.applied("slow"), [1, 2]);
      assert.ok((await becomes(async () => (await t.progress())?.errors === 0, 5_000)) !== null, "the count is not reset by the success");
    } finally { await app.stop(); }
  });

  it("H01: one that always hangs gives up after `maxErrors`, saying why; the other view goes on, `stop` ends, and it works once it is mended and resumed", { timeout: 60_000 }, async () => {
    let broken = true;
    const t = await setup("slow_always", () => Effect.suspend(() => (broken ? Effect.promise(() => new Promise<void>(() => {})) : Effect.void)));
    const app = await t.start(10);
    let stopped = false;
    try {
      await t.give(1, 2);
      const healthyMs = await becomes(t.hasApplied("healthy", 2), LIMIT_MS);
      assert.ok(healthyMs !== null, "the healthy view waits for the one that hangs");
      const gaveUpMs = await becomes(t.gaveUp, 15_000);
      console.log(`DIAG H01 always: gave up after ${gaveUpMs ?? "no"}`);
      assert.ok(gaveUpMs !== null);
      const progress = await t.progress();
      assert.equal(progress?.errors, MAX_ERRORS);
      assert.match(progress?.last ?? "", /ViewBatchTimedOut.*took longer than 1000 ms/u);
      assert.deepEqual(await t.applied("slow"), []);

      broken = false;
      await app.resume();
      assert.ok((await becomes(t.hasApplied("slow", 2), 10_000)) !== null);
      assert.deepEqual(await t.applied("slow"), [1, 2]);

      broken = true;
      await t.give(3);
      await sleep(300); // it hangs now
      const stoppedMs = await endedWithin(app.stop(), 10_000);
      stopped = true;
      console.log(`DIAG H01 always: stopped after ${stoppedMs ?? "no"}, while it hung`);
      assert.ok(stoppedMs !== null && stoppedMs < 5_000);
    } finally { if (!stopped) await app.stop(); }
  });

  it("H03: healthy batches that take longer than the limit stop the view, with nothing applied; a smaller `batchSize` and a resume mend it", { timeout: 60_000 }, async () => {
    const t = await setup("slow_healthy", () => Effect.sleep(LIMIT_MS * 0.4));
    const five = [1, 2, 3, 4, 5];
    const app = await t.start(10);
    try {
      await t.give(...five);
      assert.ok((await becomes(t.gaveUp, 15_000)) !== null, "a batch that always takes longer than the limit went on");
      assert.deepEqual(await t.applied("slow"), []);
      assert.deepEqual(await t.applied("healthy"), five);
    } finally { await app.stop(); }

    const mended = await t.start(1);
    try {
      await mended.resume();
      assert.ok((await becomes(t.hasApplied("slow", 5), 15_000)) !== null);
      assert.deepEqual(await t.applied("slow"), five);
      assert.equal((await t.progress())?.errors, 0);
    } finally { await mended.stop(); }
  });
});
