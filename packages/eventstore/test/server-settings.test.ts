import { describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import type { SqlClient } from "effect/sql";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { TestClock } from "effect/testing";
import { IdleInTransactionTimeoutOff, requireIdleInTransactionTimeout } from "../src/ServerSettings.ts";

// A pod cut off in the middle of a transaction stalls every poller until the server ends its session (ServerSettings.ts); with
// idle_in_transaction_session_timeout at 0 that is when TCP keepalives give up. The framework does not start with it off.
describe("requireIdleInTransactionTimeout", () => {
  // A client whose reads answer `answers` in turn (a SqlError: the read fails).
  const fakeSql = (answers: Array<string | SqlError>) => {
    let reads = 0;
    // type escape: a client of which only the tagged template is used
    const sql = (() => {
      const answer = answers[reads++]!;
      return typeof answer === "string" ? Effect.succeed([{ value: answer }]) : Effect.fail(answer);
    }) as unknown as SqlClient.SqlClient; // type escape: as above
    return { sql, reads: () => reads };
  };
  const refused = new SqlError({ reason: new ConnectionError({ cause: new Error("refused"), message: "connection refused" }) });

  test("off (0) fails, and the error names the setting, where to set it and how", async () => {
    const error = await Effect.runPromise(Effect.flip(requireIdleInTransactionTimeout(fakeSql(["0"]).sql)));
    expect(error).toBeInstanceOf(IdleInTransactionTimeoutOff);
    expect(error.message).toContain("idle_in_transaction_session_timeout is 0 (off)");
    expect(error.message).toContain("on the server");
    expect(error.message).toContain("ALTER ROLE <app> SET idle_in_transaction_session_timeout = '15s'");
  });

  test("any timeout passes, and is read once per client, however many modules start on it", async () => {
    for (const value of ["15s", "2000ms", "1min"]) {
      const { sql, reads } = fakeSql([value]);
      const check = requireIdleInTransactionTimeout(sql);
      expect(Exit.isSuccess(await Effect.runPromiseExit(Effect.all([check, check, check], { discard: true })))).toBe(true);
      expect(reads()).toBe(1);
    }
  });

  test("off is not remembered: once it is set, the next attempt passes", async () => {
    const { sql, reads } = fakeSql(["0", "15s"]);
    expect(await Effect.runPromise(Effect.flip(requireIdleInTransactionTimeout(sql)))).toBeInstanceOf(IdleInTransactionTimeoutOff);
    await Effect.runPromise(requireIdleInTransactionTimeout(sql));
    expect(reads()).toBe(2);
  });

  test("a read that fails says nothing about the setting: it stays a SqlError, and the next attempt reads again", async () => {
    const { sql, reads } = fakeSql([refused, "15s"]);
    expect(await Effect.runPromise(Effect.flip(requireIdleInTransactionTimeout(sql)))).toBe(refused);
    await Effect.runPromise(requireIdleInTransactionTimeout(sql));
    expect(reads()).toBe(2);
  });

  test("a database that does not answer is a SqlError after 5 s", async () => {
    // type escape: a client of which only the tagged template is used
    const silent = (() => Effect.never) as unknown as SqlClient.SqlClient;
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const reading = yield* Effect.forkChild(Effect.flip(requireIdleInTransactionTimeout(silent)));
        yield* Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow); // let it start its wait
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(reading);
      }).pipe(Effect.provide(TestClock.layer()))
    );
    expect(error).toBeInstanceOf(SqlError);
    expect(error.message).toContain("reading idle_in_transaction_session_timeout took longer than 5000 ms");
  });
});
