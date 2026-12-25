// The checker of the consistency tests, on runs written by hand. A right run passes, and every kind of wrong run is found: a checker that finds nothing in a
// wrong run would make every test that uses it pass.
import { describe, expect, test } from "bun:test";
import { checkRun, type Rule } from "./support/consistency/checkRun.ts";
import { runFromJson, runToJson, type Answer, type LogEvent, type Operation, type Place, type Read, type Request, type Run } from "./support/consistency/History.ts";
import { answerOf } from "./support/consistency/recordRun.ts";

const at = (n: number): Place => ({ transactionId: BigInt(n), position: BigInt(n) });
const event = (n: number, type: string, data: Record<string, unknown>, causationId: number | null = null): LogEvent => ({
  place: at(n), type, data, causationId: causationId === null ? null : BigInt(causationId)
});
const created = (n: number): Answer => ({ kind: "created", marker: at(n) });
const operation = (startedAt: number, endedAt: number, request: Request, answer: Answer, client = "ana"): Operation => ({ client, request, startedAt, endedAt, answer });
const read = (startedAt: number, endedAt: number, walletId: string, result: Read["result"], client = "ana"): Read => ({ client, walletId, startedAt, endedAt, result });

const openA: Request = { kind: "open", walletId: "a", owner: "Ana", initialBalance: 100 };
const openB: Request = { kind: "open", walletId: "b", owner: "Bob", initialBalance: 0 };
const deposit: Request = { kind: "deposit", depositId: "d1", walletId: "a", amount: 50 };
const withdraw: Request = { kind: "withdraw", withdrawalId: "w1", walletId: "a", amount: 120 };
const transfer: Request = { kind: "transfer", transferId: "t1", fromWalletId: "a", toWalletId: "b", amount: 30 };
const tooMuch: Request = { kind: "withdraw", withdrawalId: "w2", walletId: "a", amount: 500 };

const withdrawn = event(6, "WithdrawalMade", { withdrawalId: "w1", walletId: "a", amount: 120, newBalance: 30 });
const right: Run = {
  operations: [
    operation(0, 10, openA, created(1)),
    operation(11, 20, openB, created(2)),
    operation(21, 30, deposit, created(5)),
    operation(31, 40, withdraw, created(6)),
    operation(41, 50, withdraw, { kind: "repeated", marker: at(6) }), // the state has moved on, and the repeat is still "already done"
    operation(51, 60, { ...withdraw, amount: 1 }, { kind: "mismatch" }),
    operation(61, 70, tooMuch, { kind: "refused", why: "insufficient_funds" }),
    operation(71, 80, transfer, created(7))
  ],
  reads: [read(32, 45, "a", 30), read(46, 50, "a", 30), read(81, 82, "a", 0), read(81, 82, "b", 30), read(83, 84, "none", "not_found"), read(85, 86, "a", "unavailable")],
  log: [
    event(1, "WalletOpened", { walletId: "a", owner: "Ana", initialBalance: 100 }),
    event(2, "WalletOpened", { walletId: "b", owner: "Bob", initialBalance: 0 }),
    event(3, "WelcomeNotificationSent", { walletId: "a" }, 1),
    event(4, "WelcomeNotificationSent", { walletId: "b" }, 2),
    event(5, "DepositMade", { depositId: "d1", walletId: "a", amount: 50, newBalance: 150 }),
    withdrawn,
    event(7, "MoneyTransferred", { transferId: "t1", fromWalletId: "a", toWalletId: "b", amount: 30, fromBalance: 0, toBalance: 30 })
  ],
  audit: [1n, 2n, 3n, 4n, 5n, 6n, 7n],
  samples: [
    { cursor: at(0), balances: new Map() },
    { cursor: at(5), balances: new Map([["a", 150], ["b", 0]]) },
    { cursor: at(7), balances: new Map([["a", 0], ["b", 30]]) }
  ],
  deliveries: [{ consumer: "outbox", types: new Set(["DepositMade", "WithdrawalMade"]), received: [at(5), at(6), at(5), at(6)] }],
  settled: true
};

const without = (n: number) => right.log.filter((e) => e.place.position !== BigInt(n));
const replacing = (n: number, one: LogEvent) => right.log.map((e) => (e.place.position === BigInt(n) ? one : e));
const answering = (index: number, answer: Answer) => right.operations.map((o, i) => (i === index ? { ...o, answer } : o));
const plus = (...more: ReadonlyArray<Operation>) => [...right.operations, ...more];

