// A point in the global event log: `position` is the event's sequence number, `transactionId` the
// Postgres transaction that appended it. There are no per-entity streams in this framework, so this
// is a position in the ONE shared log (what `load` returns and what an append condition compares
// against: "fail if anything matching this query appeared after position N"). A transaction id of "0" is no transaction: the start of the
// log, or a bound by position alone; it is never null, so "no transaction" has one spelling, as in `LogPoint`.
export interface LogPosition {
  readonly position: bigint;
  readonly occurredAt: Date | null;
  readonly transactionId: string;
}

// A plain function that throws does the validation - there's no
// constructor to hook into for a plain `interface`, so validation just lives in the one factory
// function every caller is expected to go through. This throw is a genuine (uncaught, defect-style)
// exception, not an Effect failure - LogPosition values are constructed synchronously outside
// any Effect, so there's no typed error channel to put it in.
export const of = (position: bigint, occurredAt: Date, transactionId: string): LogPosition => {
  if (position < 0n) throw new Error("LogPosition cannot be negative");
  // "0" is no transaction, which only the start of the log has. A later point needs the transaction that appended its event: with "0" a read
  // would compare by position alone and an append condition by the pair, where every real transaction is after 0, so the two would disagree.
  if (transactionId === "0" && position > 0n) throw new Error("LogPosition after the start needs its event's transaction id, not \"0\"");
  return { position, occurredAt, transactionId };
};

export const zero = (): LogPosition => ({ position: 0n, occurredAt: new Date(0), transactionId: "0" });

// The earlier of two cursors, in the order the append condition uses: (transaction_id, position) when both carry a transaction id, else position.
// The later of two positions, in the same order as `earliest`.
export const latest = (a: LogPosition, b: LogPosition): LogPosition => (earliest(a, b) === a ? b : a);

export const earliest = (a: LogPosition, b: LogPosition): LogPosition => {
  const ax = a.transactionId, bx = b.transactionId;
  // Stryker disable next-line ConditionalExpression,LogicalOperator: a transaction id "0" comes only with position 0 (`of`), which sorts first in either order.
  const useXid = ax !== "0" && bx !== "0" && BigInt(ax) !== BigInt(bx);
  // Stryker disable next-line EqualityOperator: `useXid` holds only when the two ids differ, so `<` and `<=` give the same answer here.
  if (useXid) return BigInt(ax) < BigInt(bx) ? a : b;
  return a.position <= b.position ? a : b;
};
