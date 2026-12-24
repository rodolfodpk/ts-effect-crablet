// Runs under Node (Testcontainers). Scenarios S01 to S05 of docs/history/plans/resilience-tests.md: the connection a command runs on goes silent, and its caller
// waits with `Effect.timeout`. Does the caller get an answer? `today` is what the code does as it is. Whatever the answer: the other commands go on, and
// the request, repeated under its key, is done once.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Exit, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import * as Schema from "effect/Schema";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import { startFaultProxy, type SilenceRule } from "@crablet/test-support/FaultProxy";
import { runWith } from "@crablet/test-support/RunWith";
import { endedWithin, WATCH_MS } from "@crablet/test-support/SilentConnection";
import { defineEvent } from "@crablet/eventstore/Event";
import * as Crablet from "../support/CommandsLayer.ts";
import { CommandExecutor } from "../../src/CommandExecutor.ts";
import { defineCommand, emit, fail } from "../../src/Command.ts";
import { DomainError } from "../../src/Errors.ts";

const TIMEOUT_MS = 1_000;

const Paid = defineEvent("SilentPaid", { schema: Schema.Struct({ paymentId: Schema.String }), tags: (d) => ({ payment_id: d.paymentId }) });
class NotToday extends DomainError("SilentNotToday", { fields: {}, kind: "conflict" }) {}
const Pay = defineCommand({
  name: "silent_pay",
  input: Schema.Struct({ paymentId: Schema.String, refused: Schema.Boolean }),
  errors: [NotToday],
  idempotentBy: (c) => Paid.where({ payment_id: c.paymentId }),
  decide: (_, c) => (c.refused ? fail(new NotToday()) : emit(Paid({ paymentId: c.paymentId })))
});

let db: TestDb;
before(async () => {
  db = await startTestDb({ postgresArgs: ["-c", "idle_in_transaction_session_timeout=1000"] });
}, { timeout: 120_000 });
after(async () => { await db.stop(); });

const layerTo = (at: ConnInfo) =>
  Crablet.layer({ host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) });
const direct = runWith(() => layerTo(db.connInfo));
const pay = (paymentId: string, refused = false) => Effect.flatMap(CommandExecutor, (executor) => executor.run(Pay, { paymentId, refused }));

interface Scenario {
  readonly id: string;
  readonly at: string;
  readonly rule: SilenceRule;
  readonly refused?: true;
  // Whether the caller's timeout returns while watched.
  readonly answered: boolean;
  // How many events of the request are in the log once the fault is over, before it is repeated.
  readonly written: 0 | 1;
}
const APPEND = /append_events/;
const scenarios: ReadonlyArray<Scenario> = [
  // Only a plain statement can be interrupted: S02 is answered, after the 5 s the driver waits for the answer to its cancel.
  { id: "S01", at: "BEGIN", rule: { statement: /^BEGIN/, side: "request" }, answered: false, written: 0 },
  { id: "S02", at: "a statement", rule: { statement: APPEND, side: "request" }, answered: true, written: 0 },
  { id: "S03", at: "the COMMIT, which never arrives", rule: { statement: /^COMMIT/, after: APPEND, side: "request" }, answered: false, written: 0 },
  { id: "S04", at: "the answer to the COMMIT", rule: { statement: /^COMMIT/, after: APPEND, side: "answer" }, answered: false, written: 1 },
  { id: "S05", at: "the ROLLBACK after a refusal", rule: { statement: /^ROLLBACK$/, side: "request" }, refused: true, answered: false, written: 0 }
];

const written = (paymentId: string) =>
  direct.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ n: number }>`SELECT count(*)::int AS n FROM crablet_events WHERE data->>'paymentId' = ${paymentId}`)).then((rows) => rows[0]?.n);

describe("the connection of a command goes silent, and its caller has a timeout (S01 to S05)", { concurrency: scenarios.length }, () => {
  it("control: with no fault the timeout returns when a command takes too long", { timeout: 60_000 }, async () => {
    const tooLong = direct.runExit(Effect.timeout(Effect.andThen(pay(crypto.randomUUID()), Effect.never), TIMEOUT_MS));
    assert.ok((await endedWithin(tooLong, WATCH_MS)) !== null);
    assert.match(String(await tooLong), /Timeout/);
  });

  for (const { answered, at, id, refused, rule, written: expected } of scenarios) {
    it(`${id}: at ${at}`, { timeout: 60_000 }, async () => {
      const paymentId = crypto.randomUUID();
      const proxy = await startFaultProxy(db.connInfo);
      const runtime = ManagedRuntime.make(layerTo({ ...db.connInfo, host: proxy.host, port: proxy.port }));
      try {
        await runtime.runPromise(pay(crypto.randomUUID()));
        const lost = proxy.silence(rule);
        const call = runtime.runPromiseExit(Effect.timeout(pay(paymentId, refused === true), TIMEOUT_MS));
        await lost.happened;
        // the rest of the process goes on
        assert.ok((await endedWithin(runtime.runPromise(pay(crypto.randomUUID())), 5_000)) !== null, "another command of the process waits too");
        const answeredMs = await endedWithin(call, WATCH_MS);
        console.log(`DIAG ${id} command, ${at}: the caller, with a timeout of ${TIMEOUT_MS} ms, was answered after ${answeredMs ?? "no"}${answeredMs === null ? "" : ` ms: ${String(await call).slice(0, 80)}`}`);
        assert.equal(answeredMs !== null, process.env["EXPECT"] === "target" ? true : answered);

        proxy.reset();
        const exit = await call;
        assert.equal(await written(paymentId), expected);
        if (Exit.isSuccess(exit)) assert.equal(expected, 1, "answered done, and it is not in the log");
        await direct.run(pay(paymentId));
        assert.equal(await written(paymentId), 1, "repeated under its key, it is done once");
      } finally {
        proxy.reset();
        await runtime.dispose();
        await proxy.stop();
      }
    });
  }
});
