# ADR-0060: Every wait on the database has a limit

## Status

**Accepted** (2026-12-25; proposed 2026-12-23, revised 2026-12-24 with what the tests measured). All nine decisions are built, and merged on 2026-12-28.
Below, "today" is the code before this record, and "the prototype" is what became the implementation.

The maintainer approved some choices one by one on 2026-12-23 and 2026-12-24, as marked, and the rest with this record.

## Context

A statement can wait for a lock, run for too long, wait for a free connection, or be sent on a connection that no longer answers. Some of these waits have a
limit today and some have none:

| Part | Today |
|---|---|
| The leader's lock session | checks bounded by `verifyTimeout` (2 s); the server ends a silent session after `serverIdleTimeout` (15 s, [ADR-0045](0045-a-leader-session-ends-itself-when-the-leader-goes-silent.md)) |
| Outbox, deadlines | 30 s for one publish or one firing's command ([ADR-0036](0036-outbox-delivery-event-id-timeout-and-partial-progress.md), [ADR-0043](0043-a-deadline-is-an-event-in-the-log.md)); recording the firing has none |
| A view's batch, an automation's event | none |
| The poller's own statements (status, cursor, events, errors), in every module | none |
| A command | none; only a `Conflict` and a deadlock are retried |
| A free connection from the pool | none unless the application sets `acquireTimeout` |
| Closing the pool | none: it waits until every connection was given back |
| The command API | a timeout is a `SqlError`, answered with the generic 500 |

A hung batch is the worst of these: the leader's heartbeat runs on another session and keeps passing, so nothing fails and nobody takes over. It is the
problem ADR-0036 solved for a publish.

### What the tests showed

The scenarios and their results are in [the plan of the resilience tests](../history/plans/resilience-tests.md). The numbers are from one laptop, with limits of 1 to 2 s
instead of the defaults. **Consistency held in every scenario**, with the prototype and without it: what fails today is that the work goes on.

| Fault | Today | With the prototype |
|---|---|---|
| One connection goes silent (30 places) | 28 of the 30 fail: the processor stays stuck, or the caller's own `Effect.timeout` does not return | All 30 work again, after 3 to 6 s; `stop` takes under 1 s; a caller with a timeout of 1 s is answered within 3 s |
| A long lock or slow statement, with the server's limits set | The processor is marked `FAILED`, and stays stopped when the database is well again | Nothing is counted; it goes on by itself |
| `SIGTERM` while a `COMMIT` gets no answer | The process does not exit and keeps the lock: no other process leads in 20 s | It exits after 7 s; the other works after 2.2 to 2.8 s |
| `SIGTERM` with the whole network of the process cut | Not measured | It exits after 5 or 10 s; the other works after 2.2 to 2.7 s |
| Postgres stops, crashes, or is away for 60 s | Not measured | Commands work again 0.4 s after it is back, and everything within 1 s; through PgBouncer after about 15 s, its default `server_login_retry` (1 s when that is set to 1 s) |

Random histories (group K) ran with the prototype only: 422 runs of many clients over a few wallets, most of them while locks, sessions, connections, processes or
Postgres failed. No consistency rule was broken. The same checker found each of eight breaks made on purpose, ten times out of ten.

Each row was repeated ten times with the prototype. The row of Postgres was repeated six times. "Today" is one run for `SIGTERM`; "stuck" is no recovery in 11 s, and in 40 s in one longer run.

**Why a timeout alone is not a limit.** `Effect.timeout` interrupts, and then waits until the interruption has ended:

