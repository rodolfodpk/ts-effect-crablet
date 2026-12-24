# Resilience tests: guarantees, time bounds and scenarios

**Status:** proposed (2026-12-23), for the maintainer's review. No test of this plan is written yet.

ADR-0060 (proposed, on the local branch `adr/query-timeouts`) puts a limit on every wait on the database. The maintainer decided that it does not go on
without exhaustive tests. This page says what "exhaustive" means here: a closed list of 63 scenarios, what each must show, and what is left out and why.
It comes before the tests, so that a result cannot choose its own criterion.

## What must hold

In every scenario, whatever fails:

| Part | Guarantee |
|---|---|
| A command that was answered "done" | Its events are in the log, once. |
| A command that was answered with an error of its own (a refusal, a conflict, a lock or statement timeout) | None of its events is in the log. |
| A command whose answer was lost | Not known: its events are there once or not at all. Repeated under the same idempotency key, they are there once. |
| A view | Each event is applied exactly once, in log order. |
| An automation | `decide` and its command may run again; the command's events are in the log once. |
| A deadline | Its command's events are in the log once, and there is one `DeadlineFired`. |
| The outbox | Each event is published **at least** once. A repeat is allowed; the test reports how many there were. |
| The engine | No event is skipped. Only a failure of the handler counts toward `maxErrors`. |
| Leadership | One session at most holds a module's lock. An old leader that comes back moves no cursor; the outbox may publish a batch again. |
| The rest of the process | The other processors go on, and the pool gives connections again once the fault ends. |

One wait is by design: no event is delivered while an older write transaction is open. When a fault leaves one open on the server, every processor waits
until `idle_in_transaction_session_timeout` ends it, so "the others go on" is measured from then.

## Time bounds

What an operator should be able to rely on, with the default settings and `idle_in_transaction_session_timeout` at 15 s. These are proposals, not
measurements.

| Bound | Proposed | Why |
|---|---|---|
| A processor works again after one connection goes silent | 60 s | A 30 s limit on the handler, 15 s for the driver's cancel and the leadership checks, and a margin |
| `stop`, whatever the state of the connections | 20 s | Below the 30 s Kubernetes waits before `SIGKILL` |
| Another process leads after `SIGKILL` | 10 s | The 5 s retry interval, and a margin |
| Another process leads after a process freezes (`SIGSTOP`) | 30 s | The 15 s lease, the retry interval, and a margin |
| Everything works again after Postgres is back | 30 s | Reconnecting, the retry interval, and the poll's backoff (10 s) |
| A command's caller gets an answer when the connection is silent | **open** | Whether the framework should bound this is a decision to take with the results |

The tests use shorter settings and the same arithmetic, so that they take seconds. A test asserts an upper bound with slack, never an exact time.

## The scenarios

"Today" is what is known of the code as it is. **Measured** comes from the experiments of 2026-12-23, one or two runs each, on a laptop. *Expected* comes
from reading the code, and may be wrong. A dash means not known.

### S. One connection goes silent (30)

No FIN and no RST: the packets of one connection stop, and every other connection works, the leader's included. So nobody takes over.

| | Part | Silent at | Today |
|---|---|---|---|
| S01 | Command, its caller using `Effect.timeout` | `BEGIN` | *Expected: the timeout does not return* |
| S02 | | a statement | – |
| S03 | | the `COMMIT`, which never arrives | **Measured: a 2 s timeout had not returned after 15 s** |
| S04 | | the answer to the `COMMIT` | *Expected: as S03* |
| S05 | | the `ROLLBACK` after a refusal | – |
| S06 | View, a plain projector | `BEGIN` | *Expected: stuck* |
| S07 | | the projector's statement | **Measured: stuck; `stop` takes 5 s** |
| S08 | | the cursor's move | *Expected: stuck* |
| S09 | | the `COMMIT`, which never arrives | **Measured: stuck; `stop` does not end** |
| S10 | | the answer to the `COMMIT` | **Measured: stuck; `stop` does not end** |
| S11 | | the `ROLLBACK` after the projector failed | – |
| S12 | View, `makeTransactionalViewProjector` | `RELEASE SAVEPOINT` | **Measured with a limit in the handler: stuck all the same** |
| S13 | | `ROLLBACK TO SAVEPOINT` | – |
| S14 | Automation | a read of `decide` | *Expected: stuck* |
| S15 | | a statement of its command | *Expected: stuck* |
| S16 | | its command's `COMMIT`, which never arrives | *Expected: stuck* |
| S17 | | the answer to that `COMMIT` | *Expected: stuck* |
| S18 | | the cursor's move | *Expected: stuck* |
| S19 | Deadline | a statement of its command | *Expected: ends at `fireTimeoutMs`* |
| S20 | | the answer to its command's `COMMIT` | *Expected: stuck, `fireTimeoutMs` or not* |
| S21 | | a statement that records the firing | *Expected: stuck* |
| S22 | | the firing's `COMMIT`, which never arrives | *Expected: stuck* |
| S23 | | the answer to the firing's `COMMIT` | *Expected: stuck* |
| S24 | Outbox | the cursor's move, after the publish | *Expected: stuck* |
| S25 | Engine, on a view | reading the status | *Expected: stuck* |
| S26 | | registering the processor | *Expected: stuck* |
| S27 | | reading the cursor | *Expected: stuck* |
| S28 | | fetching the events | *Expected: stuck* |
| S29 | | recording an error | *Expected: stuck* |
| S30 | | resetting the error count | *Expected: stuck* |

### L. The database answers late (12)

The server's `lock_timeout` and `statement_timeout`, and the pool's `acquireTimeout`, are set.

