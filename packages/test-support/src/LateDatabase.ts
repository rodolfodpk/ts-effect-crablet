// Runs a background processor against a database that answers, but late: another session holds a lock, a statement is slow, or the pool is full, with a limit on
// each wait. The connections are fine (that is SilentConnection.ts). The same steps for every module (docs/history/plans/resilience-tests.md, group L); it
// knows nothing of what the processor does.
//
//   1. The processor starts and handles one piece of work.
//   2. The fault begins, and a second piece of work is given. It lasts until the processor has failed twice ("short"), until the processor has given up
//      ("long"), or, when it does neither, for a while.
//   3. The fault ends. Does the processor handle the work by itself? If it had given up, an operator resumes it, and then it must.
import assert from "node:assert/strict";
import { Deferred, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { Client } from "pg";
import type { ConnInfo } from "./internal/PostgresContainer.ts";
import type { RunningProcessor } from "./SilentConnection.ts";

// The limits on the processor's waits: two are settings of its sessions, one is its pool's. Short, for the tests' sake; the lock's is above the server's
// `deadlock_timeout` (`LATE_POSTGRES_ARGS`), so that a deadlock is still reported as one.
const LOCK_MS = 500;
const STATEMENT_MS = 1_500;
export const LATE_POSTGRES_ARGS: ReadonlyArray<string> = ["-c", "deadlock_timeout=200", "-c", "max_connections=300"];
export const LATE_POOL = {
  startupParameters: { lock_timeout: String(LOCK_MS), statement_timeout: String(STATEMENT_MS) },
  acquireTimeout: 500,
  maxConnections: 6
} as const;
// How long a slow statement runs, in seconds: far past the limit, or late and within it.
export const TOO_SLOW_S = 30;
export const SLOW_ENOUGH_S = 0.7;

export type Fault = "lock" | "slow" | "pool";
export type FaultLength = "short" | "long";
// The failures in a row after which the processor gives up: few in a long fault, and out of reach in a short one.
export const maxErrorsFor = (length: FaultLength): number => (length === "long" ? 3 : 1_000);
// How long a fault lasts when the processor neither fails nor gives up.
const FAULT_MS = 8_000;
const RECOVERY_MS = 10_000;

export interface LateDatabaseScenario<P extends RunningProcessor> {
  readonly length: FaultLength;
  readonly start: () => Promise<P>;
  readonly give: () => Promise<void>;
  readonly allHandled: () => Promise<boolean>;
  // Begins the fault; what it returns ends it.
  readonly begin: (processor: P) => Promise<() => Promise<void>>;
  // What the processor's row says: its failures in a row, and whether it gave up.
  readonly progress: () => Promise<{ readonly errors: number; readonly gaveUp: boolean }>;
  // What an operator does to a processor that gave up.
  readonly resume: () => Promise<void>;
}

export interface LateDatabaseOutcome {
  // Whether the waits that ran out were counted as failures of the processor.
  readonly counted: boolean;
  readonly gaveUp: boolean;
  // How long after the fault ended the work was handled with nobody's help, or null when it was not.
  readonly recoveredMs: number | null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const becomes = async (check: () => Promise<boolean>, ms: number): Promise<number | null> => {
  const from = Date.now();
  while (Date.now() - from < ms) {
    if (await check()) return Date.now() - from;
    await sleep(25);
  }
  return null;
};

export const runLateDatabase = async <P extends RunningProcessor>(scenario: LateDatabaseScenario<P>): Promise<LateDatabaseOutcome> => {
  const { allHandled, begin, give, length, progress, resume, start } = scenario;
  const processor = await start();
  try {
    await give();
    assert.ok((await becomes(allHandled, RECOVERY_MS)) !== null, "it does not work even without a fault");

    const end = await begin(processor);
    let ended = false;
    try {
      await give();
      await becomes(async () => { const now = await progress(); return length === "long" ? now.gaveUp : now.errors >= 2; }, FAULT_MS);
      assert.equal(await allHandled(), false, "the fault did not hold the work back");
      const { errors, gaveUp } = await progress();
      await end();
      ended = true;
      // One that gave up does nothing until it is resumed, so there is no need to watch it for long.
      const recoveredMs = await becomes(allHandled, gaveUp ? 2_000 : RECOVERY_MS);
      if (gaveUp && recoveredMs === null) {
        await resume();
        assert.ok((await becomes(allHandled, RECOVERY_MS)) !== null, "it does not work even after it was resumed");
      }
      return { counted: errors > 0, gaveUp, recoveredMs };
    } finally {
      if (!ended) await end();
    }
  } finally {
    await processor.stop();
    await processor.dispose();
  }
};

// The database is late and within its limits: the work must be handled, with no failure counted. `slow` makes the statements slow from then on.
export const runWithinLimits = async <P extends RunningProcessor>(
  scenario: Pick<LateDatabaseScenario<P>, "start" | "give" | "allHandled" | "progress"> & { readonly slow: () => void }
): Promise<void> => {
  const { allHandled, give, progress, slow, start } = scenario;
  const processor = await start();
  try {
    await give();
    assert.ok((await becomes(allHandled, RECOVERY_MS)) !== null, "it does not work even without a fault");
    slow();
    await give();
    let errors = 0;
    const tookMs = await becomes(async () => { errors = Math.max(errors, (await progress()).errors); return allHandled(); }, RECOVERY_MS);
    assert.ok(tookMs !== null && tookMs >= SLOW_ENOUGH_S * 900, `handled after ${tookMs} ms: it was not slow`);
    assert.equal(errors, 0, "work that was slow and within the limits was counted as a failure");
  } finally {
    await processor.stop();
    await processor.dispose();
  }
};

// Holds what `text` locks, in a transaction of another session, until the function it returns is called. The lock must be one that gives the transaction no id
// (a SHARE lock on a table, an advisory lock): the events after an open transaction WITH an id are not delivered at all, and nothing would wait for the lock.
export const holdLock = async (connInfo: ConnInfo, text: string, params: ReadonlyArray<unknown> = []): Promise<() => Promise<void>> => {
  const client = new Client({ host: connInfo.host, port: connInfo.port, database: connInfo.database, user: connInfo.username, password: connInfo.password });
  await client.connect();
  await client.query("BEGIN");
  await client.query(text, [...params]);
  const { rows } = await client.query<{ xid: string | null }>("SELECT pg_current_xact_id_if_assigned()::text AS xid");
  assert.equal(rows[0]?.xid, null, "the lock gave its transaction an id");
  return () => client.end();
};

// Holds the writer locks an append of one event takes, as another command under way does.
export const holdWriterLock = (connInfo: ConnInfo, type: string, tag: string): Promise<() => Promise<void>> =>
  holdLock(connInfo, "SELECT pg_advisory_xact_lock(k) FROM crablet_writer_lock_keys(ARRAY[$1], ARRAY[ARRAY[$2]::text], NULL, NULL) WHERE excl", [type, tag]);

// Takes every connection of the pool that `run` uses, as the processor gives them back, until the function it returns is called.
export const fillPool = async (run: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Promise<A>): Promise<() => Promise<void>> => {
  const letGo = Deferred.makeUnsafe<void>();
  const hold = Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(Deferred.await(letGo)));
  let over = false;
  const holders = Array.from({ length: LATE_POOL.maxConnections }, async () => {
    while (!over) await run(hold).catch(() => {}); // the pool is full already: this one waits for its turn
  });
  const isFull = async () => run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT 1`)).then(() => false, () => true);
  assert.ok((await becomes(isFull, RECOVERY_MS)) !== null, "the pool did not fill up");
  return async () => {
    over = true;
    await Effect.runPromise(Deferred.succeed(letGo, undefined));
    await Promise.all(holders);
  };
};

// What a scenario must show today, whatever was measured before (docs/history/plans/resilience-tests.md, group L).
export const assertLate = (outcome: LateDatabaseOutcome, length: FaultLength, counts: boolean): void => {
  const gaveUp = counts && length === "long";
  assert.deepEqual({ counted: outcome.counted, gaveUp: outcome.gaveUp, recovers: outcome.recoveredMs !== null }, { counted: counts, gaveUp, recovers: !gaveUp });
};
