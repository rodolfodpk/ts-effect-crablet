// The runs of group K of docs/history/plans/resilience-tests.md: which processes there are, what the clients ask of them, and what is done to them meanwhile. A
// scenario makes a run and judges nothing but that its fault happened; `historyTests.ts` checks the run. Each takes its database, empty but for the schema.
import assert from "node:assert/strict";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import * as Crablet from "@crablet/app";
import type { ConnInfo } from "@crablet/test-support";
import { startFaultProxy, type SilenceRule } from "@crablet/test-support/FaultProxy";
import { endedWithin } from "@crablet/test-support/SilentConnection";
import type { OutboxPublisher } from "@crablet/outbox/OutboxPublisher";
import * as Views from "@crablet/views";
import { defineView } from "@crablet/views/ProjectedView";
import { decimal, text, timestamptz, viewTable } from "@crablet/views/ViewTable";
import * as Wallet from "../../../src/shared/WalletModel.ts";
import * as WalletTags from "../../../src/shared/WalletTags.ts";
import { walletBalanceViews } from "../../../src/slices/wallet-balance/index.ts";
import { rolesFromValue } from "../roles.ts";
import { startWalletAppForTest } from "../startWalletAppForTest.ts";
import { startWalletProcess, type WalletProcess } from "../startWalletProcess.ts";
import type { BrokenClient } from "./breaks.ts";
import { comparePlaces, showPlace, type Delivery, type LogEvent, type Place, type Run } from "./History.ts";
import { randomFrom, randomRun, withSql } from "./randomRun.ts";
import { walletBalances, type BalanceView } from "./recordRun.ts";

const REQUESTS = Number(process.env["REQUESTS"] ?? 40);
// How long Postgres keeps the transaction of a client that went silent, and how long a client waits where connections do.
const IDLE_MS = 1_500;
export const serverArgs = ["-c", `idle_in_transaction_session_timeout=${IDLE_MS}`, "-c", "max_connections=200"];
export const SILENCES = 12;
const LEADER_CHANGES = 3;
const POLLING = { pollingIntervalMs: 20, backoffMaxSeconds: 1 };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));


// Something that runs and must be stopped: an operating-system process, or a part of the wallet inside this one.
export interface Running {
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}
export type Start = (at: ConnInfo) => Promise<Running>;
const using = async <A>(starts: ReadonlyArray<() => Promise<Running>>, use: (running: ReadonlyArray<Running>) => Promise<A>): Promise<A> => {
  const running: Array<Running> = [];
  try {
    for (const start of starts) running.push(await start());
    return await use(running);
  } finally { for (const one of running.reverse()) await one.stop(); }
};
const urlOf = (running: ReadonlyArray<Running>, n: number): string => running[n % running.length]?.baseUrl ?? "";

export const processOf = (roles: string): Start => (at) => startWalletProcess(at, roles);
// A part of the wallet on a database client that is broken: inside this process, since nothing of the wallet itself can be told to be wrong.
export const brokenPart = (roles: string, client: BrokenClient, publisher?: OutboxPublisher | undefined): Start => async (at) => {
  const pg = { host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) };
  const runtime = ManagedRuntime.make(client.over(Crablet.layer(pg)).pipe(Layer.orDie));
  const app = await startWalletAppForTest(runtime, publisher, undefined, { roles: rolesFromValue(roles), polling: POLLING });
  return { baseUrl: app.baseUrl, stop: async () => { await app.stop(); await runtime.dispose(); } };
};

export interface Setting {
  readonly at: ConnInfo;
  readonly seed: number;
  // Whether the run is held to its end: a broken one may never get there.
  readonly settles: boolean;
}

// K01: one process, every shape of command, many clients on few wallets. No fault.
export const commands = ({ at, seed, settles }: Setting): Promise<Run> =>
  using([() => processOf("api,views,automations")(at)], (running) =>
    randomRun({ db: at, seed, settles, clients: 12, requests: REQUESTS, wallets: 3, writeTo: () => urlOf(running, 0), readFrom: () => urlOf(running, 0) }));

