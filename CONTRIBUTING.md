# Contributing

Thank you for looking. This project is **experimental and pre-release**: the API changes often and a breaking change is accepted when it is worth it
([ADR-0013](docs/adr/0013-api-evolution-additive-vs-breaking.md)). Read [`docs/README.md`](docs/README.md) first if you have not used it yet.

## Set up

You need **Bun 1.4+** (CI uses 1.4.4), **Node 24+** (`.nvmrc`), and **Docker** for the integration tests.

```bash
git clone https://github.com/rodolfodpk/ts-effect-crablet.git
cd ts-effect-crablet
bun install
```

## Run the checks

```bash
bun run typecheck          # tsc --noEmit across the workspace, and the three pages
bun run test:unit          # fast, no database, runs under Bun
bun run test:unit:coverage # the same with an lcov report at coverage/lcov.info
bun run test:integration   # real Postgres through Testcontainers (Docker), runs under Node
```

Coverage of both suites, merged into one report (`coverage/lcov.info`; takes about 5 minutes, Docker needed): `bun run test:coverage`. How the merge counts lines, and why: [the coverage plan](docs/history/plans/test-coverage.md).

**Coverage may not go down.** CI fails when a package's merged line coverage falls below its own baseline, `crablet.coverage.lines` in its `package.json` (by more than the 0.3-point tolerance; the tolerance, the per-file floor and the floor of the packages as a whole are in [`coverage-baseline.json`](coverage-baseline.json)). Add tests for what you changed; when coverage went up, raise the baselines with `bun run coverage:baseline` and commit the files. Lowering a baseline is done by hand, with the reason in the commit message. Only the packages count; the examples are reported in the log but not gated. Two more rules are checked by the same step: **no source file below 90 %** unless it is listed in its package's `crablet.coverage.fileExclusions` with a reason, and **an exclusion must not be stale** (the file is gone, or is above the floor now, and the entry is removed). What coverage leaves out altogether (tests and their support, diagnostics, scripts, the examples) is in `isMeasured` in `scripts/merge-coverage.ts` and in `codecov.yml`; a test keeps the two in step.

CI runs exactly these three (typecheck, unit with coverage, integration) on every push and pull request to `main`. There is no linter or formatter configured; match the
style of the file you are in.

**The types must tell the truth.** No cast to an Effect type (`Effect`, `Layer`, `Stream`, `ManagedRuntime`), honest error channels, requirements derived from the code,
and every `.ts` file under `tsc`: the rules are in [CLAUDE.md](CLAUDE.md#type-safe). The unit tests check them: `scripts/effect-casts.test.ts` (no cast to an Effect
type), `scripts/typecheck-coverage.test.ts` (every file in a tsconfig) and `scripts/type-escapes.test.ts` (each workspace's `crablet.typeEscapes` may not grow; lower it
with `bun run type-escapes:baseline` after removing escapes). To run an Effect in a test, use `runWith(layer)` from `@crablet/test-support/RunWith`.

