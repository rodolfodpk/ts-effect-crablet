# ADR-0009: Build on Effect 4, pinned exactly

## Status

Accepted (Phase M). Updated 2026-10-01: Effect 4.0.0 is released and the repo moved from `4.0.0-rc.118` to `4.0.0` (see the addendum at the end).

## Context

The repo started on Effect 3.21 (`effect`, `@effect/sql`, `@effect/sql-pg`, `@effect/platform`,
`@effect/platform-node`, each versioned independently). Effect 4 unifies versioning across the
ecosystem and folds `@effect/sql` and `@effect/platform` into the core `effect` package. The API
redesign planned for this repo is a breaking rewrite of the low-level command/event-store surface
anyway, so migrating first avoids doing that work twice. Effect 4 is a release candidate
(`4.0.0-rc.118` when this was decided; `4.0.0` shipped later, see the addendum); npm has no separate LTS line.

## Decision

- Depend on `effect`, `@effect/sql-pg` and `@effect/platform-node` at the **same exact** version
  (`4.0.0`; it was `4.0.0-rc.118` until the stable release); no ranges. Bump deliberately, all three together, and re-run the whole suite.
- Import SQL from `effect/sql`, HTTP from `effect/http` and `effect/http-api`. The migration guide
  written for the beta shows an `effect/unstable/*` prefix; in this release candidate the modules
  live at those unprefixed paths (check `node_modules/effect/package.json` `exports`).
- Write new code against the v4 idioms (`Context.Service`, `Context.Reference`, `Effect.catch`,
  `Effect.forkDetach`, ...). No compatibility layer for v3.

## What changed for this codebase (and is not obvious from the types)

