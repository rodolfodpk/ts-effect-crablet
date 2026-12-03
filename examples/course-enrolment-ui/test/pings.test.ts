// The page played on TestHost, with a real query cache, a slow fake server and a feed that keeps saying the seat map moved: what the stories cannot show,
// because they do not run the cache (changing a query's args abandons what it was reading).
import { expect, test } from "bun:test";
import { Effect, Layer, Option, Queue, Stream } from "effect";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { CourseEnrolment, DefineCourse, GetCourse, ListCourses, Message, RereadCourses, SeatMapFeed, SubscribeStudent } from "../src/main.ts";

const pause = (ms: number) => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
// Real I/O, so real time: look every 10 ms until it holds.
const until = (holds: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 400 && !holds(); i++) {
      yield* pause(10);
      yield* TestHost.settle.pipe(Effect.ignore);
    }
    expect(holds()).toBe(true);
  });

test("pings faster than the reads: every read finishes, a write's read-back too, and the course stays on screen", () => {
  const started = new Array<string>();
  const finished = new Array<string>();
  const slow = <A>(name: string, answer: A) =>
    Effect.gen(function* () {
      started.push(name);
      yield* pause(150);
      finished.push(name);
      return answer;
    });
  const math = { courseId: "math", capacity: 3, subscribers: 1, seatsLeft: 2 };
  const outcome = { status: "CREATED", reason: null, marker: "1:2" } as const;
  const layer = Layer.mergeAll(
    ListCourses.toLayer(() => slow("list", { items: [math], next: null })),
    RereadCourses.layer,
    GetCourse.toLayer(({ consistentWith }) => slow(`course ${consistentWith ?? "plain"}`, math)),
    DefineCourse.toLayer(({ courseId, capacity }) => Effect.succeed(Message.SucceededDefineCourse({ courseId, capacity, outcome }))),
    SubscribeStudent.toLayer(({ studentId, courseId }) => Effect.succeed(Message.SucceededSubscribe({ studentId, courseId, outcome }))),
    Layer.succeed(SeatMapFeed, SeatMapFeed.of({ changes: Stream.tick("40 millis").pipe(Stream.map(() => "moved" as const)) }))
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const p = yield* HtmlPlay.make(CourseEnrolment.pipe(Component.provide(layer)), {});
      const lookup = () => {
        const node = p.root.query(Locator.inside(HtmlLocator.role("region", { name: "Look a course up" }), Locator.className("result")));
        return node === undefined ? null : Locator.textOf(node);
      };
      yield* until(() => finished.filter((name) => name === "list").length >= 3);

      yield* p.type(HtmlLocator.label("Student id"), "ann");
      yield* p.type(HtmlLocator.label("Course"), "math");
      yield* p.submit(HtmlLocator.role("form", { name: "Subscribe form" }));
      yield* until(() => lookup() !== null);
      expect(finished).toContain("course 1:2");

      // from here on only pings read: the course is never taken off the screen
      const blank = new Array<number>();
      const plain = () => finished.filter((name) => name === "course plain").length;
      yield* until(() => {
        if (lookup() === null) blank.push(Date.now());
        return plain() >= 3;
      });
      expect(blank).toEqual([]);
      // The write may have abandoned one read of the list (its read-back replaces it); at most one of each is going on now.
      expect(started.length - finished.length).toBeLessThanOrEqual(3);
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()))
  );
}, 15_000);

test("More clicked while a ping's read of the list is going on loads its page too", () => {
  const course = (courseId: string) => ({ courseId, capacity: 3, subscribers: 1, seatsLeft: 2 });
  let pinged = false;
  let reads = 0;
  const layer = Layer.mergeAll(
    ListCourses.toLayer((_args, cursor) =>
      Effect.gen(function* () {
        reads++;
        yield* pause(150);
        return cursor._tag === "None" ? { items: [course("a")], next: "a" } : { items: [course(`b${reads}`)], next: `b${reads}` };
      })
    ),
    RereadCourses.layer,
    GetCourse.toLayer(() => Effect.succeed(course("a"))),
    DefineCourse.toLayer(() => Effect.never),
    SubscribeStudent.toLayer(() => Effect.never),
    Layer.succeed(
      SeatMapFeed,
      SeatMapFeed.of({ changes: Stream.fromEffect(pause(600).pipe(Effect.andThen(Effect.sync(() => ((pinged = true), "moved" as const))))).pipe(Stream.concat(Stream.never)) })
    )
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const p = yield* HtmlPlay.make(CourseEnrolment.pipe(Component.provide(layer)), {});
      const items = () => p.root.all(Locator.inside(HtmlLocator.role("region", { name: "Courses" }), Locator.className("link"))).length;
      yield* until(() => items() === 1);
      yield* until(() => pinged && reads === 2);
      yield* p.click(HtmlLocator.role("button", { name: "More" }));
      yield* p.expect(Locator.inside(HtmlLocator.role("region", { name: "Courses" }), Locator.text("Loading..."))).toExist();
      yield* until(() => items() === 2);
      // one click, one page
      yield* pause(400);
      yield* TestHost.settle.pipe(Effect.ignore);
      expect([items(), reads]).toEqual([2, 3]);
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()))
  );
}, 15_000);

