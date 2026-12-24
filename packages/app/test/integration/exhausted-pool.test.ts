// Runs under Node (Testcontainers). Scenarios C02 to C04 of docs/history/plans/resilience-tests.md: what a connection that was left behind costs. On the server, a
// transaction that stays open when `idle_in_transaction_session_timeout` is off (C02); in the process, a place in the pool, until there is none (C03, C04), unless
// the connection ends itself (`answerTimeoutMs`).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Exit, Layer, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import * as Schema from "effect/Schema";
import { PgClient } from "@effect/sql-pg";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import { startFaultProxy, type SilenceRule } from "@crablet/test-support/FaultProxy";
import { runWith } from "@crablet/test-support/RunWith";
import { copyDatabase, endedWithin } from "@crablet/test-support/SilentConnection";
import { CommandExecutor, CommandExecutorLive } from "@crablet/commands";
import { defineCommand, emit } from "@crablet/commands/Command";
import { CommandAuditStoreLive } from "@crablet/commands/CommandAuditStore";
import { EventStoreLive } from "@crablet/eventstore";
import { defineEvent } from "@crablet/eventstore/Event";
import { Processors } from "@crablet/modules/Processors";
import * as Views from "@crablet/views";
import { viewSubscriptionOf } from "@crablet/views/ViewSubscription";
import * as Crablet from "../../src/index.ts";

const VIEW = "payments";
// One connection holds the module's lock for good; the others are for the work.
const POOL = 4;
const WORKING = POOL - 1;
const CALLER_MS = 1_000;
// The first command of a process that has just started, before any fault, on a machine that may be busy.
const FIRST_MS = 10_000;
// Longer than any statement here, and short for the tests' sake.
const ANSWER_MS = 2_000;
// Longer than every limit in the way: the batch's and its transaction's, the time to leave them, and the engine's own statements'.
const STALL_MS = 8_000;

const Paid = defineEvent("ExhaustedPaid", { schema: Schema.Struct({ paymentId: Schema.String }), tags: (d) => ({ payment_id: d.paymentId }) });
const Pay = defineCommand({
  name: "exhausted_pay",
  input: Schema.Struct({ paymentId: Schema.String }),
  idempotentBy: (c) => Paid.where({ payment_id: c.paymentId }),
  decide: (_, c) => emit(Paid(c))
});
const pay = (paymentId: string) => Effect.flatMap(CommandExecutor, (executor) => executor.run(Pay, { paymentId }));

const view: Views.RunnableView = {
  name: VIEW,
  projector: Effect.map(SqlClient.SqlClient, (sql) => ({
    viewName: VIEW,
    handle: (events) =>
      Effect.as(
        Effect.forEach(events, (event) => Effect.flatMap(Paid.decodeStored(event), ({ paymentId }) => sql`INSERT INTO payments_view (id) VALUES (${paymentId})`), { discard: true }),
        events.length
      )
  })),
  subscription: () => viewSubscriptionOf(VIEW, { eventTypes: new Set([Paid.type]) })
};
const modules = Crablet.modules(
  Views.module({ views: [view], config: { batchTimeoutMs: 500, databaseTimeoutMs: 500, pollingIntervalMs: 100, backoffEnabled: false, leaderElectionRetryIntervalMs: 200 } })
);

let db: TestDb;
before(async () => {
  db = await startTestDb({ postgresArgs: ["-c", "idle_in_transaction_session_timeout=1000", "-c", "max_connections=300"] });
}, { timeout: 120_000 });
after(async () => { await db.stop(); });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const connection = (at: ConnInfo): Crablet.PgConfig => ({ host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) });

