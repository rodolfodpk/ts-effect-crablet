// The events, the two commands and the two automations of trigger-redelivery.test.ts, for the test and for the process it kills (automation-process.ts).
import * as Schema from "effect/Schema";
import { defineCommand, emit } from "@crablet/commands/Command";
import { defineEvent } from "@crablet/eventstore/Event";
import { defineAutomation } from "../../src/AutomationHandler.ts";

const order = Schema.Struct({ orderId: Schema.String });
const byOrder = (d: { readonly orderId: string }) => ({ order_id: d.orderId });
// One trigger for each automation: an automation starts at the beginning of the log, and would be given the other's trigger first.
export const triggers = {
  "right-key": defineEvent("RedeliveryOrderPlaced", { schema: order, tags: byOrder }),
  "wrong-key": defineEvent("RedeliveryOrderPlacedByPhone", { schema: order, tags: byOrder })
};
export const OrderConfirmed = defineEvent("RedeliveryOrderConfirmed", { schema: order, tags: byOrder });
export const OrderCancelled = defineEvent("RedeliveryOrderCancelled", { schema: order, tags: byOrder });

const ConfirmByOrder = defineCommand({
  name: "redelivery_confirm_by_order",
  input: order,
  idempotentBy: (c) => OrderConfirmed.where({ order_id: c.orderId }),
  decide: (_, c) => emit(OrderConfirmed(c))
});
// Its key looks at an event it does not append, so it never recognises its own repeat: only the backstop does (ADR-0035).
const ConfirmByWrongKey = defineCommand({
  name: "redelivery_confirm_by_wrong_key",
  input: order,
  idempotentBy: (c) => OrderCancelled.where({ order_id: c.orderId }),
  decide: (_, c) => emit(OrderConfirmed(c))
});

// Each says when it is given a trigger: a test sees that the second process was given it again.
export const automations = {
  "right-key": defineAutomation("redelivery-right-key", ConfirmByOrder).on(triggers["right-key"], (d, ctx) => {
    console.log(`given ${ctx.position}`);
    return { orderId: d.orderId };
  }),
  "wrong-key": defineAutomation("redelivery-wrong-key", ConfirmByWrongKey).on(triggers["wrong-key"], (d, ctx) => {
    console.log(`given ${ctx.position}`);
    return { orderId: d.orderId };
  })
};
export type AutomationKey = keyof typeof automations;
