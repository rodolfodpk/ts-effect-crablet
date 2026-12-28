import { Cause, Duration, Effect, Exit, Fiber, Metric, PubSub, Queue, Ref, Result, type Scope, Stream } from "effect";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import { waitAtMost, type DatabaseWaitTimedOut } from "@crablet/eventstore/WaitLimit";
import type { LeaderHandle } from "@crablet/eventstore/Leader";
import type { WakeupBatch } from "@crablet/eventstore/Listen";
import { shouldWake, type SubscriberFilter } from "@crablet/eventstore/NotifyPayload";
import * as PollerMetrics from "@crablet/metrics-otel/PollerMetrics";
import * as LeaderMetrics from "@crablet/metrics-otel/LeaderMetrics";
import { defaultPollingConfig, type ProcessorConfig } from "./ProcessorConfig.ts";
import type { ProcessorStatus } from "@crablet/modules";
import type { ProgressTracker } from "./ProgressTracker.ts";
import type { EventFetcher } from "./EventFetcher.ts";
import * as ProgressCursorNS from "./ProgressCursor.ts";
import type { ProgressCursor } from "./ProgressCursor.ts";
import { HandledPrefix, type EventHandler } from "./EventHandler.ts";
import * as EventSelectionNS from "./EventSelection.ts";
import type { EventSelection } from "./EventSelection.ts";
import * as BackoffStateNS from "./BackoffState.ts";
import type { BackoffState } from "./BackoffState.ts";

// Raised by the leadership fence when this instance can no longer confirm it holds the lock. It is not a
// handler failure: nothing is recorded against the processor, and the scheduled loop just stops the tick.
class LeadershipLost {
  readonly _tag = "LeadershipLost";
}

// Inside an atomic batch (EventProcessorDeps.atomically): the handler failed (so the error is recorded, after the rollback), and the cursor had already
// been moved by someone else (so the rollback is the right outcome and not an error).
class HandlerFailed {
  readonly _tag = "HandlerFailed";
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}
class CursorSuperseded {
  readonly _tag = "CursorSuperseded";
}

// A lock or a statement that the server's limits ended (`lock_timeout`, `statement_timeout`): the database is late, and the handler did nothing wrong, so it
// does not count toward `maxErrors` (ADR-0060). The batch is tried again for as long as it takes.
const isDatabaseLate = (error: unknown): boolean =>
  isSqlError(error) && (error.reason._tag === "LockTimeoutError" || error.reason._tag === "StatementTimeoutError");

const isLeadershipLost = (cause: Cause.Cause<unknown>): boolean => {
  const found = Cause.findError(cause);
  return Result.isSuccess(found) && found.success instanceof LeadershipLost;
};

// The event processor: one persistent, long-lived fiber per processorId (see makeEventProcessor's
// `processorLoop`). A single dedicated fiber processes strictly sequentially by construction, so a
// LISTEN/NOTIFY wakeup can never race an in-flight poll and no "already running" guard is needed.
// `R` is what running the processor needs (its handler's and its wake-up stream's services): `process`, `start` and `startScoped` require it, so a module
// builds its processor needing only what a handle that is not running uses, and the services a run needs are given where it starts (decision V1).
export interface EventProcessorService<I, R = never> {
  // Callable directly (used by tests); does NOT check leadership - the leadership gate lives only
  // in the scheduled loop.
  readonly process: (processorId: I) => Effect.Effect<number, unknown, R>;
  readonly start: Effect.Effect<void, never, R>;
  readonly stop: Effect.Effect<void>;
  // `start`, owned by a Scope: the processors run until the scope closes, and closing it runs `stop` (interrupts the fibers, releases the leader lock and announces it).
  // Prefer this to calling `start` and `stop` by hand: a scope that ends without `stop` (an error, an interrupt, the process asked to shut down) cannot leave the loops running
  // or the lock held. `start` and `stop` stay for tests and for callers that manage the lifetime themselves.
  readonly startScoped: Effect.Effect<void, never, Scope.Scope | R>;
  readonly pause: (processorId: I) => Effect.Effect<void, unknown>;
  readonly resume: (processorId: I) => Effect.Effect<void, unknown>;
  readonly getStatus: (processorId: I) => Effect.Effect<ProcessorStatus, unknown>;
  readonly getAllStatuses: Effect.Effect<ReadonlyMap<I, ProcessorStatus>, unknown>;
}

