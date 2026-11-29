# ADR-0056: A command reports its outcome, and the served API its requests

## Status

**Accepted** (2026-11-28, the maintainer's decisions: the OpenTelemetry name for the HTTP metric, and the per-attempt metrics kept beside the new
ones). Built: `reportExecution` and `outcomeOf` (`packages/commands/src/CommandOutcome.ts`), used by the executor; `crablet.command.executions` and
`crablet.command.execution.duration` (`@crablet/metrics-otel/CommandMetrics`); `requestMetricsLayer` (`@crablet/commands-http/RequestMetrics`),
added by `serveApi`, recording `http.server.request.duration` (`@crablet/metrics-otel/HttpMetrics`); the dashboard's command and HTTP panels and
the `Commands are failing` alert. Tests: `packages/commands/test/command-outcome.test.ts`, `packages/commands-http/test/request-metrics.test.ts`.
The last item of the `@crablet/app` plan's "what this plan does not improve" list ("observability of the commands and of HTTP").

## Context

What a command and a request already report, read from the code:

- **A span per command**, `crablet.command` (`CommandExecutor.ts`, `runDecoded`): the whole execution, retries included, with
  `crablet.command.name` and `crablet.command.max_retries`. The reads and the append are its children (`crablet.eventstore.project`,
  `crablet.eventstore.append`).
- **A span per request**, from Effect's own server (`HttpMiddleware.tracer`, effect 4.1.4): `http.request.method`, the URL,
  `http.response.status_code`, and `http.route` set by the router. A command run by `serveApi` runs in the request's fiber, so its span is a child
  of the request's: one trace goes from the request to the append already. Effect's `HttpMiddleware.logger` writes the `http.span=…ms` log lines.
- **Command metrics** (`@crablet/metrics-otel/CommandMetrics`), all by `command_type`: `crablet.command.handle.duration`, `.successes` and
  `.failures`, recorded by `observe` around **each attempt** (one transaction), and three counters: `idempotent_duplicates`,
  `idempotency_mismatches`, `conflict_retries`. The dashboard's command panels read them ("Failed attempts/s", "Command p95", "Commands per second").
- **No HTTP metric.** Effect 4.1.4 has a tracer and a logger middleware, and no metrics middleware.

What is missing:

1. **What a command ended as.** The span does not say it. `handle.failures` counts per attempt and mixes three different things:
   - a declared domain error (`WalletIsClosed`, kind `conflict`), which is a business answer, not a fault;
   - a `Conflict` that the next attempt retries;
   - a fault (`SqlError`, `AppendTooLarge`, an exhausted retry, a defect).

   An alert on "failures" fires on customers being told "insufficient funds". An idempotent repeat counts as a success, and separately in
   `idempotent_duplicates`. Effect's `withSpan` marks the span failed for every failure, so a domain error is an error span in every trace backend.
2. **Requests by route and status.** The rate of 4xx and 5xx per command or read, and the latency per route, are only in traces, which are sampled.
3. **The way from a trace to the log.** A command's events carry a `correlationId` (ADR-0051); its span does not, so a trace cannot be matched to the
   events it wrote, or the other way round.

The command's outcome is already a type: `ExecutionResult` (created or idempotent) or the `E` of `run` (the declared domain errors,
`IdempotencyMismatch`, `Conflict`, `AppendTooLarge`, `SqlError`). Reporting it adds no concept for the application: it is the same answer, counted.

## Decision

1. **One outcome per execution, from the command's own result.** After the retries, an execution is exactly one of:

   | `outcome` | when |
   |---|---|
   | `created` | it appended |
   | `idempotent` | a repeat, or a decision that did nothing (`noop`) |
   | `rejected` | a declared domain error; with `error` (its tag) and `kind` (`not_found`, `invalid`, `conflict`, `forbidden`) |
   | `mismatch` | `IdempotencyMismatch`: the same key with another request |
   | `conflict` | `Conflict` after the last retry |
   | `interrupted` | it was interrupted: a client that went away, a caller's timeout, a process shutting down. Not a fault *(added by the review of 2026-11-29)* |
   | `error` | anything else: `SqlError`, `AppendTooLarge`, an `EventDecodingError`, a defect; with `error` (the tag or `defect`) |

   `error` takes its values from the declared errors and the framework's few: a bounded set, fixed by the code, never a message.
   An input that does not decode (`InvalidInput`, from `run`) is not an execution: nothing ran, so it has no outcome; over HTTP it is a 400 in
   the request metric.
2. **The span says it.** `crablet.command` gains `crablet.command.outcome`, `crablet.command.attempts`, and, when present, `crablet.command.error`,
   `crablet.command.error_kind` and `crablet.correlation_id`. A `rejected`, `idempotent` or `mismatch` execution ends its span **ok**: the
   executor turns the declared error into a value inside the span and fails with it again outside, so `E` does not change. `conflict`, `interrupted` and `error`
   end it failed, as now. The report is made on exit (`Effect.onExit`), so an execution interrupted from outside is reported too.
3. **One counter and one timer per execution**, beside the per-attempt ones: `crablet.command.executions` (counter) and
   `crablet.command.execution.duration` (timer), by `command_type` and `outcome`, and `error` for `rejected` and `error`. The attempt triplet
   (`handle.*`) and the three counters stay: they answer "how hard is the store working", the new pair "what did the callers get". The dashboard
   gains a panel of executions by outcome; the alert on faults reads `outcome="error"`, never `rejected`.
