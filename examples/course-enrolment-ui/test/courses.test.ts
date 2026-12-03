// The course list: loaded at startup, filtered by id prefix, paged with "More", and a click opens a course.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { Scope } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { CourseEnrolment, Message } from "../src/main.ts";

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

const course = (courseId: string, seatsLeft = 2) => ({ courseId, capacity: 3, subscribers: 3 - seatsLeft, seatsLeft });
const page = (ids: ReadonlyArray<string>, next: string | null) => ({ items: ids.map((id) => course(id)), next });
const listArgs = <Q extends { readonly name: string; readonly args: unknown }>(s: { readonly queryInfo: ReadonlyArray<Q> }) => s.queryInfo.find((q) => q.name === "courses")?.args;

describe("the course list: update", () => {
  test("More reads on from the last page's cursor, and stops on the last page", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", [page(["algebra", "biology"], "biology")]).send(Message.ClickedMoreCourses());
        expect(s.loadingMore).toEqual(["courses"]);
        s.loadedMore("courses", page(["calculus"], null));
        expect(s.loadingMore).toEqual([]);
      })
    ));

  test("filtering starts again from the first page, with the trimmed text, and keeps it for More", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", [page(["algebra", "biology"], "biology")]);
        s.send(Message.ChangedCourseFilter({ value: "  phys " })).send(Message.SubmittedCourseFilter());
        expect(listArgs(s)).toMatchObject({ q: "phys", consistentWith: null, eventual: false });
        s.loaded("courses", [page(["physics-101"], "physics-101")]).send(Message.ClickedMoreCourses()).loadedMore("courses", page([], null));
        expect(listArgs(s)).toMatchObject({ q: "phys" });
      })
    ));

  test("applying the same filter again is a new read, not the answer the page already has", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", [page([], null)]).send(Message.ChangedCourseFilter({ value: "ma" })).send(Message.SubmittedCourseFilter()).loaded("courses", [page([], null)]);
        const first = listArgs(s);
        s.send(Message.SubmittedCourseFilter());
        expect(listArgs(s)).not.toEqual(first);
        s.loaded("courses", [page([], null)]);
      })
    ));

  test("typing a filter without submitting reads nothing", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", [page([], null)]);
        const before = listArgs(s);
        s.send(Message.ChangedCourseFilter({ value: "al" }));
        expect(listArgs(s)).toEqual(before);
      })
    ));

  test("clicking a course opens it in the lookup, as a new read", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(CourseEnrolment, {});
        s.loaded("courses", [page(["algebra"], null)]).send(Message.ClickedCourse({ courseId: "algebra" }));
        expect(s.model.lookupInput).toBe("algebra");
        expect(s.queryInfo.find((q) => q.name === "course")?.args).toMatchObject({ courseId: "algebra", consistentWith: null, eventual: false });
        s.loaded("course", course("algebra"));
      })
    ));
});

describe("the course list: the page", () => {
  test("shows a button per course with its seats, and More only while there is another page", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.expect(Locator.text("Loading courses...")).toExist();
        s.loaded("courses", [page(["algebra", "biology"], "biology")]);
        s.expect(HtmlLocator.role("button", { name: "algebra: 2 of 3 seats left" })).toExist();
        s.expect(HtmlLocator.role("button", { name: "biology: 2 of 3 seats left" })).toExist();
        s.click(HtmlLocator.role("button", { name: "More" })).loadedMore("courses", page(["calculus"], null));
        s.expect(HtmlLocator.role("button", { name: "calculus: 2 of 3 seats left" })).toExist();
        s.expect(HtmlLocator.role("button", { name: "More" })).toBeAbsent();
      })
    ));

  test("an empty list says so", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", [page([], null)]);
        s.expect(Locator.text("No courses.")).toExist();
      })
    ));

  test("a failed load is shown in the page's words", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loadFailed("courses", { _tag: "Unreachable" });
        s.expect(HtmlLocator.role("alert")).toHaveText("The server could not be reached.");
      })
    ));

  test("clicking a course shows it in the lookup", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", [page(["algebra"], null)]).click(HtmlLocator.role("button", { name: "algebra: 2 of 3 seats left" })).loaded("course", course("algebra"));
        s.expect(Locator.text("algebra: 2 of 3 seats left (1 subscribed)")).toExist();
        s.expect(HtmlLocator.label("Lookup course id")).toHaveValue("algebra");
      })
    ));

  test("typing a filter and submitting reads the filtered list, and keeps the old one on screen until it arrives", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(CourseEnrolment, {});
        s.loaded("courses", [page(["algebra", "biology"], null)]).type(HtmlLocator.label("Filter courses"), "al").submit(HtmlLocator.role("form", { name: "Course filter form" }));
        s.expect(HtmlLocator.role("button", { name: "biology: 2 of 3 seats left" })).toExist();
        s.loaded("courses", [page(["algebra"], null)]);
        s.expect(HtmlLocator.role("button", { name: "biology: 2 of 3 seats left" })).toBeAbsent();
      })
    ));
});
