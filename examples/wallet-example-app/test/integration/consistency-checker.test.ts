// Runs under Node (Testcontainers). The recorder and the checker of the consistency tests, on the real wallet: many clients at once over a few wallets, with
// requests sent again under their key, while the balance view is looked at all the time. A right run has no violation; the same run, tampered with, has.
// The seed of the random choices is printed (SEED=n repeats them; how the clients interleave cannot be repeated, so a failed run is written to a file).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { Client } from "pg";
import * as Crablet from "@crablet/app";
import type { OutboxPublisher } from "@crablet/outbox/OutboxPublisher";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { applyAppMigrations } from "../support/applyAppMigrations.ts";
import { checkRun } from "../support/consistency/checkRun.ts";
import { runToJson, type Place, type Request, type Run, type ViewSample } from "../support/consistency/History.ts";
import { makeRecorder, readLog, sampleBalances } from "../support/consistency/recordRun.ts";
import { startWalletAppForTest, type CoreServices, type RunningWalletApp } from "../support/startWalletAppForTest.ts";

const SEED = Number(process.env["SEED"] ?? Math.floor(Math.random() * 1_000_000));
const CLIENTS = 8;
const REQUESTS = 40;
const WALLETS = ["w1", "w2", "w3"];

let db: TestDb;
let sql: Client;
let runtime: ManagedRuntime.ManagedRuntime<CoreServices, never>;
let app: RunningWalletApp;
const published: Array<Place> = [];
const capturing: OutboxPublisher<never> = {
  publishBatch: (events) => Effect.sync(() => { published.push(...events.map((e) => ({ transactionId: BigInt(e.transactionId), position: e.position }))); })
};

before(async () => {
  db = await startTestDb();
  await applyAppMigrations(db.connInfo);
  const { host, port, database, username, password } = db.connInfo;
  runtime = ManagedRuntime.make(Crablet.layer({ host, port, database, username, password: Redacted.make(password) }).pipe(Layer.orDie));
  app = await startWalletAppForTest(runtime, capturing, undefined, { polling: { pollingIntervalMs: 50, backoffMaxSeconds: 1 } });
  sql = new Client({ host, port, database, user: username, password });
  await sql.connect();
}, { timeout: 120_000 });
after(async () => {
  await sql.end();
  await app.stop();
  await runtime.dispose();
  await db.stop();
});

// mulberry32: small, and the same numbers for the same seed
const randomFrom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const makeRun = async (): Promise<Run> => {
  const recorder = makeRecorder();
  const samples: Array<ViewSample> = [];
  let running = true;
  const sampling = (async () => {
    while (running) {
      const sample = await sampleBalances(sql);
      if (sample !== null) samples.push(sample);
      await sleep(5);
    }
  })();

  await Promise.all(Array.from({ length: CLIENTS }, async (_, n) => {
    const random = randomFrom(SEED + n);
    const pick = <T>(of: readonly [T, ...ReadonlyArray<T>] | ReadonlyArray<T>): T => of[Math.floor(random() * of.length)] as T;
    const client = recorder.client(`client-${n}`, () => app.baseUrl);
    // every client opens every wallet: the same request for all but one of them, which asks for another owner
    for (const walletId of WALLETS) await client.send({ kind: "open", walletId, owner: n === 0 ? "someone else" : "owner", initialBalance: 100 });
    const sent: Array<Request> = [];
    for (let i = 0; i < REQUESTS; i++) {
      const id = `${n}-${i}`;
      const walletId = pick(WALLETS);
      const amount = 1 + Math.floor(random() * 60);
      const dice = random();
      if (dice < 0.2) await client.read(walletId);
      else if (dice < 0.35 && sent.length > 0) await client.send(pick(sent)); // a repeat, after others have moved the balance on
      else if (dice < 0.4 && sent.length > 0) {
        const other = pick(sent);
        await client.send({ ...other, ...("amount" in other ? { amount: other.amount + 1 } : {}) } as Request); // its key, for another request
      } else {
        const request: Request =
          dice < 0.6 ? { kind: "deposit", depositId: id, walletId, amount }
          : dice < 0.8 ? { kind: "withdraw", withdrawalId: id, walletId, amount }
          : { kind: "transfer", transferId: id, fromWalletId: walletId, toWalletId: pick(WALLETS.filter((w) => w !== walletId)), amount };
        sent.push(request);
        // Never twice at once here: that finds a known gap about once in twenty runs (docs/history/plans/resilience-tests.md), which scenario I01 is for.
        await client.send(request);
      }
    }
  }));

  // settled: the outbox was given every event it selects, and every wallet has its welcome
  const types = new Set(["WalletOpened", "DepositMade", "WithdrawalMade", "MoneyTransferred", "WelcomeNotificationSent"]);
  const until = Date.now() + 20_000;
  for (;;) {
    const { log } = await readLog(sql);
    const given = new Set(published.map((p) => p.position)); // of every type, so its size says nothing
    const missing = log.filter((e) => types.has(e.type) && !given.has(e.place.position)).length;
    const welcomed = log.filter((e) => e.type === "WelcomeNotificationSent").length;
    if (welcomed === WALLETS.length && missing === 0) break;
    assert.ok(Date.now() < until, `not settled: ${welcomed} welcomes, ${missing} events not published`);
    await sleep(50);
  }
  running = false;
  await sampling;
  return { ...recorder, ...(await readLog(sql)), samples, deliveries: [{ consumer: "outbox", types, received: published }], settled: true };
};

describe("the consistency checker on the real wallet", () => {
  it(`${CLIENTS} clients over ${WALLETS.length} wallets (seed ${SEED}): no violation, and the same run tampered with has`, { timeout: 90_000 }, async () => {
    const run = await makeRun();
    const violations = checkRun(run);
    if (violations.length > 0) {
      const file = path.join(mkdtempSync(path.join(tmpdir(), "crablet-run-")), "run.json");
      writeFileSync(file, runToJson(run));
      assert.fail(`${violations.length} violations; the run is in ${file}\n${violations.slice(0, 10).map((v) => `${v.rule}: ${v.detail}`).join("\n")}`);
    }

    // the run was worth checking: every answer the rules are about was given
    const answers = Object.groupBy(run.operations, (o) => o.answer.kind);
    console.log(`DIAG seed ${SEED}: ${run.operations.length} requests (${Object.entries(answers).map(([kind, of]) => `${of.length} ${kind}`).join(", ")}), ${run.reads.length} reads, ${run.samples.length} looks at the view, ${run.log.length} events`);
    for (const kind of ["created", "repeated", "refused", "mismatch"] as const) assert.ok((answers[kind]?.length ?? 0) > 0, `no ${kind}`);
    assert.equal(answers.unknown, undefined, "with no fault, every request was answered");
    assert.ok(new Set(run.samples.map((s) => s.cursor.position)).size > 5, "the view was seen while it moved");

    const last = run.log.reduce((a, b) => (a.place.transactionId > b.place.transactionId ? a : b));
    const lost = checkRun({ ...run, log: run.log.filter((e) => e !== last) });
    assert.ok(lost.length > 0, "one event less is found");
    const moved = run.samples.at(-1);
    assert.ok(moved !== undefined);
    const off = checkRun({ ...run, samples: [{ ...moved, balances: new Map([...moved.balances].map(([id, b]) => [id, b + 1])) }] });
    assert.ok(off.some((v) => v.rule === "view is a prefix"), "a view that is off by one is found");
  });
});
