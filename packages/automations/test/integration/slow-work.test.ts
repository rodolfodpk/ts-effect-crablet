// Runs under Node (Testcontainers). Scenarios H02 and H03 of docs/history/plans/resilience-tests.md: the database is well and `decide` is what takes long. One that
// never ends must not hold its automation for ever, nor the others; and healthy work that is slower than its limit shows what the limit costs.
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
import { CommandExecutorLive } from "@crablet/commands";
import { defineCommand, emit } from "@crablet/commands/Command";
import { CommandAuditStoreLive } from "@crablet/commands/CommandAuditStore";
import * as AutomationDecision from "../../src/AutomationDecision.ts";
import { makeAutomationsProcessor } from "../../src/AutomationsProcessor.ts";
import { handlerOf } from "../fixtures/handlerOf.ts";

const LIMIT_MS = 1_000;
const MAX_ERRORS = 3;
const input = Schema.Struct({ n: Schema.Number, by: Schema.String });
const Asked = defineEvent("SlowWorkAsked", { schema: Schema.Struct({ n: Schema.Number }), tags: () => ({}) });
const Answered = defineEvent("SlowWorkAnswered", { schema: input, tags: (d) => ({ answer: `${d.by}-${d.n}` }) });
const Answer = defineCommand({
  name: "slow_work_answer",
  input,
  idempotentBy: (c) => Answered.where({ answer: `${c.by}-${c.n}` }),
  decide: (_, c) => emit(Answered(c))
});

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

// Two automations of one module: "slow", whose `decide` does `work` first, and "healthy".
const setup = async (name: string, work: (n: number) => Effect.Effect<void>) => {
  const connInfo = await copyDatabase(db.connInfo, name);
  const direct = runWith(() => Layer.provideMerge(EventStoreLive, pgLayer(connInfo)));
  const sql = <A extends object>(text: string) => direct.run(Effect.flatMap(SqlClient.SqlClient, (client) => client.unsafe<A>(text)));
  const automation = (by: "slow" | "healthy", before: (n: number) => Effect.Effect<void>) =>
    handlerOf(by, Answer, (event) =>
      Effect.gen(function* () {
        const { n } = yield* Effect.orDie(Asked.decodeStored(event)); // the test wrote it
        yield* before(n);
        return [AutomationDecision.executeCommand({ n, by })];
      }), { eventTypes: new Set([Asked.type]) });
  const start = async () => {
    const runtime = ManagedRuntime.make(
      Layer.provideMerge(CommandExecutorLive, Layer.mergeAll(EventStoreLive, CommandAuditStoreLive, ProcessConnectionsLive)).pipe(Layer.provideMerge(pgLayer(connInfo)))
    );
    const handle = await runtime.runPromise(
      makeAutomationsProcessor({
        config: { pollingIntervalMs: 50, backoffEnabled: false, leaderElectionRetryIntervalMs: 200, eventTimeoutMs: LIMIT_MS, maxErrors: MAX_ERRORS, batchSize: 10 },
        automations: [automation("slow", work), automation("healthy", () => Effect.void)],
        instanceId: name
      })
    );
    await runtime.runPromise(handle.service.start);
    return { resume: () => runtime.runPromise(handle.service.resume("slow")), stop: () => runtime.runPromise(handle.service.stop).finally(() => runtime.dispose()) };
  };
  const give = (...ns: ReadonlyArray<number>) => direct.run(Effect.flatMap(EventStore, (store) => store.append(ns.map((n) => Asked({ n })))));
  const answered = (by: "slow" | "healthy") =>
    sql<{ n: number }>(`SELECT (data->>'n')::int AS n FROM crablet_events WHERE type = '${Answered.type}' AND data->>'by' = '${by}' ORDER BY transaction_id, position`).then((rows) => rows.map((row) => row.n));
  const progress = async () =>
    (await sql<{ status: string; errors: number; last: string | null }>("SELECT status, error_count AS errors, last_error AS last FROM crablet_automation_progress WHERE automation_name = 'slow'"))[0];
  const gaveUp = async () => (await progress())?.status === "FAILED";
  const hasAnswered = (by: "slow" | "healthy", count: number) => async () => (await answered(by)).length >= count;
  return { start, give, answered, progress, gaveUp, hasAnswered };
};

