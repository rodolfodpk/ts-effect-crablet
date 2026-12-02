// The page played on TestHost, with a real query cache and a fake application: what the stories cannot show, because they do not run the cache.
import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option } from "effect";
import type { Scope } from "effect";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import type { Problem } from "../src/api.ts";
import { ActOnProcessor, ListEvents, ListProcessors, Message, ProcessorsAdmin, RereadProcessors } from "../src/main.ts";

const unauthorized: Problem = { _tag: "Unauthorized" };
const listed = {
  kind: "views", id: "v", description: "d", status: "ACTIVE", errorCount: 0, lastError: null, cursorPosition: "1", cursor: "1:1", pendingEvents: 0, pendingCapped: false, oldestPendingSeconds: null, backedOff: false
} as const;

// The application: its answer to the list, and what the event log was asked.
const fake = () => {
  const app = { refuses: false, processorReads: 0, eventReads: new Array<string>() };
  const layer = Layer.mergeAll(
    ListProcessors.toLayer(() => Effect.suspend(() => (app.processorReads++, app.refuses ? Effect.fail(unauthorized) : Effect.succeed([listed])))),
    ListEvents.toLayer(({ types }, cursor) => Effect.sync(() => (app.eventReads.push(`${types.join()}@${Option.getOrElse(cursor, () => "start")}`), { events: [], cursor: "next", more: true }))),
    ActOnProcessor.toLayer(({ session, action, kind, id }) => Effect.succeed(Message.SucceededAction({ session, action, kind, id, status: "PAUSED" }))),
    RereadProcessors.layer
  );
  return { app, page: ProcessorsAdmin.pipe(Component.provide(layer)) };
};

const play = <A, E>(body: Effect.Effect<A, E, TestHost.TestHost | Scope.Scope>) => Effect.runPromise(body.pipe(Effect.scoped, Effect.provide(TestHost.layer())));
const button = (name: string) => HtmlLocator.role("button", { name });
const connectForm = HtmlLocator.role("form", { name: "Connect form" });
const connect = (page: ReturnType<typeof fake>["page"]) =>
  Effect.gen(function* () {
    const p = yield* HtmlPlay.make(page, {});
    yield* p.type(HtmlLocator.label("Admin token"), "t0ken");
    yield* p.submit(connectForm);
    yield* p.expect(button("Pause v")).toExist();
    return p;
  });

describe("the page and its cache", () => {
  test("a token refused once, after reads that worked, is asked again when entered again", () => {
    const { app, page } = fake();
    return play(
      Effect.gen(function* () {
        const p = yield* connect(page);
        app.refuses = true;
        yield* p.click(button("Refresh"));
        yield* p.expect(connectForm).toExist();
        app.refuses = false;
        yield* p.type(HtmlLocator.label("Admin token"), "t0ken");
        yield* p.submit(connectForm);
        yield* p.expect(button("Pause v")).toExist();
        yield* p.expect(connectForm).toBeAbsent();
      })
    );
  });

  test("the event log is read when its tab opens and by a search, not by a focus, nor off its tab, nor on coming back to it", () => {
    const { app, page } = fake();
    return play(
      Effect.gen(function* () {
        const p = yield* connect(page);
        const focus = Effect.gen(function* () {
          yield* TestHost.setVisible(false);
          yield* TestHost.setVisible(true);
          yield* TestHost.settle;
        });
        yield* p.click(button("Events"));
        expect(app.eventReads).toEqual(["@start"]);
        yield* focus;
        yield* p.click(button("Processors"));
        yield* focus;
        yield* p.click(button("Events"));
        expect(app.eventReads).toEqual(["@start"]);

        const search = (types: string) => Effect.andThen(p.type(HtmlLocator.label("Event types"), types), p.submit(HtmlLocator.role("form", { name: "Event filter" })));
        yield* search("A");
        yield* search("B");
        // the same filter again, and one searched before, are read again too
        yield* search("B");
        yield* search("A");
        expect(app.eventReads).toEqual(["@start", "A@start", "B@start", "B@start", "A@start"]);
        yield* p.expect(Locator.text("No events match.")).toExist();
      })
    );
  });
});
