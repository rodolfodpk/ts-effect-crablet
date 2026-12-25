// The framework broken on purpose, one guarantee at a time (scenario K16 of docs/history/plans/resilience-tests.md). A checker that finds nothing in these
// proves nothing about the code that is right. Each break says so when what it changes is no longer there, so that it cannot pass by changing nothing.
import assert from "node:assert/strict";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import type { ConnInfo } from "@crablet/test-support";
import { withSql } from "./randomRun.ts";

// Changes the source of one of the database's functions.
const rewriteFunction = (db: ConnInfo, name: string, from: string, to: string): Promise<void> =>
  withSql(db, async (sql) => {
    const { rows } = await sql.query<{ source: string }>("SELECT pg_get_functiondef(p.oid) AS source FROM pg_proc p WHERE p.proname = $1 ORDER BY p.pronargs DESC LIMIT 1", [name]);
    const source = rows[0]?.source ?? "";
    assert.equal(source.split(from).length, 2, `${name} does not have "${from}" once: this break is out of date`);
    await sql.query(source.replace(from, () => to));
  });

// The writers of one boundary no longer wait for each other.
export const noWriterLocks = (db: ConnInfo): Promise<void> => rewriteFunction(db, "crablet_writer_lock_keys", "FROM wanted w", "FROM wanted w WHERE FALSE");

// A request's key is not looked up, before the command nor at its append.
export const noIdempotencyCheck = async (db: ConnInfo): Promise<void> => {
  await rewriteFunction(db, "append_events_if", "IF v_has_idem THEN", "IF FALSE THEN");
  await rewriteFunction(db, "crablet_items_duplicate", "IF p_items IS NULL OR", "IF TRUE OR p_items IS NULL OR");
};

// The database no longer refuses what a trigger did already.
export const noTriggerBackstop = (db: ConnInfo): Promise<void> => withSql(db, async (sql) => { await sql.query("DROP INDEX idx_crablet_events_emit_key"); });

// Postgres confirms a commit before it is on disk, so a crash can lose it.
export const commitsNotDurable = (db: ConnInfo): Promise<void> =>
  withSql(db, async (sql) => { await sql.query(`ALTER DATABASE ${sql.escapeIdentifier(db.database)} SET synchronous_commit = off`); });

export interface BrokenClient {
  // Puts the broken client in the place of the one that a layer provides, for what is built on that layer: the modules and the reads, not the event store.
  readonly over: <Services, E>(layer: Layer.Layer<Services | SqlClient.SqlClient, E>) => Layer.Layer<Services | SqlClient.SqlClient, E>;
  // How many times it did what it is for.
  readonly used: () => number;
}

const brokenClient = (change: (sql: SqlClient.SqlClient, used: () => void) => Partial<SqlClient.SqlClient>): BrokenClient => {
  let used = 0;
  return {
    over: (layer) =>
      Layer.provideMerge(
        Layer.effect(SqlClient.SqlClient, Effect.map(SqlClient.SqlClient, (sql) => {
          const changed = change(sql, () => { used++; });
          return new Proxy(sql, { get: (target, name) => Reflect.get(name in changed ? changed : target, name) });
        })),
        layer
      ),
    used: () => used
  };
};
const rewriting = (change: (statement: string) => string): BrokenClient =>
  brokenClient((sql, used) => ({
    unsafe: (statement, params) => {
      const changed = change(statement);
      if (changed !== statement) used();
      return sql.unsafe(changed, params);
    }
  }));

// A processor goes through the log by position alone, and does not wait for the transactions that are still open (what ADR-0012 replaced).
export const cursorOfPositionOnly = (): BrokenClient =>
  rewriting((statement) =>
    statement
      .replace("(e.transaction_id, e.position) > ($1::xid8, $2::bigint) AND e.transaction_id < pg_snapshot_xmin(pg_current_snapshot())", "$1::xid8 IS NOT NULL AND e.position > $2::bigint")
      .replace("ORDER BY e.transaction_id ASC, e.position ASC LIMIT", "ORDER BY e.position ASC LIMIT")
  );

// A view's batch and its cursor are not one transaction.
export const cursorCommitsApart = (): BrokenClient => brokenClient((_, used) => ({ withTransaction: (effect) => { used(); return effect; } }));

// A strict read is told that its views have everything.
export const readsDoNotWait = (): BrokenClient => rewriting((statement) => statement.replace("(n.found IS NOT NULL) AS pending", "FALSE AS pending"));
