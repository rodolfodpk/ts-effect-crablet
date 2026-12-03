// Story tests drive `update` (Messages and query results in; Model, reads and Commands out); scene tests drive the real view like a person would.
// Both run under bun:test; no browser, no server: a query's result is given with `loaded`, a Command's with `resolve`.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { Scope } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import {
  CourseEnrolment,
  DefineCourse,
  DefineForm,
  Message,
  SubscribeStudent,
  describeProblem,
  initialModel,
  lookupProblem,
  readBackNote
} from "../src/main.ts";

// A story or a scene is an Effect in a Scope; it fails (and so does the test) when a step does, or when work is left unresolved at the end.
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

const math = { courseId: "math", capacity: 3, subscribers: 1, seatsLeft: 2 };
const noCourses = [{ items: [], next: null }];
// What a write answers with: the marker of what it wrote (null when it wrote nothing and there was nothing earlier to point at).
const marker = "7421:98213";
const created = { status: "CREATED", reason: null, marker } as const;
const repeat = { status: "IDEMPOTENT", reason: "ALREADY_SUBSCRIBED", marker: null } as const;

// What the page is reading now: each query it has switched on, with its args (a disabled one is listed with no args).
const reading = <Q extends { readonly name: string; readonly args: unknown }>(s: { readonly queryInfo: ReadonlyArray<Q> }) =>
  Object.fromEntries(s.queryInfo.filter((q) => q.args !== undefined).map((q) => [q.name, q.args]));

// The page after start-up, the first page of courses loaded (empty).
const started = Story.make(CourseEnrolment, {}).pipe(Effect.map((s) => s.loaded("courses", noCourses)));
// The subscribe form filled in and submitted.
const subscribing = (readWithMarker = true) =>
  started.pipe(
    Effect.map((s) =>
      (readWithMarker ? s : s.send(Message.ToggledReadWithMarker()))
        .send(Message.ChangedSubscribeStudentId({ value: "ann" }))
        .send(Message.ChangedSubscribeCourseId({ value: "math" }))
        .send(Message.SubmittedSubscribe())
    )
  );

describe("starting", () => {
  test("the page reads the first page of courses, asking nothing of the seat map, and looks nothing up", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        expect(s.model).toEqual(initialModel);
        expect(reading(s)).toEqual({ courses: { q: "", consistentWith: null, eventual: false, read: 0 } });
        expect(s.subscriptions).toEqual(["seatMapFeed"]);
        s.loaded("courses", noCourses).expectNone();
      })
    ));
});

describe("looking a course up", () => {
  test("submitting reads the course, trimmed; a found course is shown", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses).type(HtmlLocator.label("Lookup course id"), " math ").submit(HtmlLocator.role("form", { name: "Lookup form" }));
        s.expect(Locator.text("Working...")).toExist();
        s.loaded("course", math);
        s.expect(Locator.text("math: 2 of 3 seats left (1 subscribed)")).toExist();
      })
    ));

  test("an empty id reads nothing", () =>
    run(
      Effect.gen(function* () {
        const s = yield* started;
        s.send(Message.ChangedLookupCourseId({ value: "  " })).send(Message.SubmittedLookup());
        expect(Object.keys(reading(s))).toEqual(["courses"]);
      })
    ));

  test("a missing course is a typed problem, shown in the page's words", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses).type(HtmlLocator.label("Lookup course id"), "ghost").submit(HtmlLocator.role("form", { name: "Lookup form" }));
        s.loadFailed("course", { _tag: "CourseNotFound", courseId: "ghost" });
        s.expect(HtmlLocator.role("alert")).toHaveText('There is no course called "ghost".');
      })
    ));

  test("while another course is read, the page says Working rather than showing the course before it", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses).type(HtmlLocator.label("Lookup course id"), "math").submit(HtmlLocator.role("form", { name: "Lookup form" })).loaded("course", math);
        s.type(HtmlLocator.label("Lookup course id"), "physics").submit(HtmlLocator.role("form", { name: "Lookup form" }));
        s.expect(Locator.text("math: 2 of 3 seats left (1 subscribed)")).toBeAbsent().expect(Locator.text("Working...")).toExist();
        s.loaded("course", { ...math, courseId: "physics" });
      })
    ));

  test("looking the same course up again is a new read, not the answer the page already has", () =>
    run(
      Effect.gen(function* () {
        const s = yield* started;
        s.send(Message.ChangedLookupCourseId({ value: "math" })).send(Message.SubmittedLookup()).loaded("course", math);
        const first = reading(s)["course"];
        s.send(Message.SubmittedLookup());
        expect(reading(s)["course"]).not.toEqual(first);
        s.loaded("course", math);
      })
    ));
});

