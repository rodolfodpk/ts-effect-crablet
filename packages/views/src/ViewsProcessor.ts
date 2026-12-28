// The views processor itself: build it (`makeViewsProcessor`) or build and start it (`startViewsProcessor`). Internal (`crablet.internal`): an application
// runs the module through `@crablet/app` (`Views.module(...)`); the package's tests and the module build on this.
import { Effect, type Scope, Stream } from "effect";
import type { ProcessConnections } from "@crablet/eventstore/ProcessConnections";
import { SqlClient } from "effect/sql";
import type { PgClient } from "@effect/sql-pg";
import { EVENTS_CHANNEL, Wakeups } from "@crablet/eventstore";
import { tryAcquireGlobalLeader, type LeaderOptions } from "@crablet/eventstore/Leader";
import { wakeupStream } from "@crablet/eventstore/Listen";
import { holdSessionOnce, sessionPg, sessionSql } from "@crablet/eventstore/SessionClients";
import { requireIdleInTransactionTimeout } from "@crablet/eventstore/ServerSettings";
import { makeEventProcessor, type ProcessorHandle } from "@crablet/event-poller";
import { resolvePollingConfig } from "@crablet/event-poller/ProcessorConfig";
import { makePostgresProgressTracker } from "@crablet/event-poller/PostgresProgressTracker";
import { makeSqlEventFetcher } from "@crablet/event-poller/SqlEventFetcher";
import { VIEW_PROGRESS_CHANNEL } from "./ViewProgress.ts";
import { defaultInstanceId } from "@crablet/event-poller/InstanceId";
import type { ViewProjector } from "./ViewProjector.ts";
import type { ViewSubscription } from "./ViewSubscription.ts";
import { waitAtMost } from "@crablet/eventstore/WaitLimit";
import { defaultViewBatchTimeoutMs, type ViewsConfig } from "./ViewsConfig.ts";
import { withOverridesByName, type ProcessorRuntimeOverrides } from "@crablet/event-poller/ProcessorRuntimeOverrides";
import { makeViewEventHandler } from "./internal/ViewEventHandler.ts";
import { makeViewProcessorConfigs } from "./internal/ViewProcessorConfig.ts";

// The module's advisory lock: one leader per database at a time (ADR-0022). Its value never changes: in a rolling deploy, old and new versions take the
// same lock, so they never lead together. The key belongs to the module, not to the event store, so a new kind of module needs no change there.
export const VIEWS_LOCK_KEY = 4856221667890123457n;

// What the processor needs of a view: `defineView(...)`'s result has it.
export interface RunnableView {
  readonly name: string;
  readonly projector: Effect.Effect<ViewProjector<unknown>, never, SqlClient.SqlClient>;
  readonly subscription: () => ViewSubscription;
}

export interface ViewsDeps {
  // Optional: what is left out takes its value from `defaultPollingConfig` (ADR-0030).
  readonly config?: ViewsConfig | undefined;
  // The views, each built with `defineView(...).on(...)`.
  readonly views: ReadonlyArray<RunnableView>;
  // Per-view polling, batch and backoff, by view name: deployment settings, kept out of the view's definition.
  readonly overrides?: Readonly<Record<string, ProcessorRuntimeOverrides>> | undefined;
  readonly instanceId?: string | undefined;
  // How the module's leader checks its lock and how long the server keeps a silent leader's session (`serverIdleTimeout`, ADR-0045). Default: the
  // defaults of `LeaderOptions`.
  readonly leader?: LeaderOptions | undefined;
}

// Views-module-specific wiring only. The generic scheduling/leader-election/backoff engine itself lives in
// @crablet/event-poller and is reused as-is; this is the adapter layer
// assembling the module-specific handler/progress-tracker/configs (and the shared SQL fetcher) and handing them, plus
// the shared VIEWS_LOCK_KEY and EVENTS_CHANNEL, to that engine.
// Built needing only the SQL client (decision V1): a handle that is not running is read and controlled through the database. Running needs the `PgClient`
// its wake-ups LISTEN on, given where it starts.
export type ViewsRunRequirements = PgClient.PgClient | ProcessConnections;