**A change to the HTTP API** regenerates `docs/api/*.json` (`bun run docs:api`, and the course app's script). CI then runs `bun run docs:api:breaking` against the base branch: a change that could break a client fails it unless a commit has a line that starts with `BREAKING:` saying what breaks, and that commit updates every consumer ([ADR-0013](docs/adr/0013-api-evolution-additive-vs-breaking.md)).

**SOLID, and who decides.** A change follows SRP, OCP, LSP, ISP and DIP. A violation, new or found, is reported with its options and decided by the maintainer,
never accepted silently ([CLAUDE.md](CLAUDE.md#solid)).

Mutation testing runs apart from that ([the plan](docs/history/plans/mutation-testing.md)): the `mutation.yml` workflow runs every Monday and on demand. Locally,
`bun run mutation` runs Stryker over the tier 1 code and `bun run mutation:check` compares its score with the committed baseline, which may not go down;
`bun run breaks` applies the deliberate breaks of the database-bound code (`scripts/breaks.ts`) one at a time and checks that the integration tests catch each
(needs Docker).

### Run one test

```bash
bun test examples/quickstart/test/quickstart.test.ts                    # a unit test
node --test packages/eventstore/test/integration/storage.test.ts        # an integration test (needs Docker)
```

Unit tests live in `packages/*/test/`, `examples/*/test/` and `tools/*/test/`; integration tests in a `test/integration/` folder next to them. Integration tests run under **Node**, not
Bun, because the Testcontainers PostgreSQL module hangs under Bun. Each integration file starts its own container (`startTestDb` from
[`@crablet/test-support`](packages/test-support/README.md)).

Node runs the TypeScript files directly by stripping types, which rejects TypeScript-only syntax such as constructor parameter properties
(`constructor(private x: number)`); write explicit fields.

## Where things are

[`docs/reference/README.md#packages`](docs/reference/README.md#packages) lists every package and example, and each has its own README. The shape in one line: `eventstore` (the log) ->
`commands` (events, models, commands) -> `commands-http` (REST); `event-poller` -> `views`, `outbox`, `automations` (pollers) -> `views-http` (consistent reads) and `processors-http` (the admin API).

## Common tasks

**Change database-bound code.** A break in `scripts/breaks.ts` finds its text in the file it edits, and that text must occur exactly once: a change to that code
can leave a break with nothing to edit. That does not go unnoticed, since `scripts/breaks.test.ts` runs with the unit tests and fails in CI; update the break's
text. A new database-bound behaviour gets its break, with the integration tests that must catch it.

**Change the database schema.** Add a new numbered file in `packages/db-migrations/sql/` (the next number, today `V8__...sql`) and list it in `packages/db-migrations/src/index.ts`, rather than
editing a migration that may have been applied ([ADR-0047](docs/adr/0047-the-migrations-are-the-schemas-shape.md) is the one exception, made before a first release). Test it from the
state before it: `startTestDb({ migrations: migrationFiles.slice(0, -1) })` starts the test database without it, so the test can put data in and then apply it. Then rewrite
the schema snapshot with `UPDATE_SCHEMA_SNAPSHOT=1 node --test packages/eventstore/test/integration/schema-snapshot.test.ts` and review its diff: it is what the migration
changed. A migration that locks a table says so in its header.

**Add a package entry point.** Add it to `exports` in the package's `package.json`, and decide whether an application should import it. If only the sibling packages should, add it to
`crablet.internal` there (sorted) and describe it under "Internal" in the package's README; `scripts/public-api.test.ts` then keeps applications and the documents away from it
([ADR-0031](docs/adr/0031-api-and-plumbing-are-separate.md)).

**Change the HTTP API.** The OpenAPI descriptions in [`docs/api/`](docs/api) are checked in, and a unit test fails when they are stale. Regenerate the wallet's with
`bun run docs:api`, and the course app's with `node scripts/generate-openapi.ts` from `examples/course-enrolment-app`. The diff is the API change.

**Change an event.** Follow [Evolving events](docs/guides/build/evolving-events.md). Run the wallet's `verify-events.ts` against representative data, and update the committed change-impact
baseline (`test/fixtures/model-impact-baseline.json` in the wallet app) with a reason for each entry.

**Add or rename a metric.** Define it in `packages/metrics-otel/src/`, then run `bun run test:unit`: [`scripts/dashboard.test.ts`](scripts/dashboard.test.ts) fails until the metric has a panel in the
Grafana dashboard (or an alert), or an entry in `NO_PANEL` in that test with the reason it has none. It works out the name Prometheus gives the metric (a counter keeps its name, a gauge gains `_ratio`, a timer becomes `_milliseconds_bucket`, `_count`, `_sum`),
so a rename that leaves a panel or an alert querying the old name fails the same test. Declare the metric's **labels** in `LABELS` in that test, from where it is recorded: a panel or an alert that groups or filters by a label its metric does not carry fails too (leadership is per module, tagged `lock_key`, not per processor; a query grouping by `processor` there "had data" and was wrong).

**Change the dashboard or the alerts.** The dashboard JSON is generated: edit the definition in [`scripts/build-dashboard.ts`](scripts/build-dashboard.ts) and run `bun run dashboard:build`; the test fails if the committed
`ops/grafana/crablet-dashboard.json` differs. The alert rules, `ops/grafana/alerts.yaml`, are written by hand and checked by the same test, which also requires each rule's `runbook` to be a section of [`docs/guides/operate/runbooks.md`](docs/guides/operate/runbooks.md). Both were tried against the `grafana/otel-lgtm` image in [`ops/compose.yaml`](ops/compose.yaml)
([See it on a dashboard](docs/guides/operate/dashboard.md)).

**Change the processors admin API.** [`@crablet/processors-http`](packages/processors-http/README.md) is a contract a client is typed against: add fields, never remove or retype one, and give a changed meaning a new path
([ADR-0020](docs/adr/0020-processors-admin-api.md)). Every endpoint stays behind `ProcessorsAuthorization`.

**Run a diagnostic.** `packages/*/diagnostics/` holds experiments that measure rather than assert (real Postgres, Docker). CI does not run them. For example:

```bash
N=200000 node --test packages/eventstore/diagnostics/storage.diagnostic.ts    # then read the DIAG lines
```

Each file's first lines say what it measures and which environment variables it reads. Measure with the real code paths: an approximation of a query has misled this
project before ([the reliability report](docs/history/plans/reliability-and-scale-diagnostic.md) records where).

## Documentation

- **Where a new page goes.** Each folder under `docs/` is one kind of document; put a page where a reader would look for it, and list it in [`docs/README.md`](docs/README.md), the one map (the folder indexes point to it; `scripts/docs-index.test.ts` fails when a guide, concept or reference page is missing from it):

  | Folder | Kind | A page here... |
  |---|---|---|
  | `tutorial/` | learning, in order | is a step that ends with something that runs |
  | `concepts/` | understanding | explains one idea and why it is so, and links the decision records behind it |
  | `guides/build/` | a task while writing an application | is a checklist with code from a tested file |
  | `guides/operate/` | a task while running one | says what to set, what to watch and what to do when it goes wrong |
  | `reference/` | looking up | is mostly tables: options, variables, endpoints, metrics |
  | `adr/` | a decision | is a record with a status; it is not where a reader learns the idea |
  | `history/` | records | is a plan or the work log, kept as written |

  Applications that teach go in `examples/`; programs for operating or testing them (the chaos lab, the admin page) go in `tools/`.
- **Code in documents comes from tested files.** A block tagged `<!-- file: path#region -->` must equal the lines between `// #region name` and `// #endregion name` in
  that file; the sync tests (`scripts/guides-sync.test.ts`, `tutorial-sync.test.ts`) fail when they differ. Edit the source file, then paste the same lines into the document. Every TypeScript block in a guide or the README is tagged; a short sketch that is not a file is marked `<!-- excerpt -->` on the line before it.
- **Links are checked.** `scripts/docs-links.test.ts` fails on a broken relative link, a broken `#anchor`, or a documentation path in a source comment that does not exist.
- **Decisions get a record** when they have a lasting effect on the shape of the code: add `docs/adr/NNNN-title.md` (status, context, decision, consequences) and list it in
  [`docs/adr/README.md`](docs/adr/README.md) under the right heading. One-off findings and gotchas go in the work log, [`docs/history/NOTES.md`](docs/history/NOTES.md), not in a decision record.
- **Plans are records.** A plan in `docs/history/plans/` is written before the work and kept after it; update its status in [`docs/history/plans/README.md`](docs/history/plans/README.md).
- **Diagrams are Mermaid** in fenced `mermaid` blocks (GitHub draws them), kept in [`docs/concepts/architecture.md`](docs/concepts/architecture.md) (the framework) and [`docs/concepts/c4-examples.md`](docs/concepts/c4-examples.md) (the two example applications). They are not
  checked against the code, so when a flow changes, change its diagram in the same commit; `scripts/mermaid.test.ts` checks only that every one of them parses,
  so none shows on GitHub as an error box.
- Use the same example domains as the existing documents: course enrolment to teach (the README, the quick start, the tutorial), the wallet for the full application, and the
  transfer between two accounts in the DCB guide.

## Making a change

- One logical change per commit, with a message that says what changed and why. A breaking change updates every example, test and document in the same commit.
- Add or update tests with the change; a bug fix starts with a test that fails.
- Run the three checks above before you push. Integration tests are slower, so run the ones near your change while you work and the whole suite once at the end.
