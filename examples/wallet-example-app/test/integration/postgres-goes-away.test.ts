// Runs under Node (Testcontainers, the docker CLI, and the image edoburu/pgbouncer). Scenarios D01 to D06 of docs/history/plans/resilience-tests.md: the whole
// wallet runs under load, as two processes with every role, and Postgres is restarted, crashes, or is away for a minute. The processes reach it directly, or through
// PgBouncer with the leader locks and LISTEN on a direct connection. Nobody touches the processes: they must work again by themselves, and at the end every
// request is there once, what was confirmed is still there, and what is built from the log agrees with it.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import type { ConnInfo } from "@crablet/test-support";
import { startDurableTestDb, type DurableTestDb } from "@crablet/test-support/DurableTestDb";
import { copyDatabase } from "@crablet/test-support/SilentConnection";
import { AUTOMATIONS_LOCK_KEY } from "@crablet/automations";
import { OUTBOX_LOCK_KEY } from "@crablet/outbox";
import { VIEWS_LOCK_KEY } from "@crablet/views";
import { dataChecks } from "../../../../tools/chaos-ui/server/checks.ts";
import { applyAppMigrations } from "../support/applyAppMigrations.ts";
import { assertRun } from "../support/consistency/assertRun.ts";
import type { Answer, Request, ViewSample } from "../support/consistency/History.ts";
import { makeRecorder, readLog, sampleBalances } from "../support/consistency/recordRun.ts";
import { startPgBouncer, type PgBouncer, type PgBouncerOptions } from "../support/startPgBouncer.ts";
import { startWalletProcess, type WalletProcess } from "../support/startWalletProcess.ts";

const ROLES = "api,views,automations,outbox";
const CLIENTS = 8;
// A client gives up on an answer after this long, and asks again.
const PATIENCE_MS = 10_000;
// How long the processes are given to work again. PgBouncer takes 15 s of it by default (`server_login_retry`).
const RECOVERY_MS = 30_000;
const LOCK_KEYS = [OUTBOX_LOCK_KEY, VIEWS_LOCK_KEY, AUTOMATIONS_LOCK_KEY].map(String);

const id = () => crypto.randomUUID();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const withSql = async <A>(at: ConnInfo, use: (sql: Client) => Promise<A>): Promise<A> => {
  const sql = new Client({ host: at.host, port: at.port, database: at.database, user: at.username, password: at.password });
  sql.on("error", () => {}); // the server went away: the query under way fails, and says so
  await sql.connect();
  try { return await use(sql); } finally { await sql.end().catch(() => {}); }
};
const until = async (what: string, ms: number, check: () => Promise<string | null>): Promise<number> => {
  const from = Date.now();
  for (;;) {
    const missing = await check();
    if (missing === null) return Date.now() - from;
    assert.ok(Date.now() - from < ms, `${ms} ms passed, and not yet: ${what} (${missing})`);
    await sleep(100);
  }
};
const isDone = (answer: Answer) => answer.kind === "created" || answer.kind === "repeated";

// What is not as it should be once everything has caught up, or null.
const unsettled = (at: ConnInfo) =>
  withSql(at, async (sql) => {
    const wrong = (await dataChecks(sql)).filter((check) => !check.ok && !check.info).map((check) => `${check.name}: ${check.detail}`);
    const { rows: behind } = await sql.query<{ name: string }>(
      `SELECT 'outbox' AS name FROM crablet_outbox_topic_progress p
        WHERE (p.last_transaction_id, p.last_position) <> (SELECT transaction_id, position FROM crablet_events ORDER BY transaction_id DESC, position DESC LIMIT 1)`
    );
    return wrong.length + behind.length === 0 ? null : [...wrong, ...behind.map((row) => `${row.name} is behind`)].join("; ");
  });
const processors = (at: ConnInfo) =>
  withSql(at, async (sql) => (await sql.query<{ name: string; status: string; error_count: number; last_error: string | null }>(
    `SELECT view_name AS name, status, error_count, last_error FROM crablet_view_progress
     UNION ALL SELECT automation_name, status, error_count, last_error FROM crablet_automation_progress
     UNION ALL SELECT topic, status, error_count, last_error FROM crablet_outbox_topic_progress`
  )).rows);
const leaders = (at: ConnInfo) =>
  withSql(at, async (sql) => (await sql.query(
    `SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND l.locktype = 'advisory' AND l.granted
        AND ((l.classid::bigint << 32) | l.objid::bigint)::text = ANY($1)`, [LOCK_KEYS]
  )).rowCount);
const serverStartedAt = (at: ConnInfo) => withSql(at, async (sql) => (await sql.query<{ at: string }>("SELECT pg_postmaster_start_time()::text AS at")).rows[0]?.at);

