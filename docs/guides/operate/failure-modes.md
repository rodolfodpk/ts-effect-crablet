# Failure modes

*Guide · operators · [background processors](../../concepts/background-processors.md) read · 10 minutes*

[← All guides](../../README.md#operate-tasks-while-running-it)

What happens when something breaks, what you see, and what you do. Each row was observed in the [kind lab](run-the-kind-lab.md), in the
[reliability report](../../history/plans/reliability-and-scale-diagnostic.md) or in the [resilience tests](../../history/plans/resilience-tests.md); the numbers are from a laptop, so take them as an order of magnitude.

## A leader stops or dies

| What happens | What follows | What you see |
|---|---|---|
| A graceful stop (a rolling update, `SIGTERM`) | The lock is released and a follower takes over in about 0.1 s. In the lab a rollout under load left the views' lag at 0. | Nothing, beyond the leadership series moving to another instance. |
| The process or its pod is killed | Postgres sees the connection close and frees the lock; a follower takes it at its next retry. In the lab: 0.4 s, nothing lost. | `crablet.poller.leadership` moves to another instance. |
| Its node is lost | The same: under 1 s in the lab. Commands served by an API pod on that node fail. | A few failed commands; leadership moves. |

With only one instance, nothing takes over: the module's work waits until the instance is back. Run at least two.

## A leader loses the network

If the leader cannot reach Postgres and no reset arrives (a silent partition), the leader notices within seconds (its heartbeat), and the lock session
it holds ends itself on the server once it has been silent for the leader's `serverIdleTimeout` (15 s by default): the lock is freed and a follower
takes it at its next try, about 20 s after the cut ([ADR-0045](../../adr/0045-a-leader-session-ends-itself-when-the-leader-goes-silent.md)). Until then
the module does not move: views fall behind by the takeover time, and strict reads answer `503`.

Measured in an integration test (a proxy that cuts silently; a 3 s server timeout): the follower led 3.04 s after the cut, after the old leader had
stopped. In the kind lab with the RDS keepalives the takeover took 18 to 19 s (six runs on a quiet host; slower while the same host ran test suites,
[ADR-0045](../../adr/0045-a-leader-session-ends-itself-when-the-leader-goes-silent.md)). Before the session timeout, the lock waited for Postgres's TCP keepalives:

| Postgres TCP keepalives, without the session timeout | Takeover in the lab |
|---|---|
| 10 / 5 / 3 | 13 to 29 s |
| the same, plus `tcp_user_timeout=15000` on the client | 18 to 38 s |
| 300 / 30 / 2 (what RDS ships) | 388 s |

The stale leader cannot do harm meanwhile: it checks that its own session still holds the lock before each batch and each cursor move. Shorter
keepalives on the server still help: they free the backend slot of a client that is gone ([configure it](configure.md#5-leader-takeover)).

## A pod vanishes in the middle of a transaction

A pod cut off without a reset (a silent partition, a node gone) while it has a transaction open leaves that transaction open on the server: its
session is idle in transaction, holding its locks and its place in the log. No event committed after it began is delivered until the server ends it
(see the next section), so every view, automation and publisher stalls, and a successor leader of the views waits on the progress row the old one
was updating. The leader lease (ADR-0045) does not cover it: only the lock session ends itself. The server ends the session when its TCP keepalives
give up, or after `idle_in_transaction_session_timeout` if it is set, and rolls the transaction back (the pod never got an answer, so nothing it
reported is lost).

Measured in an integration test (a proxy that cuts silently, `zombie-transaction.test.ts`): without the setting, a view saw nothing committed after
the cut for as long as the test watched; with 2 s, it went on about 2 s after the cut, and the vanished pod's append was rolled back. In the kind lab,
one `partition-rds` run without it stalled the views for about 90 s after a follower had already taken the lock; that run's database was not
sampled, so this is the likely cause, not a measured one.

**Set** `idle_in_transaction_session_timeout` on the server ([configure it](configure.md#6-a-pod-that-vanishes-in-a-transaction)). When it is 0,
or more than 5 minutes, the application does not start: `Crablet.layer` fails with `IdleInTransactionTimeoutOff` or `IdleInTransactionTimeoutTooLong`, which say
how to set it.

## A long transaction stays open

No event is delivered while an older transaction is still open, because that is what makes "no event is skipped" true. So one long write transaction,
anywhere in the database, stalls every view, automation and publisher until it ends. In the lab a 30 s transaction raised the lag to about 30 s, and it
was back under 2 s 0.2 s after the commit.

Commands do not wait for it: an event their read could see is not a conflict, settled or not
([ADR-0048](../../adr/0048-a-conflict-is-what-the-read-did-not-see.md)). Before that, a command over events written after the open transaction began
was refused at every retry.

**Watch** idle-in-transaction sessions (`pg_stat_activity`), and set `idle_in_transaction_session_timeout` on the server.

## The database runs out of connections

Commands fail and nothing in the pods says why. In the lab, with `max_connections=20` against four pods of 10, about a fifth of the commands failed and
no pod restarted. Keep *instances × pool* under `max_connections` ([size the pool](run-in-production.md#size-the-pool)).

## Several instances apply the migrations at once

The examples' "apply to a fresh database" at start-up is not safe with several instances: in the lab, five pods starting together failed in different
ways on each run. Use a pre-deploy migration job; Flyway with its history lock passed three times out of three
([apply the migrations](run-in-production.md#1-apply-the-migrations)).

## A handler keeps failing

A projector, automation or publisher that fails is retried. After `maxErrors` failures in a row (10 by default) its processor is marked `FAILED` and
stops; the others carry on. Reads over a `FAILED` view answer `503` at once. See the [runbook](runbooks.md#a-processor-has-failed).

One that hangs, or is too slow, fails too: a view's batch and an automation's event have 30 s each by default
([how long the work may take](../../reference/configuration.md#how-long-the-work-may-take)).

## The database is late

A lock held for too long, or a slow statement, that the server's `lock_timeout` or `statement_timeout` ends is not the handler's failure. The processor tries again until it
passes, and is not marked `FAILED`: only its lag shows it ([a consumer is behind](runbooks.md#a-consumer-is-behind)). A command is run again after a lock timeout, within its
`retries`; after that, and at once for a statement timeout, the command API answers `503` with `Retry-After`, and nothing was applied
([configure it](configure.md#8-a-database-that-is-late)).

## A stored event cannot be read

An unsafe change to an event definition (a renamed, retyped or removed field) makes old events unreadable. A command whose boundary contains one fails
on every attempt with a `500`; a view or automation that reads one becomes `FAILED`. Nothing is skipped and nothing is misread. See the
[runbook](runbooks.md#stored-events-cannot-be-read).

## The views service is down

With roles split: if the `views` deployment is down, commands carry on, and strict reads wait 5 s and answer `503` with `Retry-After`. If the
`automations` or `outbox` deployment is down, follow-up commands and publications are late, not lost: they resume from their cursors.
