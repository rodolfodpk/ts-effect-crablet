// Runs under Node (Testcontainers). Scenario S24 of docs/history/plans/resilience-tests.md: the outbox published a batch, and the connection that moves its
// cursor goes silent; every other one works, the leader's included, so no other process takes over. `today` is what the code does as it is.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import * as Schema from "effect/Schema";
import { PgClient } from "@effect/sql-pg";
import { startTestDb, type ConnInfo, type TestDb } from "@crablet/test-support";
import type { SilenceRule } from "@crablet/test-support/FaultProxy";
import { runWith } from "@crablet/test-support/RunWith";
import { assertOutcome, copyDatabase, runSilentConnection, type ExpectedOutcome } from "@crablet/test-support/SilentConnection";
import { EventStore, EventStoreLive } from "@crablet/eventstore";
import { defineEvent } from "@crablet/eventstore/Event";
import { ProcessConnectionsLive } from "@crablet/eventstore/ProcessConnections";
import { makeOutboxProcessor } from "../../src/OutboxProcessor.ts";
import { OutboxPublishers, type OutboxPublisher } from "../../src/OutboxPublisher.ts";
import { defineTopic } from "../../src/TopicConfig.ts";

const Happened = defineEvent("SilentOutboxHappened", { schema: Schema.Struct({ n: Schema.Number }), tags: () => ({}) });

let db: TestDb;
before(async () => {
  db = await startTestDb({ postgresArgs: ["-c", "idle_in_transaction_session_timeout=1000"] });
}, { timeout: 120_000 });
after(async () => { await db.stop(); });

const pgLayer = (at: ConnInfo) => PgClient.layer({ host: at.host, port: at.port, database: at.database, username: at.username, password: Redacted.make(at.password) });

interface Scenario {
  readonly id: string;
  readonly at: string;
  readonly rule: SilenceRule | null;
  readonly today: ExpectedOutcome;
}
const scenarios: ReadonlyArray<Scenario> = [
  { id: "control", at: "no statement", rule: null, today: { recovers: true, stops: true } },
  { id: "S24", at: "the cursor's move, after the publish", rule: { statement: /UPDATE crablet_outbox_topic_progress\s+SET last_position/, side: "request" }, today: { recovers: false, stops: true } }
];

const run = async (scenario: Scenario) => {
  const connInfo = await copyDatabase(db.connInfo, `silent_${scenario.id.toLowerCase()}`);
  const direct = runWith(() => Layer.provideMerge(EventStoreLive, pgLayer(connInfo)));
  const published: Array<number> = [];
  const publisher: OutboxPublisher = {
    publishBatch: (events) => Effect.orDie(Effect.forEach(events, (e) => Effect.map(Happened.decodeStored(e), ({ n }) => published.push(n)), { discard: true })) // the test wrote them: one that does not decode is a defect
  };
  let given = 0;

  const start = async (at: ConnInfo) => {
    const runtime = ManagedRuntime.make(Layer.provideMerge(Layer.merge(EventStoreLive, ProcessConnectionsLive), pgLayer(at)));
    const handle = await runtime.runPromise(
      makeOutboxProcessor({
        config: {
          pollingIntervalMs: 100, batchSize: 10, backoffEnabled: false, backoffThreshold: 3, backoffMultiplier: 2, backoffMaxSeconds: 1, leaderElectionRetryIntervalMs: 200, maxErrors: 5
        },
        topics: [defineTopic("silent-topic", { eventTypes: new Set([Happened.type]), publishers: ["silent"] })],
        instanceId: `silent-${crypto.randomUUID()}`
      })
    );
    await runtime.runPromise(Effect.provideService(handle.service.start, OutboxPublishers, { silent: publisher }));
    return { stop: () => runtime.runPromise(handle.service.stop), dispose: () => runtime.dispose() };
  };

  const outcome = await runSilentConnection({
    connInfo,
    rule: scenario.rule,
    start,
    give: async () => { await direct.run(Effect.flatMap(EventStore, (store) => store.append([Happened({ n: ++given })]))); },
    allHandled: async () => new Set(published).size === given
  });
  const repeats = published.length - given;
  console.log(`DIAG ${scenario.id} outbox, ${scenario.at}: recovered ${outcome.recoveredMs ?? "no"}, stopped ${outcome.stoppedMs ?? "no"}, published again ${repeats}`);
  // whatever happened: each event at least once, first in order
  assert.deepEqual([...new Set(published)], [1, 2, 3]);
  assert.equal(repeats, scenario.rule === null ? 0 : 1, "only the batch whose cursor did not move is published again");
  return outcome;
};

describe("one connection of the outbox's process goes silent (S24)", { concurrency: scenarios.length }, () => {
  for (const scenario of scenarios) {
    it(`${scenario.id}: at ${scenario.at}`, { timeout: 120_000 }, async () => { assertOutcome(await run(scenario), scenario.today); });
  }
});