export const makeViewsProcessor = (
  deps: ViewsDeps
): Effect.Effect<ProcessorHandle<ViewsRunRequirements>, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The leader's lock and LISTEN: the session clients when the application provides them (behind a pooler in transaction mode), else the ones above.
    const sessionSql_ = yield* sessionSql;

    const progressTracker = yield* makePostgresProgressTracker<string>({
      tableName: "crablet_view_progress",
      idColumn: "view_name",
      notifyChannel: VIEW_PROGRESS_CHANNEL
    });
    const fetcher = yield* makeSqlEventFetcher();
    const projectors: Array<ViewProjector> = [];
    for (const view of deps.views) projectors.push(yield* view.projector);
    const subscriptions = withOverridesByName("views", deps.views.map((v) => v.subscription()), (s) => s.viewName, deps.overrides ?? {});
    const { batchTimeoutMs = defaultViewBatchTimeoutMs, ...polling } = deps.config ?? {};
    const { databaseTimeoutMs, leaderElectionRetryIntervalMs } = resolvePollingConfig(polling);
    const handler = makeViewEventHandler(projectors, batchTimeoutMs);
    const configs = makeViewProcessorConfigs(polling, subscriptions);
    const subscriptionByViewName = new Map(subscriptions.map((s) => [s.viewName, s] as const));

    const wakeups = yield* Effect.service(Wakeups);
    const started = Effect.andThen(yield* holdSessionOnce("the views module"), requireIdleInTransactionTimeout(sql));

    return yield* makeEventProcessor({
      configs,
      leaderRetryIntervalMs: leaderElectionRetryIntervalMs,
      fetcher,
      handler,
      progressTracker,
      // Safe: `configs` above is built 1:1 from `subscriptions`, so every config.processorId
      // this gets called with is guaranteed to be a key in subscriptionByViewName.
      selectionOf: (config) => subscriptionByViewName.get(config.processorId)!,
      instanceId: deps.instanceId ?? defaultInstanceId(),
      // The first attempt at the lock marks that the module has started: the process's one lock session is counted by the first module (its LISTEN is on the process's LISTEN connection, not in the pool); and it does not lead unless the server ends a vanished pod's transaction (ServerSettings; `Crablet.layer` has checked its own client already).
      acquireLeader: Effect.andThen(started, tryAcquireGlobalLeader(sessionSql_, VIEWS_LOCK_KEY, deps.leader)),
      // A view's writes are in this database, so its batch and its cursor commit together (see EventProcessorDeps.atomically).
      // Waited for as long as the projector may take, and one statement of the engine's more for its BEGIN, its cursor and its COMMIT. Left behind after that, it can
      // do no harm: if it still commits, its cursor moved with it, and the batch that was tried again finds that out (ADR-0032).
      atomically: (effect) => waitAtMost(batchTimeoutMs + databaseTimeoutMs, "a view's batch and its transaction", sql.withTransaction(effect)),
      wakeupStream: wakeups === "off" ? Stream.never : Stream.unwrap(Effect.map(sessionPg, (pg) => wakeupStream(pg, EVENTS_CHANNEL)))
    });
  });

// Builds the processor and starts it, owned by the Scope: it runs until the scope closes, and closing it stops the loops and releases the
// leader lock. What an application uses. `makeViewsProcessor` builds without starting (a handle for status, a test that drives `start`/`stop` itself).
export const startViewsProcessor = (
  deps: ViewsDeps
): Effect.Effect<ProcessorHandle<ViewsRunRequirements>, never, SqlClient.SqlClient | ViewsRunRequirements | Scope.Scope> =>
  Effect.tap(makeViewsProcessor(deps), (handle) => handle.service.startScoped);
