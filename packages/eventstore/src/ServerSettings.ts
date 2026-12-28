import { Data, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { waitAtMost } from "./WaitLimit.ts";

// A pod cut off in the middle of a transaction (a command's, a view batch's: a silent partition, no FIN, no RST) leaves its server session idle in
// transaction, and no view, automation, publisher or deadline gets past an open transaction (no event is delivered while an older transaction is open:
// that is what makes "no event is skipped" true). They all wait until the server ends that session: after `idle_in_transaction_session_timeout`, or,
// with it at 0 (off, Postgres's default), when its TCP keepalives give up, minutes with a managed database's settings. A very long one is as good as none: AWS
// documents 24 hours as Aurora's default. Measured in views/test/integration/zombie-transaction.test.ts. The leader's own session ends itself (ADR-0045);
// this is every other session.
//
// The setting belongs on the server (a parameter group, or `ALTER ROLE`), not in the connection's startup parameters: a pooler such as PgBouncer
// refuses startup parameters it does not know. So the framework does not set it; it refuses to work without it (ADR-0060).
export class IdleInTransactionTimeoutOff extends Data.TaggedError("IdleInTransactionTimeoutOff")<{ readonly message: string }> {}

export class IdleInTransactionTimeoutTooLong extends Data.TaggedError("IdleInTransactionTimeoutTooLong")<{ readonly message: string; readonly settingMs: number }> {}

// How long one vanished pod may hold up every delivery, at the most. 15 s is what to start from; this leaves room for an operator's reasons, not for a default
// nobody chose.
const LONGEST_MS = 5 * 60_000;

const HOW =
  "Set it on the server, 15s to start from (in the parameter group, or ALTER ROLE <app> SET idle_in_transaction_session_timeout = '15s'), and start again; see docs/guides/operate/configure.md.";
const OFF =
  "idle_in_transaction_session_timeout is 0 (off), and Crablet does not start without it: a pod cut off in the middle of a transaction would stall every view, automation, publisher and deadline until the server ends its session, minutes with TCP keepalives. " + HOW;
const tooLong = (ms: number) =>
  `idle_in_transaction_session_timeout is ${ms / 1_000} s, and Crablet does not start with more than ${LONGEST_MS / 1_000} s: a pod cut off in the middle of a transaction would stall every view, automation, publisher and deadline for up to that long. ${HOW}`;

const READ_WITHIN_MS = 5_000;

// The clients whose setting was read and is on. `Crablet.layer` checks its own client as it is built, so its modules find it here; a module on a client built
// another way checks it when it first tries for its lock. Only a good answer is kept: with the setting refused, or not read, the next attempt reads again.
const checked = new WeakMap<SqlClient.SqlClient, true>();

// Reads the setting the application's sessions run with (the server's, a role's, or a startup parameter's) and fails if it is off or longer than 5 minutes. A read that fails, or does
// not answer in time, is a `SqlError`: it says nothing about the setting.
export const requireIdleInTransactionTimeout = (sql: SqlClient.SqlClient): Effect.Effect<void, IdleInTransactionTimeoutOff | IdleInTransactionTimeoutTooLong | SqlError> =>
  Effect.suspend(() => {
    if (checked.has(sql)) return Effect.void;
    return waitAtMost(
      READ_WITHIN_MS,
      "reading idle_in_transaction_session_timeout",
      // in milliseconds; `current_setting` would say `15s` or `1d`
      sql<{ readonly ms: number }>`SELECT setting::int AS ms FROM pg_settings WHERE name = 'idle_in_transaction_session_timeout'`
    ).pipe(
      Effect.catchTag("DatabaseWaitTimedOut", (cause) => Effect.fail(new SqlError({ reason: new ConnectionError({ cause, message: cause.message }) }))),
      Effect.flatMap((rows): Effect.Effect<void, IdleInTransactionTimeoutOff | IdleInTransactionTimeoutTooLong> => {
        const ms = rows[0]?.ms ?? 0;
        if (ms === 0) return Effect.fail(new IdleInTransactionTimeoutOff({ message: OFF }));
        if (ms > LONGEST_MS) return Effect.fail(new IdleInTransactionTimeoutTooLong({ message: tooLong(ms), settingMs: ms }));
        return Effect.sync(() => void checked.set(sql, true));
      })
    );
  });
