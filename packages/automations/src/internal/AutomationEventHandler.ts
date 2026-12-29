import { Data, Duration, Effect, Metric } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { StoredEvent } from "@crablet/eventstore";
import * as CorrelationContext from "@crablet/eventstore/CorrelationContext";
import type { AppendTooLarge, Conflict } from "@crablet/eventstore/AppendErrors";
import type { EventHandler } from "@crablet/event-poller/EventHandler";
import type { Command } from "@crablet/commands/Command";
import type { IdempotencyMismatch } from "@crablet/commands/Errors";
import * as AutomationMetrics from "@crablet/metrics-otel/AutomationMetrics";
import { knowingItsLimit, leavable } from "@crablet/eventstore/WaitLimit";
import type { AutomationHandler } from "../AutomationHandler.ts";
import { defaultAutomationEventTimeoutMs } from "../AutomationsConfig.ts";

// An automation that took longer than the module's `eventTimeoutMs` over one event.
export class AutomationEventTimedOut extends Data.TaggedError("AutomationEventTimedOut")<{ readonly message: string }> {}

// Same withEventContext primer as ViewProjector.ts and @crablet/deadlines - duplicated locally rather than shared, same
// precedent as outbox/views never sharing code with each other.
export const withEventContext = <A, E, R>(event: StoredEvent, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  const withCausation = CorrelationContext.withCausationId(event.position)(effect);
  return event.correlationId !== null
    ? CorrelationContext.withCorrelationId(event.correlationId)(withCausation)
    : withCausation;
};

// Runs one decision's command. `R` is what that needs (the module's: the `CommandExecutor`, read where the processor runs, not where it is built), and
// it becomes the handler's, then the processor's run requirement.
export type ExecuteDecision<R = never> = <T, HE>(
  command: Command<T, HE>,
  input: T
) => Effect.Effect<unknown, HE | AppendTooLarge | Conflict | IdempotencyMismatch | SqlError, R>;

// Routes handle(automationName, events) to the
// registered AutomationHandler for that name; dies loudly on an unregistered automation (mirrors
// ViewEventHandler/OutboxEventHandler treating this as a misconfiguration, not a recoverable typed
// failure). For each event in the batch (in order): calls decide(event) to get a list of
// decisions, then executes each ExecuteCommand decision *sequentially, in returned order*, with
// the triggering event's causation/correlation propagated (scoped around the command run - decide() itself runs outside that scope, since it only reads
// state and issues no writes of its own). The trigger event counts as processed once regardless of
// how many decisions it produced - the return value is `events.length`, not a decision tally,
// matching at-least-once redelivery semantics the same way ViewEventHandler/OutboxEventHandler do.
export const makeAutomationEventHandler = <R = never>(
  // `AutomationHandler<any, any, any>` - see AutomationsDeps.automations (AutomationsModule.ts) on why this
  // registry is type-erased at the internal-wiring boundary, never in the public API.
  handlers: ReadonlyArray<AutomationHandler<any, any, any>>,
  executeDecision: ExecuteDecision<R>,
  eventTimeoutMs: number = defaultAutomationEventTimeoutMs
): EventHandler<string, unknown, R> => {
  const byName = new Map(handlers.map((h) => [h.automationName, h] as const));

  const handle = (
    automationName: string,
    events: ReadonlyArray<StoredEvent>
  ): Effect.Effect<number, unknown, R> => {
    const automation = byName.get(automationName);
    if (!automation) return Effect.die(new Error(`Unknown automation: ${automationName}`));

    const tags: ReadonlyArray<readonly [string, string]> = [["automation", automationName]];

    return AutomationMetrics.observe(
      AutomationMetrics.decide,
      Effect.gen(function* () {
        for (const event of events) {
          yield* Effect.gen(function* () {
            const decisions = yield* automation.decide(event);
            for (const decision of decisions) {
              if (decision._tag === "ExecuteCommand") yield* withEventContext(event, executeDecision(automation.command, decision.input));
            }
          }).pipe(
            (event) => knowingItsLimit(eventTimeoutMs, event),
            leavable,
            Effect.timeoutOrElse({
              duration: Duration.millis(eventTimeoutMs),
              orElse: () => Effect.fail(new AutomationEventTimedOut({ message: `automation "${automationName}": the event at position ${event.position} took longer than ${eventTimeoutMs} ms` }))
            })
          );
        }
        yield* Metric.update(Metric.withAttributes(AutomationMetrics.eventsProcessed, { automation: automationName }), events.length);
        return events.length;
      }),
      tags
    );
  };

  return { handle };
};
