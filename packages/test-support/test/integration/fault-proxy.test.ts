// Runs under Node (Testcontainers). The proxy the resilience tests break the network with, checked against a real Postgres: what it silences, and what it
// leaves alone.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import { startTestDb, type TestDb } from "../../src/index.ts";
import { startFaultProxy, type FaultProxy } from "../../src/FaultProxy.ts";

let db: TestDb;
let direct: Client;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const connect = async (at: { readonly host: string; readonly port: number }): Promise<Client> => {
  const client = new Client({ host: at.host, port: at.port, database: db.connInfo.database, user: db.connInfo.username, password: db.connInfo.password });
  client.on("error", () => {}); // a connection these tests end
  await client.connect();
  return client;
};
// What came of `work` in the time given: "silent" when nothing did.
const outcome = (work: Promise<unknown>, ms = 700): Promise<"done" | "failed" | "silent"> =>
  Promise.race([work.then(() => "done" as const, () => "failed" as const), sleep(ms).then(() => "silent" as const)]);
const withProxy = async (test: (proxy: FaultProxy) => Promise<void>) => {
  const proxy = await startFaultProxy(db.connInfo);
  try { await test(proxy); } finally { await proxy.stop(); }
};
const count = async (id: string) => (await direct.query<{ n: number }>("SELECT count(*)::int AS n FROM proxied WHERE id = $1", [id])).rows[0]?.n;

before(async () => {
  db = await startTestDb();
  direct = await connect(db.connInfo);
  await direct.query("CREATE TABLE proxied (id text)");
}, { timeout: 120_000 });
after(async () => {
  await direct.end();
  await db.stop();
});

