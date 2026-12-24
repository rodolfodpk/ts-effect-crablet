// Limits on waiting for the database (ADR-0060, prototype). `Effect.timeout` alone is not one: it interrupts, and then waits until the interruption has ended. The
// driver runs BEGIN, COMMIT, ROLLBACK and the savepoint statements uninterruptibly, so on a connection that went silent that wait has no end.
import { Data, Duration, Effect, Fiber } from "effect";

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