describe("an automation whose own work is slow (H02, H03)", { concurrency: true }, () => {
  it("H02: a `decide` that hangs once is cut off, and the event is handled at the next try, each effect once", { timeout: 60_000 }, async () => {
    let hung = 0;
    const t = await setup("decide_once", (n) => Effect.suspend(() => (n === 2 && hung++ === 0 ? Effect.never : Effect.void)));
    const app = await t.start();
    try {
      await t.give(1, 2, 3);
      const tookMs = await becomes(t.hasAnswered("slow", 3), 10_000);
      console.log(`DIAG H02 once: handled after ${tookMs ?? "no"}`);
      assert.ok(tookMs !== null && tookMs >= LIMIT_MS * 0.9);
      assert.deepEqual(await t.answered("slow"), [1, 2, 3]);
      assert.ok((await becomes(async () => (await t.progress())?.errors === 0, 5_000)) !== null, "the count is not reset by the success");
    } finally { await app.stop(); }
  });

  it("H02: a `decide` that always hangs gives up after `maxErrors`, saying why; the other goes on, `stop` ends, and it works once mended and resumed", { timeout: 60_000 }, async () => {
    let broken = true;
    const t = await setup("decide_always", () => Effect.suspend(() => (broken ? Effect.promise(() => new Promise<void>(() => {})) : Effect.void)));
    const app = await t.start();
    let stopped = false;
    try {
      await t.give(1, 2);
      assert.ok((await becomes(t.hasAnswered("healthy", 2), LIMIT_MS)) !== null, "the healthy automation waits for the one that hangs");
      const gaveUpMs = await becomes(t.gaveUp, 15_000);
      console.log(`DIAG H02 always: gave up after ${gaveUpMs ?? "no"}`);
      assert.ok(gaveUpMs !== null);
      const progress = await t.progress();
      assert.equal(progress?.errors, MAX_ERRORS);
      assert.match(progress?.last ?? "", /AutomationEventTimedOut.*took longer than 1000 ms/u);
      assert.deepEqual(await t.answered("slow"), []);

      broken = false;
      await app.resume();
      assert.ok((await becomes(t.hasAnswered("slow", 2), 10_000)) !== null);

      broken = true;
      await t.give(3);
      await sleep(300); // it hangs now
      const stoppedMs = await endedWithin(app.stop(), 10_000);
      stopped = true;
      console.log(`DIAG H02 always: stopped after ${stoppedMs ?? "no"}, while it hung`);
      assert.ok(stoppedMs !== null && stoppedMs < 5_000);
      assert.deepEqual(await t.answered("slow"), [1, 2]);
    } finally { if (!stopped) await app.stop(); }
  });

  it("H03: the limit is for one event: a healthy batch longer than it passes, and nothing is counted", { timeout: 60_000 }, async () => {
    const t = await setup("decide_healthy", () => Effect.sleep(LIMIT_MS * 0.4));
    const app = await t.start();
    try {
      await t.give(1, 2, 3, 4, 5);
      let errors = 0;
      const tookMs = await becomes(async () => { errors = Math.max(errors, (await t.progress())?.errors ?? 0); return t.hasAnswered("slow", 5)(); }, 15_000);
      assert.ok(tookMs !== null && tookMs > LIMIT_MS, `handled after ${tookMs} ms: it was not longer than the limit`);
      assert.deepEqual(await t.answered("slow"), [1, 2, 3, 4, 5]);
      assert.equal(errors, 0);
    } finally { await app.stop(); }
  });

  it("H03: one event that always takes longer than the limit stops the automation, with no effect", { timeout: 60_000 }, async () => {
    const t = await setup("decide_too_slow", () => Effect.sleep(LIMIT_MS * 1.5));
    const app = await t.start();
    try {
      await t.give(1);
      assert.ok((await becomes(t.gaveUp, 15_000)) !== null);
      assert.deepEqual(await t.answered("slow"), []);
      assert.deepEqual(await t.answered("healthy"), [1]);
    } finally { await app.stop(); }
  });
});