- a plain statement ends after the 5 s the driver waits for the answer to its cancel request;
- `BEGIN`, `COMMIT`, `ROLLBACK` and the savepoint statements run uninterruptibly in the driver. On a silent connection that wait ends only when the operating
  system gives the connection up: minutes (about 15 with Linux's default settings). Half of the 30 places are of this kind.

`keepAlive` is not a query timeout: its probes run only while no sent data awaits acknowledgement.

## Decision

1. **The server's limits are the operator's, and one of them is required** (approved 2026-12-24).
   - **Required: `idle_in_transaction_session_timeout`**, 15 s to start from. Leaving a silent connection frees the caller, not the server: the transaction stays
     open there, and holds back the delivery of every event after it, to every processor. In a run with this setting off, most scenarios did not recover.
   - **An application refuses to start when it is off**: `Crablet.layer` fails with `IdleInTransactionTimeoutOff`, in a process that only runs commands too, since
     its transactions hold back everybody's delivery. A module on a client built another way does not lead, and logs why. The error says how to set it. Only a
     value that was read and is 0 refuses: a database that does not answer stays a `SqlError`. There is no version 1 yet, so no released
     application is broken by it.
   - **It refuses more than 5 minutes too**, with `IdleInTransactionTimeoutTooLong` (approved 2026-12-28). AWS documents 24 hours as the default of Aurora
     PostgreSQL, so an application there started with a setting that was on and protected nothing. The limit is a choice, not a measurement: 20 times
     the recommended 15 s, for an operator's own reasons.
   - Recommended on the application's role: `lock_timeout` and `statement_timeout`, and `acquireTimeout` on the pool. `lock_timeout` stays above
     `deadlock_timeout` (1 s by default), so a deadlock is still reported as one. Migrations run under another role.
   - The framework does not set the server settings, for the reason it does not set them today: a pooler may refuse startup parameters it does not know.

2. **A view's batch and an automation's event have a limit, on by default: 30 s** (approved).
   - Views: `batchTimeoutMs`, around the projector's handling of the batch. The transaction around it (its `BEGIN`, cursor and `COMMIT`) is waited for at most
     `batchTimeoutMs + databaseTimeoutMs`.
   - Automations: `eventTimeoutMs`, around one event: its `decide` and the commands it decided. `decide` can hang as well as a command.
   - Deadlines: recording a firing gets the existing `fireTimeoutMs`, as its command has.
   - Each is an option of its module, like `publishTimeoutMs` and `fireTimeoutMs`, not of the shared `PollingConfig`: the outbox and the deadlines would
     otherwise be given a setting they do not use.

3. **A handler's own timeout counts toward `maxErrors`** (approved); **a lock or statement timeout of the server does not**.
   - The first may be the handler's fault: a `decide` or a projector that hangs. The limit is therefore inside the handler, where the engine records what fails.
     A view's batch is rolled back and its cursor does not move. An automation's batch is delivered again; a command that had committed is answered by its
     `idempotentBy` or the backstop ([ADR-0035](0035-the-same-trigger-cannot-append-the-same-request-twice.md)).
   - The second says that the database is late. Counting it made `lock_timeout`, set to guard the commands, stop the processors for good. The batch is tried
     again for as long as it takes, and the lag shows it. The engine knows it by the `SqlError`: a handler that wraps it in an error of its own is counted.

4. **The engine limits its own statements, for every module: `databaseTimeoutMs`, 15 s**. Status, registration, cursor, fetch and the error
   count are outside the handler, so no module's option reaches them. Every module uses it, so it belongs to `PollingConfig`. One that takes too long fails the
   tick, and the next poll tries again. It does not count toward `maxErrors`: no handler failed.

5. **The executor retries a `LockTimeoutError`** (approved), within the command's `retries`, each time in a fresh transaction. When the retries run out
   the caller gets the original `SqlError`, **not** a `Conflict` as a deadlock gives: the decision was not stale, and the API must be able to tell the two apart.
   In an automation's event or a deadline's command it is retried only while the handler's limit leaves time for another attempt, taken to need a quarter more than
   the last (approved 2026-12-25). Otherwise the handler's timeout would end it, and that counts toward `maxErrors` where the lock timeout does not (decision 3).
   A `StatementTimeoutError` is not retried (it would add load to a database that is already slow), nor is a `ConnectionError` (its `COMMIT` may have been
   applied).

6. **The command API answers a lock or statement timeout with 503 and `Retry-After`** (approved). Every other `SqlError` stays a 500. That includes a
   full pool: it arrives as a `ConnectionError`, as a lost `COMMIT` does, and the API must not suggest that both are equally safe to repeat.

7. **A wait can be left**. An interrupted wait gets 2 s to end by itself, which is ample for a healthy database to cancel and roll back. After that the
   caller goes on, and the transaction ends in the background. The limits above, `stop` and the command executor all use it, so a caller's `Effect.timeout`
   returns. **What is left behind may still commit**, so only what is safe to do again is left:
   - a view's batch: its cursor moves in the same transaction, and only from where the batch started
     ([ADR-0032](0032-the-cursor-moves-only-from-where-its-batch-started.md));
   - a command: its outcome is not known to the caller, who repeats it only under the same idempotency key.

8. **Closing the pool is waited for at most 5 s**, in `Crablet.layer`, for its pool and for the separate pool of the session connections. After that it logs a
   warning and goes on. Under `NodeRuntime.runMain` a process that was asked to stop then exits, and its connections end with it.

9. **A connection whose server does not answer ends itself** (approved 2026-12-24; its default, 60 s, 2026-12-25). `Crablet.layer` gives the driver a socket that closes when
   something was sent and nothing came back for `answerTimeoutMs`, **60 s** by default. The statement fails with a `ConnectionError`, and the pool has its place
   back. It applies to the pool and to the session connections, in the clear and over TLS. An idle connection, or one that listens, is not affected.
   - **Why:** a wait that was left (decision 7) frees the caller, not the connection. Measured (C03, C04): when every connection of a pool had gone silent at a
     `COMMIT`, all commands and modules of the process stood still, and its leader, whose own session still worked, kept the lock. With the default pool of 10 and
     Linux's default settings that lasts about 15 minutes. With this limit at 2 s, six connections in a row, twice what the pool could spare, did not stop the view.
   - **The limit is on the answer, not on the acknowledgement**: Node does not offer `TCP_USER_TIMEOUT`. So it must be longer than the longest statement, and above
     `statement_timeout`. `"off"` is for a process with statements that have no bound, such as a report.

**A command gets no total limit by default** (approved 2026-12-24). An application that wants one uses `Effect.timeout`, which now returns, and treats the outcome
as unknown.

## Consequences

- **Every database an application runs on needs `idle_in_transaction_session_timeout`**, a developer's and a test's included. The
  examples' compose files, the kind lab and the test databases set it.
- **No statement may take longer than `answerTimeoutMs`.** One that does is cut off though the server is well, a command's wait for a lock included. That is a limit on
  a statement, not on a command: a command has several statements, and retries.
- **On a silent connection, a command whose caller has no timeout waits for `answerTimeoutMs`**, an HTTP request included, and then fails with a `ConnectionError`.
- **An upgrade can fail what used to pass.** A view batch or an automation event that takes more than 30 s now fails. The [upgrade notes](../guides/operate/upgrade-notes.md) say so, and how to
  raise the limit or lower `batchSize`.
- **A handler that is slow for long can still stop its processor.** Ten of its own timeouts in a row, a little over 5 minutes with the defaults, mark it
  `FAILED`, and an operator resumes it. A slow database with no `statement_timeout` ends here too: the engine cannot tell the two apart.
- **A statement that is always too slow for `statement_timeout` is tried for ever.** Nothing marks the processor `FAILED`: the lag is the only sign, so it needs
  an alert.
- **`lock_timeout` applies to each lock**, and one append can take several. With decision 5, the bound of an append is about
  `statement_timeout x (retries + 1)`: 60 s with 15 s and the default 3 retries. That is longer than many HTTP clients wait.
- **One attempt can still outlast a handler's limit**: the first, or one that waits for more locks than the attempt before it. It then ends by the handler's
  timeout, and counts. So `lock_timeout` belongs well below `eventTimeoutMs` and `fireTimeoutMs`.
- **The limits are not exact.** Leaving a wait adds up to 2 s. With the defaults a view's batch is left after 47 s at most.
- **A connection that was left takes a place in the pool for up to `answerTimeoutMs`.** Enough of them within that time still use the pool up, for that long.
- **A program that ends without a signal and without `process.exit`** stays for up to that long too.
- **The HTTP contract changes**: a new response on every command endpoint, so the descriptions in `docs/api/` are regenerated.

## What was checked

| Check | State |
|---|---|
| A held lock, a slow statement and a full pool each fail in time and leave no event | Done (L01 to L03) |
| The same under a view, an automation and a deadline: nothing is counted, and it goes on by itself | Done (L04 to L12) |
| One silent connection, in every kind of statement, for commands, all four modules and the engine's own statements | Done (S01 to S30) |
| A real process killed, stopped or frozen, with a silent `COMMIT` too | Done (P01 to P08) |
| A request that is repeated during and after a fault is done once | Done (I01 to I10), before the prototype; they also pass with it, in the full suite |
| A projector or a `decide` that never ends, with no database involved, and healthy work that is slower than its limit | Done (H01 to H03). A view's batch that is always slower than its limit stops the view |
| `idle_in_transaction_session_timeout` off, and one connection after another going silent until the pool is empty | Done (C01 to C04). Without decision 9 the process stands still; with it, it goes on by itself |
| Postgres restarts, crashes, or is away for 60 s | Done (D01 to D06) |
| Random histories from many clients, checked against the consistency rules, faults included | Done (K01 to K16). One `500` before any fault, in one run, is not explained; it did not come back in 70 runs |
| An application does not start with the required setting off, and starts once it is set | Done |
| Nor with more than 5 minutes, in whatever unit it was set | Done, on a local Postgres; not tested on AWS |
| A lock timeout is retried and succeeds; with the retries used up the error is still a `LockTimeoutError` | Done. The time left is checked too: without that rule, the same tests see the automation and the deadlines processor stop |
| HTTP: 503 with `Retry-After` for the two timeouts, 409 for a conflict, 500 for a full pool | Done, also through the derived client; with nothing applied after a 503 |

## Alternatives considered

- **Only warning when `idle_in_transaction_session_timeout` is off**, as today. It breaks nobody, but a warning is easy to miss, and without the setting the
  limits here do not hold.
- **Refusing only 0**, as first built. A default of 24 hours passes, and a vanished pod's transaction then lasts until TCP gives the connection up.
- **One `batchTimeoutMs` in `PollingConfig`.** One setting for every module, but the outbox and the deadlines already have theirs, and for an automation the
  unit that can be repeated is an event.
- **Only a limit on the handler**, as this record first proposed. It covers the plain statements, 15 of the 30 places, and none of the uninterruptible ones.
- **A limit around the whole tick.** It would cover the reads, the handler and the cursor at once, but it could not say which of them failed, so it could not
  decide what counts toward `maxErrors`.
- **Counting a lock or statement timeout toward `maxErrors`**, as this record first implied. A processor stops for good over a fault that has passed.
- **`Effect.timeout` in the executor for every command.** The caller could not tell whether the command had committed, by default and without asking for it.
- **Turning a lock timeout into a `Conflict`.** The simplest change, but it answers 409 for a decision that was never stale.
- **A leader that gives its lock up when its pool has no connection**, instead of decision 9. Another process takes the modules over, but this one's commands stay
  without a connection.
- **`transaction_timeout`** (Postgres 17 and later). It bounds a whole transaction on the server, but ends the session, and a client whose connection is silent
  does not hear of it. To be weighed if the limits above are not enough.
