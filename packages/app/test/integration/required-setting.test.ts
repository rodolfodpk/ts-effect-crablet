// Runs under Node (Testcontainers). An application does not start on a database that runs with `idle_in_transaction_session_timeout` off, or at more than 5 minutes (ADR-0060): not one
// that runs commands alone, nor the modules of one that builds its database client without `Crablet.layer`.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect, Exit, Layer, Logger, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { runWith } from "@crablet/test-support/RunWith";
import { CommandExecutorLive } from "@crablet/commands";
import { CommandAuditStoreLive } from "@crablet/commands/CommandAuditStore";
import { EventStoreLive } from "@crablet/eventstore";
import { ProcessConnectionsLive } from "@crablet/eventstore/ProcessConnections";
import { Processors } from "@crablet/modules/Processors";
import * as Views from "@crablet/views";
import * as Automations from "@crablet/automations";
import * as Outbox from "@crablet/outbox";
import * as Deadlines from "@crablet/deadlines";
import { defineTopic } from "@crablet/outbox/TopicConfig";
import { makeLogPublisher } from "@crablet/outbox/OutboxPublisher";
import * as Crablet from "../../src/index.ts";

// An application's role on a server where nobody set it, which is Postgres's default.
const ROLE = "app_without_the_setting";
let db: TestDb;
before(async () => {
  db = await startTestDb();
  await admin(`CREATE ROLE ${ROLE} SUPERUSER LOGIN PASSWORD 'app'`);
  await setForRole("0");
}, { timeout: 60_000 });
after(async () => {
  await db.stop();
});

const pgAs = (username: string, password: string): Crablet.PgConfig => ({
  host: db.connInfo.host, port: db.connInfo.port, database: db.connInfo.database, username, password: Redacted.make(password)
});
const app = () => pgAs(ROLE, "app");
const { run: asAdmin } = runWith(() => PgClient.layer(pgAs(db.connInfo.username, db.connInfo.password)));
const admin = (statement: string) => asAdmin(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<{ readonly n: number }>(statement)));
const setForRole = (value: string) => admin(`ALTER ROLE ${ROLE} SET idle_in_transaction_session_timeout = '${value}'`);

describe("a database with idle_in_transaction_session_timeout off", () => {
  it("Crablet.layer fails, says how to set it, and leaves no connection; once the role has it, the same layer starts", async () => {
    const start = () => Effect.runPromiseExit(Effect.scoped(Layer.build(Crablet.layer(app()))));

    const refused = await start();
    assert.ok(Exit.isFailure(refused));
    const error = await Effect.runPromise(Effect.flip(refused));
    assert.ok(error instanceof Crablet.IdleInTransactionTimeoutOff);
    assert.match(error.message, /ALTER ROLE <app> SET idle_in_transaction_session_timeout = '15s'/u);
    // a closed session leaves `pg_stat_activity` a moment later
    const sessions = async () => (await admin(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = '${ROLE}'`))[0]?.n;
    for (let i = 0; i < 20 && (await sessions()) !== 0; i++) await sleep(100);
    assert.strictEqual(await sessions(), 0);

    await setForRole("15s");
    try {
      assert.ok(Exit.isSuccess(await start()));
    } finally {
      await setForRole("0");
    }
  });

  it("Crablet.layer fails with 24 hours too, a managed database's default, and says how long it is", async () => {
    await setForRole("24h");
    try {
      const refused = await Effect.runPromiseExit(Effect.scoped(Layer.build(Crablet.layer(app()))));
      assert.ok(Exit.isFailure(refused));
      const error = await Effect.runPromise(Effect.flip(refused));
      assert.ok(error instanceof Crablet.IdleInTransactionTimeoutTooLong);
      assert.strictEqual(error.settingMs, 86_400_000);
    } finally {
      await setForRole("0");
    }
  });

  it("no module leads on a client built without Crablet.layer, and each says why", { timeout: 30_000 }, async () => {
    const topics = [defineTopic("required-setting-events", { publishers: ["log"] })];
    const modules = Crablet.modules(Views.module({ views: [], describe: () => "a view" }))
      .with(Automations.module({ automations: [] }))
      .with(Outbox.module({ topics }))
      .with(Deadlines.module({ commands: [] }));
    const lines: Array<string> = [];
    const capture = Logger.layer([Logger.make((options) => void lines.push(String(options.message)))], { mergeWithExisting: false });
    const byHand = Layer.mergeAll(Layer.provideMerge(CommandExecutorLive, Layer.mergeAll(EventStoreLive, CommandAuditStoreLive)), ProcessConnectionsLive).pipe(
      Layer.provideMerge(PgClient.layer(app()))
    );
    const runtime = ManagedRuntime.make(
      Crablet.processors(modules, { polling: { pollingIntervalMs: 100, leaderElectionRetryIntervalMs: 200 } }).pipe(
        Layer.provide(Outbox.publishers(topics, { log: makeLogPublisher() })),
        Layer.provide(byHand),
        Layer.provide(capture)
      )
    );
    try {
      const processors = await runtime.runPromise(Processors);
      await sleep(2_000); // ten attempts
      const status = await runtime.runPromise(processors.status);
      assert.deepStrictEqual(status, ["views", "automations", "outbox", "deadlines"].map((kind) => ({ kind, runs: true, leads: false })));
      const reasons = lines.filter((line) => line.includes("idle_in_transaction_session_timeout is 0 (off)"));
      assert.ok(reasons.length >= 4, `every module says why (${reasons.length} lines)`);
    } finally {
      await runtime.dispose();
    }
  });
});