// K05: connections of one process go silent, at the statements that matter to a command, before and after the server ran them. The clients repeat, under
// the same key, through the other process and this one in turn.
const PLACES: ReadonlyArray<SilenceRule> = (["request", "answer"] as const).flatMap((side) => [
  { statement: /^COMMIT/, after: /append_events_if/, side },
  { statement: /append_events_if/, side },
  { statement: /^BEGIN/, side },
  { statement: /crablet_items_duplicate/, side }
]);
export const silentConnections = async ({ at, seed, settles }: Setting): Promise<Run> => {
  const proxy = await startFaultProxy(at);
  const random = randomFrom(seed);
  try {
    return await using([() => processOf("api")({ ...at, host: proxy.host, port: proxy.port }), () => processOf("api,views,automations")(at)], (running) =>
      randomRun({
        db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3, timeoutMs: IDLE_MS,
        writeTo: (client, attempt) => urlOf(running, client + attempt),
        readFrom: () => urlOf(running, 1),
        meanwhile: async () => {
          for (let i = 0; i < SILENCES; i++) {
            const rule = PLACES[(i + Math.floor(random() * 2) * 4) % PLACES.length];
            assert.ok(rule !== undefined);
            const silence = proxy.silence(rule);
            assert.ok((await endedWithin(silence.happened, 20_000)) !== null, `no connection went silent at ${rule.statement}`);
            // sometimes the next one goes silent while the clients of this one still wait
            await sleep(random() * IDLE_MS);
            if (i % 3 === 2) proxy.giveUp();
          }
          proxy.giveUp();
        }
      }));
  } finally {
    proxy.reset();
    await proxy.stop();
  }
};

// K08: the view is looked at all the time, with its cursor, in one snapshot, while the commands run. One command in five takes its time to commit: its events
// have their positions, and those of others, taken later, are there before them. Without it a cursor that skips such events is not found out.
const slowCommits = (at: ConnInfo): Promise<void> =>
  withSql(at, async (sql) => {
    await sql.query("CREATE FUNCTION slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF random() < 0.2 THEN PERFORM pg_sleep(0.1 * random()); END IF; RETURN NULL; END $$");
    await sql.query("CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON crablet_commands DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_commit()");
  });
export const viewWatched = (views: Start) => async ({ at, seed, settles }: Setting): Promise<Run> => {
  await slowCommits(at);
  return using([() => processOf("api,automations")(at), () => views(at)], (running) =>
    randomRun({ db: at, seed, settles, clients: 12, requests: REQUESTS, wallets: 6, writeTo: () => urlOf(running, 0), readFrom: () => urlOf(running, 0), watch: [walletBalances] }));
};

// Several processes with the same roles, one of which leads a module. It says who, and kills it.
const poolOf = async (size: number, start: () => Promise<WalletProcess>) => {
  const live: Array<WalletProcess> = [];
  // in the order they were killed, each having led once at most
  const gone: Array<WalletProcess> = [];
  const stop = async () => { for (const one of live) await one.stop(); };
  const more = async () => { live.push(await start()); };
  const kill = async (process: WalletProcess) => {
    process.signal("SIGKILL");
    await process.exited;
    live.splice(live.indexOf(process), 1);
    gone.push(process);
  };
  const leader = async (): Promise<WalletProcess> => {
    for (const until = Date.now() + 30_000; ; await sleep(50)) {
      for (const one of live) {
        const status: { readonly modules: ReadonlyArray<{ readonly leads: boolean }> } = JSON.parse(await (await fetch(`${one.baseUrl}/status`)).text());
        if (status.modules.some((module) => module.leads)) return one;
      }
      assert.ok(Date.now() < until, "nobody leads");
    }
  };
  try { for (let i = 0; i < size; i++) await more(); } catch (error) { await stop(); throw error; }
  return { live, gone, kill, leader, stop, replaceLeader: async () => { await kill(await leader()); await more(); } };
};
type Pool = Awaited<ReturnType<typeof poolOf>>;
const usingPools = async <A>(starts: ReadonlyArray<() => Promise<WalletProcess>>, use: (pools: ReadonlyArray<Pool>) => Promise<A>): Promise<A> => {
  const pools: Array<Pool> = [];
  try {
    for (const start of starts) pools.push(await poolOf(2, start));
    return await use(pools);
  } finally { for (const pool of pools) await pool.stop(); }
};
const usingProxy = async <A>(at: ConnInfo, use: (proxy: Awaited<ReturnType<typeof startFaultProxy>>, through: ConnInfo) => Promise<A>): Promise<A> => {
  const proxy = await startFaultProxy(at);
  try { return await use(proxy, { ...at, host: proxy.host, port: proxy.port }); } finally {
    proxy.reset();
    await proxy.stop();
  }
};
const present = <T>(one: T | undefined): T => {
  assert.ok(one !== undefined);
  return one;
};

