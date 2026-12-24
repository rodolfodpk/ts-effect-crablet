// Runs under Node (Testcontainers). Scenarios I05, I06, I07 and I10 of docs/history/plans/resilience-tests.md: the client got no answer, because the
// network, the process or Postgres failed at the commit, and sends its request again. The first process reaches the database through a proxy that breaks one
// connection at a chosen statement; the repeat goes to another process. The database keeps Postgres's own durability, so what it confirmed must survive.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import type { ConnInfo } from "@crablet/test-support";
import { startDurableTestDb, type DurableTestDb } from "@crablet/test-support/DurableTestDb";
import { startFaultProxy, type FaultProxy } from "@crablet/test-support/FaultProxy";
import { applyAppMigrations } from "../support/applyAppMigrations.ts";
import { assertRun } from "../support/consistency/assertRun.ts";
import { showPlace, type Answer, type Request } from "../support/consistency/History.ts";
import { makeRecorder, readLog } from "../support/consistency/recordRun.ts";
import { startWalletProcess, type WalletProcess } from "../support/startWalletProcess.ts";

// How long Postgres keeps the transaction of a client that went silent.
const IDLE_MS = 2_000;

let db: DurableTestDb;
let healthy: WalletProcess;
const recorder = makeRecorder();
const repeater = recorder.client("repeater", () => healthy.baseUrl, { timeoutMs: 20_000 });
const id = () => crypto.randomUUID();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const withSql = async <A>(use: (sql: Client) => Promise<A>): Promise<A> => {
  const { host, port, database, username, password } = db.connInfo;
  const sql = new Client({ host, port, database, user: username, password });
  await sql.connect();
  try { return await use(sql); } finally { await sql.end(); }
};
// A process of its own behind a proxy of its own, for one test to break.
const withVictim = async (test: (proxy: FaultProxy, victim: WalletProcess) => Promise<void>): Promise<void> => {
  const proxy = await startFaultProxy(db.connInfo);
  try {
    const behindProxy: ConnInfo = { ...db.connInfo, host: proxy.host, port: proxy.port };
    const victim = await startWalletProcess(behindProxy, "api");
    try { await test(proxy, victim); } finally { await victim.stop(); }
  } finally { await proxy.stop(); }
};

// One request of each kind that matters: a strict debit and a concurrent credit by a query key, and an opening by the model. The debit leaves too little for a second.
const requests = async (): Promise<ReadonlyArray<Request>> => {
  const walletId = id();
  assert.equal((await repeater.send({ kind: "open", walletId, owner: "Ana", initialBalance: 100 })).kind, "created");
  return [
    { kind: "withdraw", withdrawalId: id(), walletId, amount: 60 },
    { kind: "deposit", depositId: id(), walletId, amount: 5 },
    { kind: "open", walletId: id(), owner: "Bob", initialBalance: 7 }
  ];
};
const ofTheAppend = { statement: /^COMMIT/, after: /append_events/ } as const;
// The place of the events a request wrote, from the log.
const placesOf = async (request: Request): Promise<ReadonlyArray<string>> => {
  const { log } = await withSql(readLog);
  const mine = log.filter((e) => {
    switch (request.kind) {
      case "open": return e.type === "WalletOpened" && e.data["walletId"] === request.walletId;
      case "deposit": return e.data["depositId"] === request.depositId;
      case "withdraw": return e.data["withdrawalId"] === request.withdrawalId;
      case "transfer": return e.data["transferId"] === request.transferId;
    }
  });
  return mine.map((e) => showPlace(e.place));
};
const markerOf = (answer: Answer): string => ("marker" in answer && answer.marker !== null ? showPlace(answer.marker) : `no marker: ${answer.kind}`);

before(async () => {
  db = await startDurableTestDb({ postgresArgs: ["-c", `idle_in_transaction_session_timeout=${IDLE_MS}`] });
  await applyAppMigrations(db.connInfo);
  healthy = await startWalletProcess(db.connInfo, "api,views");
}, { timeout: 120_000 });
after(async () => {
  await healthy.stop();
  await db.stop();
});

