// Runs under Node (Testcontainers). Scenarios P01 to P08 of docs/history/plans/resilience-tests.md: two operating-system processes run the same module against one
// database, under load, and the one that leads gets a signal in the middle of its work. Does the other take over, does the first one exit, and whatever happens,
// is each effect there once and in order?
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import { EventStore, EventStoreLive } from "@crablet/eventstore";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import { startFaultProxy } from "@crablet/test-support/FaultProxy";
import { runWith } from "@crablet/test-support/RunWith";
import { copyDatabase, endedWithin } from "@crablet/test-support/SilentConnection";
import { startTestProcess, type TestProcess } from "@crablet/test-support/TestProcess";
import { Done, Given, type ModuleKind } from "../fixtures/signalled-domain.ts";

const script = fileURLToPath(new URL("../fixtures/signalled-app.ts", import.meta.url));

let db: TestDb;
before(async () => {
  // the server ends a transaction whose client went silent, as an operator is asked to configure it
  db = await startTestDb({ postgresArgs: ["-c", "idle_in_transaction_session_timeout=1000", "-c", "max_connections=300"] });
}, { timeout: 120_000 });
after(async () => { await db.stop(); });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (what: string, check: () => Promise<boolean>, ms = 20_000): Promise<number> => {
  const from = Date.now();
  while (!(await check())) {
    assert.ok(Date.now() - from < ms, `${ms} ms passed, and not yet: ${what}`);
    await sleep(25);
  }
  return Date.now() - from;
};

interface Made {
  readonly n: number;
  readonly by: string;
}

const setup = async (kind: ModuleKind, name: string) => {
  const connInfo = await copyDatabase(db.connInfo, name);
  const direct = runWith(() =>
    Layer.provideMerge(EventStoreLive, PgClient.layer({ host: connInfo.host, port: connInfo.port, database: connInfo.database, username: connInfo.username, password: Redacted.make(connInfo.password) }))
  );
  await direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`CREATE TABLE signals_view (id bigint GENERATED ALWAYS AS IDENTITY, n int NOT NULL, by text NOT NULL)`));

  const effects = () =>
    direct.run(
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        kind === "views"
          ? sql<Made>`SELECT n, by FROM signals_view ORDER BY id`
          : sql<Made>`SELECT (data->>'n')::int AS n, data->>'by' AS by FROM crablet_events WHERE type = ${Done.type} ORDER BY position`
      )
    );
  // The load: one event every 20 ms, until it is told to stop.
  let given = 0;
  let giving = true;
  const load = (async () => {
    while (giving) {
      await direct.run(Effect.flatMap(EventStore, (store) => store.append([Given({ n: ++given })])));
      await sleep(20);
    }
  })();
  const start = (instance: string, at: ConnInfo = connInfo, env: Readonly<Record<string, string>> = {}) =>
    startTestProcess({ script, args: [kind, instance], env: { DB: JSON.stringify(at), ...env }, ready: /^running$/ });
  const endLoad = async () => { giving = false; await load; };
  // Ends the load, waits for all of it, and checks each effect is there once, in order.
  const settle = async (): Promise<ReadonlyArray<Made>> => {
    await endLoad();
    await until("everything given is handled", async () => new Set((await effects()).map((e) => e.n)).size === given);
    const all = await effects();
    assert.deepEqual(all.map((e) => e.n), Array.from({ length: given }, (_, i) => i + 1));
    return all;
  };
  const worksFrom = async (instance: string, position: number) => (await effects()).slice(position).some((e) => e.by === instance);
  return { connInfo, effects, endLoad, settle, start, worksFrom };
};

// The process is in the middle of a batch: it says so for an event it had not handled yet.
const inABatch = async (process: TestProcess) => {
  const seen = process.lines.filter((line) => line.startsWith("handling")).length;
  await until("the leader is in the middle of a batch", async () => process.lines.filter((line) => line.startsWith("handling")).length > seen + 5);
};

type Scenario = (t: Awaited<ReturnType<typeof setup>>, a: TestProcess, b: TestProcess, report: (text: string) => void) => Promise<void>;

const pair = async (kind: ModuleKind, id: string, at: (connInfo: ConnInfo) => ConnInfo, scenario: Scenario, env: Readonly<Record<string, string>> = {}) => {
  const t = await setup(kind, `signals_${id.toLowerCase().replaceAll(" ", "_")}`);
  const running: Array<TestProcess> = [];
  try {
    const a = await t.start("a", at(t.connInfo), env);
    running.push(a);
    await until("a works", () => t.worksFrom("a", 0));
    const b = await t.start("b");
    running.push(b);
    await scenario(t, a, b, (text) => console.log(`DIAG ${id} ${kind}: ${text}`));
  } finally {
    await t.endLoad();
    for (const process of running) await process.stop();
  }
};
const same = (connInfo: ConnInfo) => connInfo;

// How long after `from` the other process had made an effect.
const takeover = async (t: Awaited<ReturnType<typeof setup>>, from: number) => {
  await until("the other process works", () => t.worksFrom("b", 0));
  return Date.now() - from;
};

