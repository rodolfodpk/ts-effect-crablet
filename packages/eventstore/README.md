# @crablet/eventstore

The event log on PostgreSQL: **conditional append**, **tag queries**, and the wake-up and leadership primitives the pollers build on. Everything else in the
framework sits on top of this package.

## What it gives you

- **`EventStore`** (`@crablet/eventstore`) - the service: append events with an append condition ("only if nothing matching this query is newer than this position"),
  and read or project the events a query selects. `EventStoreLive` is its layer; **`Postgres.layer(connection)`** (`@crablet/eventstore/Postgres`) is the
  same over a connection pool, in one layer ([ADR-0052](../../docs/adr/0052-short-forms-for-direct-use.md)). An idempotency condition that matches fails with `Duplicate`, which says what it
  matched (the latest event and the requests behind the matches); `findDuplicate` asks the same before appending ([ADR-0034](../../docs/adr/0034-a-repeat-must-be-the-same-request.md)).
  Every stored event has a stable `eventId`, its public identity, not an order ([ADR-0036](../../docs/adr/0036-outbox-delivery-event-id-timeout-and-partial-progress.md)).
- **Used directly** ([the guide](../../docs/guides/build/use-the-event-store-directly.md), [ADR-0050](../../docs/adr/0050-the-event-store-used-directly.md),
  [ADR-0052](../../docs/adr/0052-short-forms-for-direct-use.md)): `readToDecide(query)` reads what a decision depends on, and `decision.append(events)`
  is refused with `Conflict` only for a matching event that read could not see:

  ```ts
  const decision = yield* readToDecide(Query.match(["CopyLent", "CopyReturned"], { copy_id: copyId }));
  // decide on decision.events; to refuse, fail with an error of your own
  yield* decision.append([AppendEvent.make("CopyLent", { copyId, memberId }, { copy_id: copyId, member_id: memberId })]);
  ```

  `read(query, { after, limit })` returns a page of finished events and the `Cursor` to resume from; `stream(query)` pages for you;
  `Query.all()` is every event. `append(events, condition?)` appends, and `transaction(effect)` runs one transaction and wakes the processors after it
  commits. Each is a function over the `EventStore` in the context. `project`, `exists`, `findDuplicate` and `withWakeups` are what the command
  framework builds on.
- **`AppendContext`** - what the store records about an append besides its events ([ADR-0051](../../docs/adr/0051-client-metadata-correlation-and-causation.md)):
  `withCorrelationId(uuid)`, `causedBy(storedEvent)` (only a stored event can be a cause) and `withMetadata(object)`, each around the appends of an
  effect. An event's own metadata is `AppendEvent.metadata`; a read returns it as `StoredEvent.metadata`.
- **Building blocks** - `Tag`, `Query` (`Query.match(types, tags)`), `AppendEvent` (`AppendEvent.make(type, data, tags)`), `AppendCondition`, `LogPosition`, `LogPoint` (a point in the log, the type of a `Marker` and of a processor's progress, `Cursor` its text), `Cursor`, `Marker`, `AppendResult` (what an append returns) and `AppendErrors` (`Conflict`, `Duplicate`, `AppendTooLarge`), each its own import (`@crablet/eventstore/Query`, ...).
- **`defineEvent`** (`/Event`), **`personal`** (`/Personal`), **`Instant`** (`/Instant`) - an event defined once (type, payload schema, tags): `CopyLent(data)` builds it, `CopyLent.where({ copy_id })` queries it with only its declared tag keys, `decodeStored` reads it through the schema; `personal(...)` marks the fields the audit and the event log mask; `Instant` is an instant in a payload. Commands use the same definitions (`@crablet/commands/Domain` re-exports them).
  A query item targets events by type and/or tags; one with neither is refused. A tag's key and value may hold any characters (the key is encoded
  when stored), and a tag repeated on an event is stored once. One append takes at most `maxAppendEvents` events (`EventStoreConfig`, default 50).
  An append is not refused for events its own transaction appended earlier: if your next decision depends on what you just wrote, read again, or
  use `decision.append(events, { firstWrite: true })` or `AppendCondition.firstWrite(condition)`, which refuses (CRB01) an append that is not its transaction's first write. Where this differs from
  the DCB specification, and why: [the compatibility table](../../docs/concepts/dcb-guide.md#compatibility-with-the-specification)
  ([ADR-0049](../../docs/adr/0049-where-the-event-store-differs-from-the-dcb-specification.md)).
- **`SessionClients`** - an optional direct connection for the leader and LISTEN when the application's connection goes through a pooler in transaction mode ([ADR-0024](../../docs/adr/0024-session-connections-for-leader-and-listen.md)).
- **`ProcessConnections`** - the lock session and the LISTEN connection a process holds beside its pool, as a service closed with its layer (`ProcessConnectionsLive`, which `Crablet.layer` provides; [ADR-0055](../../docs/adr/0055-the-process-connections-are-a-service.md)).
- **`EventDecoding`** - the typed `EventDecodingError` for a stored event that cannot be read.
- **`Storage`** - `storageReport()` and `monitorStorage()`: the size of the log and its indexes ([ADR-0019](../../docs/adr/0019-storage-visibility-and-the-tag-table.md)).
- **`testing/InMemoryEventStore`** and **`spec/Spec`** - an in-memory store with the same rules as Postgres, and the conformance suite both must pass.
- **`testing/EventStoreScenario`** - Given/When/Then for code that uses the store directly: `givenEvents(...events).when(code)` gives its value or typed error and the events it appended, in memory.

## Internal

`CorrelationContext`, `Leader` (the session-level advisory lock behind "one process runs this"; an application sets its timings as `Crablet.LeaderOptions`, re-exported by `@crablet/app`), `Listen` (the reconnecting LISTEN), `NotifyPayload` (the wake-up payload), `ServerSettings` (the Postgres setting an application does not start without, `idle_in_transaction_session_timeout`), `TagCodec` (how a tag is stored: `key=value` with the key's `%` and `=` encoded, ADR-0049) and `ReadSnapshot` (what a read could see: the snapshot
`project` returns as `seen`, which the commands combine and put in `AppendCondition.seen`, so an event the read saw is not a conflict,
[ADR-0048](../../docs/adr/0048-a-conflict-is-what-the-read-did-not-see.md)) are plumbing for the sibling packages. They are listed under `crablet.internal` in
[`package.json`](./package.json), applications and the documents do not import them, and they can change without notice ([the boundary](../../docs/reference/README.md#public-api-and-plumbing)).

## Depends on

`effect`, `@effect/sql-pg`, and `@crablet/metrics-otel` for the metrics. The schema comes from [`@crablet/db-migrations`](../db-migrations/README.md).

## Read more

[DCB guide](../../docs/concepts/dcb-guide.md) (what an append condition is for), [ADR-0003](../../docs/adr/0003-non-commutative-append-concurrency-protection.md),
[ADR-0012](../../docs/adr/0012-transaction-position-cursors.md) (cursors), [ADR-0005](../../docs/adr/0005-listen-notify-implementation.md) and
[ADR-0006](../../docs/adr/0006-leader-election-via-sql-reserve.md). You usually reach this package through [`@crablet/commands`](../commands/README.md) rather than directly.

Unit tests: `bun test packages/eventstore/test/*.test.ts`. Integration tests (real Postgres through Testcontainers, needs Docker): `node --test "packages/eventstore/test/integration/*.test.ts"`. Diagnostics (storage cost, outside CI): `packages/eventstore/diagnostics/`.
