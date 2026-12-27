// A process that runs one automation, for trigger-redelivery.test.ts to kill. DB is the connection, as JSON; the argument names the automation.
import { Effect, Layer, Redacted } from "effect";
import * as Schema from "effect/Schema";
import { PgClient } from "@effect/sql-pg";
import { EventStoreLive } from "@crablet/eventstore";
import { ProcessConnectionsLive } from "@crablet/eventstore/ProcessConnections";
import { CommandExecutorLive } from "@crablet/commands";
import { CommandAuditStoreLive } from "@crablet/commands/CommandAuditStore";
import { makeAutomationsProcessor } from "../../src/AutomationsProcessor.ts";
import { automations } from "./order-automations.ts";

const Connection = Schema.Struct({ host: Schema.String, port: Schema.Number, database: Schema.String, username: Schema.String, password: Schema.String });
const { password, ...connection } = Schema.decodeUnknownSync(Schema.fromJsonString(Connection))(process.env["DB"]);
const AppLive = Layer.mergeAll(EventStoreLive, CommandAuditStoreLive, ProcessConnectionsLive).pipe(
  (stores) => Layer.provideMerge(CommandExecutorLive, stores),
  Layer.provideMerge(PgClient.layer({ ...connection, password: Redacted.make(password) }))
);

const program = Effect.gen(function* () {
  const { service } = yield* makeAutomationsProcessor({
    config: {
      pollingIntervalMs: 50, batchSize: 10, backoffEnabled: false, backoffThreshold: 3, backoffMultiplier: 2, backoffMaxSeconds: 1, leaderElectionRetryIntervalMs: 200, maxErrors: 5
    },
    automations: [automations[process.argv[2] === "wrong-key" ? "wrong-key" : "right-key"]],
    instanceId: `process-${process.pid}`
  });
  yield* service.start;
  yield* Effect.sync(() => console.log("running"));
  return yield* Effect.never;
});
await Effect.runPromise(Effect.provide(program, AppLive));
