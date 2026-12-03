// The course-enrolment page: define a course, subscribe a student, look a course up, and see the list move when anyone writes.
//
// The wire format (routes, response Schemas, the domain errors a refusal carries) comes from the API definition the server
// serves, through ./api.ts. `import type` for types: Node strips types but does not drop imports, and the tests and the
// end-to-end check import this file without a DOM.
import { Context, Effect, Layer, Option, Schema, Stream } from "effect";
import { HttpClient } from "effect/http";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Head, Query, Subscription, UiSchema, Validation } from "effect/ui";
import type { View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  CommandOutcome,
  CoursePage,
  CourseResponse,
  Problem,
  defineCourseCall,
  getCourse,
  listCourses,
  problemFromError,
  reconnecting,
  seatMapChanges,
  subscribeCall
} from "./api.ts";

// MODEL: what the page holds of its own. The course list and the course on show are not here: they are the `ListCourses` and `GetCourse` queries',
// and the Model holds only what to read (their args).

// How the page read the data back after a write: with the write's marker (the server waits for the seat map to have that write; a repeat's marker
// is the earlier write's), with `latest` (the answer had no marker - nothing written and nothing earlier to point at: the read waits for everything
// committed so far), or `eventual` (the checkbox is off: the read does not wait, so it may be stale).
export const ReadBack = Schema.Literals(["with_marker", "latest", "eventual"]);
export type ReadBack = typeof ReadBack.Type;

// How a read asks to be consistent: `consistentWith` is a write's marker or `latest`, null for a read that asks nothing (the server's default
// applies); `eventual` asks not to wait. `read` numbers the page's reads: a new read with the same consistency is a new number, so it goes to the
// server instead of being answered from what the page already has.
const readFields = { consistentWith: Schema.NullOr(Schema.String), eventual: Schema.Boolean, read: Schema.Int };
const ListArgs = Schema.Struct({ q: Schema.String, ...readFields });
const LookupArgs = Schema.Struct({ courseId: Schema.String, ...readFields });
type Consistency = { readonly consistentWith: string | null; readonly eventual: boolean };
const plain: Consistency = { consistentWith: null, eventual: false };

// The live-update feed: not connected yet, connected, or dropped and waiting to reconnect.
export const FeedState = Schema.Literals(["connecting", "live", "reconnecting"]);

// VALIDATION: the first line of defence, on the page. The server enforces the same rules and answers a 400 problem otherwise (it does not report
// which field, so the page checks fields itself). Whitespace alone counts as empty; a field shows its result once it was edited, every field once a
// submit was tried.
const isBlank = (value: string): boolean => value.trim() === "";
const required = { required: "Required.", isEmpty: isBlank };
export const DefineForm = Validation.make(
  {
    courseId: required,
    capacity: { ...required, rules: [[(value: string) => /^[0-9]+$/.test(value.trim()) && Number(value) >= 1, "Capacity must be a whole number, 1 or more."]] }
  },
  { mode: "onChange" }
);
export const SubscribeForm = Validation.make({ studentId: required, courseId: required }, { mode: "onChange" });

// What a write did: nothing yet, sent and not answered, done (with how the page read it back), or refused.
const Defined = Schema.Struct({ courseId: Schema.String, capacity: Schema.Int, outcome: CommandOutcome, readBack: ReadBack });
const Subscribed = Schema.Struct({ studentId: Schema.String, courseId: Schema.String, outcome: CommandOutcome, readBack: ReadBack });
const writeResult = <S extends Schema.Top>(data: S) =>
  Schema.Union([Schema.TaggedStruct("Idle", {}), Schema.TaggedStruct("Working", {}), Schema.TaggedStruct("Done", { data }), Schema.TaggedStruct("Failed", { problem: Problem })]);
export const DefineResult = writeResult(Defined);
export const SubscribeResult = writeResult(Subscribed);