// Minimal structural shape - deliberately not imported from ProcessorManagementService.ts to avoid
// a circular dependency; that module's BackoffInfo is structurally identical and wired to this via
// the backoffSnapshot/allBackoffSnapshots accessors below at composition time, not via import.
export interface BackoffSnapshot {
  readonly emptyPollCount: number;
  readonly currentSkipCounter: number;
}

// `acquireLeader`/`wakeupStream` are passed in already-built rather than as raw sql/pg + lockKey/
// channel parameters - the real composition site builds them via the existing
// tryAcquireGlobalLeader(sql, lockKey)/wakeupStream(pg, channel) primitives (Leader.ts/Listen.ts,
// reused as-is) and hands the results to this factory. This keeps EventProcessor decoupled from
// concrete Postgres wiring, which is what makes event-processor-loop.test.ts able to run under Bun
// with a fake always-leader stub and a manually-driven stream instead of a real database.
export interface EventProcessorDeps<C extends ProcessorConfig<I>, I extends string, R = never> {
  readonly configs: ReadonlyArray<C>;
  // One fetcher for every processor: each fetch is given the processor's selection (`selectionOf`).
  readonly fetcher: EventFetcher<unknown, never>;
  readonly handler: EventHandler<I, unknown, R>;
  readonly progressTracker: ProgressTracker<I>;
  readonly selectionOf: (config: C) => EventSelection;
  readonly instanceId: string;
  readonly acquireLeader: Effect.Effect<LeaderHandle | null, unknown, R>;
  readonly wakeupStream: Stream.Stream<WakeupBatch, unknown, R>;
  // How often a follower tries to take the module's leader lock (the module's `leaderElectionRetryIntervalMs`). Default: `defaultPollingConfig`'s.
  readonly leaderRetryIntervalMs?: number;
  // Runs an effect in ONE database transaction (`sql.withTransaction`). When it is set, and the tracker has `advanceCursor`, a batch is handled and
  // its cursor moved in that one transaction: the handler's writes and the cursor commit together or not at all. The cursor move is a compare-and-set
  // on where the batch started, and when it moves nothing (another processor moved the cursor first) the transaction is rolled back, so each event is
  // applied once even when two processors take the same or overlapping batches (a zombie and its successor) or a crash falls between the handler and
  // the cursor (ADR-0023, ADR-0032).
  // Only for processors whose effects are all in this database (views); the outbox and the automations do things a rollback cannot undo.
  readonly atomically?: <A, E, R2>(effect: Effect.Effect<A, E, R2>) => Effect.Effect<A, E | SqlError | DatabaseWaitTimedOut, R2>;
}

// A module's processor (views, automations, outbox, deadlines), as its `make*Processor` and `start*Processor` return it; `R` is what running it needs.
// Code that only reads or controls a handle (a management service) takes `ProcessorHandle<unknown>`, which a handle of any `R` is.
export type ProcessorHandle<R = never> = EventProcessorHandle<string, R>;

export interface EventProcessorHandle<I extends string, R = never> {
  readonly service: EventProcessorService<I, R>;
  readonly backoffSnapshot: (processorId: I) => Effect.Effect<BackoffSnapshot | null>;
  readonly allBackoffSnapshots: Effect.Effect<ReadonlyMap<I, BackoffSnapshot>>;
  // The events this processor selects, by id: what its backlog is counted against (ProcessorManagementService.getBacklog).
  readonly selectionFor: (processorId: I) => EventSelection | undefined;
  // Does this instance lead the module right now (it holds the advisory lock and has not lost it)? False before `start`, while it waits as a standby, and after `stop`.
  readonly isLeader: Effect.Effect<boolean>;
}

