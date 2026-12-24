// Runs under Node (Testcontainers). Scenarios I01 to I04 of docs/history/plans/resilience-tests.md: a request that is sent again is done once and answered
// "already done", whatever else happens to the wallet and whichever process gets it. Two real processes of the wallet, one database, no faults.
// The whole run is checked against the consistency rules at the end.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { applyAppMigrations } from "../support/applyAppMigrations.ts";
import { assertRun } from "../support/consistency/assertRun.ts";
import type { Answer, Operation, Request } from "../support/consistency/History.ts";
import { makeRecorder, readLog } from "../support/consistency/recordRun.ts";
import { startWalletProcess, type WalletProcess } from "../support/startWalletProcess.ts";

// How many times each race is run, and how many copies of the request are sent at once.
const ROUNDS = Number(process.env["ROUNDS"] ?? 10);
const COPIES = 10;

let db: TestDb;
let sql: Client;
const processes: Array<WalletProcess> = [];
const recorder = makeRecorder();
const clients = Array.from({ length: COPIES }, (_, n) => recorder.client(`client-${n}`, () => processes[n % processes.length]?.baseUrl ?? "", { timeoutMs: 20_000 }));

before(async () => {
  db = await startTestDb();
  await applyAppMigrations(db.connInfo);
  processes.push(...(await Promise.all([startWalletProcess(db.connInfo, "api"), startWalletProcess(db.connInfo, "api")])));
  const { host, port, database, username, password } = db.connInfo;
  sql = new Client({ host, port, database, user: username, password });
  await sql.connect();
}, { timeout: 120_000 });
after(async () => {
  await sql.end();
  await Promise.all(processes.map((p) => p.stop()));
  await db.stop();
});

const id = () => crypto.randomUUID();
const send = async (request: Request, client = 0): Promise<Answer> => {
  const one = clients[client];
  assert.ok(one !== undefined);
  return one.send(request);
};
// Every client sends what `requestOf` gives it, all at once.
const together = async (requestOf: (client: number) => Request): Promise<ReadonlyArray<Operation>> => {
  const from = recorder.operations.length;
  await Promise.all(clients.map((client, n) => client.send(requestOf(n))));
  return recorder.operations.slice(from);
};
const kinds = (of: ReadonlyArray<Operation>): ReadonlyArray<string> => of.map((o) => (o.answer.kind === "refused" ? o.answer.why : o.answer.kind)).sort();
const oneDone = ["created", ...Array.from({ length: COPIES - 1 }, () => "repeated")];
// How many copies were sent before the one that did it was answered: those are the ones that raced.
const underWay = (of: ReadonlyArray<Operation>): number => {
  const first = of.find((o) => o.answer.kind === "created");
  return first === undefined ? 0 : of.filter((o) => o !== first && o.startedAt < first.endedAt).length;
};
const opened = async (initialBalance: number): Promise<string> => {
  const walletId = id();
  assert.equal((await send({ kind: "open", walletId, owner: "Ana", initialBalance })).kind, "created");
  return walletId;
};
const close = async (walletId: string, client: number): Promise<number> => {
  const response = await fetch(`${processes[client % 2]?.baseUrl}/api/commands/close_wallet`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ walletId })
  });
  await response.body?.cancel();
  return response.status;
};

