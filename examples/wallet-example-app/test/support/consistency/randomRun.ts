// Random requests from many clients at once over a few wallets, so that they collide, and the record of what each was answered: the runs of group K of
// docs/history/plans/resilience-tests.md. It knows nothing of the processes that answer nor of what is done to them: a scenario gives it both. The choices
// come from a seed; how the clients interleave cannot be repeated, so `assertRun` keeps a run that fails.
import assert from "node:assert/strict";
import { Client } from "pg";
import type { ConnInfo } from "@crablet/test-support";
import { comparePlaces, type Request, type Run, type ViewSample } from "./History.ts";
import { makeRecorder, readLog, sampleBalances, walletBalances, type BalanceView } from "./recordRun.ts";

// mulberry32: small, and the same numbers for the same seed
export const randomFrom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};

export interface RandomRunOptions {
  // The database itself, for the record: not through anything that breaks.
  readonly db: ConnInfo;
  readonly seed: number;
  readonly clients: number;
  // What each client asks at least; it goes on while `meanwhile` runs.
  readonly requests: number;
  // How many wallets are open at a time. One that is closed is replaced.
  readonly wallets: number;
  // The process that is sent a request, by client and by how often the request was sent already.
  readonly writeTo: (client: number, attempt: number) => string;
  // By client and by how many reads it made before.
  readonly readFrom: (client: number, nth: number) => string;
  // How long a client waits for an answer. A request with none is sent again under its key, until it has one.
  readonly timeoutMs?: number | undefined;
  // How many of the requests open one more wallet, besides those that take the place of a closed one. Default: none.
  readonly openings?: number | undefined;
  // What happens while the clients ask: the faults. It is given the wallets that are open, which change.
  readonly meanwhile?: ((open: ReadonlyArray<string>) => Promise<void>) | undefined;
  // Looks at these views, each with its cursor, all the time.
  readonly watch?: ReadonlyArray<BalanceView> | undefined;
  // Waits at the end until the views (the balance view, unless `watch` names others) and the automation have everything, and holds them to it.
  readonly settles: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const SETTLE_MS = 30_000;

export const withSql = async <A>(at: ConnInfo, use: (sql: Client) => Promise<A>): Promise<A> => {
  const sql = new Client({ host: at.host, port: at.port, database: at.database, user: at.username, password: at.password });
  await sql.connect();
  try { return await use(sql); } finally { await sql.end(); }
};

const MOVES = new Set(["WalletOpened", "DepositMade", "WithdrawalMade", "MoneyTransferred", "WalletClosed"]);

export const randomRun = async (options: RandomRunOptions): Promise<Run> => {
  const recorder = makeRecorder();
  const samples: Array<ViewSample> = [];
  let faulting = options.meanwhile !== undefined;
  let watching = options.watch !== undefined;
  let failed = false;
  const orFail = async (work: Promise<void>) => {
    try { await work; } catch (error) { failed = true; throw error; }
  };

  const open: Array<string> = Array.from({ length: options.wallets }, (_, n) => `w${n}`);
  let opened = open.length;
  const setup = recorder.client("setup", () => options.writeTo(0, 0), { timeoutMs: 20_000 });
  for (const walletId of open) {
    // It repeats, as the clients do: what a scenario sets on the database holds from the start. Nothing is broken yet, though, so it says why.
    for (let attempt = 1; ; attempt++) {
      const answer = await setup.send({ kind: "open", walletId, owner: "owner", initialBalance: 100 });
      if (answer.kind === "created" || (attempt > 1 && answer.kind === "repeated")) break;
      const why = answer.kind === "unknown" ? answer.why : answer.kind;
      console.log(`DIAG ${walletId} was not opened before the run: ${why}`);
      assert.ok(answer.kind === "unknown" && attempt < 5, `${walletId} was not opened: ${why}`);
    }
  }

  const client = async (n: number) => {
    const random = randomFrom(options.seed * 1_000 + n);
    const pick = <T>(of: ReadonlyArray<T>): T => {
      const one = of[Math.floor(random() * of.length)];
      assert.ok(one !== undefined);
      return one;
    };
    const send = async (request: Request) => {
      for (let attempt = 0; !failed; attempt++) {
        const answer = await recorder.client(`client-${n}`, () => options.writeTo(n, attempt), { timeoutMs: options.timeoutMs ?? 20_000 }).send(request);
        if (answer.kind !== "unknown") return;
        await sleep(20);
      }
    };
    let reads = 0;
    const reader = recorder.client(`client-${n}`, () => options.readFrom(n, reads++), { timeoutMs: 20_000 });
    const sent: Array<Request> = [];
    for (let i = 0; !failed && (i < options.requests || faulting); i++) {
      const id = `${n}-${i}`;
      const walletId = pick(open);
      const amount = 1 + Math.floor(random() * 60);
      const dice = random();
      if (random() < (options.openings ?? 0)) await send({ kind: "open", walletId: `more-${id}`, owner: "owner", initialBalance: amount });
      else if (dice < 0.2) await reader.read(walletId);
      else if (dice < 0.3 && sent.length > 0) await send(pick(sent)); // a repeat, after others have moved the balance on
      else if (dice < 0.34 && sent.length > 0) {
        const other = pick(sent); // its key, for another request
        if (other.kind === "open") await send({ ...other, owner: "someone else" });
        else if (other.kind !== "close") await send({ ...other, amount: other.amount + 1 });
      } else if (dice < 0.36) {
        const closing: Request = { kind: "close", walletId };
        const opening: Request = { kind: "open", walletId: `w${opened++}`, owner: "owner", initialBalance: 100 };
        // the others go on asking for the wallet while it is closed
        await send(closing);
        await Promise.all([send(opening), send(opening)]);
        if (open.includes(walletId)) open[open.indexOf(walletId)] = opening.walletId;
        else open[Math.floor(random() * open.length)] = opening.walletId; // another client closed it too
        sent.push(closing, opening);
      } else {
        const others = open.filter((w) => w !== walletId);
        const request: Request =
          dice < 0.58 ? { kind: "deposit", depositId: id, walletId, amount }
          : dice < 0.8 ? { kind: "withdraw", withdrawalId: id, walletId, amount }
          : { kind: "transfer", transferId: id, fromWalletId: walletId, toWalletId: pick(others), amount };
        sent.push(request);
        // sometimes twice at once, as an impatient client does
        await Promise.all(random() < 0.2 ? [send(request), send(request)] : [send(request)]);
      }
    }
  };
  const watch = () => withSql(options.db, async (sql) => {
    while (watching && !failed) {
      for (const view of options.watch ?? []) {
        const sample = await sampleBalances(sql, view);
        if (sample !== null) samples.push(sample);
      }
      await sleep(2);
    }
  });

  const watched = orFail(watch());
  try {
    await Promise.all([
      ...Array.from({ length: options.clients }, (_, n) => orFail(client(n))),
      orFail((async () => { try { await options.meanwhile?.(open); } finally { faulting = false; } })())
    ]);
    if (options.settles) {
      await withSql(options.db, async (sql) => {
        for (const until = Date.now() + SETTLE_MS; ; await sleep(50)) {
          const { log } = await readLog(sql);
          const ends: Array<ViewSample | null> = [];
          for (const view of options.watch ?? [walletBalances]) ends.push(await sampleBalances(sql, view));
          const of = (type: string) => log.filter((e) => e.type === type).length;
          const last = log.filter((e) => MOVES.has(e.type)).reduce((a, b) => (comparePlaces(a.place, b.place) > 0 ? a : b));
          const there = ends.filter((sample) => sample !== null && comparePlaces(sample.cursor, last.place) >= 0).flatMap((sample) => sample ?? []);
          const behind = there.length < ends.length;
          if (!behind && of("WelcomeNotificationSent") === of("WalletOpened")) {
            samples.push(...there);
            return;
          }
          assert.ok(Date.now() < until, `not settled in ${SETTLE_MS} ms: ${behind ? "the view is behind" : "the view is there"}, ${of("WelcomeNotificationSent")} welcomes for ${of("WalletOpened")} wallets`);
        }
      });
    }
  } finally {
    watching = false;
    await watched;
  }
  return { ...recorder, ...(await withSql(options.db, readLog)), samples, deliveries: [], settled: options.settles };
};

export const describeRun = (run: Run): string => {
  const answers = Object.entries(Object.groupBy(run.operations, (o) => (o.answer.kind === "refused" ? o.answer.why : o.answer.kind))).map(([kind, of]) => `${of.length} ${kind}`).join(", ");
  const reads = run.reads.filter((r) => r.result === "unavailable").length;
  return `${run.operations.length} requests (${answers}), ${run.reads.length} reads (${reads} with no answer), ${run.samples.length} looks at the view, ${run.log.length} events`;
};
