# ADR-0060: Every wait on the database has a limit

## Status

**Proposed** (2026-12-23). Nothing built. The maintainer approved the four choices marked "(approved)" below on the same day; the record is accepted when
the checks in "Before accepting" pass.

## Context

A statement can wait for a lock, run for too long, wait for a free connection, or be sent on a connection that no longer answers. Some of these waits have a
limit today and some have none:

| Part | Today |
|---|---|
| The leader's lock session | checks bounded by `verifyTimeout` (2 s); the server ends a silent session after `serverIdleTimeout` (15 s, [ADR-0045](0045-a-leader-session-ends-itself-when-the-leader-goes-silent.md)) |
| Outbox, deadlines | 30 s for one publish or one firing ([ADR-0036](0036-outbox-delivery-event-id-timeout-and-partial-progress.md), [ADR-0043](0043-a-deadline-is-an-event-in-the-log.md)) |
| A view's batch, an automation's event | none |
| The poller's own reads (status, cursor, events), in every module | none |
| A command | none; only a `Conflict` and a deadlock are retried |
| A free connection from the pool | none unless the application sets `acquireTimeout` |
| The command API | a timeout is a `SqlError`, answered with the generic 500 |

A hung batch is the worst of these: the leader's heartbeat runs on another session and keeps passing, so nothing fails and nobody takes over. It is the
problem ADR-0036 solved for a publish.

**What the driver does** (read in `@effect/sql-pg` 4.2.0 and `effect` 4.2.0, not measured here):

- `lock_timeout` (SQLSTATE 55P03) arrives as `LockTimeoutError`, `statement_timeout` (57014) as `StatementTimeoutError`. Either one, on a statement of a
  command, leaves its transaction rolled back.
- Interrupting a statement sends a cancel request and waits for the connection to drain, up to 5 s for each; a connection that does not confirm is retired.
- `BEGIN`, `COMMIT` and `ROLLBACK` run uninterruptibly. An `Effect.timeout` around a transaction does not return while one of them waits on a silent connection.
- `keepAlive` is not a query timeout: its probes run only while no sent data awaits acknowledgement.

## Decision

1. **The server's limits are the operator's, and documented.** `configure.md` recommends `lock_timeout`, `statement_timeout` and
   `idle_in_transaction_session_timeout` on the application's role, and `acquireTimeout` on the pool. The framework does not set the server settings, for
   the reason it does not set the last one today: a pooler may refuse startup parameters it does not know. `lock_timeout` stays above `deadlock_timeout`
   (1 s by default), so a deadlock is still reported as one. Migrations run under another role.

2. **A view's batch and an automation's event have a limit, on by default: 30 s** (approved).
   - Views: `batchTimeoutMs`, around the projector's handling of the batch.
   - Automations: `eventTimeoutMs`, around one event: its `decide` and the commands it decided. `decide` can hang as well as a command.
   - Each is an option of its module, like `publishTimeoutMs` and `fireTimeoutMs`, not of the shared `PollingConfig`: the outbox and the deadlines would
     otherwise be given a setting they do not use.

3. **A handler's timeout is a handler error and counts toward `maxErrors`** (approved). The limit is therefore inside the handler: the engine records only
   what the handler fails with, and a timeout around the batch's transaction would not be recorded. A view's batch is rolled back and its cursor does not
   move. An automation's batch is delivered again; a command that had committed is answered by its `idempotentBy` or the backstop
   ([ADR-0035](0035-the-same-trigger-cannot-append-the-same-request-twice.md)).

4. **The engine limits its own reads, for every module.** Status, registration, cursor and fetch happen before the handler, so no module's option reaches
   them. A read that takes too long fails the tick and is tried again at the next poll. It does not count toward `maxErrors`: no handler failed.

5. **The executor retries a `LockTimeoutError`** (approved), within the command's `retries`, each time in a fresh transaction. When the retries run out the
   caller gets the original `SqlError`, **not** a `Conflict` as a deadlock gives: the decision was not stale, and the API must be able to tell the two apart.
   A `StatementTimeoutError` is not retried (it would add load to a database that is already slow), nor is a `ConnectionError` (its `COMMIT` may have been
   applied).

6. **The command API answers a lock or statement timeout with 503 and `Retry-After`** (approved). Every other `SqlError` stays a 500. That includes a full
   pool: it arrives as a `ConnectionError`, as a lost `COMMIT` does, and the API must not suggest that both are equally safe to repeat.

A command gets no total limit by default. An application that wants one uses `Effect.timeout`, and repeats the command only under the same idempotency key.

## Consequences

- **An upgrade can fail what used to pass.** A view batch or an automation event that takes more than 30 s now fails. The upgrade note says so, and how to
  raise the limit or lower `batchSize`.
- **A database that is slow for long can stop a processor.** Ten timeouts in a row, a little over 5 minutes with the defaults, mark it `FAILED`, and an
  operator resumes it.
- **`lock_timeout` applies to each lock**, and one append can take several. The bound of an append is about `statement_timeout x (retries + 1)`: 60 s with
  15 s and the default 3 retries, longer than many HTTP clients wait.
- **The limits are not exact.** Cancelling a statement can add several seconds.
- **The HTTP contract changes**: a new response on every command endpoint, so the descriptions in `docs/api/` are regenerated.

### Not covered: a `COMMIT` on one silent connection

When the whole network of a pod is cut, its leader is lost too and another instance takes over. When only one connection goes silent, a `COMMIT` or
`ROLLBACK` on it can still wait for the operating system to give up, in the views and, in the same way, in the outbox and the deadlines. The checks below
measure it. If it matters, the engine can stop waiting without interrupting, as `Leader.ts` does (`within`): for a view that should be safe, because its
cursor moves only from where the batch started ([ADR-0032](0032-the-cursor-moves-only-from-where-its-batch-started.md)).

## Before accepting

- **Server and pool limits:** a held lock, a slow statement and a full pool each fail in time, leave no event, and leave the client usable.
- **Views:** a hung batch is rolled back, its cursor stays, the error is counted, and the other views go on.
- **Automations:** a hung `decide` and a hung command both time out; a command that committed before the timeout is not applied twice.
- **The engine's reads:** a hung read ends the tick, does not count as an error, and the next poll works.
- **Commands:** a lock timeout is retried and succeeds; with the retries used up, the error is still a `LockTimeoutError`.
- **HTTP:** 503 with `Retry-After` for the two timeouts, 409 for a conflict, 500 for a full pool.
- **One silent connection**, cut by a proxy as in `leader-partition.test.ts`: how long a view's batch waits in a statement and in its `COMMIT`.

## Alternatives considered

- **One `batchTimeoutMs` in `PollingConfig`.** One setting for every module, but the outbox and the deadlines already have theirs, and for an automation the
  unit that can be repeated is an event.
- **A limit around the whole tick.** It would cover the reads, the handler and the cursor at once, but it could not say which of them failed, so it could not
  decide what counts toward `maxErrors`, and it would still wait for `COMMIT`.
- **`Effect.timeout` in the executor for every command.** The caller could not tell whether the command had committed, by default and without asking for it.
- **Turning a lock timeout into a `Conflict`.** The simplest change, but it answers 409 for a decision that was never stale.
- **`transaction_timeout`** (Postgres 17 and later). It bounds a whole transaction on the server, but ends the session. To be weighed if the limits above are
  not enough.
