// Runs under Node (Testcontainers). The page against the REAL course app on a real Postgres, without a browser.
//
// `HtmlPlay` mounts the real page on `TestHost` (no DOM) and plays it as a person would: type into a form, submit, click, read what is shown. Its
// queries and Commands are the real ones, over a real `FetchHttpClient` whose requests go to the app's base URL. A read or a write is real I/O, which a
// step does not wait for, so each check is retried until it holds (`eventually`).
//
// The seats view is held back 300 ms (the course app's demo knob) so that a read-back WITH the write's marker (the server waits for the seat
// map) and one WITHOUT it give different answers, as they do in real life when the view lags.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, Stream } from "effect";
import type { Scope } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { startCourseAppForTest, type RunningCourseApp } from "../../../course-enrolment-app/test/support/startCourseAppForTest.ts";
import { applyAppMigrations } from "../../../course-enrolment-app/test/support/applyAppMigrations.ts";
import { Client } from "pg";
import { CourseEnrolment, DefineCourse, GetCourse, ListCourses, RereadCourses, SeatMapFeed, SubscribeStudent, describeCourse, describeProblem, readBackNote } from "../../src/main.ts";
import { defineCourseCall, problemFromError } from "../../src/api.ts";

const DELAY_MS = 300;
let db: TestDb;
let app: RunningCourseApp;

before(async () => {
  db = await startTestDb();
  await applyAppMigrations(db.connInfo);
  app = await startCourseAppForTest(db.connInfo, {}, { viewDelayMs: DELAY_MS });
}, { timeout: 90_000 });
after(async () => {
  await app.stop();
  await db.stop();
});

// The browser's HTTP client, with the app's base URL in front of the page's relative URLs.
const http = (baseUrl: string) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      return (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl(baseUrl)));
    })
  ).pipe(Layer.provide(FetchHttpClient.layer));

// A feed that never says anything: a ping would make the page read again, and these tests look at the read a write made. The two-tab test uses the real one.
const quietFeed = Layer.succeed(SeatMapFeed, SeatMapFeed.of({ changes: Stream.never }));

// #region play
// The page with its real reads and writes (and, with `feed: "live"`, the real live feed).
const open = (options: { readonly feed?: "live"; readonly baseUrl?: string } = {}) =>
  HtmlPlay.make(
    CourseEnrolment.pipe(
      Component.provide(
        Layer.mergeAll(ListCourses.layer, GetCourse.layer, DefineCourse.layer, SubscribeStudent.layer, RereadCourses.layer, options.feed === "live" ? SeatMapFeed.layer : quietFeed).pipe(
          Layer.provide(http(options.baseUrl ?? app.baseUrl))
        )
      )
    ),
    {}
  );

// Real I/O happens outside the test host's scheduler: retry a check, 50 ms of real time apart, until it holds (10 s at most by default).
const realPause = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
const eventually = <A, E, R>(step: Effect.Effect<A, E, R>, tries = 200): Effect.Effect<A, E, R | TestHost.TestHost> =>
  tries <= 1 ? step : step.pipe(Effect.catchCause(() => realPause.pipe(Effect.andThen(TestHost.settle.pipe(Effect.ignore)), Effect.andThen(eventually(step, tries - 1)))));
const check = (assertion: () => void) => Effect.try(assertion);

const play = <A, E>(body: Effect.Effect<A, E, TestHost.TestHost | Scope.Scope>) => Effect.runPromise(body.pipe(Effect.scoped, Effect.provide(TestHost.layer())));
// #endregion play

type Play = Effect.Success<ReturnType<typeof open>>;
const section = (name: string) => HtmlLocator.role("region", { name });
// What a section shows as its result (a write's answer, or the course looked up), or null.
const shown = (p: Play, name: string) => {
  const node = p.root.query(Locator.inside(section(name), Locator.className("result")));
  return node === undefined ? null : Locator.textOf(node);
};
const lookup = (p: Play) => shown(p, "Look a course up");
// The ids in the course list, in order.
const listed = (p: Play) => p.root.all(Locator.inside(section("Courses"), Locator.className("link"))).map((n) => Locator.textOf(n).split(":")[0] ?? "");
const model = (p: Play) => {
  const m = p.root.model();
  assert.ok(m !== undefined);
  return m;
};

