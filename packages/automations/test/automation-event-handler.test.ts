import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { StoredEvent } from "@crablet/eventstore";
import * as CorrelationContext from "@crablet/eventstore/CorrelationContext";
import { AutomationEventTimedOut, makeAutomationEventHandler, type ExecuteDecision } from "../src/internal/AutomationEventHandler.ts";
import { handlerOf } from "./fixtures/handlerOf.ts";
import { executeCommand, noOp } from "../src/AutomationDecision.ts";
import { testCommand } from "./fixtures/testCommand.ts";

const fakeEvent = (position: bigint, correlationId: string | null = null): StoredEvent => ({
  eventId: crypto.randomUUID(),
  type: "OrderPlaced",
  tags: [],
  data: {},
  transactionId: "1",
  position,
  occurredAt: new Date(),
  correlationId,
  causationId: null
});

describe("makeAutomationEventHandler", () => {
  test("routes to the automation matching the given automationName", async () => {
    const seenA: Array<string> = [];
    const seenB: Array<string> = [];
    const automationA = handlerOf(
      "automation-a",
      testCommand,
      () => Effect.sync(() => (seenA.push("decided"), [noOp()]))
    );
    const automationB = handlerOf(
      "automation-b",
      testCommand,
      () => Effect.sync(() => (seenB.push("decided"), [noOp()]))
    );
    const executeDecision: ExecuteDecision = () => Effect.succeed(undefined);
    const handler = makeAutomationEventHandler([automationA, automationB], executeDecision);

    const handled = await Effect.runPromise(handler.handle("automation-b", [fakeEvent(1n)]));

    expect(handled).toBe(1);
    expect(seenA).toEqual([]);
    expect(seenB).toEqual(["decided"]);
  });

  test("dies on an unregistered automation name", async () => {
    const automation = handlerOf(
      "automation-a",
      testCommand,
      () => Effect.succeed([noOp()])
    );
    const executeDecision: ExecuteDecision = () => Effect.succeed(undefined);
    const handler = makeAutomationEventHandler([automation], executeDecision);

    await expect(Effect.runPromise(handler.handle("unknown-automation", []))).rejects.toThrow();
  });

  test("NoOp decisions count the trigger event as processed without executing anything", async () => {
    const executed: Array<unknown> = [];
    const automation = handlerOf(
      "automation-a",
      testCommand,
      () => Effect.succeed([noOp()])
    );
    const executeDecision: ExecuteDecision = (_command, input) =>
      Effect.sync(() => (executed.push(input), undefined));
    const handler = makeAutomationEventHandler([automation], executeDecision);

    const handled = await Effect.runPromise(handler.handle("automation-a", [fakeEvent(1n), fakeEvent(2n)]));

    expect(handled).toBe(2);
    expect(executed).toEqual([]);
  });

  test("executes ExecuteCommand decisions sequentially, in returned order", async () => {
    const executed: Array<unknown> = [];
    const automation = handlerOf(
      "automation-a",
      testCommand,
      (event) => Effect.succeed([executeCommand({ step: "first", position: event.position }), executeCommand({ step: "second", position: event.position })])
    );
    const executeDecision: ExecuteDecision = (_command, input) =>
      Effect.sync(() => (executed.push(input), undefined));
    const handler = makeAutomationEventHandler([automation], executeDecision);

    const handled = await Effect.runPromise(handler.handle("automation-a", [fakeEvent(1n)]));

    expect(handled).toBe(1);
    expect(executed).toEqual([
      { step: "first", position: 1n },
      { step: "second", position: 1n }
    ]);
  });

  test("propagates the trigger event's causation/correlation ids into the executed decision", async () => {
    const seenIds: Array<{ correlationId: string | null; causationId: bigint | null }> = [];
    const automation = handlerOf(
      "automation-a",
      testCommand,
      () => Effect.succeed([executeCommand({ noop: true })])
    );
    const executeDecision: ExecuteDecision = () =>
      Effect.gen(function* () {
        seenIds.push({
          correlationId: yield* CorrelationContext.correlationId,
          causationId: yield* CorrelationContext.causationId
        });
      });
    const handler = makeAutomationEventHandler([automation], executeDecision);

    await Effect.runPromise(handler.handle("automation-a", [fakeEvent(42n, "corr-1")]));

    expect(seenIds).toEqual([{ correlationId: "corr-1", causationId: 42n }]);
  });

  test("processes multiple trigger events in order, each decided independently", async () => {
    const decidedPositions: Array<bigint> = [];
    const automation = handlerOf(
      "automation-a",
      testCommand,
      (event) => Effect.sync(() => (decidedPositions.push(event.position), [noOp()]))
    );
    const executeDecision: ExecuteDecision = () => Effect.succeed(undefined);
    const handler = makeAutomationEventHandler([automation], executeDecision);

    const events = [fakeEvent(1n), fakeEvent(2n), fakeEvent(3n)];
    const handled = await Effect.runPromise(handler.handle("automation-a", events));

    expect(handled).toBe(3);
    expect(decidedPositions).toEqual([1n, 2n, 3n]);
  });

  test("the limit is for each event, over its decide and its commands: one that hangs in either fails the batch", async () => {
    const execute: ExecuteDecision = () => Effect.never;
    const timedOut = (position: bigint) => new AutomationEventTimedOut({ message: `automation "hung": the event at position ${position} took longer than 40 ms` });
    const inDecide = handlerOf("hung", testCommand, (event) => (event.position === 2n ? Effect.never : Effect.succeed([noOp()])));
    expect(await Effect.runPromise(Effect.flip(makeAutomationEventHandler([inDecide], execute, 40).handle("hung", [fakeEvent(1n), fakeEvent(2n)])))).toEqual(timedOut(2n));
    const inCommand = handlerOf("hung", testCommand, () => Effect.succeed([executeCommand({ orderId: "1" })]));
    expect(await Effect.runPromise(Effect.flip(makeAutomationEventHandler([inCommand], execute, 40).handle("hung", [fakeEvent(1n)])))).toEqual(timedOut(1n));
    const slowish = handlerOf("hung", testCommand, () => Effect.as(Effect.sleep(200), [noOp()]));
    expect(await Effect.runPromise(makeAutomationEventHandler([slowish], execute, 350).handle("hung", [fakeEvent(1n), fakeEvent(2n)]))).toBe(2);
  });
});