export const Model = Schema.Struct({
  feed: FeedState,
  // After a write, read back with its marker (`?consistentWith=<marker>`): the server answers the read only once the seat map (the view the
  // lookup and the list read) has that write. Off: the read-back asks not to wait (`?consistency=eventual`), and may be stale.
  readWithMarker: Schema.Boolean,
  // How many reads the page has asked for: the next one's `read`.
  reads: Schema.Int,
  // The course list: what the user typed into the filter, and what is read (the filter in effect, and how).
  courses: Schema.Struct({ filter: Schema.String, args: ListArgs }),
  // Whether the list on screen had another page when it was read: while it is read again, "More" stays as it was.
  hasMore: Schema.Boolean,
  // "More" was clicked while the list was being read again: its next page is asked for once that has an answer.
  moreOwed: Schema.Boolean,
  // The course looked up: what the user typed, and what is read (null until something is looked up).
  lookupInput: Schema.String,
  lookup: Schema.NullOr(LookupArgs),
  // The read going on (or the last one) is one a ping asked for: what was on screen stays there until the answer arrives.
  refreshing: Schema.Boolean,
  // A ping arrived while something was being read: read again once that has an answer.
  owed: Schema.Boolean,
  // The course the last write was about, until the user looks something up themselves: a "no such course" for it means
  // "not in the seat map yet", not "does not exist".
  justWrote: Schema.NullOr(Schema.String),
  define: Schema.Struct({ form: DefineForm.State, result: DefineResult }),
  subscribe: Schema.Struct({ form: SubscribeForm.State, result: SubscribeResult })
});
export type Model = typeof Model.Type;

// MESSAGE

export const Message = UiSchema.TaggedEnum({
  // From the live-update feed (see `subscriptions`): the seat map moved (also the first thing every connection says), or the connection dropped.
  ReceivedSeatMapPing: {},
  LostSeatMapFeed: {},
  // A read has an answer.
  SettledRead: {},

  ToggledReadWithMarker: {},

  ChangedCourseFilter: { value: Schema.String },
  SubmittedCourseFilter: {},
  ClickedMoreCourses: {},
  ClickedCourse: { courseId: Schema.String },

  ChangedLookupCourseId: { value: Schema.String },
  SubmittedLookup: {},

  ChangedDefineCourseId: { value: Schema.String },
  ChangedDefineCapacity: { value: Schema.String },
  SubmittedDefineCourse: {},
  SucceededDefineCourse: { courseId: Schema.String, capacity: Schema.Int, outcome: CommandOutcome },
  FailedDefineCourse: { problem: Problem },

  ChangedSubscribeStudentId: { value: Schema.String },
  ChangedSubscribeCourseId: { value: Schema.String },
  SubmittedSubscribe: {},
  SucceededSubscribe: { studentId: Schema.String, courseId: Schema.String, outcome: CommandOutcome },
  FailedSubscribe: { problem: Problem }
});
export type Message = typeof Message.Type;

// READS: queries. Each captures the HTTP client when its Layer is built; a refusal is a `Problem` in the query's error, not an exception.

const consistencyOf = ({ consistentWith, eventual }: Consistency) => ({ consistentWith, ...(eventual ? { eventual } : {}) });

// The course list, page by page: "More" reads on from the last page's cursor and appends.
export class ListCourses extends Query.InfiniteService<ListCourses>()("courses/ListCourses", {
  args: ListArgs.fields,
  page: CoursePage,
  items: (page) => page.items,
  key: (course) => course.courseId,
  error: Problem,
  cursor: Schema.String,
  next: (last) => Option.fromNullishOr(last.next),
  staleTime: "0 seconds",
  // Each read is an entry of its own (its number): the ones before it are not kept.
  idleTimeToLive: "0 seconds"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return (args, cursor) =>
        listCourses({ q: args.q, after: Option.getOrNull(cursor), ...consistencyOf(args) }).pipe(Effect.mapError(problemFromError), Effect.provideService(HttpClient.HttpClient, http));
    })
  );
}

export class GetCourse extends Query.Service<GetCourse>()("courses/GetCourse", {
  args: LookupArgs.fields,
  success: CourseResponse,
  error: Problem,
  staleTime: "0 seconds",
  idleTimeToLive: "0 seconds"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return (args) => getCourse(args.courseId, consistencyOf(args)).pipe(Effect.mapError(problemFromError), Effect.provideService(HttpClient.HttpClient, http));
    })
  );
}

// WRITES: Commands. Each runs one call and ends in a Succeeded or a Failed Message: a refusal is a `Problem` the update matches on, not an exception.
// The writes invalidate nothing: what a write is read back with (its marker) is only known from its answer, so `update` asks for that read.