const setup = async (name: string) => {
  const connInfo = await copyDatabase(db.connInfo, name);
  const direct = runWith(() => Crablet.layer(connection(connInfo)));
  const sql = <A extends object>(text: string) => direct.run(Effect.flatMap(SqlClient.SqlClient, (client) => client.unsafe<A>(text)));
  await sql("CREATE TABLE payments_view (n bigint GENERATED ALWAYS AS IDENTITY, id text NOT NULL)");

  const viewed = () => sql<{ id: string }>("SELECT id FROM payments_view ORDER BY n").then((rows) => rows.map((row) => row.id));
  const log = () => sql<{ id: string }>(`SELECT data->>'paymentId' AS id FROM crablet_events WHERE type = '${Paid.type}' ORDER BY transaction_id, position`).then((rows) => rows.map((row) => row.id));
  const caughtUpWithin = async (ms: number): Promise<number | null> => {
    const from = Date.now();
    while (Date.now() - from < ms) {
      if ((await viewed()).length >= (await log()).length) return Date.now() - from;
      await sleep(50);
    }
    return null;
  };
  // Whatever happened: the view is the log, each event once and in order, and nothing was held against it.
  const assertConsistent = async () => {
    assert.deepEqual(await viewed(), await log());
    assert.deepEqual(await sql("SELECT status, error_count FROM crablet_view_progress"), [{ status: "ACTIVE", error_count: 0 }]);
  };

  // A process of the application: commands and the view on one pool.
  const startApp = async (at: ConnInfo, answerTimeoutMs: number | "off" = "off") => {
    const runtime = ManagedRuntime.make(Layer.provideMerge(Crablet.processors(modules), Crablet.layer({ ...connection(at), maxConnections: POOL }, { answerTimeoutMs })));
    const processors = await runtime.runPromise(Processors);
    return {
      call: (paymentId: string, withinMs = CALLER_MS) => runtime.runPromiseExit(Effect.timeout(pay(paymentId), withinMs)),
      leads: async () => (await runtime.runPromise(processors.status)).every((module) => module.leads),
      stop: () => runtime.dispose()
    };
  };
  return { connInfo, direct, viewed, log, caughtUpWithin, assertConsistent, startApp };
};

const COMMIT_OF_A_BATCH: SilenceRule = { statement: /^COMMIT/, after: /INSERT INTO payments_view/, side: "request" };
const COMMIT_OF_A_COMMAND: SilenceRule = { statement: /^COMMIT/, after: /append_events/, side: "request" };

// One after the other: an open transaction holds back delivery on the whole server, the other test's database included.
describe("a transaction left open on the server (C02)", () => {
  // `Crablet.layer` refuses to start with the setting off, so the process that leaves the transaction is built by hand.
  const leaveACommit = async (name: string, setting: string) => {
    const t = await setup(name);
    const healthy = await t.startApp(t.connInfo);
    const proxy = await startFaultProxy(t.connInfo);
    const faulty = ManagedRuntime.make(
      Layer.provideMerge(CommandExecutorLive, Layer.mergeAll(EventStoreLive, CommandAuditStoreLive)).pipe(
        Layer.provideMerge(PgClient.layer({ ...connection({ ...t.connInfo, host: proxy.host, port: proxy.port }), startupParameters: { idle_in_transaction_session_timeout: setting } }))
      )
    );
    try {
      await faulty.runPromise(pay("first"));
      assert.ok((await t.caughtUpWithin(10_000)) !== null, "it does not work even without a fault");
      const lost = proxy.silence(COMMIT_OF_A_COMMAND);
      const call = faulty.runPromiseExit(Effect.timeout(pay("lost"), CALLER_MS));
      await lost.happened;
      await t.direct.run(pay("after"));
      const wentOnMs = await t.caughtUpWithin(STALL_MS);
      assert.ok(Exit.isFailure(await call), "a request whose COMMIT never arrived was answered done");
      proxy.giveUp();
      assert.ok((await t.caughtUpWithin(10_000)) !== null, "the view does not go on after the network gave the connection up");
      assert.deepEqual(await t.log(), ["first", "after"]);
      await t.assertConsistent();
      return wentOnMs;
    } finally {
      proxy.reset();
      await faulty.dispose();
      await proxy.stop();
      await healthy.stop();
    }
  };

  it("with the setting off, a command's transaction stalls another process's view until the network gives the connection up", { timeout: 90_000 }, async () => {
    assert.equal(await leaveACommit("open_off", "0"), null);
  });
  it("with the setting on, the view goes on by itself when the server ends the transaction", { timeout: 90_000 }, async () => {
    const wentOnMs = await leaveACommit("open_on", "1000");
    console.log(`DIAG C02 with the setting at 1 s: the view went on after ${wentOnMs ?? "no"}`);
    assert.ok(wentOnMs !== null);
  });
});