const wrong: ReadonlyArray<readonly [what: string, rule: Rule, change: Partial<Run>]> = [
  ["a wallet is overdrawn", "serial decisions", { log: replacing(6, { ...withdrawn, data: { ...withdrawn.data, amount: 151, newBalance: -1 } }) }],
  ["a debit was decided on an old balance", "serial decisions", { log: replacing(6, { ...withdrawn, data: { ...withdrawn.data, newBalance: -20 } }) }],
  ["a wallet is opened twice", "serial decisions", { log: [...right.log, event(8, "WalletOpened", { walletId: "a", owner: "Ana", initialBalance: 100 })] }],
  ["a deposit in a wallet that is not there", "serial decisions", { log: [...right.log, event(8, "DepositMade", { depositId: "d9", walletId: "none", amount: 1 })] }],
  ["a refusal for lack of money that was there", "serial decisions", { operations: answering(3, { kind: "refused", why: "insufficient_funds" }) }],
  ["a refusal for a wallet that was open", "serial decisions", { operations: plus(operation(90, 91, { ...deposit, depositId: "d2" }, { kind: "refused", why: "wallet_not_found" })) }],
  ["a refusal for a wallet nobody else opened", "serial decisions", { operations: plus(operation(90, 91, openA, { kind: "refused", why: "wallet_already_exists" })) }],
  ["a command is before one that was answered before it began", "real time", { operations: right.operations.map((o) => (o.request === deposit && o.answer.kind === "created" ? { ...o, startedAt: 75, endedAt: 76 } : o)) }],
  ["a write that was confirmed is lost", "answers", { log: without(5) }],
  ["the marker is another transaction's", "answers", { operations: answering(2, created(6)) }],
  ["a write that was refused is there", "answers", { operations: answering(7, { kind: "conflict" }) }],
  ["a write nobody asked for", "answers", { log: [...right.log, event(8, "DepositMade", { depositId: "d9", walletId: "b", amount: 1 })] }],
  ["a deposit is done twice", "idempotency", { log: [...right.log, event(8, "DepositMade", { depositId: "d1", walletId: "a", amount: 50 })] }],
  ["two requests under one key are both told that they did it", "idempotency", { operations: plus(operation(90, 91, deposit, created(5))) }],
  ["already done, and it was never done", "idempotency", { operations: plus(operation(90, 91, { ...deposit, depositId: "d2" }, { kind: "repeated", marker: at(5) })) }],
  ["already done, for another request under the key", "idempotency", { operations: plus(operation(90, 91, { ...deposit, amount: 51 }, { kind: "repeated", marker: at(5) })) }],
  ["a repeat whose marker does not cover the write", "idempotency", { operations: answering(4, { kind: "repeated", marker: at(5) }) }],
  ["a repeat with no marker", "idempotency", { operations: answering(4, { kind: "repeated", marker: null }) }],
  ["a request is refused as another's, and there is no other", "idempotency", { operations: plus(operation(90, 91, deposit, { kind: "mismatch" })) }],
  ["a wallet is welcomed twice", "idempotency", { log: [...right.log, event(8, "WelcomeNotificationSent", { walletId: "a" }, 1)] }],
  ["a wallet is never welcomed", "idempotency", { log: without(3) }],
  ["events with no command", "audit", { audit: right.audit.slice(1) }],
  ["a command with no events", "audit", { audit: [...right.audit, 99n] }],
  ["a transaction audited twice", "audit", { audit: [...right.audit, 7n] }],
  ["a view is behind its cursor", "view is a prefix", { samples: [{ cursor: at(6), balances: new Map([["a", 150], ["b", 0]]) }] }],
  ["a view applied a batch twice", "view is a prefix", { samples: [{ cursor: at(5), balances: new Map([["a", 200], ["b", 0]]) }] }],
  ["a view lacks a wallet", "view is a prefix", { samples: [{ cursor: at(5), balances: new Map([["a", 150]]) }] }],
  ["a view has a wallet the log does not", "view is a prefix", { samples: [{ cursor: at(1), balances: new Map([["a", 100], ["b", 0]]) }] }],
  ["a read misses a write answered before it", "reads are not stale", { reads: [read(41, 42, "a", 150)] }],
  ["a read finds no wallet, after it was opened", "reads are not stale", { reads: [read(41, 42, "a", "not_found")] }],
  ["a read shows a balance that never was", "reads are not stale", { reads: [read(0, 99, "a", 77)] }],
  ["a client reads an older balance than before", "reads never go back", { reads: [read(29, 33, "a", 30), read(29.5, 34, "a", 150)] }],
  ["an event is never delivered", "delivery", { deliveries: [{ consumer: "outbox", types: new Set(["DepositMade", "WithdrawalMade"]), received: [at(6)] }] }],
  ["events are delivered out of order", "delivery", { deliveries: [{ consumer: "outbox", types: new Set(["DepositMade", "WithdrawalMade"]), received: [at(6), at(5)] }] }],
  ["an effect is before its cause", "cause before effect", { log: replacing(3, event(3, "WelcomeNotificationSent", { walletId: "a" }, 5)) }],
  ["a cause that is not in the log", "cause before effect", { log: replacing(3, event(3, "WelcomeNotificationSent", { walletId: "a" }, 88)) }]
];

