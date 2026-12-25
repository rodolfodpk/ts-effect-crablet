// Limits on waiting for the database (ADR-0060). `Effect.timeout` alone is not one: it interrupts, and then waits until the interruption has ended. The
// driver runs BEGIN, COMMIT, ROLLBACK and the savepoint statements uninterruptibly, so on a connection that went silent that wait has no end.
import { Clock, Context, Data, Duration, Effect, Fiber, Layer, Scope } from "effect";
import { isSqlError, type SqlError } from "effect/sql/SqlError";

// How long an interrupted wait is given to end by itself: a healthy database cancels a statement and rolls back in milliseconds.
const LEAVE_AFTER = Duration.seconds(2);

// `effect`, which can always be left. While nobody interrupts it, it is `effect`. Interrupted, it is given `LEAVE_AFTER` to end (to roll back, on a connection
// that works); after that it is left behind, still ending, and the caller goes on.
//
// What is left behind may still commit: a COMMIT that was sent is not taken back. So leave only what is safe to do again: a command under its idempotency
// key, a view's batch (its cursor moves in the same transaction, and only from where the batch started).
export const leavable = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkDetach(restore(effect), { uninterruptible: "inherit" });
      return yield* restore(Fiber.join(fiber)).pipe(
        Effect.onInterrupt(() =>
          Effect.andThen(Effect.forkDetach(Fiber.interrupt(fiber)), Effect.raceFirst(Effect.asVoid(Fiber.await(fiber)), Effect.sleep(LEAVE_AFTER)))
        )
      );
    })
  );

// A wait on the database that took longer than its limit. Whether what it waited for was done is not known.
export class DatabaseWaitTimedOut extends Data.TaggedError("DatabaseWaitTimedOut")<{ readonly message: string }> {}

// `effect`, waited for at most `limitMs` (and the time to leave it). `what` names it in the error.
export const waitAtMost = <A, E, R>(limitMs: number, what: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | DatabaseWaitTimedOut, R> =>
  Effect.timeoutOrElse(leavable(effect), {
    duration: Duration.millis(limitMs),
    orElse: () => Effect.fail(new DatabaseWaitTimedOut({ message: `${what} took longer than ${limitMs} ms` }))
  });

// When whoever waits for the work around will stop waiting, in milliseconds of the `Clock`; null when nobody said.
const WaitEndsAt = Context.Reference<number | null>("crablet/WaitEndsAt", { defaultValue: () => null });
export const waitEndsAt: Effect.Effect<number | null> = Effect.service(WaitEndsAt);

// `effect`, told that its caller waits for at most `limitMs` from now, or less when a caller further out said so. It limits nothing: the timeout around does. It lets
// what is inside not begin something it has no time to end.
export const knowingItsLimit = <A, E, R>(limitMs: number, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const outer = yield* waitEndsAt;
    const own = (yield* Clock.currentTimeMillis) + limitMs;
    return yield* Effect.provideService(effect, WaitEndsAt, outer === null ? own : Math.min(outer, own));
  });

// The server ended a wait for a lock (`lock_timeout`), or a statement (`statement_timeout`): the database is late, nobody's code is at fault, and what the
// transaction did is rolled back.
export const isLockTimeout = (error: unknown): error is SqlError => isSqlError(error) && error.reason._tag === "LockTimeoutError";
export const isDatabaseLate = (error: unknown): error is SqlError => isLockTimeout(error) || (isSqlError(error) && error.reason._tag === "StatementTimeoutError");

// How long a pool is given to close. Longer than what the driver may still be waiting for by then: 5 s for the answer to a cancel.
const CLOSE_WITHIN = Duration.seconds(5);

// `layer`, whose closing is waited for at most `CLOSE_WITHIN`; after that it goes on in the background. A pool closes when every connection was given back, and
// one that waits for the answer to a COMMIT on a silent connection is not given back: without a limit the process does not exit. Under `NodeRuntime.runMain` a
// process that was asked to stop then exits, and its connections end with it. `what` names it in the warning.
export const closesInTime = <A, E, R>(what: string, layer: Layer.Layer<A, E, R>): Layer.Layer<A, E, Exclude<R, Scope.Scope>> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer((exit) =>
        Effect.gen(function* () {
          const closing = yield* Effect.forkDetach(Scope.close(scope, exit));
          const late = Effect.andThen(
            Effect.sleep(CLOSE_WITHIN),
            Effect.logWarning(`${what} did not close in ${Duration.format(CLOSE_WITHIN)}: a connection does not answer. It is left behind`)
          );
          yield* Effect.raceFirst(Effect.asVoid(Fiber.join(closing)), late);
        })
      );
      return yield* Layer.buildWithScope(layer, scope);
    })
  );