// K12: written through one process, read through another, while the process that leads the views is killed, again and again.
export const leaderChanges = (reader: Start) => ({ at, seed, settles }: Setting): Promise<Run> =>
  using([() => processOf("api,automations")(at), () => reader(at)], (running) =>
    usingPools([() => startWalletProcess(at, "views")], ([views]) =>
      randomRun({
        db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3,
        writeTo: () => urlOf(running, 0),
        readFrom: () => urlOf(running, 1),
        meanwhile: () => replaceLeaders(present(views))
      })));
const replaceLeaders = async (pool: Pool) => {
  for (let i = 0; i < LEADER_CHANGES; i++) {
    await pool.leader();
    await sleep(500);
    await pool.replaceLeader();
  }
};

// K13: the same, and every client reads through both processes in turn.
export const readsInTurn = ({ at, seed, settles }: Setting): Promise<Run> =>
  using([() => processOf("api,automations")(at), () => processOf("api")(at)], (running) =>
    usingPools([() => startWalletProcess(at, "views")], ([views]) =>
      randomRun({
        db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3,
        writeTo: (client, attempt) => urlOf(running, client + attempt),
        readFrom: (client, nth) => urlOf(running, client + nth),
        meanwhile: () => replaceLeaders(present(views))
      })));

// K02: two processes, no fault. K11: every client writes through one of them and reads through the other.
export const twoProcesses = ({ at, seed, settles }: Setting): Promise<Run> =>
  using([() => processOf("api,views,automations")(at), () => processOf("api")(at)], (running) =>
    randomRun({ db: at, seed, settles, clients: 12, requests: REQUESTS, wallets: 3, writeTo: (client, attempt) => urlOf(running, client + attempt), readFrom: (client) => urlOf(running, client) }));
export const readElsewhere = ({ at, seed, settles }: Setting): Promise<Run> =>
  using([() => processOf("api,views,automations")(at), () => processOf("api")(at)], (running) =>
    randomRun({ db: at, seed, settles, clients: 12, requests: REQUESTS, wallets: 3, writeTo: (client) => urlOf(running, client), readFrom: (client) => urlOf(running, client + 1) }));

// K03: transactions of the application append to several wallets, in an order of their own and slowly, and are rolled back. Commands wait for them until
// `lock_timeout`, and some are caught in a deadlock with one.
export const otherLockOrder = async ({ at, seed, settles }: Setting): Promise<Run> => {
  await withSql(at, async (sql) => {
    await sql.query(`ALTER DATABASE ${sql.escapeIdentifier(at.database)} SET lock_timeout = '300ms'`);
    await sql.query(`ALTER DATABASE ${sql.escapeIdentifier(at.database)} SET deadlock_timeout = '30ms'`);
  });
  return using([() => processOf("api")(at), () => processOf("api,views,automations")(at)], async (running) => {
    const deadlocks = () => withSql(at, async (sql) => Number((await sql.query<{ n: string }>("SELECT deadlocks::text AS n FROM pg_stat_database WHERE datname = current_database()")).rows[0]?.n));
    const run = await randomRun({
      db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3,
      writeTo: (client, attempt) => urlOf(running, client + attempt),
      readFrom: () => urlOf(running, 1),
      meanwhile: async (open) => {
        await Promise.all([1, 2, 3].map((n) => withSql(at, async (sql) => {
          const random = randomFrom(seed + n);
          for (let i = 0; i < 20; i++) {
            await sql.query("BEGIN");
            try {
              for (const walletId of [...open].sort(() => random() - 0.5)) {
                await sql.query("SELECT append_events_if(ARRAY['DepositMade', 'WithdrawalMade'], ARRAY[$1, $1], ARRAY['{}', '{}']::jsonb[])", [`{wallet_id=${walletId}}`]);
                await sleep(random() * 250);
              }
            } catch (error) {
              // its own share of what this makes: a deadlock (40P01), a lock timeout (55P03)
              assert.match(String(error instanceof Error && "code" in error ? error.code : error), /^(40P01|55P03)$/);
            }
            await sql.query("ROLLBACK");
            await sleep(random() * 100);
          }
        })));
      }
    });
    await sleep(1_500); // the database publishes its counters about once a second
    const found = await deadlocks();
    console.log(`DIAG K03: ${found} deadlocks`);
    assert.ok(found > 0, "no deadlock happened");
    return run;
  });
};

