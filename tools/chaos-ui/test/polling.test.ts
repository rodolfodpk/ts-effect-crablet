// The page played on TestHost, with a real query cache and a fake lab: what the stories cannot show, because they do not run the cache or the tick.
import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { Component } from "effect/ui";
import { HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { ChaosLab, Message, ReadState, RereadState, Send } from "../src/main.ts";

// Real time: the tick is two seconds. Poll until it holds.
const until = (holds: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 160 && !holds(); i++) {
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
      yield* TestHost.settle.pipe(Effect.ignore);
    }
    expect(holds()).toBe(true);
  });

test("a hidden, offline page keeps reading, and a read slower than the tick finishes", () => {
  let started = 0;
  let finished = 0;
  const slow = ReadState.toLayer(() =>
    Effect.gen(function* () {
      started++;
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2500)));
      finished++;
      return yield* Effect.fail({ _tag: "Unreachable" } as const);
    })
  );
  const send = Send.toLayer(() => Effect.succeed(Message.SucceededSend({ ok: true, text: "ok" })));
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestHost.setVisible(false);
      yield* TestHost.setOnline(false);
      yield* HtmlPlay.make(ChaosLab.pipe(Component.provide(Layer.mergeAll(slow, RereadState.layer, send))), {});
      yield* until(() => finished >= 2);
      expect(started - finished).toBeLessThanOrEqual(1);
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()))
  );
}, 15_000);