describe("one connection after another goes silent, until the pool has none left (C03, C04)", { concurrency: true }, () => {
  it("C03: at a plain statement the driver takes the connection back, so more of them than the pool holds do not stop the view", { timeout: 120_000 }, async () => {
    const t = await setup("drain_statement");
    const proxy = await startFaultProxy(t.connInfo);
    const app = await t.startApp({ ...t.connInfo, host: proxy.host, port: proxy.port });
    try {
      await t.direct.run(pay("first"));
      assert.ok((await t.caughtUpWithin(10_000)) !== null, "it does not work even without a fault");
      const lost = Array.from({ length: POOL + 1 }, () => proxy.silence({ statement: /INSERT INTO payments_view/, side: "request" }));
      await t.direct.run(pay("second"));
      const wentOnMs = await t.caughtUpWithin(60_000);
      console.log(`DIAG C03 at a statement, ${lost.length} connections: went on after ${wentOnMs ?? "no"}`);
      assert.ok(wentOnMs !== null);
      assert.ok(lost.every((one) => one.silenced() !== null), "not every connection went silent");
      assert.deepEqual(await t.viewed(), await t.log());
    } finally {
      proxy.reset();
      await app.stop();
      await proxy.stop();
    }
  });

  for (const end of ["the network gives them up", "the process is stopped, and another is there"] as const) {
    it(`C03: at COMMIT the pool runs dry and the view stalls, its leader still leading, until ${end}: "off"`, { timeout: 120_000 }, async () => {
      const t = await setup(end.startsWith("the network") ? "drain_commit" : "drain_commit_stop");
      const proxy = await startFaultProxy(t.connInfo);
      const app = await t.startApp({ ...t.connInfo, host: proxy.host, port: proxy.port });
      let stopped = false;
      const other = end.startsWith("the network") ? null : await t.startApp(t.connInfo);
      try {
        await t.direct.run(pay("first"));
        assert.ok((await t.caughtUpWithin(10_000)) !== null, "it does not work even without a fault");
        const lost = Array.from({ length: WORKING }, () => proxy.silence(COMMIT_OF_A_BATCH));
        await t.direct.run(pay("second"));
        await Promise.all(lost.map((one) => one.happened));

        assert.equal(await t.caughtUpWithin(STALL_MS), null, "the fault did not take every connection: the view went on");
        assert.equal(await app.leads(), true, "the leader gave its lock up");

        if (other === null) {
          proxy.giveUp();
        } else {
          const stoppedMs = await endedWithin(app.stop(), 20_000);
          stopped = true;
          console.log(`DIAG C03 at COMMIT: stopped after ${stoppedMs ?? "no"}`);
          assert.ok(stoppedMs !== null, "it does not stop with no connection left");
        }
        const wentOnMs = await t.caughtUpWithin(20_000);
        console.log(`DIAG C03 at COMMIT, ${end}: went on after ${wentOnMs ?? "no"}`);
        assert.ok(wentOnMs !== null);
        await t.assertConsistent();
      } finally {
        proxy.reset();
        if (!stopped) await app.stop();
        await other?.stop();
        await proxy.stop();
      }
    });
  }

  it("C04: the commands use the pool up: every caller is answered in time, the view on the same pool stalls too, and all go on once the network gives them up: \"off\"", { timeout: 120_000 }, async () => {
    const t = await setup("drain_commands");
    const proxy = await startFaultProxy(t.connInfo);
    const app = await t.startApp({ ...t.connInfo, host: proxy.host, port: proxy.port });
    // The caller's own limit, and the 2 s a wait is given before it is left; with some slack.
    const answeredInTime = async (paymentId: string) => {
      const call = app.call(paymentId);
      assert.ok((await endedWithin(call, CALLER_MS + 4_000)) !== null, `the caller of ${paymentId} was not answered`);
      return call;
    };
    try {
      assert.ok(Exit.isSuccess(await app.call("first", FIRST_MS)));
      assert.ok((await t.caughtUpWithin(10_000)) !== null, "it does not work even without a fault");
      const lost = Array.from({ length: WORKING }, () => proxy.silence(COMMIT_OF_A_COMMAND));
      const requests = lost.map((_, i) => `lost-${i + 1}`);
      for (const id of requests) assert.ok(Exit.isFailure(await answeredInTime(id)), "answered done, and its COMMIT never arrived");
      await Promise.all(lost.map((one) => one.happened));

      assert.ok(Exit.isFailure(await answeredInTime("refused")), "a command found a connection: the pool was not used up");
      await t.direct.run(pay("elsewhere"));
      assert.equal(await t.caughtUpWithin(STALL_MS), null, "the fault did not take every connection: the view went on");

      proxy.giveUp();
      const wentOnMs = await t.caughtUpWithin(20_000);
      console.log(`DIAG C04: went on after ${wentOnMs ?? "no"}`);
      assert.ok(wentOnMs !== null);
      // each request, repeated under its key, is done once
      for (const id of [...requests, "refused"]) assert.ok(Exit.isSuccess(await answeredInTime(id)));
      assert.ok((await t.caughtUpWithin(10_000)) !== null);
      assert.deepEqual([...(await t.log())].sort(), ["elsewhere", "first", ...requests, "refused"].sort());
      await t.assertConsistent();
    } finally {
      proxy.reset();
      await app.stop();
      await proxy.stop();
    }
  });

  it("C03 with `answerTimeoutMs`: connections that go silent at COMMIT end themselves, so twice as many as the pool can spare do not stop the view", { timeout: 120_000 }, async () => {
    const t = await setup("answer_batches");
    const proxy = await startFaultProxy(t.connInfo);
    const app = await t.startApp({ ...t.connInfo, host: proxy.host, port: proxy.port }, ANSWER_MS);
    try {
      await t.direct.run(pay("first"));
      assert.ok((await t.caughtUpWithin(10_000)) !== null, "it does not work even without a fault");
      const lost = Array.from({ length: WORKING * 2 }, () => proxy.silence(COMMIT_OF_A_BATCH));
      await t.direct.run(pay("second"));
      await Promise.all(lost.map((one) => one.happened));
      const wentOnMs = await t.caughtUpWithin(STALL_MS);
      console.log(`DIAG C03 with answerTimeoutMs ${ANSWER_MS}, ${lost.length} connections: went on ${wentOnMs ?? "no"} ms after the last`);
      assert.ok(wentOnMs !== null);
      await t.assertConsistent();
    } finally {
      proxy.reset();
      await app.stop();
      await proxy.stop();
    }
  });

  it("C04 with `answerTimeoutMs`: the commands use the pool up, and commands and view go on by themselves", { timeout: 120_000 }, async () => {
    const t = await setup("answer_commands");
    const proxy = await startFaultProxy(t.connInfo);
    const app = await t.startApp({ ...t.connInfo, host: proxy.host, port: proxy.port }, ANSWER_MS);
    try {
      assert.ok(Exit.isSuccess(await app.call("first", FIRST_MS)));
      assert.ok((await t.caughtUpWithin(10_000)) !== null, "it does not work even without a fault");
      const lost = Array.from({ length: WORKING }, () => proxy.silence(COMMIT_OF_A_COMMAND));
      const requests = lost.map((_, i) => `lost-${i + 1}`);
      for (const exit of await Promise.all(requests.map((id) => app.call(id)))) assert.ok(Exit.isFailure(exit), "answered done, and its COMMIT never arrived");
      await Promise.all(lost.map((one) => one.happened));

      const from = Date.now();
      let answered = await app.call("next");
      while (Exit.isFailure(answered) && Date.now() - from < STALL_MS) answered = await app.call("next");
      console.log(`DIAG C04 with answerTimeoutMs ${ANSWER_MS}: a command was done ${Date.now() - from} ms later`);
      assert.ok(Exit.isSuccess(answered), "the commands do not go on");
      for (const id of requests) assert.ok(Exit.isSuccess(await app.call(id)));
      assert.ok((await t.caughtUpWithin(10_000)) !== null, "the view does not go on");
      assert.deepEqual([...(await t.log())].sort(), ["first", "next", ...requests].sort());
      await t.assertConsistent();
    } finally {
      proxy.reset();
      await app.stop();
      await proxy.stop();
    }
  });
});
