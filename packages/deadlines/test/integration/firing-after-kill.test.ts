// Runs under Node (Testcontainers). Scenario I09 of docs/history/plans/resilience-tests.md: the process that fires deadlines gets SIGKILL after a deadline's
// command committed and before the firing was recorded. The next process fires it again: the command's effect is there once, and so is the firing.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { DateTime, Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import { EventStore, EventStoreLive } from "@crablet/eventstore";
import { deadline } from "@crablet/commands/Domain";
import { DeadlineFired, DeadlineScheduled } from "@crablet/commands/Deadline";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import { startFaultProxy } from "@crablet/test-support/FaultProxy";
import { runWith } from "@crablet/test-support/RunWith";
import { startTestProcess } from "@crablet/test-support/TestProcess";
import { ReleaseByKey, ReleaseByModel, SeatReleased } from "../fixtures/seat-deadlines.ts";

const script = fileURLToPath(new URL("../fixtures/deadline-process.ts", import.meta.url));
const startProcess = (connInfo: ConnInfo) => startTestProcess({ script, env: { DB: JSON.stringify(connInfo) }, ready: /^running/ });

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

const markersOf = async (where: string, value: string): Promise<ReadonlyArray<string>> =>
  (await query<{ marker: string }>(`SELECT transaction_id::text || ':' || position::text AS marker FROM crablet_events WHERE ${where}`, [value])).map((r) => r.marker);
const releases = (seatId: string) => markersOf(`type = '${SeatReleased.type}' AND data->>'seatId' = $1`, seatId);
const firings = async (position: string) =>
  (await query<{ data: unknown }>("SELECT data FROM crablet_events WHERE type = $1 AND causation_id = $2::bigint", [DeadlineFired.type, position])).map((r) => r.data);

describe("a deadline fired again after SIGKILL (I09)", () => {
  for (const [recognised, command, reason] of [["its model", ReleaseByModel, "ALREADY_RELEASED"], ["its key", ReleaseByKey, "DUPLICATE_OPERATION"]] as const) {
    it(`the command recognises its repeat by ${recognised}: one effect, one firing, which points at the first one's write`, { timeout: 60_000 }, async () => {
      const seatId = crypto.randomUUID();
      const proxy = await startFaultProxy(db.connInfo);
      try {
        const first = await startProcess({ ...db.connInfo, host: proxy.host, port: proxy.port });
        let position: string;
        let released: ReadonlyArray<string>;
        try {
          const recordHeld = proxy.silence({ statement: /DELETE FROM crablet_deadlines/, side: "request" });
          await run(Effect.flatMap(EventStore, (store) => store.append([deadline(command, { seatId }, { at: DateTime.nowUnsafe() })])));
          await recordHeld.happened;
          const rows = await query<{ position: string }>("SELECT position::text AS position FROM crablet_events WHERE type = $1 AND data->'input'->>'seatId' = $2", [DeadlineScheduled.type, seatId]);
          position = rows[0]?.position ?? "0";
          released = await releases(seatId);
          assert.equal(released.length, 1, "the command had committed");
          assert.deepEqual(await firings(position), [], "and its firing was not recorded");
          first.signal("SIGKILL");
          await first.exited;
        } finally { await first.stop(); }
        proxy.reset(); // the system of a dead process closes its connections; the silent one could not

        const second = await startProcess(db.connInfo);
        try {
          const until = Date.now() + 10_000;
          while ((await firings(position)).length === 0) {
            assert.ok(Date.now() < until, `it was not fired again:\n${second.lines.join("\n")}`);
            await new Promise((r) => setTimeout(r, 50));
          }
          await new Promise((r) => setTimeout(r, 300)); // a few more polls, which must fire nothing
          assert.deepEqual(await firings(position), [{ deadlinePosition: position, outcome: "noop", reason, marker: released[0] }]);
          assert.deepEqual(await releases(seatId), released, "the effect is there once");
        } finally { await second.stop(); }
      } finally { await proxy.stop(); }
    });
  }
});