describe("defining a course", () => {
  test("typing validates the field as you go; whitespace alone is empty", () => {
    const typed = (value: string) => DefineForm.validate(DefineForm.change(DefineForm.init({ courseId: "", capacity: "" }), "capacity", value)).fields.capacity;
    expect(typed("0")).toMatchObject({ _tag: "Invalid", errors: ["Capacity must be a whole number, 1 or more."] });
    expect(typed("2.5")._tag).toBe("Invalid");
    expect(typed("   ")).toMatchObject({ _tag: "Invalid", errors: ["Required."] });
    expect(typed("3")._tag).toBe("Valid");
  });

  test("an incomplete form sends nothing and marks the fields", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses).submit(HtmlLocator.role("form", { name: "Define a course form" }));
        s.expect(Locator.text("Required.")).toHaveCount(2);
      })
    ));

  test("a valid form sends the command with the trimmed id and the capacity as a number, and success is shown with the read-back", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses)
          .type(HtmlLocator.label("Course id"), " math ")
          .type(HtmlLocator.label("Capacity"), "3")
          .submit(HtmlLocator.role("form", { name: "Define a course form" }));
        s.expect(Locator.text("Working...")).toExist();
        expect(s.pending.map((p) => p.command.args)).toEqual([{ courseId: "math", capacity: 3 }]);
        s.resolve(DefineCourse, Message.SucceededDefineCourse({ courseId: "math", capacity: 3, outcome: created }));
        s.loaded("course", { ...math, subscribers: 0, seatsLeft: 3 }).loaded("courses", [{ items: [{ ...math, subscribers: 0, seatsLeft: 3 }], next: null }]);
        s.expect(Locator.text("Defined course math with 3 seats. Read back with this write's marker, so the numbers below include it.")).toExist();
        s.expect(Locator.text("math: 3 of 3 seats left (0 subscribed)")).toExist();
      })
    ));

  test("defining the same course twice is the framework's conflict, shown with its detail", () =>
    run(
      Effect.gen(function* () {
        const problem = { _tag: "Rejected", title: "Conflict", detail: "duplicate operation detected" } as const;
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses)
          .type(HtmlLocator.label("Course id"), "math")
          .type(HtmlLocator.label("Capacity"), "3")
          .submit(HtmlLocator.role("form", { name: "Define a course form" }))
          .resolve(DefineCourse, Message.FailedDefineCourse({ problem }));
        s.expect(HtmlLocator.role("alert")).toHaveText("Conflict: duplicate operation detected");
      })
    ));
});

