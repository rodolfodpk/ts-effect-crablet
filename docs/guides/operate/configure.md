# Configure it

*Guide · operators deploying an application · [Run it in production](run-in-production.md) read · 15 minutes*

[← All guides](../../README.md#operate-tasks-while-running-it)

The decisions to make before a first deployment, in order, with a value to start from. Every option is listed in the
[configuration reference](../../reference/configuration.md); the measurements behind the starting values are in [Run it in production](run-in-production.md).

## 1. One process, or a deployment per role

| Choose | When |
|---|---|
| One process (`WALLET_ROLES=all`, the default) | One or a few instances. Every instance serves commands and reads; one of them leads each module. |
| A deployment per role (`api`, and `views,automations,outbox` as workers) | You want to scale the API apart from the background work, or put the API behind a pooler. |

Either way, run at least two instances, so a follower is ready to take over each module ([background processors](../../concepts/background-processors.md)).

## 2. The pool

Start from **what is held for good, plus the commands you want at once**. A process that leads every module it starts (up to four: views, automations, outbox, deadlines) holds 2 connections for good (one
session for every lock, from the pool, and one connection for every `LISTEN`, beside it); a follower or an API-only process holds 1, the `LISTEN` connection. Then check the fleet: *instances × (pool + 1)* must stay under the server's `max_connections`, with room for
migrations and monitoring. Running out is quiet: commands fail and nothing in the logs says why ([size the pool](run-in-production.md#size-the-pool)).

## 3. A pooler, or not

| Your setup | Do |
|---|---|
| A few long-lived instances | Connect directly. A pooler gains nothing. |
| Many short-lived clients, PgBouncer in transaction mode, or RDS Proxy | Send the API through the pooler, and give the leader locks and `LISTEN` a direct connection (`session` in `Crablet.layer`, `WALLET_DB_SESSION_HOST` in the wallet) ([behind a pooler](run-in-production.md#behind-a-pooler-pgbouncer-rds-proxy)). |

## 4. Polling and wake-ups

Start with the defaults: wake-ups `coalesced`, poll every 1 s, back off to at most 10 s when idle. They are the defaults of the modules too, so a module needs no `config` at all ([polling settings](../../reference/configuration.md#polling-settings)). With wake-ups working, a write reaches a view in
tens of milliseconds whatever the polling settings; they only matter when a wake-up is lost or turned off
([three measured profiles](run-in-production.md#polling-and-wake-ups)).

Keep `eventStore.maxAppendEvents` at its default of 50 unless a rule needs more events in one atomic append; a larger append holds the writer locks
for longer ([keep an append small](run-in-production.md#keep-an-append-small)).

## 5. Leader takeover

`leaderElectionRetryIntervalMs` (5 s by default) bounds the takeover after a crash. A silent network partition takes the leader's `serverIdleTimeout`
more (15 s by default; each module's `leader: { serverIdleTimeout }` option, a `Crablet.LeaderOptions`): the leader's lock session sets `idle_session_timeout` for itself, so the server ends it once the
leader has gone silent and frees the lock, whatever the TCP keepalives say ([ADR-0045](../../adr/0045-a-leader-session-ends-itself-when-the-leader-goes-silent.md)).
It must be longer than the leader's own loss detection (6 s with the defaults), which is checked. Setting the server's TCP keepalives
(`tcp_keepalives_idle`, `_interval`, `_count`) shorter is still worth it, for the backend slots of clients that are gone
([failure modes](failure-modes.md#a-leader-loses-the-network)).

## 6. A pod that vanishes in a transaction

**Required: the application does not start without it, nor with more than 5 minutes.** Set **`idle_in_transaction_session_timeout`** on the server, 15 s to start from (in the RDS or
Aurora parameter group, in milliseconds: `15000`; or
`ALTER ROLE <app> SET idle_in_transaction_session_timeout = '15s'`). A pod cut off in the middle of a transaction (a command's, a view batch's) leaves
its server session idle in transaction, and no view, automation or publisher gets past an open transaction: they all wait until the server ends that
session, which without this setting is when its TCP keepalives give up (minutes with RDS's). The leader's own session ends itself (section 5); this
is every other session. The framework's transactions never wait on anything outside the database, so they are never idle that long; a transaction of
your own that does would be ended too. Set it on the server, not in the connection's startup parameters: a pooler such as PgBouncer refuses startup
parameters it does not know ([failure modes](failure-modes.md#a-pod-vanishes-in-the-middle-of-a-transaction)). The
framework does not set it, but it reads it: when it is 0, `Crablet.layer` fails with `IdleInTransactionTimeoutOff`, in a process that only runs commands
too, and the error says how to set it. `ALTER ROLE` applies to new sessions, so behind a pooler its server connections must be opened again.

Do not count on the default. Postgres's is 0, off. [AWS documents](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Reference.ParameterGroups.html)
24 hours (`86400000`) for Aurora PostgreSQL, which is as good as off: `Crablet.layer` then fails with `IdleInTransactionTimeoutTooLong`. To see what the application
gets, connect as its role and run `SHOW idle_in_transaction_session_timeout`. Not tested on AWS.

## 7. A connection that goes silent

A network can drop a connection and tell neither end. What was sent on it then has no answer, and the connection keeps its place in the pool until the operating
system gives it up, about 15 minutes with Linux's default settings. When every place is taken that way, the whole process stands still. So `Crablet.layer` closes a
connection whose server has not answered for `answerTimeoutMs`, **60 s** by default, and the pool opens another.

**No statement may take longer than that**, a wait for a lock included: it would be cut off though the server is well. Set the server's `statement_timeout` below it
(15 s to start from), and raise `answerTimeoutMs` for a process that runs longer statements, a report for example. An idle connection is not affected, nor is one
that listens. What a `COMMIT` that was cut off did is not known, as with any connection that is lost: repeat the request under its idempotency key.

## 8. A database that is late

Recommended on the application's role: **`lock_timeout`** and **`statement_timeout`**, so a command does not wait for ever. Keep `lock_timeout` above `deadlock_timeout` (1 s by
default), so a deadlock is still reported as one, and well below an automation's `eventTimeoutMs` and a deadline's `fireTimeoutMs` (30 s by default); 5 s for the lock and 15 s
for the statement are a start. A command that a lock timeout ended is run again, up to its `retries`, so with the default 3 its caller can wait about four times
`lock_timeout`, and longer when one append waits for several locks. After that, and at once for a statement timeout, the command API answers `503` with
`Retry-After`: nothing was applied. A view, an automation or a deadline that meets either tries again for as long as it takes, and is not marked `FAILED` for it: watch the lag.

The handlers have limits of their own, on by default: 30 s for a view's batch (`batchTimeoutMs`), an automation's event (`eventTimeoutMs`), a deadline (`fireTimeoutMs`) and a
publish (`publishTimeoutMs`). Those count as failures, so size `batchSize` for a batch to end well within 30 s
([how long the work may take](../../reference/configuration.md#how-long-the-work-may-take)).

## 9. Reads

The default is strict: a read waits up to 5 s for the views and answers `503` if they are behind. Keep it unless a page would rather show stale data
than an error; then make that endpoint `bounded` ([read consistency](../../reference/http.md#read-consistency)).

## 10. Migrations

With more than one instance, apply migrations in a pre-deploy job, not at start-up: five pods applying at once failed in the kind lab, and Flyway with
its lock passed three times out of three ([apply the migrations](run-in-production.md#1-apply-the-migrations)).

## 11. Observability

Export the metrics (`OTEL_EXPORTER_OTLP_ENDPOINT` in the wallet), load the dashboard and its alerts, and keep the [runbooks](runbooks.md) next to
them ([See it on a dashboard](dashboard.md)).