export class DefineCourse extends Command.Service<DefineCourse>()("courses/DefineCourse", {
  args: { courseId: Schema.String, capacity: Schema.Int },
  success: Message
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return ({ courseId, capacity }) =>
        defineCourseCall(courseId, capacity).pipe(
          Effect.match({
            onSuccess: (outcome) => Message.SucceededDefineCourse({ courseId, capacity, outcome }),
            onFailure: (error) => Message.FailedDefineCourse({ problem: problemFromError(error) })
          }),
          Effect.provideService(HttpClient.HttpClient, http)
        );
    })
  );
}

// #region command
export class SubscribeStudent extends Command.Service<SubscribeStudent>()("courses/SubscribeStudent", {
  args: { studentId: Schema.String, courseId: Schema.String },
  success: Message
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return ({ studentId, courseId }) =>
        subscribeCall(studentId, courseId).pipe(
          Effect.match({
            onSuccess: (outcome) => Message.SucceededSubscribe({ studentId, courseId, outcome }),
            onFailure: (error) => Message.FailedSubscribe({ problem: problemFromError(error) })
          }),
          Effect.provideService(HttpClient.HttpClient, http)
        );
    })
  );
}
// #endregion command

// A ping calls nothing itself: it asks for the list to be read again, as many pages of it as are on screen.
export class RereadCourses extends Command.Service<RereadCourses>()("courses/RereadCourses", { invalidates: () => [ListCourses] }) {
  static readonly layer = this.toLayer(() => Effect.succeed(Component.noop));
}

// THE LIVE FEED: a service, so a test can give the page its own.

// #region subscription
// One connection for the page's life, kept open by `reconnecting` (backoff after a drop). Pings arriving close together (a burst of writes) are
// merged into one.
export class SeatMapFeed extends Context.Service<SeatMapFeed, { readonly changes: Stream.Stream<"moved" | "lost"> }>()("courses/SeatMapFeed") {
  static readonly layer = Layer.effect(
    SeatMapFeed,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return {
        changes: reconnecting(seatMapChanges().pipe(Stream.debounce("150 millis")), () => "moved" as const, () => "lost" as const).pipe(
          Stream.provideService(HttpClient.HttpClient, http)
        )
      };
    })
  );
}

const seatMapFeed = Subscription.make(
  "seatMapFeed",
  Stream.unwrap(
    Effect.gen(function* () {
      const feed = yield* SeatMapFeed;
      return feed.changes.pipe(Stream.map((change) => (change === "moved" ? Message.ReceivedSeatMapPing() : Message.LostSeatMapFeed())));
    })
  )
);
// #endregion subscription

// VIEW helpers

// What a refusal says, in the page's words. Each case is a different error the server declared (or the framework raised).
export const describeProblem = (problem: Problem): string => {
  switch (problem._tag) {
    case "CourseNotFound":
      return `There is no course called "${problem.courseId}".`;
    case "CourseFull":
      return `Course "${problem.courseId}" is full (${problem.capacity} seats, all taken).`;
    case "StudentAtLimit":
      return `${problem.studentId} is already in ${problem.limit} courses, the most one student can take.`;
    case "CourseAlreadyDefined":
      return `There is already a course called "${problem.courseId}", with ${problem.capacity} seats.`;
    case "CourseWasCancelled":
      return `Course "${problem.courseId}" was cancelled: it did not have a teacher, a room and enough students in time.`;
    case "Rejected":
      return `${problem.title}: ${problem.detail}`;
    case "NotInSeatMapYet":
      return `Course "${problem.courseId}" was just written, but the seat map has not caught up with it yet. Look it up again in a moment, or turn on reading back with the write's marker.`;
    case "SeatMapBehind":
      return problem.failed
        ? "The seat map is not updating, so a read that includes your write is not possible right now."
        : "The seat map has not caught up with your write yet. Try again in a moment.";
    case "Mismatch":
      return `That does not match the API definition: ${problem.detail.replaceAll("\n", " ")}`;
    case "Unreachable":
      return "The server could not be reached.";
  }
};

// A "no such course" for the course the page just wrote is about the seat map (it lags behind writes), not about the course.
export const lookupProblem = (problem: Problem, justWrote: string | null): Problem =>
  problem._tag === "CourseNotFound" && problem.courseId === justWrote ? { _tag: "NotInSeatMapYet", courseId: problem.courseId } : problem;

