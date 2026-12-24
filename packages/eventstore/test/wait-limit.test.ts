// What `leavable` and `waitAtMost` promise, with the TestClock: a wait is ended in time even when what it waits for cannot be interrupted, and one that can be is
// left to clean up first.
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { DatabaseWaitTimedOut, leavable, waitAtMost } from "../src/WaitLimit.ts";

const inClock = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.provide(effect, TestClock.layer()));
const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow);

describe("leavable", () => {
  test("nobody interrupts it: it is the effect, its answer and its error", async () => {
    expect(await inClock(leavable(Effect.succeed(1)))).toBe(1);
    expect(await inClock(Effect.flip(leavable(Effect.fail("no"))))).toBe("no");
  });

  test("interrupted, it waits for a clean-up that ends", async () => {
    const steps = await inClock(
      Effect.gen(function* () {
        const seen: Array<string> = [];
        const work = Effect.onInterrupt(Effect.never, () => Effect.andThen(Effect.sleep("1 second"), Effect.sync(() => void seen.push("rolled back"))));
        const fiber = yield* Effect.forkChild(leavable(work));
        yield* settle;
        yield* Effect.forkChild(Effect.andThen(Fiber.interrupt(fiber), Effect.sync(() => void seen.push("left"))));
        yield* settle;
        yield* TestClock.adjust("1 second");
        yield* settle;
        return seen;
      })
    );
    expect(steps).toEqual(["rolled back", "left"]);
  });

  test("interrupted while it cannot be, it is left after 2 seconds, and still ends by itself", async () => {
    await inClock(
      Effect.gen(function* () {
        const answer = yield* Deferred.make<void>();
        let committed = false;
        let left = false;
        const commit = Effect.uninterruptible(Effect.andThen(Deferred.await(answer), Effect.sync(() => void (committed = true))));
        const fiber = yield* Effect.forkChild(leavable(commit));
        yield* settle;
        yield* Effect.forkChild(Effect.andThen(Fiber.interrupt(fiber), Effect.sync(() => void (left = true))));
        yield* settle;
        yield* TestClock.adjust("1999 millis");
        yield* settle;
        expect(left).toBe(false);
        yield* TestClock.adjust("1 millis");
        yield* settle;
        expect([left, committed]).toEqual([true, false]);
        yield* Deferred.succeed(answer, undefined);
        yield* settle;
        expect(committed).toBe(true);
      })
    );
  });
});

describe("waitAtMost", () => {
  test("in time, it is the effect; past the limit it fails and names what it waited for", async () => {
    expect(await inClock(waitAtMost(1_000, "a read", Effect.succeed(1)))).toBe(1);
    const exit = await inClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.exit(waitAtMost(1_000, "a commit", Effect.uninterruptible(Effect.never))));
        yield* settle;
        yield* TestClock.adjust("1 second");
        yield* settle;
        yield* TestClock.adjust("2 seconds");
        return yield* Fiber.join(fiber);
      })
    );
    expect(exit).toEqual(Exit.fail(new DatabaseWaitTimedOut({ message: "a commit took longer than 1000 ms" })));
  });
});
