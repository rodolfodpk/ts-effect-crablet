// The live-update feed: what the page does with a ping, and the reconnecting stream (backoff, reset) against fake connections.
import { describe, expect, test } from "bun:test";
import { Duration, Effect, Stream } from "effect";
import type { Scope } from "effect";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { reconnectDelay, reconnecting } from "../src/api.ts";
import { CourseEnrolment, ListCourses, Message, RereadCourses, SubscribeStudent, feedNote } from "../src/main.ts";

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

const math = { courseId: "math", capacity: 3, subscribers: 1, seatsLeft: 2 };
const noCourses = [{ items: [], next: null }];
const reading = <Q extends { readonly name: string; readonly args: unknown }>(s: { readonly queryInfo: ReadonlyArray<Q> }) =>
  Object.fromEntries(s.queryInfo.filter((q) => q.args !== undefined).map((q) => [q.name, q.args]));

describe("a ping from the feed", () => {
  test("reads the list again, with the pages it holds, under the filter in effect, without a marker", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", noCourses).send(Message.ChangedCourseFilter({ value: "ma" })).send(Message.SubmittedCourseFilter()).loaded("courses", noCourses);
        s.send(Message.ChangedCourseFilter({ value: "mathx" })); // typed, not applied
        const before = reading(s)["courses"];
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing());
        expect(s.model.feed).toBe("live");
        expect(reading(s)["courses"]).toMatchObject({ q: "ma", consistentWith: null, eventual: false });
        // the same args: it is the same list, read again because it is invalidated
        expect(reading(s)["courses"]).toEqual(before);
        s.expectExact(RereadCourses);
        expect(s.pending[0]?.command.invalidates).toEqual([ListCourses]);
        s.resolve(RereadCourses, Component.noop);
      })
    ));

  test("a list that is a write's read-back is read without its marker, as a new list; with the checkbox off too", () =>
    run(
      Effect.gen(function* () {
        for (const marker of [true, false]) {
          const s = yield* Story.make(CourseEnrolment, {});
          s.loaded("courses", noCourses);
          if (!marker) s.send(Message.ToggledReadWithMarker());
          s.send(Message.ChangedSubscribeStudentId({ value: "ann" }))
            .send(Message.ChangedSubscribeCourseId({ value: "math" }))
            .send(Message.SubmittedSubscribe())
            .resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: { status: "CREATED", reason: null, marker: "1:2" } }))
            .loaded("course", math)
            .loaded("courses", noCourses);
          expect(reading(s)["courses"]).toMatchObject(marker ? { consistentWith: "1:2" } : { eventual: true });
          s.subscription("seatMapFeed", Message.ReceivedSeatMapPing());
          expect(reading(s)["courses"]).toMatchObject({ consistentWith: null, eventual: false });
          s.loaded("course", math).loaded("courses", noCourses).expectNone();
        }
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
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing()).resolve(RereadCourses, Component.noop);
        expect(Object.keys(reading(s))).toEqual(["courses"]);
      })
    ));

  test("while something is being read, waits: a write's read-back is not replaced, and the pings become one read after it", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", noCourses)
          .send(Message.ChangedSubscribeStudentId({ value: "ann" }))
          .send(Message.ChangedSubscribeCourseId({ value: "math" }))
          .send(Message.SubmittedSubscribe())
          .resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: { status: "CREATED", reason: null, marker: "1:2" } }))
          .keepPending("course")
          .keepPending("courses");
        const readBack = reading(s);
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing());
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing());
        expect(reading(s)).toEqual(readBack);
        s.loaded("courses", noCourses);
        expect(reading(s)).toEqual(readBack);
        s.loaded("course", math);
        expect(reading(s)["course"]).toMatchObject({ courseId: "math", consistentWith: null });
        expect(s.model.owed).toBe(false);
        const after = reading(s);
        s.loaded("course", math).loaded("courses", noCourses);
        expect(reading(s)).toEqual(after);
      })
    ));

  test("while More is being read, waits for the page it asked for, then reads again", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", [{ items: [math], next: "math" }]).send(Message.ClickedMoreCourses()).keepPending("courses");
        const before = reading(s);
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing());
        expect(reading(s)).toEqual(before);
        s.loadedMore("courses", { items: [], next: null });
        expect(s.model.owed).toBe(false);
        s.expectExact(RereadCourses).resolve(RereadCourses, Component.noop);
      })
    ));

  test("losing the feed is shown, and nothing is read", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", noCourses).subscription("seatMapFeed", Message.ReceivedSeatMapPing()).resolve(RereadCourses, Component.noop);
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
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing()).resolve(RereadCourses, Component.noop).loaded("courses", [{ items: [math], next: null }]);
        s.expect(Locator.text("Live: the list updates when anyone's write reaches the seat map.")).toExist();
        s.expect(Locator.text("math: 2 of 3 seats left")).toExist();
      })
    ));
});