// #region read-back-note
// What the page says about the read it made after a write. With the write's marker the server answered only once the seat map had the write
// (or refused: see `SeatMapBehind`), so the numbers include it; a repeat ("already subscribed") carries the earlier write's marker, so the same
// holds; an answer with no marker made the read ask for `latest`; with the checkbox off the read asked not to wait and may be stale.
export const readBackNote = (readBack: ReadBack): string => {
  switch (readBack) {
    case "with_marker":
      return "Read back with this write's marker, so the numbers below include it.";
    case "latest":
      return "Nothing was written, so there is no marker; the read waited for everything committed so far, so the numbers below include any earlier write.";
    case "eventual":
      return "Read back without waiting for the seat map, so the numbers below may be stale.";
  }
};
// #endregion read-back-note

export const feedNote = (feed: Model["feed"]): string => {
  switch (feed) {
    case "live":
      return "Live: the list updates when anyone's write reaches the seat map.";
    case "reconnecting":
      return "Live updates lost; reconnecting...";
    case "connecting":
      return "Connecting for live updates...";
  }
};

export const describeDefined = (c: typeof Defined.Type): string => `Defined course ${c.courseId} with ${c.capacity} seats. ${readBackNote(c.readBack)}`;
export const describeSubscribed = (s: typeof Subscribed.Type): string =>
  `${
    s.outcome.status === "CREATED" ? `${s.studentId} is now subscribed to ${s.courseId}.` : `${s.studentId} was already subscribed to ${s.courseId} (${s.outcome.reason ?? "nothing to do"}).`
  } ${readBackNote(s.readBack)}`;

export const describeCourse = (course: CourseResponse): string => `${course.courseId}: ${course.seatsLeft} of ${course.capacity} seats left (${course.subscribers} subscribed)`;

// VIEW

type H = Html.H<Message>;
type Child = View.Content<Message> | string | null;
type Courses = AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<CourseResponse>; readonly more: Query.More<Problem> }, Problem>;
type Course = AsyncResult.AsyncResult<CourseResponse, Problem>;

const alert = (h: H, text: string) => h.p.class("result error").attr("role", "alert").children(text);

const writeView = <A>(h: H, result: { readonly _tag: "Idle" } | { readonly _tag: "Working" } | { readonly _tag: "Done"; readonly data: A } | { readonly _tag: "Failed"; readonly problem: Problem }, done: (data: A) => string): Child => {
  switch (result._tag) {
    case "Idle":
      return h.p.class("muted").children("");
    case "Working":
      return h.p.class("muted").children("Working...");
    case "Done":
      return h.p.class("result").children(done(result.data));
    case "Failed":
      return alert(h, describeProblem(result.problem));
  }
};

const textField = (h: H, label: string, field: Validation.Field<string>, onInput: (value: string) => Message) =>
  h.label.children(
    label,
    h.input.attrs({ "aria-label": label, placeholder: label }).value(field.value).on("input", ({ value }) => onInput(value)),
    field._tag === "Invalid" ? h.span.class("field-error").attr("role", "alert").children(field.errors.join(" ")) : null
  );

// The course list: a button per course (it opens the course in the lookup below), and "More" while there is another page. A read again keeps the
// list on screen until the new one arrives.
const courseItems = (h: H, items: ReadonlyArray<CourseResponse>, more: "Loading" | "More" | null, problem: Problem | null) =>
  items.length === 0
    ? h.p.class("muted").children("No courses.")
    : h.div.children(
        h.ul.class("courses").children(
          items.map((course) =>
            h.li.key(course.courseId).children(
              h.button.class("link").on("click", Message.ClickedCourse({ courseId: course.courseId })).children(`${course.courseId}: ${course.seatsLeft} of ${course.capacity} seats left`)
            )
          )
        ),
        more === null ? null : h.button.disabled(more === "Loading").on("click", Message.ClickedMoreCourses()).children(more === "Loading" ? "Loading..." : "More"),
        problem === null ? null : alert(h, describeProblem(problem))
      );

// A list kept on screen while it is read again says its next page is loading, whether or not it has one: what it had before is shown instead.
const moreShown = (waiting: boolean, more: Query.More<Problem>, model: Model): "Loading" | "More" | null =>
  waiting ? (model.moreOwed ? "Loading" : model.hasMore ? "More" : null) : more._tag === "End" ? null : more._tag === "Loading" ? "Loading" : "More";

