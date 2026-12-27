// Runs under Node (Testcontainers). Scenario I08 of docs/history/plans/resilience-tests.md: the process that runs an automation gets SIGKILL after its command
// committed and before its cursor moved. The next process is given the same trigger, and the command's effect is there once: because the command recognises the
// repeat by its key, or, when its key is wrong, because the same trigger cannot append the same request twice (ADR-0035).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import { EventStore, EventStoreLive } from "@crablet/eventstore";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import { startFaultProxy } from "@crablet/test-support/FaultProxy";
import { runWith } from "@crablet/test-support/RunWith";
import { startTestProcess } from "@crablet/test-support/TestProcess";
import { automations, OrderConfirmed, triggers, type AutomationKey } from "../fixtures/order-automations.ts";

const script = fileURLToPath(new URL("../fixtures/automation-process.ts", import.meta.url));
const startProcess = (connInfo: ConnInfo, key: AutomationKey) => startTestProcess({ script, args: [key], env: { DB: JSON.stringify(connInfo) }, ready: /^running/ });

let db: TestDb;
const { run } = runWith(() =>
  Layer.provideMerge(EventStoreLive, PgClient.layer({ host: db.connInfo.host, port: db.connInfo.port, database: db.connInfo.database, username: db.connInfo.username, password: Redacted.make(db.connInfo.password) }))
);
const query = <T extends object>(text: string, params: ReadonlyArray<string>): Promise<ReadonlyArray<T>> =>
  run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<T>(text, params)));

before(async () => {
  db = await startTestDb();
}, { timeout: 120_000 });
after(async () => {
  await db.stop();
});

const confirmations = async (orderId: string): Promise<number | undefined> =>
  (await query<{ n: number }>("SELECT count(*)::int AS n FROM crablet_events WHERE type = $1 AND data->>'orderId' = $2", [OrderConfirmed.type, orderId]))[0]?.n;
const cursorOf = async (key: AutomationKey): Promise<bigint> => {
  const rows = await query<{ at: string }>("SELECT last_position::text AS at FROM crablet_automation_progress WHERE automation_name = $1", [automations[key].automationName]);
  return BigInt(rows[0]?.at ?? "0");
};

describe("a trigger given again after SIGKILL (I08)", () => {
  for (const key of ["right-key", "wrong-key"] as const) {
    it(`${key}: the command committed, the cursor did not move; the next process is given the trigger again, and the effect is there once`, { timeout: 60_000 }, async () => {
      const orderId = crypto.randomUUID();
      const proxy = await startFaultProxy(db.connInfo);
      try {
        const first = await startProcess({ ...db.connInfo, host: proxy.host, port: proxy.port }, key);
        let position: bigint;
        try {
          const cursorHeld = proxy.silence({ statement: /UPDATE crablet_automation_progress SET last_position/, side: "request" });
          await run(Effect.flatMap(EventStore, (store) => store.append([triggers[key]({ orderId })])));
          await cursorHeld.happened;
          const rows = await query<{ position: string }>("SELECT position::text AS position FROM crablet_events WHERE type = $1 AND data->>'orderId' = $2", [triggers[key].type, orderId]);
          position = BigInt(rows[0]?.position ?? "0");
          await first.waitForLine(new RegExp(`^given ${position}$`)); // its output can come a little after
          assert.equal(await confirmations(orderId), 1, "the command had committed");
          assert.ok((await cursorOf(key)) < position, "and the cursor had not moved");
          first.signal("SIGKILL");
          await first.exited;
        } finally { await first.stop(); }
        proxy.reset(); // the system of a dead process closes its connections; the silent one could not

        const second = await startProcess(db.connInfo, key);
        try {
          await second.waitForLine(new RegExp(`^given ${position}$`));
          const until = Date.now() + 10_000;
          while ((await cursorOf(key)) < position) {
            assert.ok(Date.now() < until, `the cursor did not pass the trigger:\n${second.lines.join("\n")}`);
            await new Promise((r) => setTimeout(r, 50));
          }
          assert.equal(await confirmations(orderId), 1, "the effect is there once");
        } finally { await second.stop(); }
      } finally { await proxy.stop(); }
    });
  }
});
