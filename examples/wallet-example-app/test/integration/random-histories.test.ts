// Runs under Node (Testcontainers). Scenarios K01, K05, K08, K12 and K16 of docs/history/plans/resilience-tests.md: random requests from many clients over a few
// wallets, and every consistency rule checked on the whole history. Each scenario runs twice: on the framework as it is, where the checker must find nothing, and
// on the framework broken on purpose, where the same scenario must find the break (K16). Without the second, the first proves nothing.
//
// SEED=n repeats the random choices. ROUNDS=n runs each scenario that many times, REQUESTS=n makes the clients ask for more.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Layer, ManagedRuntime, Redacted } from "effect";
import * as Crablet from "@crablet/app";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import { startFaultProxy, type SilenceRule } from "@crablet/test-support/FaultProxy";
import { copyDatabase, endedWithin } from "@crablet/test-support/SilentConnection";
import { applyAppMigrations } from "../support/applyAppMigrations.ts";
import { assertRun } from "../support/consistency/assertRun.ts";
import { cursorCommitsApart, cursorOfPositionOnly, noIdempotencyCheck, noWriterLocks, readsDoNotWait, type BrokenClient } from "../support/consistency/breaks.ts";
import { checkRun, type Rule } from "../support/consistency/checkRun.ts";
import type { Run } from "../support/consistency/History.ts";
import { describeRun, randomFrom, randomRun, withSql } from "../support/consistency/randomRun.ts";
import { rolesFromValue } from "../support/roles.ts";
import { startWalletAppForTest } from "../support/startWalletAppForTest.ts";
import { startWalletProcess, type WalletProcess } from "../support/startWalletProcess.ts";

const SEED = Number(process.env["SEED"] ?? Math.floor(Math.random() * 1_000_000));
const ROUNDS = Number(process.env["ROUNDS"] ?? 1);
const REQUESTS = Number(process.env["REQUESTS"] ?? 40);
// A break is a race that a run can miss. Every one is found within this many runs.
const TRIES = 5;
// How long Postgres keeps the transaction of a client that went silent, and how long a client of K05 waits.
const IDLE_MS = 1_500;
const FAULTS = 12;
const LEADER_CHANGES = 3;
const POLLING = { pollingIntervalMs: 20, backoffMaxSeconds: 1 };

let db: TestDb;
before(async () => {
  db = await startTestDb({ postgresArgs: ["-c", `idle_in_transaction_session_timeout=${IDLE_MS}`, "-c", "max_connections=200"] });
  await applyAppMigrations(db.connInfo);
}, { timeout: 120_000 });
after(async () => { await db.stop(); });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Something that runs and must be stopped: an operating-system process, or a part of the wallet inside this one.
interface Running {
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}
type Start = (at: ConnInfo) => Promise<Running>;
const using = async <A>(starts: ReadonlyArray<() => Promise<Running>>, use: (running: ReadonlyArray<Running>) => Promise<A>): Promise<A> => {
  const running: Array<Running> = [];
  try {
    for (const start of starts) running.push(await start());
    return await use(running);
  } finally { for (const one of running.reverse()) await one.stop(); }
};
const urlOf = (running: ReadonlyArray<Running>, n: number): string => running[n % running.length]?.baseUrl ?? "";

const processOf = (roles: string): Start => (at) => startWalletProcess(at, roles);
// A part of the wallet on a database client that is broken: inside this process, since nothing of the wallet itself can be told to be wrong.
const brokenPart = (roles: string, client: BrokenClient): Start => async (at) => {
  const pg = { host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) };
  const runtime = ManagedRuntime.make(client.over(Crablet.layer(pg)).pipe(Layer.orDie));
  const app = await startWalletAppForTest(runtime, undefined, undefined, { roles: rolesFromValue(roles), polling: POLLING });
  return { baseUrl: app.baseUrl, stop: async () => { await app.stop(); await runtime.dispose(); } };
};

interface Setting {
  readonly at: ConnInfo;
  readonly seed: number;
  // Whether the run is held to its end: a broken one may never get there.
  readonly settles: boolean;
}

