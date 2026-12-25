import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { ConnectionError, LockTimeoutError, SqlError, StatementTimeoutError } from "effect/sql/SqlError";
import { Conflict } from "@crablet/eventstore/AppendErrors";
import { knowingItsLimit } from "@crablet/eventstore/WaitLimit";
import { withRetries } from "../src/CommandExecutor.ts";

const conflict = (message: string) => new Conflict({ message, kind: "boundary" });

// An attempt that fails with a Conflict a given number of times, then succeeds; counts how often it ran.
const flaky = (failures: number) => {
  let runs = 0;
  const attempt = Effect.suspend(() => {
    runs++;
    return runs <= failures ? Effect.fail(conflict(`conflict ${runs}`)) : Effect.succeed(`done after ${runs}`);
  });
  return { attempt, runs: () => runs };
};

describe("withRetries", () => {
  test("a Conflict is retried until the attempt succeeds, as long as retries remain", async () => {
    const f = flaky(2);
    expect(await Effect.runPromise(withRetries(3, f.attempt))).toBe("done after 3");
    expect(f.runs()).toBe(3);
  });

  test("when the retries run out the LAST conflict is reported, after exactly retries + 1 attempts", async () => {
    const f = flaky(10);
    const exit = await Effect.runPromiseExit(withRetries(2, f.attempt));
    expect(f.runs()).toBe(3);
    expect(Exit.isFailure(exit) && String(exit.cause)).toContain("conflict 3");
  });

  test("with no retries a Conflict is reported at once", async () => {
    const f = flaky(1);
    expect(Exit.isFailure(await Effect.runPromiseExit(withRetries(0, f.attempt)))).toBe(true);
    expect(f.runs()).toBe(1);
  });

  test("a failure that is not a Conflict is never retried", async () => {
    let runs = 0;
    const exit = await Effect.runPromiseExit(withRetries(5, Effect.suspend(() => { runs++; return Effect.fail(new Error("boom")); })));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(runs).toBe(1);
  });

  test("onRetry runs before each re-run, and not before the first run", async () => {
    const order: Array<string> = [];
    let runs = 0;
    const attempt = Effect.suspend(() => {
      runs++;
      order.push(`run ${runs}`);
      return runs < 3 ? Effect.fail(conflict("c")) : Effect.succeed("ok");
    });
    await Effect.runPromise(withRetries(5, attempt, () => Effect.sync(() => { order.push("retry"); })));
    expect(order).toEqual(["run 1", "retry", "run 2", "retry", "run 3"]);
  });

  const lockTimeout = new SqlError({ reason: new LockTimeoutError({ cause: "55P03" }) });
  // An attempt that always takes `ms` and then fails with `error`.
  const failing = (error: SqlError, ms = 0) => {
    let runs = 0;
    return { attempt: Effect.andThen(Effect.sleep(ms), Effect.suspend(() => { runs++; return Effect.fail(error); })), runs: () => runs };
  };

  test("a lock timeout is retried too, and when the retries run out it is still the lock timeout", async () => {
    const f = failing(lockTimeout);
    const seen: Array<SqlError> = [];
    expect(await Effect.runPromise(Effect.flip(withRetries(2, f.attempt, (failure) => Effect.sync(() => { seen.push(failure); }))))).toBe(lockTimeout);
    expect(f.runs()).toBe(3);
    expect(seen).toEqual([lockTimeout, lockTimeout]);
  });

  test("a statement timeout and a lost connection are not retried", async () => {
    for (const reason of [new StatementTimeoutError({ cause: "57014" }), new ConnectionError({ cause: "closed" })]) {
      const f = failing(new SqlError({ reason }));
      await Effect.runPromise(Effect.flip(withRetries(3, f.attempt)));
      expect(f.runs()).toBe(1);
    }
  });

  test("a lock timeout is retried only while the caller waits long enough for another attempt", async () => {
    const attempts = async (limitMs: number) => {
      const f = failing(lockTimeout, 100);
      expect(await Effect.runPromise(Effect.flip(knowingItsLimit(limitMs, withRetries(3, f.attempt))))).toBe(lockTimeout);
      return f.runs();
    };
    expect(await attempts(150)).toBe(1); // 50 ms are left, and an attempt takes 100
    expect(await attempts(60_000)).toBe(4);
    // the nearest limit is the one that holds
    const f = failing(lockTimeout, 100);
    await Effect.runPromise(Effect.flip(knowingItsLimit(150, knowingItsLimit(60_000, withRetries(3, f.attempt)))));
    expect(f.runs()).toBe(1);
  });
});