- **`@effect/sql-pg` no longer wraps node-postgres.** It ships its own wire-protocol client with a
  binary type registry. Consequences: (1) columns with no registered codec fail to decode - `xid8`
  (`transaction_id`) is read as text (`transaction_id::text`), with `ORDER BY` on the *qualified*
  column so it still sorts by the real xid8; (2) `int8` comes back as `bigint`, not a string;
  (3) `pg` remains a dependency only where a raw client is used directly (`test-support`, the wallet
  example's migration runner, and two tests).
- **`SqlError` is nested.** The Postgres error (with SQLSTATE `code`) is `error.reason.cause`;
  detection of "undefined table" (42P01) reads it there.
- **`PgClient.listen` returns an Effect yielding a queue**, consumed with
  `Stream.unwrap(Effect.map(listen, Stream.fromQueue))`; `Stream.groupedWithin` yields arrays, not
  `Chunk`s. `PgClient.notify` now works for dynamic payloads (see ADR-0005).
- **HttpApi was redesigned.** Endpoints take an options object (`params`, `query`, `payload`,
  `success`, `error`); a status is attached to an error class with the `{ httpApiStatus: N }`
  annotation (a plain `Schema.Class` still encodes to exactly its fields, no `_tag`); handlers are
  registered with `HttpApiBuilder.group(api, name, handlers => Effect.succeed(handlers.handle(...)))`,
  the routes with `HttpApiBuilder.layer(api)`, and served with `HttpRouter.serve(routes)`. Returning
  a raw `HttpServerResponse` (chosen status and headers) still bypasses success encoding.
- `Metric`: three type parameters became two; `tagged` -> `withAttributes`, and `increment`,
  `incrementBy`, `set` are all `Metric.update`. `FiberRef` -> `Context.Reference` (correlation
  ids). `Cause` is a flat list of `reasons`. `Effect.yieldNow` is a value, not a function.
  `TestClock` lives in `effect/testing`. `Schema.decodeUnknown` -> `decodeUnknownEffect`; parse
  failures are `SchemaError`.

## Consequences

- A release-candidate dependency can change between candidates. Exact pinning plus the full
  integration suite (real Postgres, real HTTP) is the safety net; upgrade on purpose, not by range.
- ADR-0004, ADR-0005 and ADR-0006 were each re-verified on v4 and carry an addendum.
- The `pg` package is no longer a transitive requirement of the Effect SQL layer, so a deployment
  needs it only for tooling that uses a raw client.

## Addendum (2026-10-01): moved to 4.0.0

`effect`, `@effect/sql-pg` and `@effect/platform-node` (and `@effect/platform-browser`) were published at `4.0.0`, now the npm `latest`
tag. The bump was tried first in a throwaway worktree and then applied: every `package.json` pin changed from `4.0.0-rc.118` to `4.0.0`, with no
code change. Typecheck clean, 300 unit and 202 integration tests green (the integration suite twice), and the generated OpenAPI
descriptions in `docs/api/` are byte-identical. The imports named above (`effect/sql`, `effect/http`, `effect/http-api`) are unchanged in the
stable release. ADR-0004 and ADR-0005 were verified on rc.118 and their behaviour held on 4.0.0 (the whole suite exercises both). The rule stands:
bump all Effect packages together, exact versions, full suite.

## Addendum (2026-10-09): moved to 4.0.2

`effect`, `@effect/sql-pg`, `@effect/platform-node` and `@effect/platform-browser` went from `4.0.0` to `4.0.2` (the npm `latest`; Foldkit from 0.165.0 to 0.167.0 in the three UIs). Two things needed a change, both in tests:

- **The derived HTTP client's methods are generic over a response mode** (`decoded-only`, `response-only`, `decoded-and-response`). `ReturnType` of a generic function uses the constraint, so the type-level contract test (`contract-api.types.ts`) saw the union of all three modes; it now instantiates the default mode first. Runtime and the generated OpenAPI descriptions are unchanged.
- **Closing a pool now waits for the connections still reserved from it.** Two leader tests built a layer around each call, so the pool was closed while the leader still held its connection, and the call never returned. They now share one `ManagedRuntime` per file and release what they take (`leader-election.test.ts`, `leader-liveness.test.ts`). Nothing in the application changed: every module releases its leader before its client goes (the wallet's end-to-end tests stop an instance under load and pass).

Typecheck clean, 838 unit and 394 integration tests green. ADR-0024's findings (pool of 7 or more, listen reserving a pooled connection) were rechecked on 4.0.2 by `session-clients.test.ts` and `pgbouncer-e2e.test.ts`, both in that run.


## Addendum (2026-10-27): moved to 4.0.6

`effect`, `@effect/sql-pg`, `@effect/platform-node` and `@effect/platform-browser` went from `4.0.2` to `4.0.6` (the npm `latest`), Foldkit from 0.167.0 to
0.169.0 in the three UIs (its peer dependency is still `effect: 4.0.0` exact; it resolves the workspace's 4.0.6, one copy), with the patch releases of
`pg` (8.23.1), `@testcontainers/postgresql` (12.2.1), `vite` (7.3.7) and Bun (1.4.4, `@types/bun` and CI). The `undici` that `@effect/platform-node` brings is
now 8.12.3, which closes its two high denial-of-service advisories; what `bun audit` still reports is in test and build tooling only (Testcontainers'
`undici` 6, `@grpc/grpc-js` and `brace-expansion`, and `fast-uri` under the OpenAPI test's parser). Three changes followed:

- **`PgClient.layer` is generic over its config's requirements** (`PgPoolConfig<R>`). `Parameters<typeof PgClient.layer>[0]` now instantiates `R` as
  `unknown`, which leaked into `Crablet.layer` and `sessionClientsLayer` as a layer with unknown requirements; both now name `PgClient.PgPoolConfig`.
- **An `Int`'s JSON Schema is bounded** by `Number.MAX_SAFE_INTEGER` either way, and the numeric-string pattern of `retry-after` was rewritten (it
  accepts the same strings without the backtracking-prone `\d*\.?\d+`). The generated OpenAPI descriptions in `docs/api/` were regenerated, and the two
  tests that spelled an integer's schema now include the bounds.
- **Bun 1.4.4 no longer reports a line that holds only a closing brace** in its coverage. The merge of the two suites' coverage counted every line Node
  reports as missed, so each brace of a function only the unit suite runs became a miss, and the gate failed in every package (CI on the first push).
  `scripts/merge-coverage.ts` now counts a line only Node misses when it looks like code (the filter it already used for files Bun never loaded), which
  also removes the documented imprecision of comments inside blocks. With Bun 1.4.4 the gate passes: 99.7 % against a baseline of 99.6 %.

Majors left for later: Node's types 26 (CI runs Node 24), `@readme/openapi-parser` 10, Vite 8. Typecheck clean, 1121 unit and 499 integration tests green.

## Addendum (2026-11-08): moved to 4.1.2

`effect`, `@effect/sql-pg`, `@effect/platform-node` and `@effect/platform-browser` went from `4.0.6` to `4.1.2` (the npm `latest`), Foldkit from 0.169.0 to
0.170.0 in the three UIs. Foldkit 0.170.0 declares `effect: ~4.1.0` as its peer, so staying on 4.0 would have held the UIs at 0.169. The root
`package.json` now names `packageManager: bun@1.4.4`, the version CI and the wallet image already use. One change followed:

- **The OpenAPI document gives a JSON-encoded string its `contentSchema`.** A field that is a string holding JSON (`contentMediaType:
  application/json`) now also describes the shape of that JSON. `docs/api/course-enrolment-openapi.json` was regenerated; the wallet's is unchanged.

Typecheck clean, 1336 unit and 552 integration tests green, coverage at or above its baseline.

## Addendum (2026-11-16): moved to 4.1.4

`effect`, `@effect/sql-pg`, `@effect/platform-node` and `@effect/platform-browser` went from `4.1.2` to `4.1.4` (the npm `latest`). Foldkit stays at
0.170.0, still the latest, whose `~4.1.0` peer range accepts the patch. One change followed:

- **`@effect/sql-pg` fails a row with a column it has no codec for and that is not text.** `xid8` is such a column: read without a cast, it arrives as
  binary data, which 4.1.2 handed back as a garbled string and 4.1.4 rejects with `PgTypesCodecError` ("Failed to decode row"). Every cursor read already
  cast `last_transaction_id::text`, but the views', automations' and outbox's management services read their progress rows with `SELECT *`, so
  `getProgressDetails` and `getAllProgressDetails` failed. They now name the columns their row type reads. Any new query that returns an `xid8` must cast
  it to text.

Typecheck clean, 1336 unit and 552 integration tests green; both OpenAPI documents unchanged.

## Addendum (2026-12-02): moved to 4.2.0

`effect`, `@effect/sql-pg`, `@effect/platform-node` and `@effect/platform-browser` went from `4.1.4` to `4.2.0` (the npm `latest`), with no code change. Of
the release's breaking changes, only `HttpRouter.serve` (it now always builds its own router) touches this repository, and nothing here depended on the old
behaviour. 4.2.0 ships Effect UI (`effect/ui`), the successor of Foldkit.

- **Foldkit stays at 0.170.0, on a copy of Effect of its own.** Foldkit (0.171.1 the latest) peers `effect ~4.1.0`, so bun installs a nested
  `effect@4.1.7` and `@effect/platform-browser@4.1.7` for it: each of the three pages runs two copies of Effect until it moves to Effect UI
  ([plan](../history/plans/effect-ui-migration.md)). **Done the same day:** the three pages are on Effect UI and the nested copy is gone
  ([ADR-0058](0058-the-pages-are-built-with-effect-ui.md)).

Typecheck clean, 1531 unit and 581 integration tests green; both OpenAPI documents unchanged.

## Addendum (2026-12-22): Bun 1.5.0

Bun went from 1.4.4 to 1.5.0 (`packageManager`, `@types/bun`, CI and the wallet image's build stage), with no code change. 1.4.5 and 1.5.0 both carry
security fixes. `engines` stays at `>=1.4`: nothing here needs 1.5. Of the release's breaking changes, the ones that could have mattered do not apply:

- **Async assertions need an `await`**: no `.resolves` or `.rejects` was found without one.
- **`Bun.serve` and `bun build` default to production**: neither is used (`Bun.build` is, in one test helper).

Typecheck clean, 1550 unit and 581 integration tests green, coverage at or above its baseline, and the wallet image builds.