describe("startFaultProxy", () => {
  it("with no fault it changes nothing: queries, parameters, a large value, an error, a close", { timeout: 20_000 }, () =>
    withProxy(async (proxy) => {
      const client = await connect(proxy);
      const large = "x".repeat(300_000);
      assert.equal((await client.query<{ v: string }>("SELECT $1::text AS v", [large])).rows[0]?.v, large);
      await assert.rejects(client.query("SELECT 1/0"), /division by zero/);
      assert.equal(await outcome(client.end()), "done");
    }));

  // On Linux a proxy without `noDelay` took 46 ms for each. The median, so that a busy machine's slow moments do not count.
  it("with no fault it takes no time worth mentioning, statement after statement", { timeout: 20_000 }, () =>
    withProxy(async (proxy) => {
      const client = await connect(proxy);
      const took: Array<number> = [];
      for (let i = 0; i < 41; i++) {
        const from = performance.now();
        await client.query("SELECT $1::int AS n", [i]);
        took.push(performance.now() - from);
      }
      await client.end();
      const median = took.sort((a, b) => a - b)[20];
      assert.ok(median !== undefined && median < 20, `${median} ms a statement`);
    }));

  it("the COMMIT that never arrives: one connection is silent, nothing is committed, and the others work", { timeout: 20_000 }, () =>
    withProxy(async (proxy) => {
      const lost = proxy.silence({ statement: /^COMMIT/, after: /INSERT INTO proxied/, side: "request" });
      const [victim, other] = [await connect(proxy), await connect(proxy)];
      await other.query("BEGIN");
      await other.query("COMMIT"); // a COMMIT of a connection that did not insert
      assert.equal(lost.silenced(), null);

      await victim.query("BEGIN");
      await victim.query("INSERT INTO proxied VALUES ($1)", ["request"]);
      assert.equal(await outcome(victim.query("COMMIT")), "silent");
      assert.equal((await lost.happened).statement, "COMMIT");
      assert.equal(await count("request"), 0, "the server never got it");

      assert.equal(await outcome(other.query("INSERT INTO proxied VALUES ('another')")), "done", "only one connection is silent");
      await other.end();
    }));

  it("the answer to the COMMIT is lost: the client hears nothing, and the server has committed", { timeout: 20_000 }, () =>
    withProxy(async (proxy) => {
      const lost = proxy.silence({ statement: /^COMMIT/, side: "answer" });
      const victim = await connect(proxy);
      await victim.query("BEGIN");
      await victim.query("INSERT INTO proxied VALUES ($1)", ["answer"]);
      assert.equal(await outcome(victim.query("COMMIT")), "silent");
      await lost.happened;
      assert.equal(await count("answer"), 1);
    }));

  it("a statement with parameters, and a prepared one run again: both sides are recognised", { timeout: 20_000 }, () =>
    withProxy(async (proxy) => {
      const insert = (id: string) => ({ name: "insert-proxied", text: "INSERT INTO proxied VALUES ($1)", values: [id] });
      const first = await connect(proxy);
      await first.query(insert("warm")); // prepared here: from now on its text is not sent
      const request = proxy.silence({ statement: /^INSERT INTO proxied/, side: "request" });
      assert.equal(await outcome(first.query(insert("prepared-request"))), "silent");
      await request.happened;
      assert.equal(await count("prepared-request"), 0);

      const second = await connect(proxy);
      const answer = proxy.silence({ statement: /^INSERT INTO proxied/, side: "answer" });
      assert.equal(await outcome(second.query("INSERT INTO proxied VALUES ($1)", ["parameters-answer"])), "silent");
      await answer.happened;
      assert.equal(await count("parameters-answer"), 1, "the server ran it");
    }));

  it("each call silences one more connection", { timeout: 20_000 }, () =>
    withProxy(async (proxy) => {
      const faults = [1, 2].map(() => proxy.silence({ statement: /^SELECT 'x'/, side: "request" }));
      const clients = await Promise.all([1, 2, 3].map(() => connect(proxy)));
      const outcomes = await Promise.all(clients.map((c) => outcome(c.query("SELECT 'x'"))));
      assert.deepEqual([...outcomes].sort(), ["done", "silent", "silent"]);
      await Promise.all(faults.map((f) => f.happened));
    }));

  it("a silent client that closes does not tell the server: its session stays", { timeout: 20_000 }, () =>
    withProxy(async (proxy) => {
      const victim = await connect(proxy);
      const pid = (await victim.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
      const lost = proxy.silence({ statement: /^SELECT 'gone'/, side: "request" });
      void outcome(victim.query("SELECT 'gone'"));
      await lost.happened;
      void victim.end();
      await sleep(300);
      const sessions = await direct.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid]);
      assert.equal(sessions.rowCount, 1);
    }));

  it("giveUp ends the silent connection, on both sides, and leaves the others", { timeout: 20_000 }, () =>
    withProxy(async (proxy) => {
      const [victim, other] = [await connect(proxy), await connect(proxy)];
      const pid = (await victim.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
      const lost = proxy.silence({ statement: /^SELECT 'given up'/, side: "request" });
      const waiting = victim.query("SELECT 'given up'");
      waiting.catch(() => {});
      await lost.happened;
      proxy.giveUp();
      assert.equal(await outcome(waiting), "failed", "the client is told");
      await sleep(300);
      assert.equal((await direct.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rowCount, 0, "the server's session has ended");
      assert.equal(await outcome(other.query("SELECT 1")), "done");
      await other.end();
    }));

  it("cut silences every connection and the new ones; reset ends them and lets new ones through", { timeout: 20_000 }, () =>
    withProxy(async (proxy) => {
      const old = await connect(proxy);
      proxy.cut();
      const waiting = old.query("SELECT 1");
      waiting.catch(() => {});
      assert.equal(await outcome(waiting), "silent");
      assert.equal(await outcome(connect(proxy)), "silent");
      proxy.reset();
      assert.equal(await outcome(waiting), "failed", "the old connection is told at last");
      const fresh = await connect(proxy);
      assert.equal(await outcome(fresh.query("SELECT 1")), "done");
      await fresh.end();
    }));

  it("a pattern with the g flag is refused: it would match every other time", () =>
    withProxy(async (proxy) => {
      assert.throws(() => proxy.silence({ statement: /COMMIT/g, side: "request" }), /g flag/);
    }));
});