// Wait until a write is answered and, when it succeeded, its read-back (the course looked up) has an answer too ("Working..." is not a result).
const answered = (p: Play, result: (m: ReturnType<typeof model>) => { readonly _tag: string }, tries?: number) =>
  eventually(
    check(() => {
      const tag = result(model(p))._tag;
      assert.notStrictEqual(tag, "Working");
      if (tag === "Done") assert.notStrictEqual(lookup(p), null);
    }),
    tries
  );

const defineCourse = (p: Play, courseId: string, capacity: number, tries?: number) =>
  Effect.gen(function* () {
    yield* p.type(HtmlLocator.label("Course id"), courseId);
    yield* p.type(HtmlLocator.label("Capacity"), String(capacity));
    yield* p.submit(HtmlLocator.role("form", { name: "Define a course form" }));
    yield* answered(p, (m) => m.define.result, tries);
  });
const subscribe = (p: Play, studentId: string, courseId: string) =>
  Effect.gen(function* () {
    yield* p.type(HtmlLocator.label("Student id"), studentId);
    yield* p.type(HtmlLocator.label("Course"), courseId);
    yield* p.submit(HtmlLocator.role("form", { name: "Subscribe form" }));
    yield* answered(p, (m) => m.subscribe.result);
  });
const subscribeRefusal = (p: Play) => {
  const result = model(p).subscribe.result;
  return result._tag === "Failed" ? result.problem : null;
};
const toggleMarker = (p: Play) => p.click(HtmlLocator.role("checkbox", { name: "Read back with the write's marker" }));
const seats = (courseId: string, capacity: number, subscribers: number) => describeCourse({ courseId, capacity, subscribers, seatsLeft: capacity - subscribers });

const uid = () => crypto.randomUUID().slice(0, 8);