// K04: sessions are ended at random, whoever has them: a command's, a view's batch, a leader's lock, a LISTEN.
export const sessionsEnded = ({ at, seed, settles }: Setting): Promise<Run> =>
  using([() => processOf("api")(at), () => processOf("api,views,automations")(at)], async (running) => {
    let ended = 0;
    const run = await randomRun({
      db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3,
      writeTo: (client, attempt) => urlOf(running, client + attempt),
      readFrom: (client) => urlOf(running, client),
      meanwhile: () => withSql(at, async (sql) => {
        for (let i = 0; i < 60; i++) {
          const { rowCount } = await sql.query(
            `SELECT pg_terminate_backend(pid) FROM (SELECT pid FROM pg_stat_activity
               WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend' ORDER BY (state = 'active') DESC, random() LIMIT 1) one`
          );
          ended += rowCount ?? 0;
          await sleep(80);
        }
      })
    });
    assert.ok(ended > 30, `only ${ended} sessions were ended`);
    return run;
  });

// K06: of two processes that answer the clients, one gets SIGKILL, again and again. The clients repeat through the other.
export const processesKilled = ({ at, seed, settles }: Setting): Promise<Run> =>
  using([() => processOf("api,views,automations")(at)], (running) =>
    usingPools([() => startWalletProcess(at, "api")], ([pool]) => {
      const { kill, live } = present(pool);
      return randomRun({
        db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3,
        writeTo: (client, attempt) => urlOf(live, client + attempt),
        readFrom: () => urlOf(running, 0),
        meanwhile: async () => {
          for (let i = 0; i < 5; i++) {
            await sleep(700);
            await kill(present(live[0]));
            live.push(await startWalletProcess(at, "api"));
          }
        }
      });
    }));

// K07: Postgres crashes and recovers, three times. `crash` ends when it is back.
export const crashes = (crash: () => Promise<void>) => ({ at, seed, settles }: Setting): Promise<Run> =>
  using([() => processOf("api")(at), () => processOf("api,views,automations")(at)], (running) =>
    randomRun({
      db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3,
      writeTo: (client, attempt) => urlOf(running, client + attempt),
      readFrom: (client) => urlOf(running, client),
      meanwhile: async () => {
        for (let i = 0; i < 3; i++) {
          await sleep(1_500);
          await crash();
        }
        await sleep(500);
      }
    }));

// K09: the view is watched while a connection of its leader goes silent at a batch's COMMIT, before the server ran it or after, and then either the network gives
// the connection up or the leader is killed.
export const viewWatchedUnderFaults = async ({ at, seed, settles }: Setting): Promise<Run> => {
  await slowCommits(at);
  return usingProxy(at, (proxy, through) =>
    using([() => processOf("api,automations")(at)], (running) =>
      usingPools([() => startWalletProcess(through, "views")], ([views]) =>
        randomRun({
          db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 6, watch: [walletBalances],
          writeTo: () => urlOf(running, 0),
          readFrom: () => urlOf(running, 0),
          meanwhile: async () => {
            for (const [side, end] of [["request", "network"], ["answer", "network"], ["request", "kill"], ["answer", "kill"]] as const) {
              const lost = proxy.silence({ statement: /^COMMIT/, after: /UPDATE crablet_view_progress/, side });
              assert.ok((await endedWithin(lost.happened, 30_000)) !== null, "no batch's connection went silent");
              await sleep(300);
              if (end === "kill") await present(views).replaceLeader();
              proxy.giveUp();
            }
          }
        }))));
};