describe("idempotency, two processes, no faults (I01 to I04)", () => {
  // The balance covers each debit once: a copy that decides on what the first one left finds too little.
  for (const kind of ["withdraw", "transfer", "deposit"] as const) {
    it(`I01 ${kind}: ${COPIES} copies at once, by its query key: one is done, the others are already done`, { timeout: 60_000 }, async () => {
      let raced = 0;
      for (let round = 0; round < ROUNDS; round++) {
        const [walletId, other] = [await opened(100), await opened(0)];
        const request: Request =
          kind === "withdraw" ? { kind, withdrawalId: id(), walletId, amount: 60 }
          : kind === "transfer" ? { kind, transferId: id(), fromWalletId: walletId, toWalletId: other, amount: 60 }
          : { kind, depositId: id(), walletId, amount: 60 };
        const answers = await together(() => request);
        assert.deepEqual(kinds(answers), oneDone);
        raced += underWay(answers);
      }
      assert.ok(raced >= ROUNDS, `only ${raced} copies were sent while the first was under way`);
    });
  }

  it(`I02: ${COPIES} copies at once of a request with byModel(), an opening and a closing: one is done, the others are already done`, { timeout: 60_000 }, async () => {
    let raced = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const walletId = id();
      const answers = await together(() => ({ kind: "open", walletId, owner: "Ana", initialBalance: 100 }));
      assert.deepEqual(kinds(answers), oneDone);
      raced += underWay(answers);
      const closings = await Promise.all(clients.map((_, n) => close(walletId, n)));
      assert.deepEqual([...closings].sort(), [...Array.from({ length: COPIES - 1 }, () => 200), 201]);
    }
    assert.ok(raced >= ROUNDS, `only ${raced} copies were sent while the first was under way`);
  });

  it("I03: two different requests under one key, at once and later: one is done, its copies are already done, the other is refused as another's", { timeout: 60_000 }, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const walletId = await opened(100);
      const cases: ReadonlyArray<readonly [refusal: string, requestOf: (variant: number) => Request]> = [
        ["mismatch", ((withdrawalId) => (variant: number): Request => ({ kind: "withdraw", withdrawalId, walletId, amount: 60 + variant }))(id())],
        ["wallet_already_exists", ((newId) => (variant: number): Request => ({ kind: "open", walletId: newId, owner: `owner ${variant}`, initialBalance: 1 }))(id())]
      ];
      for (const [refusal, requestOf] of cases) {
        // clients 0, 1, 4, 5, 8 and 9 send one, the others the other: both reach both processes
        const variantOf = (n: number) => (n >> 1) % 2;
        const answers = await together((n) => requestOf(variantOf(n)));
        const done = answers.find((o) => o.answer.kind === "created");
        assert.ok(done !== undefined, `nothing was done: ${kinds(answers).join(", ")}`);
        const isDone = (o: Operation) => JSON.stringify(o.request) === JSON.stringify(done.request);
        assert.deepEqual(kinds(answers.filter((o) => isDone(o) && o !== done)), answers.filter(isDone).slice(1).map(() => "repeated"));
        assert.deepEqual(kinds(answers.filter((o) => !isDone(o))), answers.filter((o) => !isDone(o)).map(() => refusal));

        const later = await together((n) => requestOf(variantOf(n)));
        assert.deepEqual(kinds(later.filter(isDone)), later.filter(isDone).map(() => "repeated"));
        assert.deepEqual(kinds(later.filter((o) => !isDone(o))), later.filter((o) => !isDone(o)).map(() => refusal));
      }
    }
  });

  it("I04: a repeat that would be refused by now (the money is spent, the wallet is closed) is already done, with the first one's marker", { timeout: 60_000 }, async () => {
    const [walletId, other] = [await opened(100), await opened(0)];
    const requests: ReadonlyArray<Request> = [
      { kind: "deposit", depositId: id(), walletId, amount: 20 },
      { kind: "withdraw", withdrawalId: id(), walletId, amount: 60 },
      { kind: "transfer", transferId: id(), fromWalletId: walletId, toWalletId: other, amount: 60 }
    ];
    const firsts: Array<Answer> = [];
    for (const request of requests) firsts.push(await send(request));
    assert.deepEqual(firsts.map((a) => a.kind), ["created", "created", "created"]);

    const repeatAll = async () => {
      for (const client of [0, 1]) {
        for (const [i, request] of requests.entries()) {
          const [first, again] = [firsts[i], await send(request, client)];
          assert.ok(first?.kind === "created" && again.kind === "repeated", `${request.kind}: ${JSON.stringify(again, (_, v: unknown) => (typeof v === "bigint" ? String(v) : v))}`);
          assert.deepEqual(again.marker, first.marker);
        }
      }
    };
    // a new request like it is refused: the repeat is not let through because the state allows it
    assert.deepEqual(await send({ kind: "withdraw", withdrawalId: id(), walletId, amount: 60 }), { kind: "refused", why: "insufficient_funds" });
    await repeatAll();
    assert.equal(await close(walletId, 0), 201);
    assert.deepEqual(await send({ kind: "deposit", depositId: id(), walletId, amount: 20 }), { kind: "refused", why: "wallet_not_found" });
    await repeatAll();
  });

  it("the whole run breaks no consistency rule", async () => {
    // Closings are not in the record, and a refusal for a closed wallet looks wrong without them; I04 has checked its own.
    const operations = recorder.operations.filter((o) => !(o.answer.kind === "refused" && o.answer.why === "wallet_not_found"));
    assert.ok(operations.length > ROUNDS * COPIES * 4);
    assertRun({ operations, reads: [], ...(await readLog(sql)), samples: [], deliveries: [], settled: false });
  });
});