4. **The served API counts its requests.** `serveApi` (`@crablet/commands-http`, ADR-0042), which every application's API goes through, adds a
   middleware that records `http.server.request.duration` (a timer) by `http.request.method`, `http.route` and `http.response.status_code`: the
   OpenTelemetry semantic-convention name and attributes, which backends already chart, rather than a `crablet.` name. The route is the router's
   template (`/api/wallets/:walletId`), never the URL; a command's route is its own (`POST /api/commands/open_wallet`), so the
   series is per command with no extra attribute. The middleware is a global `HttpRouter.middleware`: after the handler it reads the route from
   `HttpRouter.RouteContext` and the status from the response, or, when the handler failed, from `HttpServerError.causeResponse` (the
   response the server will send: 404 for no route, 500 for a defect, 499 for a client that gave up). A request that matched no route has no
   `http.route`, as the convention says. A request the client gives up on is counted as a 499: the server runs the middleware uninterruptibly and
   only the route's handler interruptibly, so the abort reaches the middleware as the handler's exit, annotated `ClientAbort`. It lives in
   `commands-http` because `serveApi` does, and so it covers the reads (`views-http`) and the admin (`processors-http`) served by the same router;
   no package gains `@effect/platform-node`. What it counts is the routes of the router a `serveApi` is served on, once: one `serveApi` per
   router (a second would count each request twice), and a process that serves routes without one (health only) records none.

   *Maintainer's decision on the review of 2026-11-29 (SOLID):* the middleware counts every route of the router, a concern wider than the
   commands, from the commands' HTTP package, which gains a dependency on `@crablet/metrics-otel`. It stays there (option (a); the others were a
   package of its own or `@crablet/app`, and an opt-in in `serveApi`): every API goes through `serveApi`. Revisit when a server without
   `serveApi` needs the metric.
5. **Where they are defined.** The two command metrics in `@crablet/metrics-otel/CommandMetrics`, the HTTP one in a new
   `@crablet/metrics-otel/HttpMetrics`; all in `docs/reference/metrics.md` and in the dashboard (`scripts/dashboard.test.ts`).

## Consequences

- An operator can tell a fault from a business answer: an alert on `outcome="error"`, a panel of `rejected` by `error` (what customers are told
  most), the conflicts that exhausted their retries. Traces show domain errors as ok spans with their outcome, and a trace can be looked up by
  the `correlationId` of an event.
- Two more series per command and outcome, and one per route and status code. The `error` attribute multiplies the `rejected` series by the
  command's declared errors: a handful per command, fixed by the code.
- `http.server.request.duration` is the one name not under `crablet.`: the HTTP layer is Effect's and OpenTelemetry's convention, not the
  framework's; `docs/reference/metrics.md` says so.
- The three ways to get it wrong are caught by unit tests, not `scripts/breaks.ts` (whose breaks are for the database-bound code): a domain error
  counted as `error`, the attempts not counted (or the outcome taken per attempt), and the URL used instead of the route each fail
  `command-outcome.test.ts` or `request-metrics.test.ts` (checked by making each change). `command-run.test.ts` checks the executor's wiring on Postgres.
- Not done: a trace id stored in the events' metadata (the way from the log to a trace without the `correlationId`); a span per view batch with its
  causation. Both are possible later and change nothing here.

## Before accepting

Checked on 2026-11-28, effect 4.1.4, in a throwaway test (to become the build's own tests):

1. **An attribute chosen after the effect finished, on a timer: yes.** `Metric.withAttributes(timer, { command_type, outcome })` with the outcome
   taken from the `Exit` gives one series per outcome, with its own count (three runs: `created` 1, `rejected` 2). `observe`'s comment, written
   against Effect 3, says it cannot: it is corrected when this is built.
2. **A declared error ends the span ok, and the caller still gets it: yes.** Inside the span the result becomes an `Exit` value (`Effect.map` to
   `Exit.succeed`, `Effect.catchIf` the declared errors to `Exit.fail`), and `Effect.flatten` outside fails again: the span's status is ok for
   the declared error and failed for another, and the caller's `E` is the same type (checked by `tsc`, no cast).
3. **The route, not the URL: yes, through `RouteContext`, not through the span.** The router puts `http.route` on the request's span only when
   a tracer other than the native one is installed, so a middleware cannot rely on the span. A global `HttpRouter.middleware` reads
   `HttpRouter.RouteContext` after the handler instead: `GET /api/wallets/:walletId` for `/api/wallets/w-42`, through `HttpApiBuilder` as
   through a plain route. Two findings that decision 4 now says:
   - a handler failure reaches the middleware as a failure, not a response: a defect is a `Die`, and the status comes from
     `HttpServerError.causeResponse` (500). `exitResponse`, its synchronous form, says 500 for a missing route where the server sends 404, so the
     effectful form is the one;
   - a declared error (an `HttpApi` error with a status) reaches it as the response (404), with the route.

Measured after building (2026-11-28, the wallet against `grafana/otel-lgtm` 0.35.0, `ops/compose.yaml`'s image, under `scripts/load.ts`): Prometheus
names the HTTP metric `http_server_request_duration_seconds_bucket|count|sum`, with `http_request_method`, `http_route` (the template:
`/api/commands/withdraw`, `/api/wallets/:walletId`), `http_response_status_code` and `unit`; a request that matched no route is a 404 with no
`http_route`. `crablet_command_executions` arrived by outcome, the domain errors as `rejected` with their tag (`InsufficientFunds`,
`WalletNotFound`). Every panel this ADR added or changed returned series.
