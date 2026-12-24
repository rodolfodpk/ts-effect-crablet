// Runs under Node (Testcontainers). The check reads the setting the application's sessions run with: off (0, Postgres's default) is refused; one set on
// the session (here a startup parameter; a role's or the server's reads the same) passes. Why it matters: views/test/integration/zombie-transaction.test.ts.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Exit, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { requireIdleInTransactionTimeout } from "../../src/ServerSettings.ts";

let db: TestDb;
before(async () => {
  db = await startTestDb();
}, { timeout: 60_000 });
after(async () => {
  await db.stop();
});

const checkWith = (setting: string) =>
  Effect.runPromiseExit(
    Effect.flatMap(SqlClient.SqlClient, requireIdleInTransactionTimeout).pipe(
      Effect.provide(
        PgClient.layer({
          host: db.connInfo.host, port: db.connInfo.port, database: db.connInfo.database, username: db.connInfo.username, password: Redacted.make(db.connInfo.password),
          startupParameters: { idle_in_transaction_session_timeout: setting }
        })
      )
    )
  );

describe("the idle-in-transaction check against Postgres", () => {
  it("off (0) is refused", async () => {
    const exit = await checkWith("0");
    assert.ok(Exit.isFailure(exit));
    assert.match(String(exit.cause), /IdleInTransactionTimeoutOff/u);
  });

  it("a timeout the sessions run with passes", async () => {
    assert.ok(Exit.isSuccess(await checkWith("15000")));
  });
});
