import { Clock, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Tag } from "../Tag.ts";
import type { AppendEvent } from "../AppendEvent.ts";
import type { AppendResult } from "../AppendResult.ts";
import type { AppendCondition } from "../AppendCondition.ts";
import type { Query } from "../Query.ts";
import type { LogPosition } from "../LogPosition.ts";
import { Conflict, Duplicate } from "../AppendErrors.ts";
import * as CorrelationContext from "../CorrelationContext.ts";
import * as ReadSnapshotNS from "../ReadSnapshot.ts";
import * as TagCodec from "../TagCodec.ts";
import type { ReadSnapshot } from "../ReadSnapshot.ts";

// A Postgres text[] literal for one event's tags: `{"key=value","key2=value2"}`. Every element is
// double-quoted, with `\` and `"` backslash-escaped, so a value may contain any character - commas,
// quotes, braces, backslashes, spaces, `=` - and still round-trip exactly. (Unquoted, a value like
// `a,b` would be split into two array elements and silently stored as different tags.)
function encodeTagsLiteral(tags: ReadonlyArray<Tag>): string {
  if (tags.length === 0) return "{}";
  const quote = (s: string) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return `{${tags.map((t) => quote(TagCodec.encode(t))).join(",")}}`;
}

function flatTagStrings(tags: ReadonlyArray<Tag>): ReadonlyArray<string> {
  return tags.map(TagCodec.encode);
}

// append_events_if takes 16 positional params. Uses sql.unsafe rather than the tagged template so
// the param binding order is explicit.
//
// PATTERN NOTE - effect/sql gives two ways to run a query, both used in this codebase:
//   - `sql\`SELECT ... ${value}\`` (tagged template, e.g. Listen.ts's `notify` helper): values are
//     interpolated at call sites and the library builds the parameterized query for you. Reads
//     nicely for small ad hoc queries with few params.
//   - `sql.unsafe(text, paramsArray)` (used here): you write the full SQL text yourself, with
//     explicit `$1, $2, ...` placeholders, and pass the parameter values as a plain array in
//     matching order. "Unsafe" refers only to losing the tagged-template's automatic escaping
//     structure - the values are still sent as bind parameters, not string-concatenated, so this
//     is not a SQL-injection risk as long as the param array (not the query text) is what varies.
//     Preferred here because this query has many positional params where the exact order matters -
//     a plain array keeps that order visually explicit.
const APPEND_EVENTS_IF_SQL = `
  SELECT append_events_if(
    $1::text[], $2::text[], $3::jsonb[],
    $4::jsonb, $5::bigint, $6::jsonb,
    $7::timestamptz, $8::uuid, $9::bigint,
    $10::text, $11::text,
    $12::xid8, $13::boolean,
    decode($14::text, 'hex'),
    $15::pg_snapshot,
    $16::jsonb[]
  ) AS result
`;

// A Query is an OR of items; the SQL function evaluates each item as
// (any-of types) AND (all tags) and ORs the results. A query with no items is no condition to check (null). An item with neither types nor tags never
// gets here: the store refuses it (Query.emptyItemIn, ADR-0049).
const conditionItemsJson = (query: Query): string | null => {
  // `all()`: one item with neither types nor tags, which the SQL matches with every event and locks with the global key exclusively (V2).
  if (query.all === true) return JSON.stringify([{ types: [], tags: [] }]);
  const items = query.items.map((i) => ({ types: i.eventTypes, tags: flatTagStrings(i.tags) }));
  return items.length > 0 ? JSON.stringify(items) : null;
};

interface AppendResultJson {
  readonly success: boolean;
  readonly message?: string;
  readonly error_code?: "DCB_VIOLATION" | "IDEMPOTENCY_VIOLATION";
  readonly events_count?: number;
  readonly transaction_id?: string;
  readonly last_position?: string;
  readonly duplicate?: DuplicateJson | null;
}

// What crablet_items_duplicate() reports: the latest matching event and the requests behind the matches.
interface DuplicateJson {
  readonly latest_transaction_id: string;
  readonly latest_position: string;
  readonly requests: ReadonlyArray<{ readonly fingerprint: string | null; readonly causation_id: string | null }>;
  readonly by_trigger?: boolean;
}