interface Outage {
  readonly id: string;
  readonly what: string;
  readonly stop: (db: DurableTestDb) => Promise<void>;
  readonly awayMs: number;
}
const restart = { what: "is restarted", stop: (db: DurableTestDb) => db.down(), awayMs: 0 };
const crash = { what: "crashes and recovers", stop: (db: DurableTestDb) => db.crash(), awayMs: 0 };
const away = { what: "is away for 60 s", stop: (db: DurableTestDb) => db.down(), awayMs: 60_000 };

// Answers how long after the server was back every process worked again.
const run = async (outage: Outage, db: DurableTestDb, bouncer: PgBouncer | null): Promise<number> => {
  const scenario = outage.id;
  const direct = await copyDatabase(db.connInfo, `goes_away_${outage.id.toLowerCase()}`);
  const app: ConnInfo = bouncer === null ? direct : { ...direct, host: bouncer.host, port: bouncer.port };
  const recorder = makeRecorder();
  const samples: Array<ViewSample> = [];
  const processes: Array<WalletProcess> = [];
  let loading = true;
  let sampling = true;
  let failing = false; // a scenario that failed does not wait for answers
  const background: Array<Promise<void>> = [];
  try {
    for (const _ of ["a", "b"]) processes.push(await startWalletProcess(app, ROLES, bouncer === null ? undefined : direct));
    const [a, b] = processes;
    assert.ok(a !== undefined && b !== undefined);
    const urlOf = (n: number) => (n % 2 === 0 ? a : b).baseUrl;

    const setup = recorder.client("setup", () => a.baseUrl);
    const wallets = [id(), id(), id()];
    for (const walletId of wallets) assert.equal((await setup.send({ kind: "open", walletId, owner: "Ana", initialBalance: 1_000 })).kind, "created");

    // The load: half of the clients begin with each process. A request with no answer is sent again under its key, to the other process, until it has one.
    let started = 0;
    const client = async (n: number) => {
      let turn = n;
      const me = recorder.client(`client-${n}`, () => urlOf(turn), { timeoutMs: PATIENCE_MS });
      while (loading) {
        const i = started++;
        const walletId = wallets[i % 3] ?? "";
        const request: Request =
          i % 10 === 0 ? { kind: "open", walletId: id(), owner: "Bob", initialBalance: 5 }
          : i % 10 < 5 ? { kind: "deposit", depositId: id(), walletId, amount: 2 }
          : i % 10 < 8 ? { kind: "withdraw", withdrawalId: id(), walletId, amount: 1 }
          : { kind: "transfer", transferId: id(), fromWalletId: walletId, toWalletId: wallets[(i + 1) % 3] ?? "", amount: 1 };
        const giveUpAt = Date.now() + outage.awayMs + RECOVERY_MS + 60_000;
        while (!failing) {
          const answer = await me.send(request);
          if (answer.kind !== "unknown" && answer.kind !== "conflict") break;
          assert.ok(Date.now() < giveUpAt, "a request is never answered");
          turn++;
          await sleep(100);
        }
        if (i % 5 === 0) await me.read(walletId);
        await sleep(20);
      }
    };
    background.push(...Array.from({ length: CLIENTS }, (_, n) => client(n)));
    // The balance view and its cursor, all the time the server is there.
    background.push((async () => {
      while (sampling) {
        await withSql(direct, async (sql) => {
          while (sampling) {
            const sample = await sampleBalances(sql);
            if (sample !== null) samples.push(sample);
            await sleep(50);
          }
        }).catch(() => sleep(200));
      }
    })());
    const failed = Promise.all(background).then(() => new Promise<never>(() => {}));

    const scenarioSteps = async (): Promise<number> => {
      await sleep(3_000);
      const before = await serverStartedAt(direct);
      const [downFrom, downAt] = [performance.now(), Date.now()];
      await outage.stop(db);
      await sleep(outage.awayMs);
      await db.up();
      const [upFrom, upAt] = [performance.now(), Date.now()];
      assert.notEqual(await serverStartedAt(direct), before, "the server was not restarted");

      // Each process by itself: a command is done, and a strict read shows it.
      const works = async (name: string, url: string) => {
        const probe = recorder.client(`probe-${name}`, () => url, { timeoutMs: PATIENCE_MS });
        const walletId = wallets[0] ?? "";
        const request: Request = { kind: "deposit", depositId: id(), walletId, amount: 1 };
        await until(`process ${name} does a command`, RECOVERY_MS, async () => { const answer = await probe.send(request); return isDone(answer) ? null : answer.kind; });
        const commandMs = Date.now() - upAt;
        await until(`process ${name} answers a strict read`, RECOVERY_MS, async () => { const answer = await probe.read(walletId); return typeof answer === "number" ? null : answer; });
        return { commandMs, readMs: Date.now() - upAt };
      };
      const [ofA, ofB] = await Promise.all([works("a", a.baseUrl), works("b", b.baseUrl)]);
      await until("every module has a leader", RECOVERY_MS, async () => { const n = await leaders(direct); return n === LOCK_KEYS.length ? null : `${n} leaders`; });
      const ledMs = Date.now() - upAt;
      await sleep(3_000);
      loading = false;
      await Promise.all(background.slice(0, CLIENTS));
      const settledMs = await until("everything has caught up", RECOVERY_MS, () => unsettled(direct));

      const during = recorder.operations.filter((o) => o.startedAt > downFrom && o.startedAt < upFrom);
      const unanswered = recorder.operations.filter((o) => o.answer.kind === "unknown");
      const longest = Math.max(...unanswered.map((o) => o.endedAt - o.startedAt));
      const failedReads = recorder.reads.filter((r) => r.result === "unavailable").length;
      console.log(`DIAG ${scenario}: away for ${upAt - downAt} ms; after it was back: command done a ${ofA.commandMs} b ${ofB.commandMs} ms, strict read a ${ofA.readMs} b ${ofB.readMs} ms, leaders ${ledMs} ms; ` +
        `caught up ${settledMs} ms after the load; ${recorder.operations.length} requests, ${during.length} sent while it was away, ${unanswered.length} with no answer (the longest after ${Math.round(longest)} ms, ` +
        `${unanswered.filter((o) => o.endedAt - o.startedAt >= PATIENCE_MS - 100).length} the client gave up on), ${failedReads} reads with none; ${samples.length} samples of the view`);
      const states = await processors(direct);
      console.log(`DIAG ${scenario}: processors ${JSON.stringify(states)}`);
      assert.ok(unanswered.length > 0, "no request met the outage");
      assert.deepEqual(states.filter((p) => p.status !== "ACTIVE" || p.error_count !== 0), [], "the outage was held against a processor");
      for (const process of processes) assert.equal((await fetch(`${process.baseUrl}/healthz`)).status, 200);

      sampling = false;
      await Promise.all(background);
      const { audit, log } = await withSql(direct, readLog);
      assertRun({ operations: recorder.operations, reads: recorder.reads, log, audit, samples, deliveries: [], settled: true });
      return Math.max(ofA.readMs, ofB.readMs, ledMs);
    };
    return await Promise.race([scenarioSteps(), failed]);
  } catch (error) {
    failing = true;
    for (const [n, process] of processes.entries()) console.log(`DIAG ${scenario}: the last lines of process ${n === 0 ? "a" : "b"}\n${process.lines.slice(-30).join("\n")}`);
    throw error;
  } finally {
    loading = false;
    sampling = false;
    for (const process of processes) await process.stop();
    await Promise.allSettled(background);
  }
};

