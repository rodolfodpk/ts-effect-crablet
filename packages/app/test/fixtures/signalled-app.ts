// An application as it is deployed, small: one module over `Crablet.layer`, under `NodeRuntime.runMain`, which turns SIGTERM into an interrupt. For
// process-signals.test.ts, which runs two of them. It writes `handling <n>` in the middle of the work on each event.
//
//     DB='{"host":...}' [SESSION=own] node signalled-app.ts views|automations <instance>
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import * as Schema from "effect/Schema";
import { NodeRuntime } from "@effect/platform-node";
import * as Crablet from "@crablet/app";
import * as Automations from "@crablet/automations";
import { defineAutomation } from "@crablet/automations/AutomationHandler";
import { defineCommand, emit } from "@crablet/commands/Command";
import * as Views from "@crablet/views";
import { viewSubscriptionOf } from "@crablet/views/ViewSubscription";
import { Done, Given, PRODUCT } from "./signalled-domain.ts";

const [, , kind, instance = "?"] = process.argv;
const { password, ...at } = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ host: Schema.String, port: Schema.Number, database: Schema.String, username: Schema.String, password: Schema.String }))
)(process.env["DB"]);

const EVENT_TAKES = "20 millis";
const midway = (n: number) => Effect.andThen(Effect.sync(() => console.log(`handling ${n}`)), Effect.sleep(EVENT_TAKES));

const view: Views.RunnableView = {
  name: "signals",
  projector: Effect.map(SqlClient.SqlClient, (sql) => ({
    viewName: "signals",
    handle: (events) =>
      Effect.as(
        Effect.forEach(
          events,
          (event) =>
            Effect.gen(function* () {
              const { n } = yield* Given.decodeStored(event);
              yield* sql`INSERT INTO signals_view (n, by) VALUES (${n}, ${instance})`;
              yield* midway(n);
            }),
          { discard: true }
        ),
        events.length
      )
  })),
  subscription: () => viewSubscriptionOf("signals", { eventTypes: new Set([Given.type]) })
};

const Do = defineCommand({
  name: "signal_do",
  input: Schema.Struct({ n: Schema.Number, by: Schema.String }),
  idempotentBy: (c) => Done.where({ n: String(c.n) }),
  resolve: (c) => midway(c.n),
  decide: (_, c) => emit(Done(c))
});
const automation = defineAutomation("signals", Do).on(Given, ({ n }) => ({ n, by: instance }));

const options = {
  polling: { pollingIntervalMs: 100, batchSize: 10, backoffEnabled: false, leaderElectionRetryIntervalMs: 200 },
  leader: { heartbeat: "200 millis", verifyTimeout: "500 millis", serverIdleTimeout: "2 seconds" }
} as const;
const processes =
  kind === "views"
    ? Crablet.processors(Crablet.modules(Views.module({ views: [view] })), options)
    : Crablet.processors(Crablet.modules(Automations.module({ automations: [automation] })), options);
const pg = { ...at, password: Redacted.make(password) };
// SESSION=own: the lock and LISTEN on a pool of their own, as behind a pooler
const session = process.env["SESSION"] === "own" ? { session: { ...pg, maxConnections: 5 } } : {};
const app = Layer.provideMerge(processes, Crablet.layer(pg, { product: PRODUCT, instance, ...session }));

NodeRuntime.runMain(Effect.provide(Effect.andThen(Effect.sync(() => console.log("running")), Effect.never), app));