// K10: a second view of the balances is deployed while commands run: the process that ran the first is stopped, and one that runs both starts. The second
// begins at the start of the log.
const secondBalances: BalanceView = { name: "second-balance-view", table: "second_balance_view" };
const secondTable = viewTable(secondBalances.table, { key: { wallet_id: text() }, columns: { owner: text(), balance: decimal(), last_updated_at: timestamptz() } });
const secondView = defineView(secondBalances.name, { tables: [secondTable], anyOfTags: WalletTags.ANY_WALLET })
  .on(Wallet.WalletOpened, (d) => secondTable.insert({ wallet_id: d.walletId, owner: d.owner, balance: d.initialBalance, last_updated_at: d.openedAt }, { onConflict: "replace" }))
  .on(Wallet.DepositMade, (d) => secondTable.update({ wallet_id: d.walletId }, { add: { balance: d.amount } }))
  .on(Wallet.WithdrawalMade, (d) => secondTable.update({ wallet_id: d.walletId }, { add: { balance: -d.amount } }))
  .on(Wallet.MoneyTransferred, (d) => [
    secondTable.update({ wallet_id: d.fromWalletId }, { add: { balance: -d.amount } }),
    secondTable.update({ wallet_id: d.toWalletId }, { add: { balance: d.amount } })
  ])
  .on(Wallet.WalletClosed, (d) => secondTable.remove({ wallet_id: d.walletId }));
export const secondViewFromZero = async ({ at, seed, settles }: Setting): Promise<Run> => {
  await slowCommits(at);
  await withSql(at, (sql) => sql.query("CREATE TABLE second_balance_view (LIKE wallet_balance_view INCLUDING ALL)"));
  const modules = Crablet.modules(Views.module({ views: [...walletBalanceViews, secondView], config: { pollingIntervalMs: 20, batchSize: 10 } }));
  const pg = { host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) };
  const both = ManagedRuntime.make(Layer.provideMerge(Crablet.processors(modules), Crablet.layer(pg)));
  try {
    return await using([() => processOf("api,automations")(at), () => processOf("views")(at)], async (running) => {
      const run = await randomRun({
        db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3, watch: [walletBalances, secondBalances],
        writeTo: () => urlOf(running, 0),
        readFrom: () => urlOf(running, 0),
        meanwhile: async () => {
          await sleep(1_500);
          await present(running[1]).stop();
          await both.context();
          await sleep(1_500);
        }
      });
      const rows = (table: string) => withSql(at, async (sql) => (await sql.query<{ wallet_id: string; balance: string }>(`SELECT wallet_id, balance FROM ${sql.escapeIdentifier(table)} ORDER BY wallet_id`)).rows);
      assert.deepEqual(await rows(secondBalances.table), await rows(walletBalances.table), "the second view is not equal to the first");
      return run;
    });
  } finally { await both.dispose(); }
};

// What the outbox and the automation were given. The outbox: what its publisher wrote. The automation answers an opening with a welcome, so the causes of the
// welcomes, in the order of the log, are the openings in the order it was given them.
const PUBLISHED = new Set(["WalletOpened", "DepositMade", "WithdrawalMade", "MoneyTransferred", "WalletClosed", "WelcomeNotificationSent"]);
const givenToAutomation = (log: ReadonlyArray<LogEvent>): Delivery => {
  const byPosition = new Map(log.map((e) => [e.place.position, e.place]));
  const welcomes = log.filter((e) => e.type === "WelcomeNotificationSent").sort((a, b) => comparePlaces(a.place, b.place));
  return { consumer: "automation", types: new Set(["WalletOpened"]), received: welcomes.flatMap((e) => (e.causationId === null ? [] : byPosition.get(e.causationId) ?? [])) };
};
const publishedBy = (processes: ReadonlyArray<WalletProcess>): ReadonlyArray<Place> =>
  processes.flatMap((process) => process.lines).flatMap((line) => {
    const [, transactionId, position] = /^\[LogPublisher\] \S+ @ \((\d+), (\d+)\)/.exec(line) ?? [];
    return transactionId === undefined || position === undefined ? [] : [{ transactionId: BigInt(transactionId), position: BigInt(position) }];
  });