const withServer = (use: { db: DurableTestDb | null }) => {
  before(async () => {
    use.db = await startDurableTestDb({ postgresArgs: ["-c", "max_connections=200"] });
    await applyAppMigrations(use.db.connInfo);
  }, { timeout: 180_000 });
  after(async () => { await use.db?.stop(); });
};
const theServer = (use: { readonly db: DurableTestDb | null }): DurableTestDb => {
  assert.ok(use.db !== null, "the server did not start");
  return use.db;
};

// Two servers, so that the two ways to connect run side by side; on each, one scenario after the other, since they stop the server.
describe("Postgres goes away under the whole wallet (D01 to D06)", { concurrency: 2 }, () => {
  // `concurrency: 1` is said, because a group inside another takes the other's
  describe("direct", { concurrency: 1 }, () => {
    const use: { db: DurableTestDb | null } = { db: null };
    withServer(use);
    for (const outage of [{ id: "D01", ...restart }, { id: "D03", ...crash }, { id: "D05", ...away }]) {
      it(`${outage.id}: Postgres ${outage.what}: both processes work again by themselves`, { timeout: 300_000 }, async () => {
        const ms = await run(outage, theServer(use), null);
        assert.ok(ms < 10_000, `it took ${ms} ms`);
      });
    }
  });

  describe("through PgBouncer", { concurrency: 1 }, () => {
    const use: { db: DurableTestDb | null } = { db: null };
    withServer(use);
    const throughPgBouncer = async (outage: Outage, options: PgBouncerOptions = {}) => {
      const db = theServer(use);
      const bouncer = await startPgBouncer({ ...db.connInfo, database: "postgres" }, options);
      try { return await run(outage, db, bouncer); } finally { bouncer.stop(); }
    };
    for (const outage of [{ id: "D02", ...restart }, { id: "D04", ...crash }, { id: "D06", ...away }]) {
      it(`${outage.id}: Postgres ${outage.what}: both processes work again by themselves`, { timeout: 300_000 }, async () => {
        await throughPgBouncer(outage);
      });
    }
    // What makes the three above slower than a direct connection is PgBouncer's own wait before it logs in again.
    it("D02 with `server_login_retry` at 1 s: they work again as soon as with a direct connection", { timeout: 300_000 }, async () => {
      const ms = await throughPgBouncer({ id: "D02_retry", ...restart }, { serverLoginRetrySeconds: 1 });
      assert.ok(ms < 10_000, `it took ${ms} ms`);
    });
  });
});