const duplicateOf = (message: string, json: DuplicateJson): Duplicate =>
  new Duplicate({
    message,
    latest: { position: BigInt(json.latest_position), transactionId: json.latest_transaction_id },
    requests: json.requests.map((r) => ({ fingerprint: r.fingerprint, causationId: r.causation_id === null ? null : BigInt(r.causation_id) })),
    byTrigger: json.by_trigger === true
  });

// What an idempotency query matches, as the `Duplicate` an append would report, or null when it matches nothing: the command executor's
// check before it decides (ADR-0034).
export const findDuplicate = (sql: SqlClient.SqlClient, query: Query): Effect.Effect<Duplicate | null, SqlError> =>
  Effect.gen(function* () {
    const items = conditionItemsJson(query);
    if (items === null) return null;
    const rows = yield* sql.unsafe<{ duplicate: DuplicateJson | null }>("SELECT crablet_items_duplicate($1::jsonb) AS duplicate", [items]);
    const json = rows[0]?.duplicate ?? null;
    return json === null ? null : duplicateOf("Duplicate operation: duplicate operation detected", json);
  });

// append_events_if() serializes each condition item with a pg_advisory_xact_lock before checking
// for conflicts, closing the genuinely-concurrent-race window at the SQL layer, so the client needs
// no isolation-level control (no SERIALIZABLE bump, no commit-time-defect handling) - a plain
// sql.unsafe call is sufficient. Callers must run at READ COMMITTED (the Postgres default).
export const appendEventsIf = (
  sql: SqlClient.SqlClient,
  events: ReadonlyArray<AppendEvent>,
  condition: AppendCondition
): Effect.Effect<AppendResult, Conflict | Duplicate | SqlError> =>
  Effect.gen(function* () {
    const types = events.map((e) => e.type);
    const tagLiterals = events.map((e) => encodeTagsLiteral(e.tags));
    const dataJsonStrings = events.map((e) => JSON.stringify(e.eventData));

    const concurrencyItems = conditionItemsJson(condition.concurrencyQuery);
    const idempotencyItems = conditionItemsJson(condition.idempotencyQuery);

    const correlationId = yield* CorrelationContext.correlationId;
    const causationId = yield* CorrelationContext.causationId;
    // A command's transaction (the executor's flag), or a condition that asks for it (AppendCondition.firstWrite).
    const requireFresh = (yield* CorrelationContext.requiresFreshTransaction) || condition.firstWrite === true;
    const fingerprint = yield* CorrelationContext.requestFingerprint;
    const metadata = CorrelationContext.metadataOf(events, yield* CorrelationContext.metadata);
    // The events' occurred_at: the Effect Clock, the one a command's `now` comes from, so a test clock fixes both.
    const occurredAt = new Date(yield* Clock.currentTimeMillis);

    const rows = yield* sql.unsafe<{ result: AppendResultJson }>(APPEND_EVENTS_IF_SQL, [
      types,
      tagLiterals,
      dataJsonStrings,
      concurrencyItems,
      concurrencyItems === null ? null : condition.afterPosition.position.toString(),
      idempotencyItems,
      occurredAt.toISOString(),
      correlationId,
      causationId === null ? null : causationId.toString(),
      // p_notify_channel and p_notify_payload: the function can notify from inside the append, but nothing asks it to any more (the event store sends one wake-up after the
      // commit, ADR-0021 and ADR-0028). They stay in the SQL signature, so no migration rewrites the function.
      null,
      null,
      // The cursor is a (transaction_id, position) pair; "0" (no transaction, the start of the log) compares by position only.
      concurrencyItems === null ? null : condition.afterPosition.transactionId,
      requireFresh,
      fingerprint,
      // What the read could see: with it, only an event the read could not see is a conflict (ADR-0048).
      concurrencyItems === null ? null : (condition.seen ?? null),
      // The client's metadata of each event (ADR-0051), with what `withMetadata` set around the append; none when no event has any.
      metadata.some((m) => m !== null) ? metadata.map((m) => (m === null ? null : JSON.stringify(m))) : null
    ]).pipe(
      // CRB01: a command ran in a transaction that had already written (ADR-0033). A programming error, not a condition a caller can handle.
      Effect.catchTag("SqlError", (error) =>
        (error.reason.cause as { code?: string } | null | undefined)?.code === "CRB01"
          ? Effect.die(new Error(`${(error.reason.cause as { message?: string }).message ?? "CRB01"}. Run the command outside any transaction that writes.`))
          : Effect.fail(error)
      )
    );

    const result = rows[0]?.result;
    if (!result) {
      return yield* Effect.die("No result from append_events_if");
    }

    if (result.success === false) {
      const message = result.message ?? "append condition violated";
      // The SQL function reports which check refused the append. Idempotency is checked first.
      return result.error_code === "IDEMPOTENCY_VIOLATION"
        ? yield* (result.duplicate
            ? duplicateOf(`Duplicate operation: ${message}`, result.duplicate)
            : Effect.die("append_events_if reported a duplicate without what it matched"))
        : yield* new Conflict({ message: `AppendCondition violated: ${message}`, kind: "boundary" });
    }

    if (!result.transaction_id || result.last_position === undefined) {
      return yield* Effect.die("append_events_if returned success but no transaction_id / last_position");
    }
    return { transactionId: result.transaction_id, lastPosition: BigInt(result.last_position) } satisfies AppendResult;
  });