const coursesView = (h: H, courses: Courses, model: Model) =>
  AsyncResult.matchWithError(courses, {
    onInitial: () => h.p.class("muted").children("Loading courses..."),
    onError: (problem) => alert(h, describeProblem(problem)),
    onDefect: (defect) => alert(h, `The page failed: ${String(defect)}`),
    onSuccess: ({ value, waiting }) => courseItems(h, value.items, moreShown(waiting, value.more, model), !waiting && value.more._tag === "Failed" ? value.more.error : null)
  });

const lookupView = (h: H, model: Model, course: Course) =>
  model.lookup === null
    ? h.p.class("muted").children("")
    : AsyncResult.matchWithError(course, {
        onInitial: () => h.p.class("muted").children("Working..."),
        onError: (problem) => alert(h, describeProblem(lookupProblem(problem, model.justWrote))),
        onDefect: (defect) => alert(h, `The page failed: ${String(defect)}`),
        // While a lookup, or a write's read-back, has no answer, the course shown before it is not its answer.
        onSuccess: ({ value, waiting }) => (waiting && !model.refreshing ? h.p.class("muted").children("Working...") : h.p.class("result").children(describeCourse(value)))
      });

const page = (h: H, model: Model, courses: Courses, course: Course) => {
  const define = DefineForm.validate(model.define.form).fields;
  const subscribe = SubscribeForm.validate(model.subscribe.form).fields;
  return h.main.children(
    h.h1.children("Course enrolment"),
    h.p.class("muted").attr("aria-label", "Live updates").children(feedNote(model.feed)),

    h.label.class("wait-toggle").children(
      h.input.attrs({ type: "checkbox", "aria-label": "Read back with the write's marker" }).checked(model.readWithMarker).on("change", Message.ToggledReadWithMarker()),
      "Read back with my write's marker (?consistentWith=<marker>); unticked: do not wait (?consistency=eventual)"
    ),

    h.section.attr("aria-label", "Courses").children(
      h.h2.children("Courses"),
      h.form.attr("aria-label", "Course filter form").on("submit", Message.SubmittedCourseFilter()).children(
        h.input.attrs({ "aria-label": "Filter courses", placeholder: "Id starts with..." }).value(model.courses.filter).on("input", ({ value }) => Message.ChangedCourseFilter({ value })),
        h.button.attr("type", "submit").children("Filter")
      ),
      coursesView(h, courses, model)
    ),

    h.section.attr("aria-label", "Define a course").children(
      h.h2.children("Define a course"),
      h.form.attr("aria-label", "Define a course form").on("submit", Message.SubmittedDefineCourse()).children(
        textField(h, "Course id", define.courseId, (value) => Message.ChangedDefineCourseId({ value })),
        textField(h, "Capacity", define.capacity, (value) => Message.ChangedDefineCapacity({ value })),
        h.button.attr("type", "submit").children("Define")
      ),
      writeView(h, model.define.result, describeDefined)
    ),

    h.section.attr("aria-label", "Subscribe a student").children(
      h.h2.children("Subscribe a student"),
      h.form.attr("aria-label", "Subscribe form").on("submit", Message.SubmittedSubscribe()).children(
        textField(h, "Student id", subscribe.studentId, (value) => Message.ChangedSubscribeStudentId({ value })),
        textField(h, "Course", subscribe.courseId, (value) => Message.ChangedSubscribeCourseId({ value })),
        h.button.attr("type", "submit").children("Subscribe")
      ),
      writeView(h, model.subscribe.result, describeSubscribed)
    ),

    h.section.attr("aria-label", "Look a course up").children(
      h.h2.children("Look a course up"),
      h.form.attr("aria-label", "Lookup form").on("submit", Message.SubmittedLookup()).children(
        h.input.attrs({ "aria-label": "Lookup course id", placeholder: "Course id" }).value(model.lookupInput).on("input", ({ value }) => Message.ChangedLookupCourseId({ value })),
        h.button.attr("type", "submit").children("Look up")
      ),
      lookupView(h, model, course)
    )
  );
};

// UPDATE helpers

