# Upgrade notes

*Guide · whoever deploys a new version · [configure it](configure.md) read · 5 minutes*

[← All guides](../../README.md#operate-tasks-while-running-it)

What an upgrade can break, and what to do before it. There is no version 1 yet, so the notes go by date.

## 2026-12-28: every wait on the database has a limit

From [ADR-0060](../../adr/0060-every-wait-on-the-database-has-a-limit.md). Before you deploy:

1. **Set `idle_in_transaction_session_timeout` on the server, 15 s to start from.** The application does not start with it off, nor with more than 5 minutes. Postgres's default is
   off, and AWS documents 24 hours for Aurora PostgreSQL. Connect as the application's role and run `SHOW idle_in_transaction_session_timeout` to see what it gets
   ([how to set it](configure.md#6-a-pod-that-vanishes-in-a-transaction)). A transaction of your own that waits for longer than that on something outside the database is ended.
2. **Find the slow work.** A view's batch, or an automation's event, that takes more than 30 s now fails, and one that always does ends as `FAILED`. Look at
   `crablet.view.project.duration` and `crablet.automation.decide.duration`; both time a whole batch, though an automation's limit is for one event. Lower the view's `batchSize`, or raise `batchTimeoutMs` or `eventTimeoutMs`
   ([how long the work may take](../../reference/configuration.md#how-long-the-work-may-take)).
3. **Find the slow statements.** None may take longer than 60 s (`answerTimeoutMs`), a wait for a lock included: its connection is closed. Set the limit higher, or to `"off"`,
   for a process that runs reports ([a connection that goes silent](configure.md#7-a-connection-that-goes-silent)).

What else changes:

- **The command API can answer `503` with `Retry-After`** where it answered `500`: the server's `lock_timeout` or `statement_timeout` ended the command. Nothing was applied, so the
  client may send it again. A lost connection stays a `500`, since its commit may have been applied: repeat it under its idempotency key.
- **A command is run again after a lock timeout**, within its `retries`, so with a `lock_timeout` set its caller can wait longer than before.
- **A lock or statement timeout no longer counts toward `maxErrors`.** A processor that meets one goes on trying and is not marked `FAILED`, so have an alert on the lag.
- **A caller's own `Effect.timeout` over a command now returns** when a connection is silent. What the command did is then not known.
- **`Crablet.layer` can fail with `IdleInTransactionTimeoutOff` and `IdleInTransactionTimeoutTooLong`**, which code that handles its errors one by one must add.