| | Part | Another session holds a lock | A slow statement | A full pool |
|---|---|---|---|---|
| L01–L03 | Command | **Measured: `LockTimeoutError`** | **Measured: `StatementTimeoutError`** | **Measured: `ConnectionError`** |
| L04–L06 | View | – | – | – |
| L07–L09 | Automation | – | – | – |
| L10–L12 | Deadline | – | – | – |

L01–L03 exist as `wait-limits.test.ts` on the branch `docs/query-timeouts`, and are brought over.

### P. A real process is signalled (8)

Two operating-system processes run the same module against one database, under load. The signal goes to the leader.

| | Signal | Expected |
|---|---|---|
| P01, P02 | `SIGKILL` in the middle of a batch (views, automations) | The other leads within the bound |
| P03, P04 | `SIGTERM` in the middle of a healthy batch | The process exits by itself; the lock is free at once |
| P05, P06 | `SIGTERM` while a `COMMIT` is on a silent connection | The process exits within the bound of `stop` |
| P07, P08 | `SIGSTOP` for longer than the lease, then `SIGCONT` | The other leads; the old one comes back as a follower and changes nothing |

Today: – for all eight. P05 and P06 also show whether closing the pool waits for the silent connection.

### D. Postgres itself goes away (6)

The whole wallet runs under load, in two instances. At the end its data is checked against the log, with the checks the kind lab uses
(`tools/chaos-ui/server/checks.ts`).

| | What happens | Connection |
|---|---|---|
| D01, D02 | A restart (`pg_ctl restart -m fast`) | direct, PgBouncer |
| D03, D04 | A crash and its recovery (`pg_ctl stop -m immediate`, then start) | direct, PgBouncer |
| D05, D06 | Down for 60 s, then back | direct, PgBouncer |

Today: – for all six.

### C. Settings and exhaustion (4)

| | Scenario | Today |
|---|---|---|
| C01 | S09 with `idle_in_transaction_session_timeout` off | **Measured, with the transaction left behind: no recovery in 15 s** |
| C02 | S03 with it off: do the views stall behind the command's transaction? | *Expected: yes, until the operating system gives up* |
| C03 | One connection after another goes silent under a view, until the pool has none left | – |
| C04 | The same, with commands on the same pool | – |

### H. The work itself is slow (3)

| | Scenario | Today |
|---|---|---|
| H01 | A projector that never ends, with no database involved | *Expected: stuck* |
| H02 | A `decide` that never ends | *Expected: stuck* |
| H03 | Healthy work that takes longer than the proposed limit | Passes today. Shows what the limit would cost: is a batch that always takes longer marked `FAILED`? |

## How a test is written

- **One scenario, two expectations.** The scenario returns what happened (recovered, after how long, errors counted, repeats, how `stop` went). One table
  says what the code does today and another what it should do. The prototype of ADR-0060 runs the same scenarios against the second.
- **A gap is asserted, not skipped.** A test of a known gap asserts that the processor is stuck, so it fails on the day someone closes it. Node's `todo`
  is not used: its result is green whether the test passes, fails or hangs.
- **"Stuck" means** no recovery while watched for at least twice the longest limit involved. It does not prove "for ever".
- **The fault is proved.** Each test asserts that the fault happened where it says: the proxy reports the statement it silenced.
- **A control for each group:** the same scenario without the fault passes.
- **A defect outside ADR-0060** is reported to the maintainer on its own, before any fix.

## Tools to build first

| Tool | Where | Note |
|---|---|---|
| A proxy that cuts everything, or silences one connection at a chosen statement | `@crablet/test-support` | Replaces the copies in `leader-partition.test.ts` and `zombie-transaction.test.ts` |
| A runner that starts a Node process, waits until it is ready, and signals it | `@crablet/test-support` | Knows no module; each package brings its own small program |
| A durable test database that can restart in place | `@crablet/test-support` | The usual one runs with `fsync=off`, `synchronous_commit=off` and its data in memory, so a crash could lose confirmed writes by itself |

## Repetition and where it runs

- **S, L, C and H** run in the integration suite, if they stay reliable there.
- **P, D and the repetitions** run with a command of their own, by hand or on a schedule.
- **100 runs** of the fast races and **20** of the slow scenarios. With no failure, 100 runs rule out a failure rate above about 3 %, and 20 runs one above
  about 14 % (95 % confidence). Neither shows that a failure is impossible.

## Left out, and why

| Left out | Why |
|---|---|
| Every combination of part, place, fault, signal and setting (about 10,000) | Most cannot happen or run the same code. Each group varies one thing and keeps the others at their usual value. |
| S25–S30 for each module | One engine runs them all; a view stands for the others. |
| L for the outbox | Its handler does not use the database; its cursor and its reads are the engine's. |
| P for the outbox and the deadlines | They share the engine and the leader with the two that are tested. S covers what differs, their own writes. |
| A silent connection between PgBouncer and Postgres | The driver sees only its own connection, as in S. How the pooler treats its side is the pooler's. |
| Promoting a replica | Needs a cluster under test. `leader-replica.test.ts` checks that a leader leads only on a primary. |
| A full disk, a clock that jumps, a corrupt database | Not waits on the database. |

**Tested already, and not repeated:** a leader's session killed or cut, its takeover, a lost `LISTEN`, a full pool when taking the lock, two processors on
one batch, a crash between a view's write and its cursor, a trigger delivered twice, deadlocks, and a transaction left open by a pod that vanished.

## Order of work

1. This page, reviewed.
2. The tools, each with its own tests.
3. The scenarios against the code as it is.
4. A prototype of the limits, on a branch of its own, against the same scenarios.
5. The repetitions.
6. A report. The maintainer then accepts, changes or drops ADR-0060.

## Decisions for the maintainer

1. The six time bounds, and whether a command's caller should have one.
2. What is left out: anything there that must be in?