describe("what is on screen while it is read again", () => {
  const lookupSection = HtmlLocator.role("region", { name: "Look a course up" });
  test("a new filter leaves the list's end, or its More button, as it was until it has an answer", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        const list = HtmlLocator.role("region", { name: "Courses" });
        const more = Locator.inside(list, Locator.text("More"));
        const loading = Locator.inside(list, Locator.text("Loading..."));
        s.loaded("courses", [{ items: [math], next: null }]);
        const filter = (text: string) => s.type(HtmlLocator.label("Filter courses"), text).submit(HtmlLocator.role("form", { name: "Course filter form" }));
        filter("m").expect(loading).toBeAbsent().expect(more).toBeAbsent();
        s.loaded("courses", [{ items: [math], next: "math" }]).expect(more).toExist();
        filter("ma").expect(more).toExist().expect(loading).toBeAbsent();
        s.loaded("courses", [{ items: [math], next: null }]).expect(more).toBeAbsent();
        // the button's own loading is still said
        filter("mat").loaded("courses", [{ items: [math], next: "math" }]);
        s.click(HtmlLocator.role("button", { name: "More" })).expect(loading).toExist().loadedMore("courses", { items: [], next: null });
      })
    ));

  test("a filter is another list: a More asked for the one before it is forgotten", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", [{ items: [math], next: "math" }]).send(Message.SubmittedCourseFilter()).keepPending("courses");
        s.send(Message.ClickedMoreCourses());
        expect(s.model.moreOwed).toBe(true);
        s.send(Message.SubmittedCourseFilter()).loaded("courses", [{ items: [math], next: "math" }]);
        expect(s.loadingMore).toEqual([]);
      })
    ));

  test("a ping keeps the course; a lookup, or a write's read-back of the same course, does not", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        const onShow = Locator.inside(lookupSection, Locator.text("math: 2 of 3 seats left (1 subscribed)"));
        const working = Locator.inside(lookupSection, Locator.text("Working..."));
        const lookUp = () => s.type(HtmlLocator.label("Lookup course id"), "math").submit(HtmlLocator.role("form", { name: "Lookup form" }));
        s.loaded("courses", noCourses);
        lookUp().loaded("course", math);
        s.subscription("seatMapFeed", Message.ReceivedSeatMapPing()).resolve(RereadCourses, Component.noop).expect(onShow).toExist().loaded("course", math);
        lookUp().expect(working).toExist().expect(onShow).toBeAbsent().loaded("course", math);
        s.type(HtmlLocator.label("Student id"), "ann").type(HtmlLocator.label("Course"), "math").submit(HtmlLocator.role("form", { name: "Subscribe form" }));
        s.resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: { status: "CREATED", reason: null, marker: "1:2" } }));
        s.expect(working).toExist().expect(onShow).toBeAbsent().loaded("courses", noCourses).loaded("course", math);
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