describe("idempotency when the answer is lost (I05, I06, I07, I10)", () => {
  it("I05: the COMMIT never arrived. The repeat waits while the first transaction is open on the server, and then does the work: once", { timeout: 60_000 }, () =>
    withVictim(async (proxy, victim) => {
      for (const request of await requests()) {
        const client = recorder.client("victim", () => victim.baseUrl, { timeoutMs: 500 });
        const lost = proxy.silence({ ...ofTheAppend, side: "request" });
        const first = client.send(request);
        const { at } = await lost.happened;
        const again = await repeater.send(request);
        const waited = Date.now() - at;
        assert.equal((await first).kind, "unknown");
        assert.equal(again.kind, "created", request.kind);
        assert.deepEqual(await placesOf(request), [markerOf(again)]);
        // while the first could still commit, nobody else may do the work
        assert.ok(waited > IDLE_MS * 0.9 && waited < IDLE_MS + 5_000, `${request.kind}: answered after ${waited} ms`);
        proxy.reset();
      }
    }));

  it("I06: the COMMIT was done and its answer lost. The repeat is already done, with the first one's marker, and a read with that marker shows the write", { timeout: 60_000 }, () =>
    withVictim(async (proxy, victim) => {
      for (const request of await requests()) {
        const client = recorder.client("victim", () => victim.baseUrl, { timeoutMs: 500 });
        const lost = proxy.silence({ ...ofTheAppend, side: "answer" });
        const first = client.send(request);
        await lost.happened;
        const again = await repeater.send(request);
        assert.equal((await first).kind, "unknown");
        assert.equal(again.kind, "repeated", request.kind);
        assert.deepEqual(await placesOf(request), [markerOf(again)]);

        const walletId = request.kind === "transfer" ? request.fromWalletId : request.walletId;
        const read = await fetch(`${healthy.baseUrl}/api/wallets/${walletId}?consistentWith=${markerOf(again)}`);
        const body: unknown = await read.json();
        const balance = typeof body === "object" && body !== null && "balance" in body ? body.balance : body;
        assert.deepEqual([read.status, balance], [200, { withdraw: 40, deposit: 45, open: 7, transfer: undefined, close: undefined }[request.kind]]);
        proxy.reset();
      }
    }));

  for (const [when, side, expected] of [["before the commit", "request", "created"], ["after the commit, before the answer", "answer", "repeated"]] as const) {
    it(`I07: the process gets SIGKILL ${when}; the repeat goes to the other process, and is ${expected === "created" ? "done, once" : "already done"}`, { timeout: 60_000 }, async () => {
      for (const request of await requests()) {
        await withVictim(async (proxy, victim) => {
          const client = recorder.client("victim", () => victim.baseUrl, { timeoutMs: 10_000 });
          const lost = proxy.silence({ ...ofTheAppend, side });
          const first = client.send(request);
          await lost.happened;
          victim.signal("SIGKILL");
          assert.equal((await victim.exited).signal, "SIGKILL");
          proxy.reset(); // the system of a dead process closes its connections; the silent one could not
          assert.equal((await first).kind, "unknown");
          const again = await repeater.send(request);
          assert.equal(again.kind, expected, request.kind);
          assert.deepEqual(await placesOf(request), [markerOf(again)]);
        });
      }
    });
  }

  it("I10: Postgres crashes under a load and recovers. What was answered done is already done, and what was not answered is done once by its repeat", { timeout: 90_000 }, async () => {
    const [CLIENTS, walletId] = [8, id()];
    assert.equal((await repeater.send({ kind: "open", walletId, owner: "Ana", initialBalance: 1_000 })).kind, "created");
    const sent: Array<{ readonly request: Request; readonly first: Answer }> = [];
    let running = true;
    const load = Promise.all(Array.from({ length: CLIENTS }, async (_, n) => {
      const client = recorder.client(`load-${n}`, () => healthy.baseUrl, { timeoutMs: 5_000 });
      while (running) {
        const request: Request = n % 2 === 0 ? { kind: "deposit", depositId: id(), walletId, amount: 2 } : { kind: "withdraw", withdrawalId: id(), walletId, amount: 1 };
        sent.push({ request, first: await client.send(request) });
      }
    }));
    await sleep(1_000);
    await db.crash();
    await sleep(500);
    running = false;
    await load;
    await db.up();

    const count = (kind: Answer["kind"]) => sent.filter((s) => s.first.kind === kind).length;
    console.log(`DIAG I10: ${sent.length} requests before and during the crash: ${count("created")} done, ${count("unknown")} not answered`);
    assert.ok(count("created") > 0 && count("unknown") > 0, "the crash came while requests were under way");

    // the same process, which must find the database again by itself
    const until = Date.now() + 30_000;
    let repeatedUnknown = 0;
    for (const { first, request } of sent) {
      let again = await repeater.send(request);
      while (again.kind === "unknown" || again.kind === "conflict") {
        assert.ok(Date.now() < until, "the process did not recover");
        await sleep(100);
        again = await repeater.send(request);
      }
      if (first.kind === "created") {
        assert.equal(again.kind, "repeated", "a write that was confirmed survives the crash");
        assert.equal(markerOf(again), markerOf(first));
      } else {
        assert.ok(again.kind === "created" || again.kind === "repeated", again.kind);
        if (again.kind === "repeated") repeatedUnknown++;
      }
    }
    console.log(`DIAG I10: of those not answered, ${repeatedUnknown} had been done`);
  });

  it("the whole run breaks no consistency rule", async () => {
    const { audit, log } = await withSql(readLog);
    assertRun({ operations: recorder.operations, reads: [], log, audit, samples: [], deliveries: [], settled: false });
  });
});
