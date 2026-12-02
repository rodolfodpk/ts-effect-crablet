// The live-update feed: what the page does with a ping, and the reconnecting stream (backoff, reset) against fake connections.
import { describe, expect, test } from "bun:test";
import { Duration, Effect, Stream } from "effect";
import type { Scope } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { reconnectDelay, reconnecting } from "../src/api.ts";
import { CourseEnrolment, Message, SubscribeStudent, feedNote } from "../src/main.ts";

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

const math = { courseId: "math", capacity: 3, subscribers: 1, seatsLeft: 2 };
const noCourses = [{ items: [], next: null }];
const reading = <Q extends { readonly name: string; readonly args: unknown }>(s: { readonly queryInfo: ReadonlyArray<Q> }) =>
  Object.fromEntries(s.queryInfo.filter((q) => q.args !== undefined).map((q) => [q.name, q.args]));

describe("a ping from the feed", () => {
  test("reads the list again, from its first page, under the filter in effect, without a marker", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", noCourses).send(Message.ChangedCourseFilter({ value: "ma" })).send(Message.SubmittedCourseFilter()).loaded("courses", noCourses);
        s.send(Message.ChangedCourseFilter({ value: "mathx" })); // typed, not applied
        const before = reading(s)["courses"];
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing());
        expect(s.model.feed).toBe("live");
        expect(reading(s)["courses"]).toMatchObject({ q: "ma", consistentWith: null, eventual: false });
        expect(reading(s)["courses"]).not.toEqual(before);
        s.loaded("courses", noCourses);
      })
    ));

  test("also reads again the course on show, without a marker: it is a hint that the view moved, not a write of this page's", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", noCourses)
          .send(Message.ChangedSubscribeStudentId({ value: "ann" }))
          .send(Message.ChangedSubscribeCourseId({ value: "math" }))
          .send(Message.SubmittedSubscribe())
          // a write, read back with its marker
          .resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: { status: "CREATED", reason: null, marker: "1:2" } }))
          .loaded("course", math)
          .loaded("courses", noCourses);
        expect(reading(s)["course"]).toMatchObject({ consistentWith: "1:2" });
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing());
        expect(reading(s)["course"]).toMatchObject({ courseId: "math", consistentWith: null, eventual: false });
        s.loaded("course", math).loaded("courses", noCourses);
      })
    ));

  test("does not read a course the user has not looked up", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", noCourses).send(Message.ChangedLookupCourseId({ value: "typed-but-not-submitted" }));
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing()).loaded("courses", noCourses);
        expect(Object.keys(reading(s))).toEqual(["courses"]);
      })
    ));

  test("losing the feed is shown, and nothing is read", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", noCourses).subscription("seatMapFeed", Message.ReceivedSeatMapPing()).loaded("courses", noCourses);
        const before = reading(s);
        s.subscription("seatMapFeed", Message.LostSeatMapFeed());
        expect(s.model.feed).toBe("reconnecting");
        expect(reading(s)).toEqual(before);
        s.expectNone();
      })
    ));

  test("the page says whether it is live", () => {
    expect(feedNote("live")).toContain("Live");
    expect(feedNote("reconnecting")).toContain("reconnecting");
    expect(feedNote("connecting")).toContain("Connecting");
  });
});

describe("the page, with the feed", () => {
  test("shows the connection state, and a ping from another tab refreshes the list", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses);
        s.expect(Locator.text("Connecting for live updates...")).toExist();
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing()).loaded("courses", [{ items: [math], next: null }]);
        s.expect(Locator.text("Live: the list updates when anyone's write reaches the seat map.")).toExist();
        s.expect(Locator.text("math: 2 of 3 seats left")).toExist();
      })
    ));
});

describe("the backoff", () => {
  test("starts at half a second, doubles, and is capped at 30 seconds", () => {
    const ms = (n: number) => Duration.toMillis(reconnectDelay(n));
    expect([1, 2, 3, 4].map(ms)).toEqual([500, 1000, 2000, 4000]);
    expect(ms(7)).toBe(30_000);
    expect(ms(50)).toBe(30_000);
  });
});

describe("reconnecting", () => {
  // Each connection is a Stream: `pings` pings then it ends (or fails), as the server's lifetime limit or a dropped network does.
  const connections = (plan: ReadonlyArray<{ pings: number; fail?: boolean }>) => {
    let n = 0;
    const open = Stream.suspend(() => {
      const step = plan[n++] ?? { pings: 0 };
      const pings = Stream.fromIterable(Array.from({ length: step.pings }, () => "ping"));
      return step.fail ? pings.pipe(Stream.concat(Stream.fail("dropped"))) : pings;
    });
    return { open, opened: () => n };
  };
  const collect = (plan: ReadonlyArray<{ pings: number; fail?: boolean }>, take: number) => {
    const delays: Array<number> = [];
    const c = connections(plan);
    const stream = reconnecting(c.open, () => "ping", () => "lost", (failures) => {
      delays.push(failures);
      return Duration.millis(1);
    });
    return Effect.runPromise(stream.pipe(Stream.take(take), Stream.runCollect)).then((out) => ({ out: [...out], delays, opened: c.opened() }));
  };

  test("a connection that ends is reported as lost and opened again", async () => {
    const { out, opened } = await collect([{ pings: 2 }, { pings: 1 }], 6);
    expect(out).toEqual(["ping", "ping", "lost", "ping", "lost", "lost"]);
    expect(opened).toBeGreaterThanOrEqual(3);
  });

  test("a failing connection is treated like one that ended", async () => {
    const { out } = await collect([{ pings: 1, fail: true }, { pings: 1 }], 5);
    expect(out).toEqual(["ping", "lost", "ping", "lost", "lost"]);
  });

  test("failures in a row count up; a ping resets the count", async () => {
    // connections 1 and 2 deliver nothing, 3 delivers a ping and ends, 4 and 5 deliver nothing
    const { delays } = await collect([{ pings: 0 }, { pings: 0 }, { pings: 1 }, { pings: 0 }, { pings: 0 }], 9);
    expect(delays.slice(0, 5)).toEqual([1, 2, 1, 1, 2]);
  });
});