const toBackoffSnapshot = (state: BackoffState): BackoffSnapshot => ({
  emptyPollCount: state.emptyPollCount,
  currentSkipCounter: state.skipCounter
});

const withPollerTags = <In, State>(
  metric: Metric.Metric<In, State>,
  tags: ReadonlyArray<readonly [string, string]>
): Metric.Metric<In, State> => tags.reduce((acc, [key, value]) => Metric.withAttributes(acc, { [key]: value }), metric);

export const makeEventProcessor = <C extends ProcessorConfig<I>, I extends string, R = never>(
  deps: EventProcessorDeps<C, I, R>
): Effect.Effect<EventProcessorHandle<I, R>> =>
  Effect.gen(function* () {
    // PATTERN PRIMER - `Ref<A>`, Effect's mutable cell (think `AtomicReference<A>`, or a `useRef`
    // that any fiber can read/write). `Ref.make(initial)` allocates it; `Ref.get`/`Ref.set`/
    // `Ref.update` are themselves `Effect`s, not plain synchronous field access - which matters
    // because it means reads/writes are automatically sequenced correctly by Effect's fiber
    // runtime even when multiple fibers touch the same `Ref` concurrently (no manual locking).
    // `leaderRef` and `backoffRef` are exactly the "impure shell" half of BackoffState.ts's
    // "functional core, imperative shell" primer: the *shape* of a backoff state transition is a
    // pure function (`BackoffState.recordEmpty`), but *where the current state lives* and *how
    // it's shared* across this module's several concurrent fibers (one per processorId, see
    // `processorLoop` below) is this `Ref`.
    const leaderRef = yield* Ref.make<LeaderHandle | null>(null);
    const backoffRef = yield* Ref.make<ReadonlyMap<I, BackoffState>>(new Map());
    const fibersRef = yield* Ref.make<ReadonlyArray<Fiber.Fiber<unknown, unknown>>>([]);

    // PATTERN PRIMER - `PubSub<A>`, a multi-subscriber broadcast queue (the Effect equivalent of a
    // hot `EventEmitter`/RxJS `Subject`, but typed and backpressure-aware). One producer
    // (`dispatcherLoop` below, draining the LISTEN/NOTIFY `Stream`) publishes into the hub; each
    // consumer calls `PubSub.subscribe(hub)` to get its OWN independent `Subscription` - every
    // subscriber sees every published value, unlike a plain `Queue` where one value goes to
    // exactly one consumer. `PubSub.sliding(32)` picks the overflow strategy: once a slow
    // subscriber's own backlog hits 32 unread items, the OLDEST ones are silently dropped to make
    // room for new ones, rather than blocking the publisher or growing unboundedly. That's
    // deliberately fine here - a dropped wakeup notification only costs a slightly later poll, not
    // an incorrect one (see `waitForRelevantWakeup` below).
    const hub = yield* PubSub.sliding<WakeupBatch>(32);

    // A wakeup that names no event type is also the announcement of a lock released on purpose (Leader.ts): it ends the leader retry loop's sleep.
    const leaderHint = yield* Queue.sliding<void>(1);

    const configOf = (id: I): C | undefined => deps.configs.find((c) => c.processorId === id);
    // Each processor's selection, asked of `selectionOf` once: what it fetches, what wakes it, and what its backlog is counted against. A config with no
    // selection is a wiring mistake, so it stops the build here instead of failing in the SQL builder at every poll.
    const selectionById = new Map<I, EventSelection>();
    for (const config of deps.configs) {
      const selection = deps.selectionOf(config);
      if (selection === undefined) return yield* Effect.die(new Error(`No event selection for processor ${String(config.processorId)}`));
      selectionById.set(config.processorId, selection);
    }

    // The same 7-step sequence the scheduled loop calls, but with NO leadership check (that gate
    // lives only in `tick` below).
    //
    // `fence`, when given, is checked before the handler runs and again before the cursor moves: a
    // zombie leader (lock lost, session dead) then stops instead of handling events the new leader
    // handles too (docs/history/plans/reliability-and-scale-diagnostic.md, D1).
    const processWith = (id: I, fence: Effect.Effect<void, LeadershipLost>): Effect.Effect<number, unknown, R> =>
      Effect.gen(function* () {
        const config = configOf(id);
        if (!config) return yield* Effect.die(new Error(`Unknown processorId: ${id}`));
        // Every statement of the engine's own is waited for only so long. The handler's limits are its module's.
        const atMost = <A, E, R2>(what: string, statement: Effect.Effect<A, E, R2>) =>
          waitAtMost(config.databaseTimeoutMs, `processor ${String(id)}: ${what}`, statement);
        const recordFailure = (error: unknown): Effect.Effect<void, unknown> =>
          isDatabaseLate(error) ? Effect.void : atMost("recording an error", deps.progressTracker.recordError(id, String(error), config.maxErrors));
        const resetErrorCount = atMost("resetting the error count", deps.progressTracker.resetErrorCount(id));

        const status = yield* atMost("reading the status", deps.progressTracker.getStatus(id));
        if (status === "PAUSED" || status === "FAILED") return 0;

        const ready = yield* Effect.gen(function* () {
          yield* atMost("registering", deps.progressTracker.autoRegister(id, deps.instanceId));
          const cursor = yield* atMost("reading the cursor", deps.progressTracker.getCursor(id));
          return cursor;
        }).pipe(
          Effect.map((cursor): { ready: true; cursor: ProgressCursor } => ({ ready: true, cursor })),
          Effect.catchTag("ProgressTableNotReady", () =>
            // Stryker disable next-line ObjectLiteral: an object without `ready` reads as not ready all the same.
            Effect.succeed<{ ready: false }>({ ready: false })
          )
        );
        if (!ready.ready) return 0;

        const events = yield* atMost("fetching the events", deps.fetcher.fetchEvents(selectionById.get(id)!, ready.cursor, config.batchSize));
        if (events.length === 0) return 0;

        // A span only for a poll that found something: an idle poll every second would be a span a second per processor, and says nothing.
        const next = ProgressCursorNS.after(events[events.length - 1]!);
        const advance = deps.progressTracker.advanceCursor;
        const atomically = deps.atomically;

        // One transaction for the handler's writes and the cursor. The error is recorded AFTER the rollback (inside it, the record would be undone too),
        // and only for a handler failure: a failed cursor move is not the handler's fault.
        const atomicBatch = (
          atomically: NonNullable<typeof deps.atomically>,
          advance: NonNullable<typeof deps.progressTracker.advanceCursor>
        ): Effect.Effect<number, unknown, R> =>
          atomically(
            Effect.gen(function* () {
              yield* fence;
              const handled = yield* deps.handler.handle(id, events).pipe(Effect.mapError((error) => new HandlerFailed(error)));
              yield* fence;
              if (!(yield* advance(id, ready.cursor, next))) return yield* Effect.fail(new CursorSuperseded());
              return handled;
            })
          ).pipe(
            Effect.tapError((err) =>
              err instanceof HandlerFailed ? recordFailure(err.error) : Effect.void
            ),
            Effect.catch((err): Effect.Effect<number, unknown> =>
              err instanceof CursorSuperseded
                ? Effect.logWarning(`processor ${String(id)}: another processor moved the cursor first; this batch was rolled back`).pipe(Effect.as(-1))
                : Effect.fail(err instanceof HandlerFailed ? err.error : err)
            ),
            Effect.flatMap((handled) =>
              handled < 0 ? Effect.succeed(0) : Effect.as(resetErrorCount, handled)
            )
          );

        // A span only for a poll that found something: an idle poll every second would be a span a second per processor, and says nothing.
        return yield* (atomically !== undefined && advance !== undefined
          ? atomicBatch(atomically, advance)
          : Effect.gen(function* () {
              yield* fence;
              const handled = yield* deps.handler.handle(id, events).pipe(
                // Part-way through (HandledPrefix): what was handled stays handled. Move the cursor past it (the same compare-and-set as below), then fail
                // with the cause, so the next tick redelivers from the first event that was not handled, not the whole batch (ADR-0036).
                Effect.catch((err): Effect.Effect<never, unknown> =>
                  err instanceof HandledPrefix
                    ? Effect.gen(function* () {
                        if (err.handled > 0) {
                          yield* fence;
                          yield* atMost("moving the cursor", deps.progressTracker.updateCursor(id, ready.cursor, ProgressCursorNS.after(events[err.handled - 1]!)));
                        }
                        return yield* Effect.fail(err.cause);
                      })
                    : Effect.fail(err)
                ),
                Effect.tapError((err) => (err instanceof LeadershipLost ? Effect.void : recordFailure(err)))
              );

              yield* fence;
              // The same compare-and-set as the atomic path. Here the handler's effects are already done and cannot be undone, so a cursor that did not
              // move (another processor moved it first) only means this batch was handled twice, which at-least-once allows.
              const moved = yield* atMost(
                "moving the cursor",
                advance !== undefined ? advance(id, ready.cursor, next) : Effect.as(deps.progressTracker.updateCursor(id, ready.cursor, next), true)
              );
              if (!moved) yield* Effect.logWarning(`processor ${String(id)}: another processor moved the cursor first; this batch was handled twice`);
              yield* resetErrorCount;
              return handled;
            })
        ).pipe(Effect.withSpan("crablet.poller.batch", { attributes: { "crablet.processor": String(id), "crablet.batch.events": events.length } }));
      });

    const process = (id: I): Effect.Effect<number, unknown, R> => processWith(id, Effect.void);

    const waitForRelevantWakeup = (
      dequeue: PubSub.Subscription<WakeupBatch>,
      filter: SubscriberFilter
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const batch = yield* PubSub.take(dequeue);
        if (!shouldWake(batch, filter)) {
          yield* waitForRelevantWakeup(dequeue, filter);
        }
      });

    // One iteration of a processorId's loop - the same 7-step sequence. Subtle detail: on ANY
    // exception the backoff state is left untouched and the next delay falls back to the plain
    // pollingIntervalMs (not the backoff-adjusted delay), since the delay is only overwritten by
    // the backoff-update block, which never runs on the exception path.
    const tick = (
      config: C,
      dequeue: PubSub.Subscription<WakeupBatch>,
      filter: SubscriberFilter
    ): Effect.Effect<void, never, R> =>
      Effect.gen(function* () {
        const leader = yield* Ref.get(leaderRef);
        const isLeader = leader !== null && leader.isLeader();

        // PATTERN PRIMER - `Effect.race(a, b)`: runs both effects concurrently, returns whichever
        // finishes first, and automatically *interrupts* the loser (Effect's fiber interruption is
        // cooperative and safe to run at almost any suspension point). This is the entire mechanism
        // behind "sleep for the polling interval, but wake up early if a LISTEN/NOTIFY arrives":
        // whichever of `Effect.sleep(delay)` / `waitForRelevantWakeup(...)` resolves first wins,
        // and the still-waiting other one is cleanly cancelled - no manual timer-handle
        // bookkeeping (`clearTimeout`-equivalent) needed anywhere in this file.
        if (!isLeader) {
          yield* Effect.race(
            Effect.sleep(Duration.millis(config.pollingIntervalMs)),
            waitForRelevantWakeup(dequeue, filter)
          );
          return;
        }

        // PATTERN PRIMER - `Effect.exit(effect)` converts "success A or failure E" into a plain
        // `Exit<A, E>` *value* you can pattern-match on, instead of letting a failure propagate as
        // this function's own failure. It's the Effect equivalent of wrapping a call in
        // `try { ... } catch (e) { ... }` specifically because you need to inspect/react to the
        // outcome yourself rather than letting it bubble - here, so a handler exception can be
        // logged and leave backoff state untouched (see the comment below) instead of aborting this whole tick. `Exit.isSuccess(exit)` narrows the
        // type so `exit.value`/`exit.cause` are safe to read in each branch.
        const fence: Effect.Effect<void, LeadershipLost> = Effect.flatMap(leader!.verify, (ok) =>
          ok ? Effect.void : Effect.fail(new LeadershipLost())
        );
        const exit = yield* Effect.exit(processWith(config.processorId, fence));

        if (Exit.isFailure(exit) && isLeadershipLost(exit.cause)) {
          yield* Effect.logWarning(`processor ${String(config.processorId)}: leadership lost, tick stopped`);
          yield* Effect.race(
            Effect.sleep(Duration.millis(config.pollingIntervalMs)),
            waitForRelevantWakeup(dequeue, filter)
          );
          return;
        }

        if (Exit.isSuccess(exit)) {
          const handled = exit.value;

          // Instrumented once here, in the shared engine, so every consumer built on it
          // (views/outbox/automations) gets cycle/backoff metrics for free - see ADR-0007's "one
          // shared engine, zero per-consumer duplication" win, just for metrics instead of
          // scheduling.
          const pollerTags: ReadonlyArray<readonly [string, string]> = [
            ["processor", String(config.processorId)],
            ["instance_id", deps.instanceId]
          ];
          yield* Metric.update(withPollerTags(PollerMetrics.processingCycles, pollerTags), 1);
          yield* Metric.update(withPollerTags(PollerMetrics.eventsFetched, pollerTags), handled);
          if (handled === 0) yield* Metric.update(withPollerTags(PollerMetrics.emptyPolls, pollerTags), 1);

          const currentBackoff = (yield* Ref.get(backoffRef)).get(config.processorId) ?? BackoffStateNS.init();
          const updatedBackoff = config.backoffEnabled
            ? handled > 0
              ? BackoffStateNS.recordSuccess()
              : BackoffStateNS.recordEmpty(currentBackoff, {
                  threshold: config.backoffThreshold,
                  multiplier: config.backoffMultiplier,
                  pollingIntervalMs: config.pollingIntervalMs,
                  maxBackoffSeconds: config.backoffMaxSeconds
                })
            : currentBackoff;
          yield* Ref.update(backoffRef, (m) => new Map(m).set(config.processorId, updatedBackoff));
          yield* Metric.update(withPollerTags(PollerMetrics.backoffActive, pollerTags), updatedBackoff.skipCounter > 0 ? 1 : 0);
          yield* Metric.update(withPollerTags(PollerMetrics.backoffEmptyPollCount, pollerTags), updatedBackoff.emptyPollCount);

          const delayMs = config.backoffEnabled
            ? BackoffStateNS.nextDelayMs(updatedBackoff, config.pollingIntervalMs)
            : config.pollingIntervalMs;

          yield* Effect.race(Effect.sleep(Duration.millis(delayMs)), waitForRelevantWakeup(dequeue, filter));
        } else {
          yield* Effect.logError(Cause.pretty(exit.cause));
          yield* Effect.race(
            Effect.sleep(Duration.millis(config.pollingIntervalMs)),
            waitForRelevantWakeup(dequeue, filter)
          );
        }
      });

    // Persistent, long-lived fiber - see the module doc comment for why this eliminates the
    // "already running" guard.
    //
    // `Effect.scoped(effect)` opens a `Scope` (see eventstore's Leader.ts for the full Scope
    // primer), runs `effect`, and closes the scope - releasing anything registered against it -
    // the instant `effect` completes or is interrupted. `PubSub.subscribe(hub)` needs exactly this:
    // a subscription must eventually be released (so the hub can stop tracking it), and since this
    // whole loop runs forever until the fiber itself is interrupted (by `stop()`, below), the
    // natural place to release the subscription is "whenever this fiber ends" - which is precisely
    // what wrapping the entire `Effect.forever(...)` loop in one `Effect.scoped(...)` gives us.
    //
    // `Effect.forever(effect)` repeats `effect` indefinitely. This is NOT the same as writing a
    // recursive function that calls itself in JS - a naive recursive `Effect.gen` loop would still
    // be safe here too, because Effect's fiber runtime trampolines through `yield*` points rather
    // than growing the actual JS call stack, but `Effect.forever` says the *intent* ("repeat this
    // forever") directly instead of encoding it as recursion.
    const processorLoop = (config: C): Effect.Effect<void, never, R> =>
      Effect.scoped(
        Effect.gen(function* () {
          const dequeue = yield* PubSub.subscribe(hub);
          const filter = EventSelectionNS.toSubscriberFilter(selectionById.get(config.processorId)!);
          yield* Effect.forever(tick(config, dequeue, filter));
        })
        // every log line this loop writes says which processor and which instance wrote it
      ).pipe(Effect.annotateLogs({ processor: String(config.processorId), instance: deps.instanceId }));

    const leaderRetryIntervalMs = deps.leaderRetryIntervalMs ?? defaultPollingConfig.leaderElectionRetryIntervalMs;

    const acquireLeaderSafe: Effect.Effect<LeaderHandle | null, never, R> = deps.acquireLeader.pipe(
      Effect.catch((e) => Effect.andThen(Effect.logError("acquireLeader failed", e), Effect.succeed(null)))
    );

    // crablet.poller.leadership - set on every leadership state transition, tagged by lock_key
    // (this module's fixed lock, e.g. VIEWS_LOCK_KEY - leadership is module-wide, not
    // per-processorId) and instance_id.
    const setLeadershipGauge = (handle: LeaderHandle, isLeader: boolean): Effect.Effect<void> =>
      Metric.update(withPollerTags(LeaderMetrics.leadership, [
          ["lock_key", handle.lockKey.toString()],
          ["instance_id", deps.instanceId]
        ]), isLeader ? 1 : 0);

    // One shared retry fiber per module (not per-processorId) - a single fiber attempts
    // acquisition for the whole module, so many per-processor tasks never hammer pg_try_advisory_lock
    // simultaneously.
    const leaderRetryLoop: Effect.Effect<void, never, R> = Effect.forever(
      Effect.gen(function* () {
        const current = yield* Ref.get(leaderRef);
        if (current === null || !current.isLeader()) {
          if (current !== null) {
            yield* setLeadershipGauge(current, false);
            // Free what the lost handle still holds (its reserved connection) before taking a new one.
            yield* current.release().pipe(Effect.ignore);
          }
          const handle = yield* acquireLeaderSafe;
          if (handle !== null) {
            yield* Ref.set(leaderRef, handle);
            yield* setLeadershipGauge(handle, true);
          }
        }
        yield* Effect.race(Effect.sleep(Duration.millis(leaderRetryIntervalMs)), Queue.take(leaderHint));
      })
    );

    // The stream from `wakeupStream` reconnects by itself; this is the second line: should it end or fail anyway, say so and drain it
    // again, instead of leaving the processors on their polling interval for good.
    const dispatcherLoop: Effect.Effect<void, never, R> = Effect.forever(
      Stream.runForEach(deps.wakeupStream, (batch: WakeupBatch) =>
        Effect.andThen(PubSub.publish(hub, batch), batch.wildcard ? Queue.offer(leaderHint, undefined) : Effect.void)
      ).pipe(
        Effect.catch((e) => Effect.logError(String(e))),
        Effect.andThen(Effect.sleep(Duration.seconds(1)))
      )
    );

    const start: Effect.Effect<void, never, R> = Effect.gen(function* () {
      const initialHandle = yield* acquireLeaderSafe;
      if (initialHandle !== null) {
        yield* Ref.set(leaderRef, initialHandle);
        yield* setLeadershipGauge(initialHandle, true);
      }

      // PATTERN PRIMER - `Effect.forkChild` vs `Effect.forkDetach`. Effect defaults to "structured
      // concurrency": a fiber created with `Effect.forkChild` becomes a *child* of whatever fiber called
      // fork, and children are automatically interrupted when their parent fiber ends - by design,
      // so you can't accidentally leak background work past the lifetime of the code block that
      // started it (this is a real, hard-won lesson - see docs/history/NOTES.md's Phase 2
      // write-up for the bug it caused here). `Effect.forkDetach` opts out of that supervision:
      // the fiber is attached to the runtime's root scope instead of its immediate caller, so it
      // keeps running independently for as long as the whole program runs, or until something
      // explicitly interrupts it. forkDetach, not forkChild, is required here specifically because
      // `start`'s own fiber completes (returns) almost immediately after forking - a plain forkChild
      // would have Effect interrupt these fibers right away, before they ever get to do anything.
      // forkDetach detaches them from `start`'s fiber entirely; their lifetime is managed
      // explicitly via fibersRef + stop()'s Fiber.interruptAll instead.
      const dispatcherFiber = yield* Effect.forkDetach(dispatcherLoop);
      const leaderFiber = yield* Effect.forkDetach(leaderRetryLoop);
      const processorFibers = yield* Effect.forEach(deps.configs, (config) =>
        Effect.forkDetach(processorLoop(config))
      );

      yield* Ref.set(fibersRef, [dispatcherFiber, leaderFiber, ...processorFibers]);
    });

    const stop: Effect.Effect<void> = Effect.gen(function* () {
      const fibers = yield* Ref.get(fibersRef);
      yield* Fiber.interruptAll(fibers);
      yield* Ref.set(fibersRef, []);

      const leader = yield* Ref.get(leaderRef);
      if (leader !== null) {
        yield* leader.release();
        yield* Ref.set(leaderRef, null);
      }
    });

    const startScoped: Effect.Effect<void, never, Scope.Scope | R> = Effect.acquireRelease(start, () => stop);

    const pause = (id: I): Effect.Effect<void, unknown> => deps.progressTracker.setStatus(id, "PAUSED");
    const resume = (id: I): Effect.Effect<void, unknown> => deps.progressTracker.setStatus(id, "ACTIVE");
    const getStatus = (id: I): Effect.Effect<ProcessorStatus, unknown> => deps.progressTracker.getStatus(id);
    const getAllStatuses: Effect.Effect<ReadonlyMap<I, ProcessorStatus>, unknown> = Effect.map(
      Effect.forEach(deps.configs, (config) =>
        Effect.map(
          deps.progressTracker.getStatus(config.processorId),
          (status) => [config.processorId, status] as const
        )
      ),
      (entries) => new Map(entries)
    );

    const service: EventProcessorService<I, R> = {
      process,
      start,
      stop,
      startScoped,
      pause,
      resume,
      getStatus,
      getAllStatuses
    };

    const backoffSnapshot = (id: I): Effect.Effect<BackoffSnapshot | null> =>
      Effect.map(Ref.get(backoffRef), (m) => {
        const state = m.get(id);
        return state ? toBackoffSnapshot(state) : null;
      });

    const allBackoffSnapshots: Effect.Effect<ReadonlyMap<I, BackoffSnapshot>> = Effect.map(
      Ref.get(backoffRef),
      (m) => new Map([...m.entries()].map(([id, state]) => [id, toBackoffSnapshot(state)]))
    );

    const selectionFor = (processorId: I): EventSelection | undefined => selectionById.get(processorId);
    const isLeader: Effect.Effect<boolean> = Effect.map(Ref.get(leaderRef), (leader) => leader !== null && leader.isLeader());
    const handle: EventProcessorHandle<I, R> = { service, backoffSnapshot, allBackoffSnapshots, selectionFor, isLeader };
    return handle;
  });