// Whether a read has no answer yet. Changing a query's args abandons what it was reading, so a ping waits for it: otherwise reads slower than the pings
// would never finish, and a write's read-back would be replaced by one without its marker.
const busy = (courses: Courses, course: Course): boolean => courses.waiting || course.waiting || (AsyncResult.isSuccess(courses) && courses.value.more._tag === "Loading");

// Whether the list is read without asking anything of the seat map, which is how a ping reads it.
const listIsPlain = ({ courses: { args } }: Model): boolean => args.consistentWith === null && !args.eventual;

// What a ping asks for: the list and the course, read again without a marker (it is not a write of this page's). A list already read that way keeps its
// args, and so its pages: the caller runs `RereadCourses`. One that was a write's read-back (from its first page) gets plain args.
const refresh = (model: Model): Model => {
  const again = readAgain(model, plain);
  return { ...again, courses: listIsPlain(model) ? model.courses : again.courses, refreshing: true, owed: false };
};

// A new read of the list (under the filter in effect, from its first page) and, if one is on show, of the course: the seat map moved.
const readAgain = (model: Model, consistency: Consistency): Model => {
  const read = model.reads + 1;
  return {
    ...model,
    reads: read,
    courses: { ...model.courses, args: { q: model.courses.args.q, ...consistency, read } },
    lookup: model.lookup === null ? null : { ...model.lookup, ...consistency, read }
  };
};

// Look `courseId` up, as a new read.
const lookUp = (model: Model, courseId: string, consistency: Consistency): Model => ({
  ...model,
  reads: model.reads + 1,
  lookupInput: courseId,
  justWrote: null,
  refreshing: false,
  lookup: { courseId, ...consistency, read: model.reads + 1 }
});

// After a write, read the course the write was about, and the list: this is "read your own writes". With the checkbox on, the reads carry the
// write's marker (a repeat carries the earlier write's; `latest` when the answer had none) and the server waits for the seat map; off, they ask
// not to wait and may be stale. What it returns: the Model reading back, and which read it made.
const readBack = (model: Model, courseId: string, outcome: CommandOutcome): { readonly model: Model; readonly kind: ReadBack } => {
  const kind: ReadBack = !model.readWithMarker ? "eventual" : outcome.marker === null ? "latest" : "with_marker";
  const consistency: Consistency = kind === "eventual" ? { consistentWith: null, eventual: true } : { consistentWith: kind === "latest" ? "latest" : outcome.marker, eventual: false };
  return { model: { ...readAgain(lookUp(model, courseId, consistency), consistency), justWrote: courseId }, kind };
};

export const initialModel: Model = {
  feed: "connecting",
  readWithMarker: true,
  reads: 0,
  courses: { filter: "", args: { q: "", ...plain, read: 0 } },
  hasMore: false,
  moreOwed: false,
  lookupInput: "",
  lookup: null,
  refreshing: false,
  owed: false,
  justWrote: null,
  define: { form: DefineForm.init({ courseId: "", capacity: "" }), result: { _tag: "Idle" } },
  subscribe: { form: SubscribeForm.init({ studentId: "", courseId: "" }), result: { _tag: "Idle" } }
};