test("a ping reads again every page on screen, and keeps them there; after a write it reads the list without the write's marker", () => {
  const course = (courseId: string, seatsLeft: number) => ({ courseId, capacity: 9, subscribers: 9 - seatsLeft, seatsLeft });
  const reads = new Array<string>();
  let seatsLeft = 9;
  let ping = () => {};
  const changes = Stream.callback<"moved">((queue) =>
    Effect.sync(() => {
      ping = () => {
        Queue.offerUnsafe(queue, "moved");
      };
    })
  );
  const outcome = { status: "CREATED", reason: null, marker: "1:2" } as const;
  const layer = Layer.mergeAll(
    ListCourses.toLayer(({ consistentWith }, cursor) =>
      Effect.gen(function* () {
        const after = Option.getOrElse(cursor, () => "start");
        reads.push(`${after} ${consistentWith ?? "plain"}`);
        yield* pause(30);
        return after === "start" ? { items: [course("a", seatsLeft)], next: "a" } : after === "a" ? { items: [course("b", seatsLeft)], next: "b" } : { items: [course("c", seatsLeft)], next: null };
      })
    ),
    RereadCourses.layer,
    GetCourse.toLayer(() => Effect.succeed(course("a", seatsLeft))),
    DefineCourse.toLayer(() => Effect.never),
    SubscribeStudent.toLayer(({ studentId, courseId }) => Effect.succeed(Message.SucceededSubscribe({ studentId, courseId, outcome }))),
    Layer.succeed(SeatMapFeed, SeatMapFeed.of({ changes }))
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const p = yield* HtmlPlay.make(CourseEnrolment.pipe(Component.provide(layer)), {});
      const items = () => p.root.all(Locator.inside(HtmlLocator.role("region", { name: "Courses" }), Locator.className("link"))).map((node) => Locator.textOf(node)).join();
      const shown = (...ids: ReadonlyArray<string>) => ids.map((id) => `${id}: ${seatsLeft} of 9 seats left`).join();
      const more = HtmlLocator.role("button", { name: "More" });
      yield* until(() => items() === shown("a"));
      yield* p.click(more);
      yield* until(() => items() === shown("a", "b"));

      const before = items();
      reads.length = 0;
      seatsLeft = 8;
      const seen = new Set<string>();
      ping();
      yield* until(() => {
        seen.add(items());
        return items() === shown("a", "b");
      });
      expect([...seen]).toEqual([before, shown("a", "b")]); // never fewer pages
      expect(reads).toEqual(["start plain", "a plain"]);

      // More reads on from there, also when it is clicked during a ping's read
      seatsLeft = 7;
      ping();
      yield* until(() => reads.length >= 3);
      const button = () => p.root.all(Locator.inside(HtmlLocator.role("region", { name: "Courses" }), Locator.text("Loading..."))).length;
      expect(button()).toBe(0); // a ping's read leaves "More" as it was
      yield* p.expect(more).toExist();
      yield* p.click(more);
      yield* until(() => items() === shown("a", "b", "c"));
      yield* p.expect(more).toBeAbsent();

      // a write reads the list back with its marker, from its first page; the ping after it asks for a plain one
      yield* p.type(HtmlLocator.label("Student id"), "ann");
      yield* p.type(HtmlLocator.label("Course"), "a");
      yield* p.submit(HtmlLocator.role("form", { name: "Subscribe form" }));
      yield* until(() => items() === shown("a") && reads.includes("start 1:2"));
      reads.length = 0;
      ping();
      yield* until(() => reads.length === 1);
      yield* pause(100);
      yield* TestHost.settle.pipe(Effect.ignore);
      expect(reads).toEqual(["start plain"]);
      // and the one after that keeps what is on screen again
      yield* p.click(more);
      yield* until(() => items() === shown("a", "b"));
      reads.length = 0;
      ping();
      yield* until(() => reads.length === 2);
      expect(reads).toEqual(["start plain", "a plain"]);
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()))
  );
}, 15_000);
