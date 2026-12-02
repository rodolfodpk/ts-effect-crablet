# Roadmap

*Status · adopters and contributors · none · 3 minutes*

Where the project is, what is open, and what is deliberately not decided. It is written from the [plans](docs/history/plans/README.md) and the
[decision records](docs/adr/README.md); when one of those changes, this page changes with it. Nothing here has a date.

## Where it is

**Pre-release.** The framework is complete enough to build and run an application: commands with dynamic consistency boundaries, views, automations,
deadlines, an outbox, an HTTP layer with OpenAPI, consistent reads, leadership with failover (a silent partition taken over in about 20 s, one lock
session and one LISTEN connection per process: [ADR-0045](docs/adr/0045-a-leader-session-ends-itself-when-the-leader-goes-silent.md),
[ADR-0046](docs/adr/0046-one-lock-session-per-process.md)), event evolution checks, metrics, a dashboard and a chaos lab
([what is guaranteed and measured](docs/evidence.md)). The API is not stable: a breaking change is made whenever it is worth it, and the packages are
not on npm ([ADR-0013](docs/adr/0013-api-evolution-additive-vs-breaking.md)).

## Open work

| Item | State | Record |
|---|---|---|
| Mutation testing of the core packages | tier 1 measured with `bun run mutation` (72.4 %, now 92.0 % after the triage of nineteen files, among them `Model.ts`, `Leader.ts` and `EventProcessor.ts`); a ratchet keeps it there (`bun run mutation:check`, weekly in CI and on demand); the database-bound code by 35 deliberate breaks (`bun run breaks`), all caught | [plan](docs/history/plans/mutation-testing.md) |
| `Period.hour` | needs a "latest matching event" primitive in the event store first, because the turnover read grows with the number of periods | [period follow-ups](docs/history/plans/period-follow-ups.md) (B1, B2) |
| The timed walk-through of the documents by a person who did not write them | a test sheet is ready and has not been run; an AI agent's cold-start run is recorded and its findings fixed, but it cannot measure reading time | [test sheet](docs/history/plans/newcomer-walkthrough.md), [record](docs/history/plans/newcomer-accessibility.md) |

## Deliberately not decided

| Question | Why it is open | Record |
|---|---|---|
| Retention: deleting or archiving old events | No usage that needs it yet; storage is made visible instead | [ADR-0019](docs/adr/0019-storage-visibility-and-the-tag-table.md) |
| Erasing personal data (crypto-shredding) | Planned; fields are already marked with `personal(...)`, so encryption can follow the same declaration | [events over time](docs/concepts/events-over-time.md#personal-data) |
| Rules for evolving the OpenAPI description | Deferred until there is an external consumer | [API follow-ups](docs/history/plans/api-follow-ups.md) (item B) |
| Server rendering of the pages | An optional spike, not started; it would use Effect UI's `HtmlServer` and `HtmlHydrate` ([ADR-0058](docs/adr/0058-the-pages-are-built-with-effect-ui.md)) | [API follow-ups](docs/history/plans/api-follow-ups.md) (item G) |
| Tested against RDS Proxy and a managed database | Not done; the pooler path was tested on PgBouncer in Docker | [ADR-0024](docs/adr/0024-session-connections-for-leader-and-listen.md) |

## Before a 1.0

Nothing is scheduled. What a 1.0 would have to include, from the records above:

- the packages published to npm;
- the API stability machinery ADR-0013 deferred for the TypeScript API: per-version snapshots of the public API and a test that a change to it is
  additive (the HTTP API has one already: `scripts/openapi-breaking.ts` compares the OpenAPI documents with the base branch on every pull request, and fails a breaking change
  unless a commit of the pull request says `BREAKING:`);
- versioned HTTP paths, and OpenAPI snapshots frozen per version.

Done since this list was written: several instances applying the migrations at once take turns (`migrateIfFresh` holds a transaction-level
advisory lock; [ADR-0022](docs/adr/0022-runtime-roles.md), update of 2026-11-27).