describe("subscribing a student", () => {
  test("a valid form sends the command; a new subscription and an idempotent repeat read differently", () =>
    run(
      Effect.gen(function* () {
        const s = yield* subscribing();
        expect(s.pending.map((p) => p.command.args)).toEqual([{ studentId: "ann", courseId: "math" }]);
        s.resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: created }));
        expect(s.model.subscribe.result).toEqual({ _tag: "Done", data: { studentId: "ann", courseId: "math", outcome: created, readBack: "with_marker" } });
        s.loaded("course", math).loaded("courses", noCourses);
        s.send(Message.SubmittedSubscribe()).resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: repeat }));
        expect(s.model.subscribe.result).toEqual({ _tag: "Done", data: { studentId: "ann", courseId: "math", outcome: repeat, readBack: "latest" } });
        s.loaded("course", math).loaded("courses", noCourses);
      })
    ));

  test.each([
    [{ _tag: "CourseNotFound", courseId: "ghost" } as const, 'There is no course called "ghost".'],
    [{ _tag: "CourseFull", courseId: "math", capacity: 1 } as const, 'Course "math" is full (1 seats, all taken).'],
    [{ _tag: "StudentAtLimit", studentId: "ann", limit: 3 } as const, "ann is already in 3 courses, the most one student can take."],
    [{ _tag: "Mismatch", detail: 'Expected a value greater than or equal to 1\n  at ["capacity"]' } as const, 'That does not match the API definition: Expected a value greater than or equal to 1   at ["capacity"]'],
    [{ _tag: "Unreachable" } as const, "The server could not be reached."]
  ])("a refusal (%o) is announced as: %s", (problem, text) =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses)
          .type(HtmlLocator.label("Student id"), "ann")
          .type(HtmlLocator.label("Course"), "math")
          .submit(HtmlLocator.role("form", { name: "Subscribe form" }))
          .resolve(SubscribeStudent, Message.FailedSubscribe({ problem }));
        s.expect(HtmlLocator.role("alert")).toHaveText(text.replace(/\s+/gu, " ")); // the page shows text with its whitespace collapsed
        expect(describeProblem(problem)).toBe(text);
      })
    )
  );
});