// It was asked to stop at `from`, with connections that do not answer: the other takes over, and it exits by itself, well before an orchestrator would kill it
// (30 s by default in Kubernetes): 2 s for what is under way, 5 s for the pool, and what the lock's and the LISTEN's connections take.
const leavesAndHandsOver = async (t: Awaited<ReturnType<typeof setup>>, a: TestProcess, from: number, report: (text: string) => void) => {
  const [ms, exitedMs] = await Promise.all([takeover(t, from), endedWithin(a.exited, 15_000)]);
  report(`exited after ${exitedMs ?? "no"} ms; the other worked after ${ms} ms`);
  assert.ok(ms < 10_000);
  assert.ok(exitedMs !== null, "it does not exit by itself in 15 s");
  assert.equal((await a.exited).signal, null);
};

const kinds: ReadonlyArray<{ readonly kind: ModuleKind; readonly kill: string; readonly term: string; readonly silent: string; readonly freeze: string; readonly commit: RegExp }> = [
  { kind: "views", kill: "P01", term: "P03", silent: "P05", freeze: "P07", commit: /INSERT INTO signals_view/ },
  { kind: "automations", kill: "P02", term: "P04", silent: "P06", freeze: "P08", commit: /append_events/ }
];

describe("the process that leads gets a signal (P01 to P08)", { concurrency: 4 }, () => {
  for (const { commit, freeze, kill, kind, silent, term } of kinds) {
    it(`${kill}: ${kind}, SIGKILL in the middle of a batch: the other leads`, { timeout: 120_000 }, () =>
      pair(kind, kill, same, async (t, a, _b, report) => {
        await inABatch(a);
        const from = Date.now();
        a.signal("SIGKILL");
        const ms = await takeover(t, from);
        report(`the other worked after ${ms} ms`);
        assert.ok(ms < 5_000);
        await t.settle();
      }));

    it(`${term}: ${kind}, SIGTERM in the middle of a batch: it exits by itself, and the other leads`, { timeout: 120_000 }, () =>
      pair(kind, term, same, async (t, a, _b, report) => {
        await inABatch(a);
        const from = Date.now();
        a.signal("SIGTERM");
        const exited = await a.exited;
        const ms = await takeover(t, from);
        report(`exited after ${exited.at - from} ms (code ${exited.code}, signal ${exited.signal}); the other worked after ${ms} ms`);
        assert.equal(exited.signal, null);
        assert.ok(exited.at - from < 5_000 && ms < 5_000);
        await t.settle();
      }));

    it(`${silent}: ${kind}, SIGTERM while a COMMIT is on a silent connection: the other leads, and it exits by itself`, { timeout: 120_000 }, async () => {
      const proxy = await startFaultProxy(db.connInfo);
      try {
        await pair(kind, silent, (connInfo) => ({ ...connInfo, host: proxy.host, port: proxy.port }), async (t, a, _b, report) => {
          const lost = proxy.silence({ statement: /^COMMIT/, after: commit, side: "request" });
          await lost.happened;
          const from = Date.now();
          a.signal("SIGTERM");
          await leavesAndHandsOver(t, a, from, report);
          assert.ok(a.lines.some((line) => line.includes("the connection pool did not close in 5s")), "it says why it was late");
          await t.settle();
        });
      } finally { await proxy.stop(); }
    });

    it(`${freeze}: ${kind}, SIGSTOP for longer than the lease, then SIGCONT: the other leads, and the old one changes nothing`, { timeout: 120_000 }, () =>
      pair(kind, freeze, same, async (t, a, b, report) => {
        await inABatch(a);
        const from = Date.now();
        a.signal("SIGSTOP");
        const ms = await takeover(t, from);
        await sleep(1_000);
        a.signal("SIGCONT");
        await sleep(3_000); // whatever it had in hand, it does now
        const all = await t.effects();
        const first = all.findIndex((e) => e.by === "b");
        assert.deepEqual(all.slice(first).filter((e) => e.by === "a"), [], "the old leader changed something after the other had taken over");
        // and it is a follower that works: with the other gone, it leads again
        const again = Date.now();
        b.signal("SIGKILL");
        await until("the first process works again", () => t.worksFrom("a", first));
        report(`the other worked after ${ms} ms; back as a follower, it led again after ${Date.now() - again} ms`);
        await t.settle();
      }));
  }

  // Not one connection but all of them, the lock's and the LISTEN's too: each of the process's own connections must be left, not only the pool's.
  for (const { env, name, where } of [
    { name: "cut", where: "one pool", env: {} },
    { name: "cut session", where: "a pool of its own for the lock and LISTEN", env: { SESSION: "own" } }
  ]) {
    it(`P05, ${name}: the whole network of a views' process with ${where} goes silent, then SIGTERM: the other leads, and it exits by itself`, { timeout: 120_000 }, async () => {
      const proxy = await startFaultProxy(db.connInfo);
      try {
        await pair("views", `P05 ${name}`, (connInfo) => ({ ...connInfo, host: proxy.host, port: proxy.port }), async (t, a, _b, report) => {
          await inABatch(a);
          proxy.cut();
          const from = Date.now();
          a.signal("SIGTERM");
          await leavesAndHandsOver(t, a, from, report);
          await t.settle();
        }, env);
      } finally { await proxy.stop(); }
    });
  }
});
