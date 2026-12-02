# Reference

*Reference · developers and operators · none · look up*

Tables to look things up in. To learn the ideas, read the [concept pages](../README.md#concepts-understand-the-ideas) instead.

| Page | What is in it |
|---|---|
| [Commands and models](./commands.md) | `defineCommand` options, what `decide` returns, error kinds and their HTTP statuses, `defineModel`, `defineEvent`. |
| [Views](./views.md) | `defineView` operations, `viewTable` column types, processor settings. |
| [HTTP](./http.md) | Endpoints, command answers by status, read-consistency parameters and settings. |
| [Configuration](./configuration.md) | `Crablet.layer` options, the wallet's environment variables and health endpoints. |
| [Metrics and spans](./metrics.md) | Every metric and span the packages record. |
| [Database tables](./tables.md) | The tables the framework owns. |
| [Glossary](./glossary.md) | Every word the documents use. |

## Public API and plumbing

Every `@crablet/<package>/<Name>` import is an entry point listed in the package's `package.json` (`exports`). Most are the API: what an application imports. A few are
**plumbing** that the sibling packages build on: the engine's fetcher, handler and progress-tracker parts in `@crablet/event-poller`, the reconnecting LISTEN and the
wake-up payload in `@crablet/eventstore`, the progress channel in `@crablet/views`, and each module's processor builders (`make*Processor`, `start*Processor`) and
management service, which `@crablet/app` runs and serves (`Crablet.processors`, `Crablet.catalog`). Those are listed under `crablet.internal` in the same
`package.json`, described in the package's README under "Internal", and **can change without notice**.

The decision is [ADR-0031](../adr/0031-api-and-plumbing-are-separate.md). The line is enforced: `scripts/public-api.test.ts` fails if an example's or a tool's source, or a page of these documents, imports an entry point listed as internal. To
promote one to the API, remove it from the list and document it; to demote one, add it (which is a breaking change for anyone importing it).

`@crablet/event-poller` is the engine behind the views, automations, outbox and deadlines modules, not a way to write your own processor.

## Packages

Grouped by layer: the event store API, the command framework built on it, the processors that read the log, and what sits around them.

### The event store API

What the DCB specification describes: read, read to decide, append under a condition, used on its own ([the guide](../guides/build/use-the-event-store-directly.md)) or under the commands.

| Package | What it is |
|---|---|
| [`packages/eventstore`](../../packages/eventstore/README.md) | The event store: conditional append, tag queries, LISTEN/NOTIFY, leader election, a storage report; plus the spec and an in-memory store for tests; used on its own: [the guide](../guides/build/use-the-event-store-directly.md) |
| [`packages/db-migrations`](../../packages/db-migrations/README.md) | The SQL migrations V1 to V7 (V1 to V5 one file per part of the schema: the event log and its tag-key table, the conditional append, the command audit, the processors' progress, the deadlines; then one file per change), as a plain file bundle |

### The command framework

On the event store API: models, typed decisions, retries, repeats recognised, the audit.

| Package | What it is |
|---|---|
| [`packages/commands`](../../packages/commands/README.md) | The authoring API: `defineEvent`, `defineModel`, `defineCommand`, the `CommandExecutor`, `Crablet.layer`, and Given/When/Then test helpers |

### Processors

Reading the log in the background.

| Package | What it is |
|---|---|
| [`packages/event-poller`](../../packages/event-poller/README.md) | Generic polling engine (progress tracking, backoff, leader-gated fibers) — the shared base the views, outbox, automations and deadlines modules build on |
| [`packages/views`](../../packages/views/README.md) | Read-model projections: `ViewProjector`s driven by the poller, with subscription and management services |
| [`packages/automations`](../../packages/automations/README.md) | Automations: react to an event by issuing a follow-up command |
| [`packages/deadlines`](../../packages/deadlines/README.md) | Deadlines: run a command once a time has passed ([ADR-0043](../adr/0043-a-deadline-is-an-event-in-the-log.md)) |
| [`packages/outbox`](../../packages/outbox/README.md) | Transactional outbox: per-topic publishers fed from the event stream by the poller |

### HTTP

| Package | What it is |
|---|---|
| [`packages/commands-http`](../../packages/commands-http/README.md) | A REST API over your commands, with RFC 7807 problem-detail errors |
| [`packages/views-http`](../../packages/views-http/README.md) | Consistent reads over views: a read can wait for a write's marker (or the head of the log) before it answers, and is refused with a 503 or marked stale if a view is behind (used by the wallet's and the course app's reads) |
| [`packages/app`](../../packages/app/README.md) | An application's wiring: `Crablet.layer` (database, event store, executor) and the background modules declared once and run (`Crablet.processors`) or only listed (`Crablet.catalog`) by each process |
| [`packages/modules`](../../packages/modules/README.md) | The contracts the background modules implement and their consumers depend on: a module's management service and its data, and a processor source for the admin API |
| [`packages/processors-http`](../../packages/processors-http/README.md) | An admin API over the processors: list them (status, failures, cursor, backlog), pause, resume or reset one; and the event log, page by page, with personal data and metadata masked ([ADR-0050](../adr/0050-the-event-store-used-directly.md)); closed until the application provides an authorization ([ADR-0020](../adr/0020-processors-admin-api.md)) |

### Operating it

| Package | What it is |
|---|---|
| [`packages/metrics-otel`](../../packages/metrics-otel/README.md) | Metrics (commands, event store, poller, leader, views, outbox, automations, storage) |
| [`packages/test-support`](../../packages/test-support/README.md) | A throwaway Postgres (Testcontainers) for integration tests |

### Examples and tools

| Package | What it is |
|---|---|
| [`examples/course-enrolment-app`](../../examples/course-enrolment-app/README.md) | The [tutorial](../tutorial/README.md)'s small service: two rules decided together, Postgres, HTTP + OpenAPI, views (two started, a third declared and tested), deadlines, reads that wait for a write's marker |
| [`examples/course-enrolment-ui`](../../examples/course-enrolment-ui/README.md) | An Effect UI page for that API: a typed client, marker reads, live updates ([tutorial step 5](../tutorial/05-a-page-that-uses-it.md)) |
| [`tools/processors-admin-ui`](../../tools/processors-admin-ui/README.md) | A generic Effect UI page for the processors admin API: a table of processors with Pause, Resume and Reset (with a confirmation), and an Events tab that browses the log; works against any application that mounts the API |
| [`tools/chaos-ui`](../../tools/chaos-ui/README.md) | An Effect UI page and a local server for the kind lab: who leads each module, the load generator, the pods, faults chosen to run for N minutes, a consistency check of the data, and a reset ([the guide](../guides/operate/run-the-kind-lab.md)) |
| [`examples/quickstart`](../../examples/quickstart/README.md) | The [README example](../../README.md) as a script that runs with no database |
| [`examples/wallet-example-app`](../../examples/wallet-example-app/README.md) | End-to-end example: wallet commands, views, an automation, an outbox, and HTTP composed together |

## Build & test

Requires Node 24+ (see `.nvmrc`) and Bun 1.4+.

```bash
bun install
bun run typecheck          # tsc --noEmit across the whole workspace
bun run test:unit          # fast tests, no database - runs under Bun
bun run test:unit:coverage # same suite, with an lcov report at coverage/lcov.info
bun run test:integration   # real Postgres via Testcontainers (needs Docker) - runs under Node
```

The in-memory store and Postgres pass the same conformance suite plus a differential test on random histories, so scenarios are a faithful stand-in;
concurrency (races, conflict retry) is tested against Postgres only.