// K01: one process, every shape of command, many clients on few wallets. No fault.
const commands = ({ at, seed, settles }: Setting): Promise<Run> =>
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
const silentConnections = async ({ at, seed, settles }: Setting): Promise<Run> => {
  const proxy = await startFaultProxy(at);
  const random = randomFrom(seed);
  try {
    return await using([() => processOf("api")({ ...at, host: proxy.host, port: proxy.port }), () => processOf("api,views,automations")(at)], (running) =>
      randomRun({
        db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3, timeoutMs: IDLE_MS,
        writeTo: (client, attempt) => urlOf(running, client + attempt),
        readFrom: () => urlOf(running, 1),
        meanwhile: async () => {
          for (let i = 0; i < FAULTS; i++) {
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
const viewWatched = (views: Start) => async ({ at, seed, settles }: Setting): Promise<Run> => {
  await slowCommits(at);
  return using([() => processOf("api,automations")(at), () => views(at)], (running) =>
    randomRun({ db: at, seed, settles, clients: 12, requests: REQUESTS, wallets: 6, writeTo: () => urlOf(running, 0), readFrom: () => urlOf(running, 0), watchView: true }));
};

// K12: written through one process, read through another, while the process that leads the views is killed, again and again.
const leads = async (process: Running): Promise<boolean> => {
  const status: { readonly modules: ReadonlyArray<{ readonly leads: boolean }> } = JSON.parse(await (await fetch(`${process.baseUrl}/status`)).text());
  return status.modules.some((module) => module.leads);
};
const leaderChanges = (reader: Start) => ({ at, seed, settles }: Setting): Promise<Run> =>
  using([() => processOf("api,automations")(at), () => reader(at)], async ([writer, read]) => {
    assert.ok(writer !== undefined && read !== undefined);
    const views: Array<WalletProcess> = [];
    const start = async () => { views.push(await startWalletProcess(at, "views")); };
    try {
      await Promise.all([start(), start()]);
      return await randomRun({
        db: at, seed, settles, clients: 8, requests: REQUESTS, wallets: 3,
        writeTo: () => writer.baseUrl,
        readFrom: () => read.baseUrl,
        meanwhile: async () => {
          for (let i = 0; i < LEADER_CHANGES; i++) {
            const until = Date.now() + 20_000;
            let leader: WalletProcess | undefined;
            while (leader === undefined) {
              assert.ok(Date.now() < until, "nobody leads the views");
              for (const one of views) if (await leads(one)) leader = one;
              await sleep(50);
            }
            await sleep(500);
            leader.signal("SIGKILL");
            await leader.exited;
            views.splice(views.indexOf(leader), 1);
            await start();
          }
        }
      });
    } finally { for (const one of views) await one.stop(); }
  });

type Scenario = (setting: Setting) => Promise<Run>;
let databases = 0;
const inItsDatabase = async (scenario: Scenario, settles: boolean, prepare: (at: ConnInfo) => Promise<void> = async () => {}): Promise<Run> => {
  const at = await copyDatabase(db.connInfo, `random_histories_${++databases}`);
  await prepare(at);
  return scenario({ at, settles, seed: SEED + databases });
};
const count = (run: Run, kind: string): number => run.operations.filter((o) => o.answer.kind === kind).length;

// One after the other: a transaction that a fault leaves open holds back the views of every database on the server.
describe(`random histories (seed ${SEED})`, { concurrency: 1 }, () => {
  const holds = (id: string, what: string, scenario: Scenario, worthwhile: (run: Run) => void) => {
    it(`${id}: ${what}: no rule is broken`, { timeout: 180_000 * ROUNDS }, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const run = await inItsDatabase(scenario, true);
        console.log(`DIAG ${id}: ${describeRun(run)}`);
        assertRun(run);
        worthwhile(run);
      }
    });
  };
  // Every answer the rules are about was given.
  const everyAnswer = (run: Run) => { for (const kind of ["created", "repeated", "refused", "mismatch"]) assert.ok(count(run, kind) > 0, `no ${kind}`); };

  holds("K01", "every shape of command, one process", commands, (run) => {
    everyAnswer(run);
    assert.equal(count(run, "unknown"), 0, "with no fault, every request was answered");
  });
  holds("K05", "connections go silent and the clients repeat", silentConnections, (run) => {
    everyAnswer(run);
    assert.ok(count(run, "unknown") >= FAULTS / 2, "few requests lost their answer");
  });
  holds("K08", "the view at every moment", viewWatched(processOf("views")), (run) => {
    assert.ok(new Set(run.samples.map((s) => s.cursor.position)).size > 20, "the view was not seen while it moved");
  });
  holds("K12", "read through another process while the views' leader is killed", leaderChanges(processOf("api")), (run) => {
    // one request in five is a read, so about 64 of the fewest a run has; "no such wallet" is an answer too
    assert.ok(run.reads.filter((r) => r.result !== "unavailable").length >= 30, "few reads were answered");
  });

  const finds = (broken: string, rule: Rule, attempt: () => Promise<Run>, used: () => number = () => 1) => {
    it(`K16: ${broken}: the checker finds it (${rule})`, { timeout: 180_000 * ROUNDS }, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        let found = 0;
        let tries = 0;
        let last = "";
        while (found === 0 && tries < TRIES) {
          tries++;
          const run = await attempt();
          last = describeRun(run);
          found = checkRun(run).filter((v) => v.rule === rule).length;
          assert.ok(used() > 0, "nothing was broken: this break is out of date");
        }
        console.log(`DIAG K16, ${broken}: ${found} violations in run ${tries}, ${last}`);
        assert.ok(found > 0, `not found in ${TRIES} runs`);
      }
    });
  };
  const findsWith = (broken: string, rule: Rule, client: BrokenClient, scenario: (part: BrokenClient) => Scenario) =>
    finds(broken, rule, () => inItsDatabase(scenario(client), false), client.used);

  finds("K01 with no writer locks", "serial decisions", () => inItsDatabase(commands, false, noWriterLocks));
  finds("K05 with no idempotency check", "idempotency", () => inItsDatabase(silentConnections, false, noIdempotencyCheck));
  findsWith("K08 with a cursor of position only", "view is a prefix", cursorOfPositionOnly(), (client) => viewWatched(brokenPart("views", client)));
  findsWith("K08 with a cursor that commits apart from its batch", "view is a prefix", cursorCommitsApart(), (client) => viewWatched(brokenPart("views", client)));
  findsWith("K12 with reads that do not wait", "reads are not stale", readsDoNotWait(), (client) => leaderChanges(brokenPart("api", client)));
});