// THE PAGE, with what it needs still open: its two queries, its three Commands and the live feed. `entry.ts` provides them.
export const CourseEnrolment = Html.component({
  name: "CourseEnrolment",
  model: Model,
  message: Message,
  queries: {
    courses: { query: ListCourses, args: ({ model }) => model.courses.args, onChange: (result) => (result.waiting ? undefined : Message.SettledRead()) },
    course: { query: GetCourse, args: ({ model }) => model.lookup ?? undefined, onChange: (result) => (result.waiting ? undefined : Message.SettledRead()) }
  }
}).make({
  init: () => initialModel,
  update: {
    // The seat map moved: read again what the page shows from it. A write made in another tab shows up here without a reload. It is a hint, not
    // data, so the page asks the API, without a marker (it is not a write of this page's).
    ReceivedSeatMapPing: ($) => {
      const model: Model = { ...$.model, feed: "live" };
      if (busy($.queries.courses, $.queries.course)) return { ...model, owed: true };
      return listIsPlain(model) ? $.set(refresh(model)).run(RereadCourses.make()) : refresh(model);
    },
    SettledRead: ($) => {
      const { courses, course } = $.queries;
      const model = AsyncResult.isSuccess(courses) && !courses.waiting ? { ...$.model, hasMore: courses.value.more._tag !== "End" } : $.model;
      // The page asked for comes before a ping's read (which waits for it).
      if (model.moreOwed && !courses.waiting) return $.set({ ...model, moreOwed: false }).loadMore("courses");
      if (!model.owed || busy(courses, course)) return model;
      return listIsPlain(model) ? $.set(refresh(model)).run(RereadCourses.make()) : refresh(model);
    },
    LostSeatMapFeed: ($) => $.evolve({ feed: "reconnecting" }),

    ToggledReadWithMarker: ($) => $.evolve({ readWithMarker: (on) => !on }),

    ChangedCourseFilter: ($, { value }) => $.evolve({ courses: (courses) => ({ ...courses, filter: value }) }),
    // Applying a filter starts again from the first page.
    SubmittedCourseFilter: ($) => {
      const read = $.model.reads + 1;
      return { ...$.model, reads: read, moreOwed: false, courses: { ...$.model.courses, args: { q: $.model.courses.filter.trim(), ...plain, read } } };
    },
    ClickedMoreCourses: ($) => ($.queries.courses.waiting ? $.evolve({ moreOwed: true }) : $.loadMore("courses")),
    ClickedCourse: ($, { courseId }) => lookUp($.model, courseId, plain),

    ChangedLookupCourseId: ($, { value }) => $.evolve({ lookupInput: value }),
    SubmittedLookup: ($) => (isBlank($.model.lookupInput) ? $.model : lookUp($.model, $.model.lookupInput.trim(), plain)),

    ChangedDefineCourseId: ($, { value }) => $.evolve({ define: (d) => ({ ...d, form: DefineForm.change(d.form, "courseId", value) }) }),
    ChangedDefineCapacity: ($, { value }) => $.evolve({ define: (d) => ({ ...d, form: DefineForm.change(d.form, "capacity", value) }) }),
    SubmittedDefineCourse: ($) => {
      const form = DefineForm.submit($.model.define.form);
      return Option.match(DefineForm.validate(form).value, {
        onNone: () => $.evolve({ define: (d) => ({ ...d, form }) }),
        onSome: ({ courseId, capacity }) =>
          $.evolve({ define: { form, result: { _tag: "Working" } } }).run(DefineCourse.make({ courseId: courseId.trim(), capacity: Number(capacity.trim()) }))
      });
    },
    SucceededDefineCourse: ($, { courseId, capacity, outcome }) => {
      const read = readBack($.model, courseId, outcome);
      return { ...read.model, define: { ...read.model.define, result: { _tag: "Done", data: { courseId, capacity, outcome, readBack: read.kind } } } };
    },
    FailedDefineCourse: ($, { problem }) => $.evolve({ define: (d) => ({ ...d, result: { _tag: "Failed", problem } }) }),

    ChangedSubscribeStudentId: ($, { value }) => $.evolve({ subscribe: (s) => ({ ...s, form: SubscribeForm.change(s.form, "studentId", value) }) }),
    ChangedSubscribeCourseId: ($, { value }) => $.evolve({ subscribe: (s) => ({ ...s, form: SubscribeForm.change(s.form, "courseId", value) }) }),
    SubmittedSubscribe: ($) => {
      const form = SubscribeForm.submit($.model.subscribe.form);
      return Option.match(SubscribeForm.validate(form).value, {
        onNone: () => $.evolve({ subscribe: (s) => ({ ...s, form }) }),
        onSome: ({ studentId, courseId }) =>
          $.evolve({ subscribe: { form, result: { _tag: "Working" } } }).run(SubscribeStudent.make({ studentId: studentId.trim(), courseId: courseId.trim() }))
      });
    },
    SucceededSubscribe: ($, { studentId, courseId, outcome }) => {
      const read = readBack($.model, courseId, outcome);
      return { ...read.model, subscribe: { ...read.model.subscribe, result: { _tag: "Done", data: { studentId, courseId, outcome, readBack: read.kind } } } };
    },
    FailedSubscribe: ($, { problem }) => $.evolve({ subscribe: (s) => ({ ...s, result: { _tag: "Failed", problem } }) })
  },
  subscriptions: () => [seatMapFeed],
  head: () => [Head.title("Course enrolment")],
  view: (h, model) => page(h, model, h.queries.courses, h.queries.course)
});