describe("the page, played against the real course app", () => {
  it("define a course and the read-back (with the write's marker) shows it", { timeout: 30_000 }, () =>
    play(
      Effect.gen(function* () {
        const p = yield* open();
        const course = `c-${uid()}`;
        yield* defineCourse(p, course, 3);
        assert.strictEqual(lookup(p), seats(course, 3, 0));
        assert.strictEqual(shown(p, "Define a course"), `Defined course ${course} with 3 seats. ${readBackNote("with_marker")}`);
      })
    ));

  it("with the marker, the read after a subscription is right; without it, it is stale", { timeout: 30_000 }, () =>
    play(
      Effect.gen(function* () {
        const p = yield* open();
        const course = `c-${uid()}`;
        yield* defineCourse(p, course, 3);

        // marker OFF: the write answers at once, and the read-back asks not to wait, so it does not include the write
        yield* toggleMarker(p);
        assert.strictEqual(model(p).readWithMarker, false);
        yield* subscribe(p, `ann-${uid()}`, course);
        assert.strictEqual(lookup(p), seats(course, 3, 0), "stale: the view has not applied the subscription yet");
        assert.ok(shown(p, "Subscribe a student")?.endsWith(readBackNote("eventual")));

        // marker ON: the read-back carries the write's marker, so the server answers it only once the view has the write (and everything before it)
        yield* toggleMarker(p);
        const started = Date.now();
        yield* subscribe(p, `bob-${uid()}`, course);
        assert.strictEqual(lookup(p), seats(course, 3, 2), "right: both subscriptions are in the view");
        assert.ok(Date.now() - started >= DELAY_MS / 2, "the read really waited for the delayed view");
        assert.ok(shown(p, "Subscribe a student")?.endsWith(readBackNote("with_marker")));
      })
    ));

  it("a repeat is 'already subscribed' and carries the first subscription's marker, so the page reads back with it", { timeout: 30_000 }, () =>
    play(
      Effect.gen(function* () {
        const p = yield* open();
        const course = `c-${uid()}`;
        const student = `ann-${uid()}`;
        yield* defineCourse(p, course, 3);
        yield* subscribe(p, student, course);
        const first = model(p).subscribe.result;
        assert.ok(first._tag === "Done");
        yield* subscribe(p, student, course);
        const done = model(p).subscribe.result;
        assert.ok(done._tag === "Done");
        assert.deepStrictEqual([done.data.outcome.status, done.data.outcome.reason], ["IDEMPOTENT", "ALREADY_SUBSCRIBED"]);
        // The first subscription's transaction: its marker is the subscription the repeat's decide read; the first write ended at the payment deadline
        // appended with it, in the same transaction, so reading back with either sees the whole write.
        const txOf = (marker: string | null) => String(marker).split(":")[0];
        assert.strictEqual(txOf(done.data.outcome.marker), txOf(first.data.outcome.marker));
        assert.strictEqual(done.data.readBack, "with_marker");
        assert.ok(shown(p, "Subscribe a student")?.startsWith(`${student} was already subscribed to ${course} (ALREADY_SUBSCRIBED).`));
      })
    ));

  it("every refusal arrives as the problem the page understands, and is shown in its words", { timeout: 60_000 }, () =>
    play(
      Effect.gen(function* () {
        const p = yield* open();
        const course = `c-${uid()}`;
        yield* defineCourse(p, course, 1);
        yield* subscribe(p, `ann-${uid()}`, course);

        // a full course
        yield* subscribe(p, `bob-${uid()}`, course);
        assert.deepStrictEqual(subscribeRefusal(p), { _tag: "CourseFull", courseId: course, capacity: 1 });
        assert.strictEqual(shown(p, "Subscribe a student"), describeProblem({ _tag: "CourseFull", courseId: course, capacity: 1 }));

        // a course that does not exist
        const ghost = `ghost-${uid()}`;
        yield* subscribe(p, `cy-${uid()}`, ghost);
        assert.deepStrictEqual(subscribeRefusal(p), { _tag: "CourseNotFound", courseId: ghost });

        // a student's fourth course
        const student = `di-${uid()}`;
        for (const n of [1, 2, 3]) {
          const id = `c${n}-${uid()}`;
          yield* defineCourse(p, id, 5);
          yield* subscribe(p, student, id);
        }
        const fourth = `c4-${uid()}`;
        yield* defineCourse(p, fourth, 5);
        yield* subscribe(p, student, fourth);
        assert.deepStrictEqual(subscribeRefusal(p), { _tag: "StudentAtLimit", studentId: student, limit: 3 });

        // another capacity under a course id that is taken
        yield* defineCourse(p, course, 2);
        const again = model(p).define.result;
        assert.deepStrictEqual(again._tag === "Failed" ? again.problem : null, { _tag: "CourseAlreadyDefined", courseId: course, capacity: 1 });
      })
    ));

  it("a lookup of a course that was never defined is 'no such course'; of one just written without the marker, 'not in the seat map yet'", { timeout: 30_000 }, () =>
    play(
      Effect.gen(function* () {
        const p = yield* open();
        const ghost = `ghost-${uid()}`;
        yield* p.type(HtmlLocator.label("Lookup course id"), ghost);
        yield* p.submit(HtmlLocator.role("form", { name: "Lookup form" }));
        yield* eventually(check(() => assert.strictEqual(lookup(p), describeProblem({ _tag: "CourseNotFound", courseId: ghost }))));

        yield* toggleMarker(p);
        const fresh = `fresh-${uid()}`;
        yield* defineCourse(p, fresh, 2);
        assert.strictEqual(lookup(p), describeProblem({ _tag: "NotInSeatMapYet", courseId: fresh }));
      })
    ));

  it("the page's own validation stops a capacity of 0 before any command; the derived client would refuse it too, naming the field", { timeout: 30_000 }, () =>
    play(
      Effect.gen(function* () {
        const p = yield* open();
        yield* p.type(HtmlLocator.label("Course id"), `c-${uid()}`);
        yield* p.type(HtmlLocator.label("Capacity"), "0");
        yield* p.submit(HtmlLocator.role("form", { name: "Define a course form" }));
        assert.strictEqual(model(p).define.result._tag, "Idle", "no command was sent");
        yield* p.expect(Locator.inside(section("Define a course"), HtmlLocator.role("alert"))).toHaveText("Capacity must be a whole number, 1 or more.");

        // Bypass the form: the call itself. The client checks the request against the API's own Schema before sending it.
        const problem = yield* defineCourseCall(`c-${uid()}`, 0).pipe(Effect.flip, Effect.map(problemFromError), Effect.provide(http(app.baseUrl)));
        assert.strictEqual(problem._tag, "Mismatch");
        assert.match(problem._tag === "Mismatch" ? problem.detail : "", /capacity/);
      })
    ));

  it("the course list: reloaded after a write, filtered, paged with More, and a click opens a course", { timeout: 90_000 }, () =>
    play(
      Effect.gen(function* () {
        const tag = uid();
        // 22 courses (more than one page of 20): 21 written directly, the last through the page, read back with its marker
        for (let n = 1; n <= 21; n++) yield* defineCourseCall(`list-${tag}-${String(n).padStart(2, "0")}`, 2).pipe(Effect.provide(http(app.baseUrl)));
        const p = yield* open();
        yield* defineCourse(p, `list-${tag}-22`, 2);

        // after the write the list was read again with its marker: it has every course written before
        yield* eventually(check(() => assert.ok(listed(p).length >= 20)));

        // filtering starts again from the first page: 20 of this test's, in id order, and More
        yield* p.type(HtmlLocator.label("Filter courses"), `list-${tag}`);
        yield* p.submit(HtmlLocator.role("form", { name: "Course filter form" }));
        yield* eventually(check(() => assert.ok(listed(p).length === 20 && listed(p).every((id) => id.startsWith(`list-${tag}`)), JSON.stringify(listed(p)))));
        assert.deepStrictEqual(listed(p), [...listed(p)].sort());

        // More appends the rest, and the whole list is every course exactly once
        yield* p.click(HtmlLocator.role("button", { name: "More" }));
        yield* eventually(check(() => assert.strictEqual(listed(p).length, 22)));
        assert.strictEqual(new Set(listed(p)).size, 22);
        yield* p.expect(HtmlLocator.role("button", { name: "More" })).toBeAbsent();

        // a narrower filter starts again from the first page
        yield* p.type(HtmlLocator.label("Filter courses"), `list-${tag}-2`);
        yield* p.submit(HtmlLocator.role("form", { name: "Course filter form" }));
        yield* eventually(check(() => assert.deepStrictEqual(listed(p), [`list-${tag}-20`, `list-${tag}-21`, `list-${tag}-22`])));

        // a click opens the course in the lookup
        yield* p.click(HtmlLocator.role("button", { name: `list-${tag}-22: 2 of 2 seats left` }));
        yield* eventually(check(() => assert.strictEqual(lookup(p), seats(`list-${tag}-22`, 2, 0))));
      })
    ));

  // The seat map cannot move while another transaction is open (the views only read below the oldest one), so a read-back that carries a write's
  // marker waits for the server's whole default timeout and is refused with a 503. The page must turn that real answer into its own problem.
  it("a read-back the seat map cannot serve in time is the 503 the page understands, and the write itself still succeeded", { timeout: 40_000 }, async () => {
    const holder = new Client({ host: db.connInfo.host, port: db.connInfo.port, database: db.connInfo.database, user: db.connInfo.username, password: db.connInfo.password });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_current_xact_id()");
      await play(
        Effect.gen(function* () {
          const p = yield* open();
          yield* defineCourse(p, `held-${uid()}`, 3, 600);
          const done = model(p).define.result;
          assert.ok(done._tag === "Done", "the write committed");
          assert.strictEqual(done.data.readBack, "with_marker");
          assert.strictEqual(lookup(p), describeProblem({ _tag: "SeatMapBehind", failed: false }));
        })
      );
    } finally {
      await holder.query("COMMIT").catch(() => undefined);
      await holder.end();
    }
  });

  it("when the server cannot be reached the page says so", { timeout: 30_000 }, () =>
    play(
      Effect.gen(function* () {
        const p = yield* open({ baseUrl: "http://localhost:1" });
        yield* p.type(HtmlLocator.label("Lookup course id"), "anything");
        yield* p.submit(HtmlLocator.role("form", { name: "Lookup form" }));
        yield* eventually(check(() => assert.strictEqual(lookup(p), describeProblem({ _tag: "Unreachable" }))));
      })
    ));

  // The two-tab demonstration: tab B is the page with its real live feed (the real stream, the real server). Tab A writes; B is never asked to
  // reload, and its list gets the course because the feed pinged it and B read the list again.
  it("a write in another tab shows up through the live feed", { timeout: 40_000 }, () =>
    play(
      Effect.gen(function* () {
        const tabB = yield* open({ feed: "live" });
        const course = `0-${uid()}`; // sorts first, so it is on the list's first page
        yield* eventually(check(() => assert.strictEqual(model(tabB).feed, "live")));
        assert.ok(!listed(tabB).includes(course));

        yield* defineCourseCall(course, 4).pipe(Effect.provide(http(app.baseUrl))); // tab A
        yield* eventually(check(() => assert.ok(listed(tabB).includes(course), "tab B's list has the course without B doing anything")), 300);
      })
    ));
});
