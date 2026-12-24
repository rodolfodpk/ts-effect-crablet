// What `leavable` and `waitAtMost` promise, with the TestClock: a wait is ended in time even when what it waits for cannot be interrupted, and one that can be is
// left to clean up first.
import { describe, expect, test } from "bun:test";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Scope } from "effect";
import { TestClock } from "effect/testing";
import { closesInTime, DatabaseWaitTimedOut, leavable, waitAtMost } from "../src/WaitLimit.ts";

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

describe("closesInTime", () => {
  class Pool extends Context.Service<Pool, { readonly size: number }>()("test/Pool") {}
  const poolThat = (closes: Effect.Effect<void>) => closesInTime("the pool", Layer.effect(Pool, Effect.acquireRelease(Effect.succeed({ size: 3 }), () => closes)));
  // Builds the layer, closes it, and says after how many seconds of the TestClock that had ended, with the warnings.
  const closing = async (closes: Effect.Effect<void>) => {
    const warnings: Array<string> = [];
    const capture = Logger.layer([Logger.make((o) => void warnings.push(String(o.message)))], { mergeWithExisting: false });
    const seconds = await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        expect(Context.get(yield* Layer.buildWithScope(poolThat(closes), scope), Pool).size).toBe(3);
        const fiber = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        for (let passed = 0; ; passed++) {
          yield* settle;
          if (fiber.pollUnsafe() !== undefined) return passed;
          yield* TestClock.adjust("1 second");
        }
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), capture)))
    );
    return { seconds, warnings };
  };

  test("it gives what the layer gives, and waits for a closing that ends", async () => {
    let closed = false;
    const outcome = await closing(Effect.andThen(Effect.sleep("3 seconds"), Effect.sync(() => void (closed = true))));
    expect({ ...outcome, closed }).toEqual({ seconds: 3, warnings: [], closed: true });
  });

  test("a closing that does not end is left after 5 seconds, with a warning", async () => {
    const { seconds, warnings } = await closing(Effect.never);
    expect(seconds).toBe(5);
    expect(warnings).toEqual(["the pool did not close in 5s: a connection does not answer. It is left behind"]);
  });

  test("a layer that fails to build fails with its own error, and what it had opened is closed", async () => {
    let closed = false;
    const broken = Layer.effect(Pool, Effect.andThen(Effect.addFinalizer(() => Effect.sync(() => void (closed = true))), Effect.fail("no database")));
    expect(await Effect.runPromise(Effect.flip(Effect.scoped(Layer.build(closesInTime("the pool", broken)))))).toBe("no database");
    expect(closed).toBe(true);
  });
});