export interface StoredEventRow {
  readonly event_id: string;
  readonly type: string;
  readonly tags: ReadonlyArray<string>;
  readonly data: unknown;
  readonly transaction_id: string;
  readonly position: string;
  readonly occurred_at: Date;
  readonly correlation_id: string | null;
  readonly causation_id: string | null;
  readonly metadata: Readonly<Record<string, unknown>> | null;
  // True when the event's transaction had finished before this read's snapshot (xid below its xmin): every
  // event that becomes visible later sorts AFTER the last settled one in (transaction_id, position) order.
  readonly settled?: boolean;
}

// The WHERE clause (with its leading space, or "" for no filter) and parameters for the events matching a query after a position.
const whereOf = (query: Query, after: LogPosition): { readonly whereSql: string; readonly params: ReadonlyArray<unknown> } => {
  const params: Array<unknown> = [];
  const clauses: Array<string> = [];
  let paramIndex = 1;

  let positionClause = "";
  if (after.position > 0n) {
    if (after.transactionId !== "0") {
      // A cursor from a previous load: (transaction_id, position) order, the order its events came back in.
      positionClause = `(transaction_id, position) > ($${paramIndex++}::xid8, $${paramIndex++}::bigint)`;
      params.push(after.transactionId, after.position.toString());
    } else {
      positionClause = `position > $${paramIndex++}`;
      params.push(after.position.toString());
    }
  }

  for (const item of query.items) {
    const parts: Array<string> = [];
    if (item.eventTypes.length > 0) {
      parts.push(`type = ANY($${paramIndex++})`);
      params.push(item.eventTypes);
    }
    if (item.tags.length > 0) {
      const prefix = parts.length > 0 ? " AND " : "";
      parts.push(`${prefix}tags @> $${paramIndex++}::text[]`);
      params.push(flatTagStrings(item.tags));
    }
    if (parts.length > 0) clauses.push(`(${parts.join("")})`);
  }

  const orClause = clauses.length > 0 ? `(${clauses.join(" OR ")})` : "";

  let whereSql = "";
  if (positionClause && orClause) whereSql = ` WHERE ${positionClause} AND ${orClause}`;
  else if (positionClause) whereSql = ` WHERE ${positionClause}`;
  else if (orClause) whereSql = ` WHERE ${orClause}`;
  return { whereSql, params };
};