const withDeliveries = async (run: Run, outbox: () => ReadonlyArray<Place>): Promise<Run> => {
  for (const until = Date.now() + 30_000; run.settled; await sleep(50)) {
    const given = new Set(outbox().map(showPlace));
    const missing = run.log.filter((e) => PUBLISHED.has(e.type) && !given.has(showPlace(e.place))).length;
    // what is never published is for the checker to report
    if (missing === 0 || Date.now() > until) break;
  }
  return { ...run, deliveries: [{ consumer: "outbox", types: PUBLISHED, received: outbox() }, givenToAutomation(run.log)] };
};
// Write transactions that stay open for longer than any command: nothing written after their start may be delivered before they end.
const longTransactions = (at: ConnInfo, running: () => boolean): Promise<void> =>
  withSql(at, async (sql) => {
    while (running()) {
      await sql.query("BEGIN");
      await sql.query("SELECT pg_current_xact_id()");
      await sleep(400);
      await sql.query("ROLLBACK");
      await sleep(100);
    }
  });

// K14: the automation and the outbox, two processes for each, while transactions stay open for long and the leaders are killed.
export const deliveries = async ({ at, seed, settles }: Setting): Promise<Run> => {
  await slowCommits(at);
  return using([() => processOf("api,views")(at)], (running) =>
    usingPools([() => startWalletProcess(at, "automations"), () => startWalletProcess(at, "outbox")], async ([automations, outbox]) => {
      const [forOpenings, publishers] = [present(automations), present(outbox)];
      const run = await randomRun({
        db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 6, openings: 0.15,
        writeTo: () => urlOf(running, 0),
        readFrom: () => urlOf(running, 0),
        meanwhile: async () => {
          let killing = true;
          await Promise.all([
            Promise.all([replaceLeaders(forOpenings), replaceLeaders(publishers)]).finally(() => { killing = false; }),
            longTransactions(at, () => killing)
          ]);
        }
      });
      // one leads at a time, and is killed: what each published comes after all that the ones before it did
      return withDeliveries(run, () => publishedBy([...publishers.gone, ...publishers.live]));
    }));
};
// K16: the same work, for an outbox on a broken client, inside this process and with nobody killed.
export const deliveriesOf = (client: BrokenClient) => async ({ at, seed, settles }: Setting): Promise<Run> => {
  await slowCommits(at);
  const published: Array<Place> = [];
  const capturing: OutboxPublisher<never> = {
    publishBatch: (events) => Effect.sync(() => { published.push(...events.map((e) => ({ transactionId: BigInt(e.transactionId), position: e.position }))); })
  };
  return using([() => processOf("api,views,automations")(at), () => brokenPart("outbox", client, capturing)(at)], async (running) =>
    withDeliveries(
      await randomRun({ db: at, seed, settles, clients: 12, requests: REQUESTS, wallets: 6, openings: 0.15, writeTo: () => urlOf(running, 0), readFrom: () => urlOf(running, 0) }),
      () => published
    ));
};

// K15: a command opens a wallet, the automation answers with a command of its own, and the view shows the wallet. The process that runs the automation is
// killed between two of these steps, held there by a silent connection; now and then so is the one that runs the view.
const STEPS: ReadonlyArray<SilenceRule> = [
  { statement: /append_events_if/, side: "request" },
  { statement: /^COMMIT/, after: /append_events_if/, side: "request" },
  { statement: /^COMMIT/, after: /append_events_if/, side: "answer" },
  { statement: /UPDATE crablet_automation_progress SET last_position/, side: "request" }
];
export const chainCut = ({ at, seed, settles }: Setting): Promise<Run> =>
  usingProxy(at, (proxy, through) =>
    using([() => processOf("api")(at)], (running) =>
      usingPools([() => startWalletProcess(through, "automations"), () => startWalletProcess(at, "views")], async ([automations, views]) => {
        const run = await randomRun({
          db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3, openings: 0.2,
          writeTo: () => urlOf(running, 0),
          readFrom: () => urlOf(running, 0),
          meanwhile: async () => {
            for (const [i, rule] of STEPS.entries()) {
              const cut = proxy.silence(rule);
              assert.ok((await endedWithin(cut.happened, 30_000)) !== null, `the automation did not reach ${rule.statement}`);
              await Promise.all([present(automations).replaceLeader(), ...(i % 2 === 1 ? [present(views).replaceLeader()] : [])]);
              proxy.giveUp();
            }
          }
        });
        return { ...run, deliveries: [givenToAutomation(run.log)] };
      })));
