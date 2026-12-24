import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { StoredEvent } from "@crablet/eventstore";
import { makeViewEventHandler, ViewBatchTimedOut } from "../src/internal/ViewEventHandler.ts";
import type { ViewProjector } from "../src/ViewProjector.ts";

const fakeEvent = (type: string): StoredEvent => ({
  eventId: crypto.randomUUID(),
  type,
  tags: [],
  data: {},
  transactionId: "1",
  position: 1n,
  occurredAt: new Date(),
  correlationId: null,
  causationId: null
});

const fakeProjector = (
  viewName: string,
  onHandle: (events: ReadonlyArray<StoredEvent>) => void
): ViewProjector => ({
  viewName,
  handle: (events) =>
    Effect.sync(() => {
      onHandle(events);
      return events.length;
    })
});

describe("makeViewEventHandler", () => {
  test("routes to the projector matching the given viewName", async () => {
    const seenA: Array<StoredEvent> = [];
    const seenB: Array<StoredEvent> = [];
    const handler = makeViewEventHandler([
      fakeProjector("view-a", (events) => seenA.push(...events)),
      fakeProjector("view-b", (events) => seenB.push(...events))
    ]);

    const events = [fakeEvent("SomeEvent")];
    const handled = await Effect.runPromise(handler.handle("view-b", events));

    expect(handled).toBe(1);
    expect(seenA).toEqual([]);
    expect(seenB).toEqual(events);
  });

  test("dies on an unregistered view name", async () => {
    const handler = makeViewEventHandler([fakeProjector("view-a", () => {})]);
    await expect(Effect.runPromise(handler.handle("unknown-view", []))).rejects.toThrow();
  });

  test("a projector that takes longer than the limit is interrupted, and the batch fails", async () => {
    let interrupted = false;
    const hung: ViewProjector = { viewName: "hung", handle: () => Effect.onInterrupt(Effect.never, () => Effect.sync(() => void (interrupted = true))) };
    const error = await Effect.runPromise(Effect.flip(makeViewEventHandler([hung], 20).handle("hung", [fakeEvent("SomeEvent")])));
    expect(error).toEqual(new ViewBatchTimedOut({ message: 'view "hung": a batch of 1 events took longer than 20 ms' }));
    expect(interrupted).toBe(true);
  });
});