describe("reading your own writes", () => {
  test("reading back with the marker is on at the start and the toggle flips it", () =>
    run(
      Effect.gen(function* () {
        const s = yield* started;
        expect(s.model.readWithMarker).toBe(true);
        s.send(Message.ToggledReadWithMarker());
        expect(s.model.readWithMarker).toBe(false);
        s.send(Message.ToggledReadWithMarker());
        expect(s.model.readWithMarker).toBe(true);
      })
    ));

  test("a write never asks the server to wait: the same command goes out with the toggle on or off", () =>
    run(
      Effect.gen(function* () {
        for (const on of [true, false]) {
          const s = yield* subscribing(on);
          expect(s.pending.map((p) => p.command.args)).toEqual([{ studentId: "ann", courseId: "math" }]);
          s.resolve(SubscribeStudent, Message.FailedSubscribe({ problem: { _tag: "Unreachable" } }));
        }
      })
    ));

  test("with the toggle on, the course and the list (under the filter in effect) are read back with the write's marker", () =>
    run(
      Effect.gen(function* () {
        const s = yield* started;
        s.send(Message.ChangedCourseFilter({ value: "ma" })).send(Message.SubmittedCourseFilter()).loaded("courses", noCourses);
        s.send(Message.ChangedSubscribeStudentId({ value: "ann" })).send(Message.ChangedSubscribeCourseId({ value: "math" })).send(Message.SubmittedSubscribe());
        s.resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: created }));
        const read = s.model.reads;
        expect(reading(s)).toEqual({
          courses: { q: "ma", consistentWith: marker, eventual: false, read },
          course: { courseId: "math", consistentWith: marker, eventual: false, read }
        });
        s.loaded("course", math).loaded("courses", noCourses);
      })
    ));

  test("with the toggle off, the read back asks not to wait (and may be stale)", () =>
    run(
      Effect.gen(function* () {
        const s = yield* subscribing(false);
        s.resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: created }));
        expect(s.model.subscribe.result).toMatchObject({ _tag: "Done", data: { readBack: "eventual" } });
        expect(s.model.lookupInput).toBe("math");
        expect(reading(s)["course"]).toMatchObject({ courseId: "math", consistentWith: null, eventual: true });
        expect(reading(s)["courses"]).toMatchObject({ consistentWith: null, eventual: true });
        s.loaded("course", { ...math, subscribers: 0, seatsLeft: 3 }).loaded("courses", noCourses);
      })
    ));

  test("an answer with no marker (nothing written, nothing earlier to point at): the read back asks for `latest`", () =>
    run(
      Effect.gen(function* () {
        const s = yield* subscribing();
        s.resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: repeat }));
        expect(reading(s)["course"]).toMatchObject({ courseId: "math", consistentWith: "latest", eventual: false });
        expect(reading(s)["courses"]).toMatchObject({ consistentWith: "latest", eventual: false });
        s.loaded("course", math).loaded("courses", noCourses);
      })
    ));

  test("a 'no such course' for the course just written means the seat map lags, not that it does not exist", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses)
          .click(HtmlLocator.role("checkbox", { name: "Read back with the write's marker" }))
          .type(HtmlLocator.label("Student id"), "ann")
          .type(HtmlLocator.label("Course"), "math")
          .submit(HtmlLocator.role("form", { name: "Subscribe form" }))
          .resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: created }))
          .loaded("courses", noCourses)
          .loadFailed("course", { _tag: "CourseNotFound", courseId: "math" });
        s.expect(Locator.inside(HtmlLocator.role("region", { name: "Look a course up" }), HtmlLocator.role("alert"))).toHaveText(
          describeProblem({ _tag: "NotInSeatMapYet", courseId: "math" })
        );
        // the user looks something up themselves: now a missing course really is missing
        s.type(HtmlLocator.label("Lookup course id"), "ghost").submit(HtmlLocator.role("form", { name: "Lookup form" })).loadFailed("course", { _tag: "CourseNotFound", courseId: "ghost" });
        s.expect(Locator.inside(HtmlLocator.role("region", { name: "Look a course up" }), HtmlLocator.role("alert"))).toHaveText('There is no course called "ghost".');
      })
    ));

  test("which problem a lookup shows, for the course just written and for another", () => {
    expect(lookupProblem({ _tag: "CourseNotFound", courseId: "math" }, "math")).toEqual({ _tag: "NotInSeatMapYet", courseId: "math" });
    expect(lookupProblem({ _tag: "CourseNotFound", courseId: "ghost" }, "math")).toEqual({ _tag: "CourseNotFound", courseId: "ghost" });
    expect(lookupProblem({ _tag: "CourseNotFound", courseId: "math" }, null)).toEqual({ _tag: "CourseNotFound", courseId: "math" });
    expect(describeProblem({ _tag: "NotInSeatMapYet", courseId: "math" })).toContain("has not caught up");
  });

  test("what the page says about the read back, for each way it can be made", () => {
    expect(readBackNote("with_marker")).toBe("Read back with this write's marker, so the numbers below include it.");
    expect(readBackNote("eventual")).toContain("may be stale");
    expect(readBackNote("latest")).toContain("waited for everything committed so far");
  });

  test("the page tells the user which read it made, and a read-back the seat map could not serve in time is announced", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses)
          .type(HtmlLocator.label("Student id"), "ann")
          .type(HtmlLocator.label("Course"), "math")
          .submit(HtmlLocator.role("form", { name: "Subscribe form" }))
          .resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: created }))
          .loaded("courses", noCourses)
          .loadFailed("course", { _tag: "SeatMapBehind", failed: false });
        s.expect(Locator.text("ann is now subscribed to math. Read back with this write's marker, so the numbers below include it.")).toExist();
        s.expect(Locator.text("The seat map has not caught up with your write yet. Try again in a moment.")).toExist();
        expect(describeProblem({ _tag: "SeatMapBehind", failed: true })).toContain("not updating");
      })
    ));

  test("the checkbox turns the marker off: the page says the read back may be stale", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses)
          .click(HtmlLocator.role("checkbox", { name: "Read back with the write's marker" }))
          .type(HtmlLocator.label("Student id"), "ann")
          .type(HtmlLocator.label("Course"), "math")
          .submit(HtmlLocator.role("form", { name: "Subscribe form" }))
          .resolve(SubscribeStudent, Message.SucceededSubscribe({ studentId: "ann", courseId: "math", outcome: created }))
          .loaded("course", { ...math, subscribers: 0, seatsLeft: 3 })
          .loaded("courses", noCourses);
        s.expect(Locator.text("ann is now subscribed to math. Read back without waiting for the seat map, so the numbers below may be stale.")).toExist();
      })
    ));
});

describe("the page", () => {
  test("negative control: text that is not on the page fails the check", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", noCourses);
        expect(() => s.expect(Locator.text("99 of 99 seats left")).toExist()).toThrow();
      })
    ));
});