// Is there at least one event matching the query? The database stops at the first match: no rows are fetched, ordered or built.
export const existsEvents = (sql: SqlClient.SqlClient, query: Query): Effect.Effect<boolean, SqlError> =>
  Effect.gen(function* () {
    const { whereSql, params } = whereOf(query, { position: 0n, occurredAt: null, transactionId: "0" });
    const rows = yield* sql.unsafe<{ found: boolean }>(`SELECT EXISTS (SELECT 1 FROM crablet_events${whereSql}) AS found`, params);
    return rows[0]!.found;
  });

// A row of `readEvents`: the statement's snapshot, and an event, or no event (all its columns null) when nothing matched.
// A row of the read: an event with the snapshot beside it, or, when nothing matched, the one row that carries only the snapshot (every event
// column null, from the LEFT JOIN).
type ReadRow = (StoredEventRow & { readonly snapshot: string }) | ({ readonly snapshot: string } & { readonly [K in keyof StoredEventRow]: null });
const isEventRow = (row: ReadRow): row is StoredEventRow & { readonly snapshot: string } => row.event_id !== null;

// Reads the events matching a query after a position, and the snapshot the read was taken in, in ONE statement (ADR-0048, status update): in read
// committed, every function of a statement sees the statement's own snapshot, so `pg_current_snapshot()` here is exactly what the read could see, and
// it costs no round trip of its own. The LEFT JOIN keeps the snapshot when no event matches (one row, its event columns null).
export const readEvents = (
  sql: SqlClient.SqlClient,
  query: Query,
  after: LogPosition
): Effect.Effect<{ readonly snapshot: ReadSnapshot; readonly rows: ReadonlyArray<StoredEventRow> }, SqlError> =>
  Effect.gen(function* () {
    const { whereSql, params } = whereOf(query, after);

    const sqlText =
      // transaction_id is xid8, which the Postgres client has no codec for: it is read as text, and the rows are sorted by the real xid8 (`sort_xid`),
      // which is not returned.
      "SELECT s.snapshot, e.event_id, e.type, e.tags, e.data, e.transaction_id, e.position, e.occurred_at, e.correlation_id, e.causation_id, e.metadata, e.settled " +
      "FROM (SELECT pg_current_snapshot()::text AS snapshot) s LEFT JOIN LATERAL (" +
      "SELECT event_id::text AS event_id, type, tags, data, transaction_id::text AS transaction_id, position, occurred_at, correlation_id, causation_id, metadata, " +
      "(transaction_id < pg_snapshot_xmin(pg_current_snapshot())) AS settled, crablet_events.transaction_id AS sort_xid " +
      `FROM crablet_events${whereSql}) e ON true ORDER BY e.sort_xid, e.position ASC`;
    const rows = yield* sql.unsafe<ReadRow>(sqlText, params);
    return { snapshot: ReadSnapshotNS.fromText(rows[0]!.snapshot), rows: rows.filter(isEventRow) };
  });

// One page of the events matching a query after a cursor, for a paged read (ADR-0050): only events whose transaction had finished (below the
// snapshot's xmin), in (transaction_id, position) order, at most `limit`. An event that becomes visible later has an xid at or above that xmin, so it
// sorts after every event of the page: a reader that resumes from the page's last event never skips one. The pollers fetch the same way.
export const queryPage = (
  sql: SqlClient.SqlClient,
  query: Query,
  after: LogPosition,
  limit: number
): Effect.Effect<ReadonlyArray<StoredEventRow>, SqlError> =>
  Effect.gen(function* () {
    const { whereSql, params } = whereOf(query, after);
    const settled = "crablet_events.transaction_id < pg_snapshot_xmin(pg_current_snapshot())";
    const sqlText =
      "SELECT event_id::text AS event_id, type, tags, data, transaction_id::text AS transaction_id, position, occurred_at, correlation_id, causation_id, metadata " +
      `FROM crablet_events${whereSql === "" ? ` WHERE ${settled}` : `${whereSql} AND ${settled}`} ` +
      `ORDER BY crablet_events.transaction_id, position ASC LIMIT $${params.length + 1}`;
    return (yield* sql.unsafe<StoredEventRow>(sqlText, [...params, limit])) as ReadonlyArray<StoredEventRow>;
  });