// The right run, and wallet a is closed at its end.
const closeA: Request = { kind: "close", walletId: "a" };
const closed = (closedAt: number): Partial<Run> => ({
  operations: plus(operation(90, 95, closeA, created(closedAt)), operation(96, 97, closeA, { kind: "repeated", marker: at(closedAt) })),
  log: [...right.log, event(closedAt, "WalletClosed", { walletId: "a" })],
  audit: [...right.audit, BigInt(closedAt)]
});
const afterClosing = (more: Operation): Partial<Run> => ({ ...closed(8), operations: [...(closed(8).operations ?? []), more] });
const wrongAfterClosing: ReadonlyArray<readonly [what: string, rule: Rule, change: Partial<Run>]> = [
  ["a deposit after the closing", "serial decisions", { ...closed(8), log: [...(closed(8).log ?? []), event(9, "DepositMade", { depositId: "d9", walletId: "a", amount: 1 })] }],
  ["a wallet is closed twice", "idempotency", { ...closed(8), log: [...(closed(8).log ?? []), event(9, "WalletClosed", { walletId: "a" })] }],
  ["a closed wallet that lacks money", "serial decisions", afterClosing(operation(98, 99, tooMuch, { kind: "refused", why: "insufficient_funds" }))],
  ["a read finds a closed wallet", "reads are not stale", { ...closed(8), reads: [read(98, 99, "a", 0)] }],
  ["a view keeps a closed wallet", "view is a prefix", { ...closed(8), samples: [{ cursor: at(8), balances: new Map([["a", 0], ["b", 30]]) }] }]
];

describe("the consistency checker", () => {
  test("a right run has no violation", () => {
    expect(checkRun(right)).toEqual([]);
  });

  test("a run in which a wallet is closed has none either", () => {
    const run = afterClosing(operation(98, 99, { ...deposit, depositId: "d2" }, { kind: "refused", why: "wallet_not_found" }));
    // asked for while the closing was under way: it may have been decided after it
    const during = operation(91, 92, { ...deposit, depositId: "d3" }, { kind: "refused", why: "wallet_not_found" });
    expect(checkRun({ ...right, ...run, operations: [...(run.operations ?? []), during], reads: [read(91, 94, "a", 0), read(98, 99, "a", "not_found")], samples: [{ cursor: at(8), balances: new Map([["b", 30]]) }] })).toEqual([]);
  });

  for (const [what, rule, change] of [...wrong, ...wrongAfterClosing]) {
    test(`it finds: ${what} (${rule})`, () => {
      expect(checkRun({ ...right, ...change }).map((v) => v.rule)).toContain(rule);
    });
  }

  test("what the record cannot tell is not a violation", () => {
    const unsure: Run = {
      ...right,
      operations: [
        ...answering(2, { kind: "unknown" }), // the deposit is there, and its client never knew
        operation(90, 91, { ...deposit, depositId: "d2" }, { kind: "unknown" }), // this one is not there
        // asked for while the only debit was under way: it may have been decided after it
        operation(35, 36, { ...withdraw, withdrawalId: "w3", amount: 100 }, { kind: "refused", why: "insufficient_funds" })
      ],
      // the consumers and the automation have not caught up
      settled: false,
      log: without(4),
      audit: right.audit.filter((t) => t !== 4n),
      deliveries: [{ consumer: "outbox", types: new Set(["DepositMade", "WithdrawalMade"]), received: [at(5)] }]
    };
    expect(checkRun(unsure)).toEqual([]);
  });

  test("a run written to a file and read again is the same run", () => {
    expect(runFromJson(runToJson(right))).toEqual(right);
  });
});

describe("the recorder's reading of an answer", () => {
  test("each answer of the API", () => {
    expect(answerOf(201, { marker: "7:9" })).toEqual({ kind: "created", marker: { transactionId: 7n, position: 9n } });
    expect(answerOf(200, { marker: null })).toEqual({ kind: "repeated", marker: null });
    expect(answerOf(400, { errorType: "InsufficientFunds" })).toEqual({ kind: "refused", why: "insufficient_funds" });
    expect(answerOf(409, { errorType: "WalletAlreadyExists" })).toEqual({ kind: "refused", why: "wallet_already_exists" });
    expect(answerOf(409, { violationCode: "DCB_VIOLATION" })).toEqual({ kind: "conflict" });
    expect(answerOf(422, { violationCode: "IDEMPOTENCY_MISMATCH" })).toEqual({ kind: "mismatch" });
    expect(answerOf(500, {})).toEqual({ kind: "unknown", why: "500 {}" });
  });
  test("an answer it does not know is an error, not a result", () => {
    expect(() => answerOf(400, { title: "Bad Request" })).toThrow("does not know");
  });
});
