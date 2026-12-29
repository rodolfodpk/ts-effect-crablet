# Resilience and consistency tests: guarantees, time bounds and scenarios

**Status:** approved by the maintainer (2026-12-23), with idempotency added at their request. Step 2 is done: the tools exist, each with its own tests. Groups S,
L, I, P, C, H, D and K are written: all 89 scenarios. One gap was found while the checker was tried ([below](#found-while-building-the-tools)).
**Finished:** ADR-0060 was accepted on 2026-12-25 and all of it was merged on 2026-12-28. Below, "today" is the code before ADR-0060, and "the prototype" is what became its
implementation.

[ADR-0060](../../adr/0060-every-wait-on-the-database-has-a-limit.md) (accepted 2026-12-25) puts a limit on every wait on the database. The maintainer decided
that it would not go on without exhaustive tests. This page says what "exhaustive" means here: a closed list of 89 scenarios, what each must show, and what is left out and why.
It comes before the tests, so that a result cannot choose its own criterion.

There are two questions, and a system can pass one and fail the other:

- **Resilience:** after a fault, does it work again, in time? Groups S, L, P, D, C and H.
- **Consistency:** at every moment, during the fault too, is what it stored and what it answered right? Groups K and I.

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

### Consistency, in terms a program can check

Each rule is checked against the log and against a record of what every client asked, when, and what it was answered.

| Rule | What it says |
|---|---|
| Serial decisions | Replay the log in its order, `(transaction_id, position)`: each event was a valid decision on what came before it in its boundary. |
| Real time | A command that began after another was answered comes after it in the log, when their boundaries overlap. |
| Idempotency | A request that is sent again, at any time and through any process, is done once and answered "already done", with a marker that covers the first write. It is never answered with a refusal because of what it did itself. Another request under its key is refused as such. |
| Answers match the log | "Done" means the events are there, once; a refusal means they are not. Each transaction of events has one row in the command audit. |
| A view is a prefix of the log | **Whenever** it is read, a view equals the log applied up to the view's own cursor. Not only at the end, when everything has caught up. |
| Reads are never silently stale | A strict read includes every write answered before it began, or it is a `503`. So a client's strict reads never go back in time. |
| Delivery order | Every consumer gets the events it selects in log order, none skipped, and a cause before its effect. |

**Not promised, so not tested:** two views read one after the other may stand at different points of the log. A `bounded` or `eventual` read may be stale.
An append under no condition, or a `concurrent` one, is not a decision on the boundary's state, so "serial decisions" does not apply to it.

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

"Today" is what is known of the code as it is. Groups S, L, I, P, C and H are measured by their tests. Elsewhere, **Measured** comes from the experiments of 2026-12-23, one
or two runs each, on a laptop, and *Expected* from reading the code, so it may be wrong. A dash means not known.

### S. One connection goes silent (30)

No FIN and no RST: the packets of one connection stop, and every other connection works, the leader's included. So nobody takes over.

| | Part | Silent at | Today |
|---|---|---|---|
| S01 | Command, its caller using `Effect.timeout` | `BEGIN` | **The timeout does not return** |
| S02 | | a statement | The timeout returns, 5 s late |
| S03 | | the `COMMIT`, which never arrives | **The timeout does not return** |
| S04 | | the answer to the `COMMIT` | **The timeout does not return** |
| S05 | | the `ROLLBACK` after a refusal | **The timeout does not return** |
| S06 | View, a plain projector | `BEGIN` | **Stuck; `stop` does not end** |
| S07 | | the projector's statement | **Stuck; `stop` takes 5 s** |
| S08 | | the cursor's move | **Stuck; `stop` takes 5 s** |
| S09 | | the `COMMIT`, which never arrives | **Stuck; `stop` does not end** |
| S10 | | the answer to the `COMMIT` | **Stuck; `stop` does not end** |
| S11 | | the `ROLLBACK` after the projector failed | **Stuck; `stop` does not end** |
| S12 | View, `makeTransactionalViewProjector` | `RELEASE SAVEPOINT` | **Stuck; `stop` does not end** |
| S13 | | `ROLLBACK TO SAVEPOINT` | **Stuck; `stop` does not end** |
| S14 | Automation | a read of `decide` | **Stuck; `stop` takes 5 s** |
| S15 | | a statement of its command | **Stuck; `stop` takes 5 s** |
| S16 | | its command's `COMMIT`, which never arrives | **Stuck; `stop` does not end** |
| S17 | | the answer to that `COMMIT` | **Stuck; `stop` does not end** |
| S18 | | the cursor's move | **Stuck; `stop` takes 5 s** |
| S19 | Deadline | a statement of its command | Works again 5 s after `fireTimeoutMs` |
| S20 | | the answer to its command's `COMMIT` | **Stuck; `stop` does not end** |
| S21 | | a statement that records the firing | **Stuck; `stop` takes 5 s** |
| S22 | | the firing's `COMMIT`, which never arrives | **Stuck; `stop` does not end** |
| S23 | | the answer to the firing's `COMMIT` | **Stuck; `stop` does not end** |
| S24 | Outbox | the cursor's move, after the publish | **Stuck; `stop` takes 5 s** |
| S25 | Engine, on a view | reading the status | **Stuck; `stop` takes 5 s** |
| S26 | | registering the processor | **Stuck; `stop` takes 5 s** |
| S27 | | reading the cursor | **Stuck; `stop` takes 5 s** |
| S28 | | fetching the events | **Stuck; `stop` takes 5 s** |
| S29 | | recording an error | **Stuck; `stop` takes 5 s** |
| S30 | | resetting the error count | **Stuck; `stop` takes 5 s** |

All thirty are written (2026-12-23), in `silent-connection.test.ts` of `commands`, `views`, `automations`, `deadlines` and `outbox`, with a control for each.
"Stuck" is no recovery in 11 s, and in 40 s in one longer run. **Consistency held in all thirty:** nothing was lost, applied twice or skipped, and the outbox
published one batch again, as it may. What fails is that the part works again.

Where the connection goes silent decides the rest:

| Silent at | Scenarios | Can the wait be interrupted? |
|---|---|---|
| A plain statement | 15 | Yes. A timeout or `stop` ends it, after the 5 s the driver waits for the answer to its cancel. But today only a deadline's command has a timeout (S19) |
| `BEGIN`, `COMMIT`, `ROLLBACK`, `RELEASE` or `ROLLBACK TO SAVEPOINT` | 15 | **No.** The driver does not let it be interrupted, so neither a timeout nor `stop` ends it. A limit in the handler cannot help here |

So a limit on the handler, alone, covers 15 of the 30. **What the proxy does not show:** it acknowledges every packet, so the operating system never gives the
connection up. In a real partition it does, for a connection with data on the way, after minutes (about 15 with Linux's default settings).

The tests ask for what the guarantees say: 28 of the 30 fail without the prototype of ADR-0060, and all pass with it (below).

### L. The database answers late (12)

The server's `lock_timeout` and `statement_timeout`, and the pool's `acquireTimeout`, are set.

| | Part | Another session holds a lock | A slow statement | A full pool |
|---|---|---|---|---|
| L01–L03 | Command | `LockTimeoutError` after its retries, no event | `StatementTimeoutError`, no event | `ConnectionError`, no event |
| L04–L06 | View | Counted as a failure | Counted as a failure | Not counted; goes on by itself |
| L07–L09 | Automation | Counted as a failure | Counted as a failure | Not counted; goes on by itself |
| L10–L12 | Deadline | Counted as a failure | Counted as a failure | Not counted; goes on by itself |

All twelve are written (2026-12-24): L01 to L03 in `wait-limits.test.ts` (commands), the rest in `late-database.test.ts` of `views`, `automations` and
`deadlines`. L04 to L12 run twice: with a fault that ends in time, and with one that lasts as long as the processor takes to give up. Consistency held in all.

- **A short fault passes by itself.** The work was handled within 0.2 s of its end.
- **A long one stops the processor for good.** A lock or a slow statement that outlasts `maxErrors` failures in a row marks it `FAILED`. When the database is
  well again it stays stopped until an operator resumes it. With the default 10 failures and a `lock_timeout` of 5 s, that is about a minute.
- **With no limit, the same lock is only a wait.** The view counts nothing and goes on when the lock is free. So setting `lock_timeout` for the processors'
  connections, which guards the commands, makes a long lock worse for them.
- **A full pool never stops one,** because the engine's own reads find no connection first, and those are not counted.
- **Slow and within the limits is not a failure:** a control for each module.

The table and the list say what the code does without the prototype. The tests hold it to the prototype's answer: nothing is counted.

### The prototype (2026-12-24)

Built before ADR-0060 was accepted, to test it. "Today" in the tables above is the code without it. What it adds:

- **A wait that can be left** (`@crablet/eventstore/WaitLimit`). An interrupted wait has 2 s to end by itself; after that the caller goes on, and the transaction
  ends in the background. The command executor uses it, so a caller's `Effect.timeout` returns.
- **A limit on each wait:** `batchTimeoutMs` (views) and `eventTimeoutMs` (automations), 30 s; `databaseTimeoutMs` (the engine's own statements, every module),
  15 s; and recording a deadline's firing, under `fireTimeoutMs`.
- **A lock or statement timeout does not count toward `maxErrors`.** A handler's own timeout does.

| Measured, ten times each | Result |
|---|---|
| Group S | All 30 work again and stop; consistency held. The work went on after 3 to 6 s, with limits of 1 to 2 s; `stop` took under 1 s; a caller with a timeout of 1 s was answered within 3 s |
| Group L | Nothing counted, no processor gave up, all went on by themselves |

What it does not solve:

- **The driver's pool does not close** in the 11 processor scenarios where `BEGIN`, `COMMIT`, `ROLLBACK` or a savepoint statement got no answer (S06, S09 to S13, S16, S17, S20, S22, S23).
  `Crablet.layer` now waits for it at most 5 s, logs a warning and goes on, so a process that was asked to stop exits (P05, P06). Two things stay: while the process
  runs, the connection takes a place in the pool until the operating system gives it up; and a program that ends with no signal, and does not call
  `process.exit`, stays until then too.
- **It needs `idle_in_transaction_session_timeout` on the server.** Run once with it off, most scenarios did not recover: the transaction left open
  holds back delivery on the whole server, the controls' included. So an application no longer starts with it off
  (`required-setting.test.ts`); until then the framework only warned.
- **A command that is always too slow** for `statement_timeout` is tried for ever, and only the lag shows it.
- **A database that is slow with no server limits** still reaches the handler's own timeout, which counts.

Not in it: the retry of a lock timeout and the 503 of the command API (ADR-0060, decisions 5 and 6).

### P. A real process is signalled (8)

Two operating-system processes run the same module against one database, under load. The signal goes to the leader.

| | Signal | Expected |
|---|---|---|
| P01, P02 | `SIGKILL` in the middle of a batch (views, automations) | The other leads within the bound |
| P03, P04 | `SIGTERM` in the middle of a healthy batch | The process exits by itself; the lock is free at once |
| P05, P06 | `SIGTERM` while a `COMMIT` is on a silent connection | The process exits within the bound of `stop` |
| P07, P08 | `SIGSTOP` for longer than the lease, then `SIGCONT` | The other leads; the old one comes back as a follower and changes nothing |

All eight are written (2026-12-24), in `process-signals.test.ts` of `@crablet/app`: an application on `Crablet.layer` under `NodeRuntime.runMain`, with a lease of
2 s. Measured ten times each with the prototype (with the limit on closing the pool), and once without it. Consistency held in all, and in P07 and P08 the old leader changed nothing when it woke.

| | With the prototype | Without it |
|---|---|---|
| P01, P02 | The other works after 0.2 to 0.8 s | The same |
| P03, P04 | It exits within 0.2 s; the other works after 0.2 to 0.7 s | The same |
| P05, P06 | The other works after 2.2 to 2.8 s, and the process exits after 7.0 to 7.1 s | **The other does not lead in 20 s**: the process hangs with the lock. It does not exit either |
| P07, P08 | The other works after 2.1 to 2.9 s; the old one is a follower that can lead again | The same |

In P05 and P06 the 7 s are the 2 s an interrupted wait is given and the 5 s the pool is given to close. Before the pool had a limit the process did not exit until the
network gave the connection up. Two more runs of P05 cut the **whole** network of the process and then stop it, with one pool and with a second one for the lock and
LISTEN: the other works after 2.2 to 2.7 s, and the process exits after 5 or 10 s, depending on where the cut falls. All are within the 30 s an orchestrator
gives by default (Kubernetes).

### D. Postgres itself goes away (6)

The whole wallet runs under load, as two processes with every role. At the end its data is checked against the log, with the checks the kind lab uses
(`tools/chaos-ui/server/checks.ts`), and what each client asked and was answered with the checker of the consistency rules.

| | What happens | Connection |
|---|---|---|
| D01, D02 | A restart (`pg_ctl restart -m fast`) | direct, PgBouncer |
| D03, D04 | A crash and its recovery (`pg_ctl stop -m immediate`, then start) | direct, PgBouncer |
| D05, D06 | Down for 60 s, then back | direct, PgBouncer |

All six are written (2026-12-24), in `postgres-goes-away.test.ts` of the wallet, on a durable database, with the prototype and its default limits. Behind
PgBouncer the leader locks and `LISTEN` have a direct connection, as the guide says. Six runs of each, none failed. **Both processes worked again by themselves in all,**
and consistency held: every write that was confirmed is there, and every request with no answer, repeated under its key, is there once. No processor was left with an
error counted, a minute without a database included.

| After Postgres accepted connections again | A command is done | A strict read is answered, and every module has a leader |
|---|---|---|
| D01, D03, D05, direct | 0.04 to 0.4 s | 0.3 to 1.0 s |
| D02, D04, D06, through PgBouncer | **14.7 to 15.1 s** | 14.9 to 15.6 s |
| D02 with PgBouncer's `server_login_retry` at 1 s (three runs) | 0.8 to 1.0 s | 1.0 to 1.1 s |

- **The 15 s are PgBouncer's.** After a login to the server fails it does not try again for `server_login_retry`, 15 s by default, and refuses its clients
  meanwhile. So a restart of half a second costs 15. The operator's guide now says so.
- **While the database is away a command is answered quickly, with a `500`:** within 0.4 s with a direct connection. Through PgBouncer up to four requests a run got no
  answer in the 10 s the client waited. A `500` does not tell a client that it may ask again: and should not: a lost connection may have been a `COMMIT`. ADR-0060's decision 6 (a `503`) is for a lock or statement timeout only.
- **What this does not show:** a host that vanishes without closing its connections (that is group S and the cuts of P), or a power loss. Docker's port
  stays open while Postgres is down, so a connection is accepted and then closed, where a real host would refuse it.

### C. Settings and exhaustion (4)

| | Scenario | Measured, with the prototype |
|---|---|---|
| C01 | S09 with `idle_in_transaction_session_timeout` off | No recovery in 15 s, with the transaction left behind. So an application on `Crablet.layer` no longer starts on such a database |
| C02 | S03 with it off: do the views stall behind the command's transaction? | **Yes**, another process's view too, until the network gives the connection up. With the setting at 1 s it goes on by itself after 1.0 to 1.2 s |
| C03 | One connection after another goes silent under a view, until the pool has none left | At a plain statement: goes on by itself, since the driver takes the connection back (5 connections with a pool of 4: 16 to 17 s). **At `COMMIT`: stalled, and its leader goes on leading** |
| C04 | The same, with commands on the same pool | Every caller is answered in time, and each request, repeated, is done once. **New commands find no connection, and the view on the same pool stalls** |

All four are written (2026-12-24): C01 in `required-setting.test.ts` and C02 to C04 in `exhausted-pool.test.ts`, both of `@crablet/app`. Ten times each (C01 as
part of the suite). Consistency held in all.

**The gap that C03 and C04 show.** A connection left behind at `BEGIN`, `COMMIT` or `ROLLBACK` keeps its place in the pool until the operating system gives it up,
about 15 minutes with Linux's default settings. When the last place is gone, every command and every module of the process stands still. The lock's session is one that still
works, so the leader keeps its lock and no other process takes over. Nothing is counted: the lag and the log are the only signs. It ends within 0.3 s of the
network giving the connections up. Stopping the process ends it too, in 5 s, and the other process works at once.

The default pool has 10 places, so it takes about nine such connections within those minutes. That is likely where something in the network forgets idle
connections: each one then goes silent at its next `BEGIN`.

**Closed** (2026-12-24): `Crablet.layer` gives the driver a socket that ends itself when something was sent and nothing came back for
`answerTimeoutMs`, 60 s by default. In the clear and over TLS (`answering-socket.test.ts`). The tests above run with it `"off"`; with it at 2 s, ten times each:

| | Result |
|---|---|
| C03, six connections in a row silent at `COMMIT`, twice what the pool could spare | The view goes on by itself, 2.2 to 2.3 s after the last one went silent |
| C04, every connection silent under a command | The next command is done within 0.2 s of the last caller's answer; the view goes on |

The cost: a statement that takes longer than the limit is cut off, though the server is well. Its speed is the driver's own, within the noise (8,400 to 9,200 small
statements a second, the driver 8,100 to 8,900).

### H. The work itself is slow (3)

| | Scenario | Measured, with the prototype (limit 1 s, `maxErrors` 3) |
|---|---|---|
| H01 | A projector that never ends, with no database involved | Once: cut off, and the batch is applied at the next try. Always: `FAILED` after 3 s with the reason in `last_error`; the other view goes on; `stop` takes under 0.1 s |
| H02 | A `decide` that never ends | The same, and each effect is there once |
| H03 | Healthy work that takes longer than the proposed limit | **A view's batch that always takes longer marks it `FAILED`, with nothing applied**; a smaller `batchSize` and a resume mend it. An automation's limit is for one event, so a long batch of short events passes, and one event that is always too slow stops it |

All three are written (2026-12-24), in `slow-work.test.ts` of `views` and of `automations`, ten times each. Work that refuses to be interrupted
(`Effect.uninterruptible`) and never ends is not covered.

### K. Consistency, with and without faults (16)

What exists checks interleavings chosen by hand, and the data at the end of a run. This group runs random commands from many clients at once, over few
entities so that they collide, and checks every rule above on the whole history.

| | What runs | Fault | Rules |
|---|---|---|---|
| K01 | Commands of every shape the wallet has: one model, `all(...)`, `idempotentBy`, `byModel()`, a lifecycle guard. No command of the wallet uses `resolve`: its races stay with the tests of `packages/commands` | none | Serial decisions, answers |
| K02 | The same, through two processes | none | Real time |
| K03 | The same, with application transactions that take the locks in another order | lock timeouts and deadlocks | Serial decisions, answers |
| K04 | The same | sessions ended at random (`pg_terminate_backend`) | Serial decisions, answers |
| K05 | The same; a client with no answer repeats under its key | connections go silent | Answers, each effect once |
| K06 | The same | one process gets `SIGKILL` | Answers, serial decisions |
| K07 | The same, on the durable database | Postgres crashes and recovers | Every "done" is still there |
| K08 | Views read all the time, with their cursor, in one snapshot | none | A view is a prefix |
| K09 | The same | the views' leader changes, and a batch's connection goes silent | A view is a prefix |
| K10 | A second view starts from zero while commands run | none | It ends equal to the first |
| K11 | A client writes through one process and reads through another | none | Reads never stale |
| K12 | The same | the views' leader changes | Right or `503`, never stale |
| K13 | One client repeats strict reads across both processes | the views' leader changes | Never back in time |
| K14 | Automation and outbox record what they are given | long transactions, and a change of leader | Delivery order |
| K15 | A chain: a command, an automation's command, a view | `SIGKILL` between the steps | Each effect once, cause before effect |
| K16 | K01, K05, K08 and K12 on code broken on purpose: no writer locks, a cursor of position only, no idempotency check, a view whose cursor commits apart, a read that does not wait | – | The checker finds **every** break |

K16 decides whether the others mean anything: a checker that finds no break in broken code proves nothing about code that is right.

All sixteen are written (2026-12-24), with the prototype: those with no fault in `random-histories.test.ts` of the wallet, the others in
`random-histories-faults.test.ts`. Requests are
random (opening, deposit, withdrawal, transfer, closing, repeats, and one key for two requests), from 8 or 12 clients at once over 3 or 6 wallets.
**No rule was broken in any of the 422 runs:**

| | Runs | Requests | What happened in them |
|---|---|---|---|
| K01 | 50 | 23,393 | No fault; every request was answered |
| K02 | 30 | 14,137 | No fault, two processes |
| K03 | 74 | 34,301 | 3,272 deadlocks; 10,867 requests got no answer, mostly at `lock_timeout`, and were sent again |
| K04 | 10 | 5,021 | A session was ended every 0.1 s or so, for some 5 s in each run |
| K05 | 15 | 12,094 | 180 connections went silent; 374 requests got no answer |
| K06 | 18 | 31,256 | 90 processes were killed; 339 requests got no answer |
| K07 | 18 | 12,426 | 54 crashes of Postgres; 5,120 requests got no answer |
| K08 | 50 | 23,657 | The view was looked at 63,424 times, each with its own cursor |
| K09 | 10 | 3,167 | The same, 14,738 times; 40 connections went silent at a batch's `COMMIT`, and 20 leaders were killed |
| K10 | 44 | 14,071 | A second view started from zero while commands ran, and ended equal to the first |
| K11 | 44 | 20,632, and 4,282 reads | No fault; read through the other process |
| K12 | 15 | 5,233, and 1,053 reads | The leader of the views was killed 45 times |
| K13 | 10 | 3,825, and 786 reads | The same, 30 times, with the reads through both processes in turn |
| K14 | 17 | 11,095 | 102 leaders of the automation and the outbox were killed, with transactions left open for 0.4 s all the time |
| K15 | 17 | 19,539 | 102 processes were killed, 68 of them between two steps of the chain |

What no failure in *n* runs rules out, with 95 % confidence, is a rate above about 3/*n*: 4 % for K03, 6 to 10 % for those with 30 to 50 runs, and only 16 to 26 % for those
with 10 to 18.

**K16: the same scenarios find every break, ten times out of ten, each in the first run:**

| What is broken | In | The rule that says so | Violations in a run, at least |
|---|---|---|---|
| The writers do not lock | K01 | Serial decisions | 146 |
| A request's key is not looked up | K05 | Idempotency | 77 |
| Postgres confirms a commit before it is on disk | K07 | Answers match the log | 17 |
| A view's cursor is a position alone | K08 | A view is a prefix | 287 |
| A view's cursor commits apart from its batch | K08 | A view is a prefix | 399 |
| A strict read does not wait | K12 | Reads are not stale | 206 |
| The outbox's cursor is a position alone | K14 | Delivery order | 37 |
| The automation does not recognise a repeat | K15 | Idempotency (two welcomes) | 1 |

The third is not the framework's: with `synchronous_commit=off` a crash loses writes that a client was told were done, as [left out](#left-out-and-why) says. The
other scenarios have no break of their own, so they rest on the ones above: they use the same checker and the same clients.

- **K16 found a scenario that was too weak.** The first K08 did not notice the cursor of position alone in five runs: every command committed at once, so
  no event ever appeared behind one that was there. Now one command in five takes up to 0.1 s to commit, in the right code and in the broken one.
- **K12 never saw a `503`.** The other process took over while each read still waited (5 s by default), so all were answered, and right. That a read gives up
  with a `503` and not with an old balance is shown by the tests of `views-http`, not here.
- The checker learned the closing of a wallet, which no run had before.
- **One `500` is not explained.** In one run of K03 besides the 74, on a busy machine, the opening of a wallet was answered `500` before the first fault, with
  `lock_timeout` at 0.3 s. It did not come back in 70 more runs, nor in 708 openings made to look for it. Nothing was lost or done twice. A run now keeps why each
  request got no answer.

### I. Idempotency (10)

A client that gets no answer sends its request again. So the moments that matter are those when the first one is still under way, or its answer was lost.

| | What is repeated | When | Today |
|---|---|---|---|
| I01 | A request with a query key, many times at once, through two processes | the first is under way | Found and fixed: a repeat could be answered `InsufficientFunds` |
| I02 | A request with `byModel()`, the same way | the first is under way | Right |
| I03 | One key for two different requests, both kinds of key | at once, and later | Right |
| I04 | A request whose repeat would be refused by now (the balance is spent) | much later | Right |
| I05 | A request whose `COMMIT` never arrived | its transaction is still open on the server, holding its locks | Right, but the repeat waits until the server ends that transaction (below) |
| I06 | A request whose `COMMIT` was done and its answer lost; then a read with the repeat's marker | at once | Right |
| I07 | An HTTP request whose process gets `SIGKILL`; the repeat goes to the other process | before the commit, and after it | Right |
| I08 | A trigger delivered again after `SIGKILL`, to a command with a right key and to one whose key never matches | between the command and the cursor | Right |
| I09 | A deadline's command, after `SIGKILL` | between the command and the record of the firing | Right |
| I10 | A request answered "done", on the durable database | after Postgres crashed and recovered | Right |

All ten are written (2026-12-23): I01 to I04 in `idempotency-races.test.ts` and I05, I06, I07 and I10 in `idempotency-faults.test.ts` (the wallet's tests),
I08 in `trigger-redelivery.test.ts` (automations) and I09 in `firing-after-kill.test.ts` (deadlines). I01 fails without the fix of ADR-0034, in each of 3 runs.

**What I05 shows about waiting:** the repeat is right to wait, since the first request could still commit. How long it waits is
`idle_in_transaction_session_timeout`: 2 s in the test, and off by default in Postgres, where only the TCP keepalives end it. An application does
not start with it off.

What existed before (`repeat-postgres.test.ts`, `trigger-backstop-postgres.test.ts`, the examples' races) checks repeats without faults, and mostly requests that
nothing else can refuse meanwhile.

## Found while building the tools

**A repeat that arrives while the first is under way can be refused for what the first did.** Seen once in 20 random runs. A client sent the same withdrawal
of 60 twice at once, with 119 in the wallet. One was done, and left 59. The other was answered `InsufficientFunds`.

- **Why:** the command looks its key up, and then loads its model, in two statements. The first request committed between them. The repeat then decided on a
  balance that its own request had already reduced, and a refusal is not checked again: only an append is.
- **What is wrong and what is not:** the money moved once and the log is right. The answer is wrong: a client told "refused" may send a new request.
- **Who meets it:** any client that repeats a request before the first has ended, after its own timeout for example.
- **Fixed** (2026-12-23, [ADR-0034](../../adr/0034-a-repeat-must-be-the-same-request.md)): the key is looked up once more before any answer that appends
  nothing. `repeat.test.ts` and `repeat-postgres.test.ts` reproduce it every time. I01 stays: it is the same race with two processes.

## How a test is written

- **One scenario, two expectations.** The scenario returns what happened (recovered, after how long, errors counted, repeats, how `stop` went). One table
  says what the code does today and another what it should do. Since ADR-0060 is built, the tests run against the second.
- **A gap is asserted, not skipped.** A test of a known gap asserts that the processor is stuck, so it fails on the day someone closes it. Node's `todo`
  is not used: its result is green whether the test passes, fails or hangs.
- **"Stuck" means** no recovery while watched for at least twice the longest limit involved. It does not prove "for ever".
- **The fault is proved.** Each test asserts that the fault happened where it says: the proxy reports the statement it silenced.
- **A failed history is kept.** The random choices come from a seed that is printed, but how the clients interleave cannot be replayed. So a failure
  writes the whole history to a file, and the checker can be run on it again.
- **A control for each group:** the same scenario without the fault passes.
- **A defect outside ADR-0060** is reported to the maintainer on its own, before any fix.

## The tools

| Tool | Where | Note |
|---|---|---|
| A proxy that cuts everything, or silences one connection at a chosen statement | `@crablet/test-support/FaultProxy` | Replaced the copies in `leader-partition.test.ts` and `zombie-transaction.test.ts` |
| The steps of a silent-connection scenario, the same for every module | `@crablet/test-support/SilentConnection` | Knows no module: it is given how to start, give work and see it done |
| A runner that starts a Node process, waits until it is ready, and signals it | `@crablet/test-support/TestProcess` | Knows no module; each package brings its own small program |
| A durable test database that can restart in place | `@crablet/test-support/DurableTestDb` | The usual one runs with `fsync=off`, `synchronous_commit=off` and its data in memory, so a crash could lose confirmed writes by itself |
| A recorder of what each client asked and was answered, and a checker of the rules | the wallet's tests, `test/support/consistency/` | It needs a domain with rules to break, so it does not belong in a package below. The checker is a pure function, with unit tests of its own |
| Random clients over few wallets (`randomRun.ts`), and the framework broken on purpose (`breaks.ts`) | the same folder | A break changes a database function, or the database client under one module, and fails when what it changes is gone |

## Repetition and where it runs

- **S, L, C, H, I, and a short K** run in the integration suite, if they stay reliable there.
- **P and D** run there too. D is one file that takes two and a half minutes, beside the others.
- **The repetitions of K** are run by hand: `ROUNDS=50 node --test --test-name-pattern='K01: ' …/random-histories.test.ts`.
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
| `synchronous_commit=off`, or a failover to an asynchronous replica | Postgres itself loses commits it had confirmed, so no code above it can keep "done means stored". To be said in the operator's guide. |
| Proof that no interleaving is wrong | Random histories find mistakes; they do not show there are none. |
| A full disk, a clock that jumps, a corrupt database | Not waits on the database. |

**Tested already, and not repeated:** a leader's session killed or cut, its takeover, a lost `LISTEN`, a full pool when taking the lock, two processors on
one batch, a crash between a view's write and its cursor, a trigger delivered twice, deadlocks, and a transaction left open by a pod that vanished.

## Order of work

1. This page, reviewed. **Done.**
2. The tools, each with its own tests. **Done.**
3. The scenarios against the code as it is. **Done, all 89.**
4. A prototype of the limits, on a branch of its own, against the same scenarios. **Done for groups S, L, P, C, H, D and K.**
5. The repetitions. **Done:** the runs of each group are given with its results.
6. A report. The maintainer then accepts, changes or drops ADR-0060. **Accepted, 2026-12-25.**

## Decisions for the maintainer

1. Whether a command's caller should have a time bound. S01 to S05 are measured: in four of the five its own timeout does not return. **Decided (2026-12-24):**
   no limit by default; with the prototype the caller's own `Effect.timeout` returns.
2. Whether a lock or statement timeout counts toward `maxErrors`. ADR-0060 (decision 3) counts the handler's own timeout, and says that a database that is slow
   for long can stop a processor. L04, L05, L07, L08, L10 and L11 show that it also happens today, as soon as an operator sets the server's limits.
   **Decided:** the handler's own timeout counts, the server's do not.
3. How to close the gap of C03 and C04. **Decided (2026-12-24):** a socket that ends itself when the server does not answer. Its default, 60 s, was confirmed on 2026-12-25.
