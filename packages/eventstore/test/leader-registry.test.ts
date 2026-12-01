// Runs under Bun, no database: the process's registry of lock sessions (`makeLeaderSessions`, held by ProcessConnections, ADR-0055) against a
// stand-in client that answers what Postgres would. Two things only the integration tests reached before: closing the registry with the layer, and
// saying who holds a lock this process could not take when it names another product (ADR-0054, V5).
import { describe, expect, test } from "bun:test";
import { Effect, Logger } from "effect";
import type { SqlClient } from "effect/sql";
import type { Connection } from "effect/sql/SqlConnection";
import { makeLeaderSessions, type LeaderOptions } from "../src/Leader.ts";

interface Holder { readonly pid: number; readonly name: string | null }

// A client whose session takes the lock when `acquire()` says so, whose heartbeat says it holds the key, and whose `pg_locks` lookup (on the pool,
// not the session) reports `holder()`.
const standIn = (state: { acquire: () => boolean; holder: () => ReadonlyArray<Holder> | "fails"; unlockFails?: boolean }) => {
  const queries: Array<string> = [];
  const connection = {
    execute: (query: string) => {
      queries.push(query);
      if (state.unlockFails === true && query.includes("pg_advisory_unlock_all")) return Effect.fail(new Error("connection lost"));
      return Effect.sync(() =>
        query.includes("pg_try_advisory_lock") ? [{ acquired: state.acquire() }] : query.includes("pg_backend_pid") ? [{ key: "7" }] : [{}]
      );
    }
  } as unknown as Connection; // type escape: a stand-in with only the one method the leader calls
  const sql = {
    reserve: Effect.acquireRelease(Effect.succeed(connection), () => Effect.void),
    unsafe: (query: string) => {
      queries.push(query);
      const holder = state.holder();
      return holder === "fails" ? Effect.fail(new Error("pg_locks is not readable")) : Effect.succeed(holder);
    }
  } as unknown as SqlClient.SqlClient; // type escape: a stand-in with only reserve and unsafe
  return { sql, queries };
};

const options: LeaderOptions = { heartbeat: "200 millis", verifyTimeout: "500 millis", failuresBeforeLost: 1, application: "wallet" };

// The warnings and errors logged while `effect` runs.
const logged = async <A>(effect: Effect.Effect<A, unknown>): Promise<ReadonlyArray<{ readonly level: string; readonly message: string }>> => {
  const lines: Array<{ level: string; message: string }> = [];
  const capture = Logger.layer([Logger.make((o) => void lines.push({ level: o.logLevel, message: String(o.message) }))], { mergeWithExisting: false });
  await Effect.runPromise(Effect.provide(Effect.ignore(effect), capture));
  return lines.filter((l) => l.level === "Warn" || l.level === "Error");
};

describe("a lock this process could not take: who holds it", () => {
  test("another product's process: an error naming it, once per holder; a new holder is named again", async () => {
    const leaders = makeLeaderSessions();
    let holder: ReadonlyArray<Holder> = [{ pid: 11, name: "courses/pod-a" }];
    const { sql } = standIn({ acquire: () => false, holder: () => holder });
    const first = await logged(leaders.tryLead(sql, 7n, options));
    expect(first).toEqual([{ level: "Error", message: expect.stringMatching(/lock 7 is held by "courses\/pod-a" \(backend 11\), not by an instance of "wallet"/) }]);
    expect(await logged(leaders.tryLead(sql, 7n, options))).toEqual([]);
    holder = [{ pid: 12, name: "courses/pod-b" }];
    expect((await logged(leaders.tryLead(sql, 7n, options))).map((l) => l.message)).toEqual([expect.stringContaining('"courses/pod-b" (backend 12)')]);
  });

  test("an instance of the same product holds it: a normal standby, nothing logged", async () => {
    const { sql } = standIn({ acquire: () => false, holder: () => [{ pid: 11, name: "wallet/pod-b" }] });
    expect(await logged(makeLeaderSessions().tryLead(sql, 7n, options))).toEqual([]);
  });

  test("a holder that names no application, null or empty: a warning, since it may be another product", async () => {
    for (const name of [null, ""]) {
      const { sql } = standIn({ acquire: () => false, holder: () => [{ pid: 13, name }] });
      expect(await logged(makeLeaderSessions().tryLead(sql, 7n, options))).toEqual([
        { level: "Warn", message: expect.stringMatching(/lock 7 is held by a process that names no application \(backend 13\)/) }
      ]);
    }
  });

  test("no holder by the time it looks, or a lookup that fails: nothing logged, and the attempt is still just not leading", async () => {
    for (const holder of [[], "fails"] as const) {
      const { sql } = standIn({ acquire: () => false, holder: () => holder });
      const leaders = makeLeaderSessions();
      expect(await logged(leaders.tryLead(sql, 7n, options))).toEqual([]);
      expect(await Effect.runPromise(leaders.tryLead(sql, 7n, options))).toBeNull();
    }
  });

  test("without an application, nobody is asked who holds it", async () => {
    const { sql, queries } = standIn({ acquire: () => false, holder: () => [{ pid: 11, name: "courses/pod-a" }] });
    const { application: _, ...unnamed } = options;
    expect(await Effect.runPromise(makeLeaderSessions().tryLead(sql, 7n, unnamed))).toBeNull();
    expect(queries.some((q) => q.includes("pg_stat_activity"))).toBe(false);
  });

  test("once it has led, the same holder taking the lock again is named again", async () => {
    const leaders = makeLeaderSessions();
    let free = false;
    const { sql } = standIn({ acquire: () => free, holder: () => [{ pid: 11, name: "courses/pod-a" }] });
    expect(await logged(leaders.tryLead(sql, 7n, options))).toHaveLength(1);
    free = true;
    const leader = (await Effect.runPromise(leaders.tryLead(sql, 7n, options)))!;
    await Effect.runPromise(leader.release());
    free = false;
    expect(await logged(leaders.tryLead(sql, 7n, options))).toHaveLength(1);
  });
});

describe("closing the registry with the layer", () => {
  test("a session still holding locks gives them back, resets its lease and ends its leaders", async () => {
    const leaders = makeLeaderSessions();
    const { sql, queries } = standIn({ acquire: () => true, holder: () => [] });
    const leader = (await Effect.runPromise(leaders.tryLead(sql, 7n, { ...options, serverIdleTimeout: "2 hours" })))!;
    expect(leader.isLeader()).toBe(true);
    await Effect.runPromise(leaders.close);
    expect(leader.isLeader()).toBe(false);
    const unlock = queries.indexOf("SELECT pg_advisory_unlock_all()");
    expect(unlock).toBeGreaterThan(-1);
    expect(queries[unlock + 1]).toBe("RESET idle_session_timeout");
    // closed once: a second close has nothing left to give back
    await Effect.runPromise(leaders.close);
    expect(queries.filter((q) => q === "SELECT pg_advisory_unlock_all()")).toHaveLength(1);
  });

  test("a session with no lease gives its locks back without resetting a timeout", async () => {
    const leaders = makeLeaderSessions();
    const { sql, queries } = standIn({ acquire: () => true, holder: () => [] });
    await Effect.runPromise(leaders.tryLead(sql, 7n, { ...options, serverIdleTimeout: "off" }));
    await Effect.runPromise(leaders.close);
    expect(queries).toContain("SELECT pg_advisory_unlock_all()");
    expect(queries).not.toContain("RESET idle_session_timeout");
  });

  test("an unlock that fails on a dead connection does not fail the close", async () => {
    const leaders = makeLeaderSessions();
    const { sql } = standIn({ acquire: () => true, holder: () => [], unlockFails: true });
    const leader = (await Effect.runPromise(leaders.tryLead(sql, 7n, options)))!;
    await Effect.runPromise(leaders.close);
    expect(leader.isLeader()).toBe(false);
  });

  test("a registry with nothing open, or whose leaders all released, closes without touching the connection it gave back (it may be another fiber's by then)", async () => {
    const leaders = makeLeaderSessions();
    await Effect.runPromise(leaders.close);
    const { sql, queries } = standIn({ acquire: () => true, holder: () => [] });
    await Effect.runPromise((await Effect.runPromise(leaders.tryLead(sql, 7n, options)))!.release());
    await Effect.runPromise(leaders.close);
    expect(queries).not.toContain("SELECT pg_advisory_unlock_all()");
  });
});
