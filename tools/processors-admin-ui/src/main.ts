// The admin page: list the background processors of a Crablet application and pause, resume or reset one; and browse its event log (ADR-0050).
//
// It is not tied to any application. The wire format (routes, response Schemas, the problems) comes from @crablet/processors-http through ./api.ts, and a processor's `kind`
// and `id` are shown as the application named them. `import type` for types: Node strips types but does not drop imports, and the tests and the end-to-end check
// import this file without a DOM.
import { Duration, Effect, Option, Schema, Stream } from "effect";
import { HttpClient } from "effect/http";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Head, Query, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { EventPage, LoggedEvent, Problem, ProcessorInfo, actCall, eventsCall, listCall, problemFromError } from "./api.ts";

// MODEL: what the page holds of its own. The processors and the event log are not here: they are the `ListProcessors` and `ListEvents` queries'.

const Tab = Schema.Literals(["processors", "events"]);
const Target = Schema.Struct({ kind: Schema.String, id: Schema.String });
const ActionName = Schema.Literals(["pause", "resume", "reset"]);
const Notice = Schema.Struct({ ok: Schema.Boolean, text: Schema.String });
// The event log's filter once searched: types (any of them) and tags `key=value` (all of them).
const EventFilter = Schema.Struct({ types: Schema.Array(Schema.String), tags: Schema.Array(Schema.String) });

export const Model = Schema.Struct({
  // What the person is typing, and the token in use once they connected. The token is kept in memory only.
  tokenInput: Schema.String,
  token: Schema.NullOr(Schema.String),
  // Which connection this is, counted up at each one. Reads are cached per session (a refusal kept
  // from an earlier one would end this one before it asked), and the answer to an action of an earlier one is ignored.
  session: Schema.Int,
  // An action that has been sent and not answered: its buttons wait.
  acting: Schema.NullOr(Schema.Struct({ ...Target.fields, action: ActionName })),
  // A reset that was asked for and is waiting for a yes (it restarts a processor, so it asks).
  confirmingReset: Schema.NullOr(Target),
  // What the last action did, until the next one.
  notice: Schema.NullOr(Notice),
  autoRefresh: Schema.Boolean,
  tab: Tab,
  // The event log's filter as typed: types comma-separated, tags `key=value` comma-separated; and as last searched (null until the tab is first opened).
  typesInput: Schema.String,
  tagsInput: Schema.String,
  eventFilter: Schema.NullOr(EventFilter)
});
export type Model = typeof Model.Type;

// MESSAGE

export const Message = UiSchema.TaggedEnum({
  ChangedToken: { value: Schema.String },
  SubmittedToken: {},
  ClickedRefresh: {},
  ToggledAutoRefresh: {},
  Ticked: {},
  // The application answered 401 to a read: the token is no good.
  RefusedToken: {},

  ClickedPause: { kind: Schema.String, id: Schema.String },
  ClickedResume: { kind: Schema.String, id: Schema.String },
  ClickedReset: { kind: Schema.String, id: Schema.String },
  ConfirmedReset: {},
  CancelledReset: {},
  SucceededAction: { session: Schema.Int, action: ActionName, kind: Schema.String, id: Schema.String, status: Schema.String },
  FailedAction: { session: Schema.Int, action: ActionName, kind: Schema.String, id: Schema.String, problem: Problem },

  ClickedTab: { tab: Tab },
  ChangedTypes: { value: Schema.String },
  ChangedTags: { value: Schema.String },
  SubmittedEventFilter: {},
  ClickedMoreEvents: {}
});
export type Message = typeof Message.Type;

// READS: queries. Each captures the HTTP client when its Layer is built; a refusal is a `Problem` in the query's error, not an exception.

// The list. While connected, on the Processors tab, with auto refresh on, it is read again every few seconds (`ticks`, below).
export class ListProcessors extends Query.Service<ListProcessors>()("admin/ListProcessors", {
  args: { token: Schema.String, session: Schema.Int },
  success: Schema.Array(ProcessorInfo),
  error: Problem,
  staleTime: "0 seconds"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return ({ token }) => listCall(token).pipe(Effect.mapError(problemFromError), Effect.provideService(HttpClient.HttpClient, http));
    })
  );
}

// The event log, page by page: "More" reads on from the last page's cursor and appends. It is read when asked (a search), and never by itself: reading it
// again reads every page it holds.
export class ListEvents extends Query.InfiniteService<ListEvents>()("admin/ListEvents", {
  args: { token: Schema.String, session: Schema.Int, types: Schema.Array(Schema.String), tags: Schema.Array(Schema.String) },
  page: EventPage,
  items: (page) => page.events,
  key: (event) => event.eventId,
  error: Problem,
  cursor: Schema.String,
  next: (last) => (last.more ? Option.some(last.cursor) : Option.none()),
  staleTime: Duration.infinity
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return ({ token, types, tags }, cursor) =>
        eventsCall(token, { types, tags }, Option.getOrNull(cursor)).pipe(Effect.mapError(problemFromError), Effect.provideService(HttpClient.HttpClient, http));
    })
  );
}

// WRITES: Commands. Each ends in a message, and each invalidates the list, so it is read again after it, however it went.

// #region command
export class ActOnProcessor extends Command.Service<ActOnProcessor>()("admin/ActOnProcessor", {
  args: { token: Schema.String, session: Schema.Int, action: ActionName, kind: Schema.String, id: Schema.String },
  success: Message,
  invalidates: () => [ListProcessors]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return ({ token, session, action, kind, id }) =>
        actCall(token, action, kind, id).pipe(
          Effect.match({
            onSuccess: (result) => Message.SucceededAction({ session, action, kind, id, status: result.status }),
            onFailure: (error) => Message.FailedAction({ session, action, kind, id, problem: problemFromError(error) })
          }),
          Effect.provideService(HttpClient.HttpClient, http)
        );
    })
  );
}
// #endregion command

// The Refresh button: no call of its own, only the list read again.
export class RereadProcessors extends Command.Service<RereadProcessors>()("admin/RereadProcessors", { invalidates: () => [ListProcessors] }) {
  static readonly layer = this.toLayer(() => Effect.succeed(Component.noop));
}

export const refreshEvery = "5 seconds";
const ticks = Subscription.make("ticks", Stream.tick(refreshEvery).pipe(Stream.map(() => Message.Ticked())));

// HELPERS: pure, tested on their own

// "A, B" -> ["A", "B"]; blanks dropped.
export const splitList = (input: string): ReadonlyArray<string> => input.split(",").map((x) => x.trim()).filter((x) => x.length > 0);


// What an action did, in the page's words.
export const describeAction = (action: "pause" | "resume" | "reset", id: string, status: string): string => {
  switch (action) {
    case "pause":
      return `Paused ${id}: it handles nothing until it is resumed.`;
    case "resume":
      return `Resumed ${id}: it carries on from its cursor.`;
    case "reset":
      return `Reset ${id}: its error count is cleared and it is ${status}. Its cursor did not move.`;
  }
};


export const describeProblem = (problem: Problem): string => {
  switch (problem._tag) {
    case "Unauthorized":
      return "The application refused this token.";
    case "NotFound":
    case "BadRequest":
      return problem.detail;
    case "Mismatch":
      return `That does not match the API definition: ${problem.detail.replaceAll("\n", " ")}`;
    case "Unreachable":
      return "The application could not be reached.";
  }
};

// "12 s", "3 min", "2 h": how long the first waiting event has waited.
export const formatAge = (seconds: number): string => {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
};

// What waits for a processor: nothing, or how many events (a count that stopped at its cap says "at least") and how long the first has waited.
export const formatWaiting = (p: Pick<ProcessorInfo, "pendingEvents" | "pendingCapped" | "oldestPendingSeconds">): string => {
  if (p.pendingEvents === null) return "unknown";
  if (p.pendingEvents === 0) return "nothing";
  const count = `${p.pendingCapped ? "at least " : ""}${p.pendingEvents.toLocaleString("en")}`;
  return p.oldestPendingSeconds === null ? count : `${count}, oldest ${formatAge(p.oldestPendingSeconds)}`;
};

// Which buttons a processor gets: a running one can be paused, a paused one resumed, and one that failed (or has errors) reset.
export const actionsFor = (p: Pick<ProcessorInfo, "status" | "errorCount">): ReadonlyArray<"pause" | "resume" | "reset"> => [
  ...(p.status === "ACTIVE" ? (["pause"] as const) : []),
  ...(p.status === "PAUSED" ? (["resume"] as const) : []),
  ...(p.status === "FAILED" || (p.errorCount ?? 0) > 0 ? (["reset"] as const) : [])
];


// "k=v, k2=v2" as the tags of an event are shown.
export const formatTags = (tags: ReadonlyArray<{ readonly key: string; readonly value: string }>): string => tags.map((t) => `${t.key}=${t.value}`).join(", ");


// VIEW

type H = Html.H<Message>;
type Processors = AsyncResult.AsyncResult<ReadonlyArray<ProcessorInfo>, Problem>;
type Events = AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<LoggedEvent>; readonly more: Query.More<Problem> }, Problem>;

const row = (p: ProcessorInfo, model: Model, h: H) => {
  const busy = model.acting !== null;
  const button = (action: "pause" | "resume" | "reset") => {
    const label = action === "pause" ? "Pause" : action === "resume" ? "Resume" : "Reset";
    const message =
      action === "pause" ? Message.ClickedPause({ kind: p.kind, id: p.id }) : action === "resume" ? Message.ClickedResume({ kind: p.kind, id: p.id }) : Message.ClickedReset({ kind: p.kind, id: p.id });
    return h.button.key(action).class(action).attr("aria-label", `${label} ${p.id}`).disabled(busy).on("click", message).children(label);
  };
  return h.tr.key(`${p.kind}/${p.id}`).class(p.status === "FAILED" ? "failed" : p.status === "PAUSED" && "paused").children(
    h.td.children(h.div.class("kind").children(p.kind), h.div.class("id").children(p.id), p.description === null ? null : h.div.class("desc").children(p.description)),
    h.td.children(h.span.class(`badge ${p.status}`).children(p.status), p.backedOff ? h.div.class("muted").children("backed off") : null),
    h.td.children(
      h.div.children(p.errorCount === null ? "no progress row yet" : p.errorCount === 0 ? "none" : `${p.errorCount} in a row`),
      // Reset clears the count, not the text: an error with a zero count is history, and is shown as such.
      p.lastError === null ? null : h.div.class((p.errorCount ?? 0) > 0 ? "last-error" : "last-error old").children(p.lastError),
      p.lastError !== null && (p.errorCount ?? 0) === 0 ? h.div.class("muted").children("the last error, from before it was reset or recovered") : null
    ),
    h.td.children(formatWaiting(p)),
    h.td.class("num").children(p.cursorPosition ?? ""),
    h.td.class("actions").children(actionsFor(p).map(button))
  );
};

const table = (processors: ReadonlyArray<ProcessorInfo>, model: Model, h: H) =>
  processors.length === 0
    ? h.p.class("muted").children("The application reports no processors.")
    : h.div.children(
        // how many are in each state, at a glance
        h.div.class("summary").attr("aria-label", "Processors by status").children(
          (["ACTIVE", "PAUSED", "FAILED"] as const)
            .map((status) => ({ status, count: processors.filter((p) => p.status === status).length }))
            .filter(({ status, count }) => count > 0 || status === "ACTIVE")
            .map(({ status, count }) => h.span.key(status).class(`chip ${status}`).children(h.span.class("dot"), h.strong.children(String(count)), ` ${status.toLowerCase()}`))
        ),
        h.div.class("card").children(
          h.table.class("processors").attr("aria-label", "Processors").children(
            h.thead.children(h.tr.children(["Processor", "Status", "Failures", "Waiting", "Cursor", ""].map((title) => h.th.attr("scope", "col").children(title)))),
            h.tbody.children(processors.map((p) => row(p, model, h)))
          )
        )
      );

// A refresh keeps the list on screen until the new one arrives (the query keeps its last Success while it reads again).
const listView = (processors: Processors, model: Model, h: H) =>
  AsyncResult.matchWithError(processors, {
    onInitial: () => h.p.class("muted").children("Loading processors..."),
    onError: (problem) => h.p.class("result error").attr("role", "alert").children(describeProblem(problem)),
    onDefect: (defect) => h.p.class("result error").attr("role", "alert").children(`The page failed: ${String(defect)}`),
    onSuccess: ({ value }) => table(value, model, h)
  });

// THE EVENT LOG

const eventRow = (e: LoggedEvent, h: H) =>
  h.tr.key(e.eventId).children(
    h.td.class("num").children(e.position),
    h.td.children(h.div.class("kind").children(e.type), h.div.class("muted").children(e.occurredAt)),
    h.td.children(formatTags(e.tags)),
    h.td.children(
      e.dataShown
        ? h.details.children(h.summary.children("payload"), h.pre.children(h.code.children(JSON.stringify(e.data, null, 2))))
        : h.span.class("muted").children("withheld: no definition of this type was given to the API"),
      e.metadata !== null
        ? h.details.children(h.summary.children("metadata"), h.pre.children(h.code.children(JSON.stringify(e.metadata, null, 2))))
        : e.metadataShown
          ? null
          : h.div.class("muted").children("metadata withheld: the application shows none")
    )
  );

const eventsTable = (events: ReadonlyArray<LoggedEvent>, more: Query.More<Problem>, h: H) =>
  events.length === 0
    ? h.p.class("muted").children("No events match.")
    : h.div.children(
        h.div.class("card").children(
          h.table.class("events").attr("aria-label", "Events").children(
            h.thead.children(h.tr.children(["Position", "Event", "Tags", "Payload"].map((title) => h.th.attr("scope", "col").children(title)))),
            h.tbody.children(events.map((e) => eventRow(e, h)))
          )
        ),
        more._tag === "End"
          ? h.p.class("muted").children(`${events.length} events: no more finished events now.`)
          : h.button.disabled(more._tag === "Loading").on("click", Message.ClickedMoreEvents()).children(more._tag === "Loading" ? "Loading..." : "More"),
        more._tag === "Failed" ? h.p.class("result error").attr("role", "alert").children(describeProblem(more.error)) : null
      );

const eventsView = (events: Events, model: Model, h: H) =>
  h.div.children(
    h.form.attr("aria-label", "Event filter").on("submit", Message.SubmittedEventFilter()).children(
      h.input.attrs({ "aria-label": "Event types", placeholder: "Types, comma-separated (any of them)" }).value(model.typesInput).on("input", ({ value }) => Message.ChangedTypes({ value })),
      h.input.attrs({ "aria-label": "Tags", placeholder: "Tags key=value, comma-separated (all of them)" }).value(model.tagsInput).on("input", ({ value }) => Message.ChangedTags({ value })),
      h.button.attr("type", "submit").class("primary").children("Search")
    ),
    AsyncResult.matchWithError(events, {
      onInitial: () => h.p.class("muted").children(model.eventFilter === null ? "" : "Loading events..."),
      onError: (problem) => h.p.class("result error").attr("role", "alert").children(describeProblem(problem)),
      onDefect: (defect) => h.p.class("result error").attr("role", "alert").children(`The page failed: ${String(defect)}`),
      onSuccess: ({ value }) => eventsTable(value.items, value.more, h)
    }),
    h.p.class("field-note").children(
      "The log in order, page by page: only events whose transaction has finished. Fields marked personal are redacted, and keys the application's definition does not know are left out."
    )
  );

const tabs = (model: Model, h: H) =>
  h.nav.class("tabs").attr("aria-label", "Sections").children(
    (["processors", "events"] as const).map((tab) =>
      h.button.key(tab).class(model.tab === tab ? "tab current" : "tab").attr("aria-pressed", model.tab === tab ? "true" : "false").on("click", Message.ClickedTab({ tab })).children(tab === "processors" ? "Processors" : "Events")
    )
  );

const processorsView = (processors: Processors, model: Model, h: H) => [
  h.div.class("toolbar").children(
    h.button.on("click", Message.ClickedRefresh()).children("Refresh"),
    h.label.children(h.input.attrs({ type: "checkbox", "aria-label": "Refresh every few seconds" }).checked(model.autoRefresh).on("change", Message.ToggledAutoRefresh()), `Refresh every ${refreshEvery}`)
  ),
  model.notice === null ? null : h.p.class(model.notice.ok ? "result" : "result error").attr("role", "status").children(model.notice.text),
  model.confirmingReset === null
    ? null
    : h.div.class("confirm").attrs({ role: "alertdialog", "aria-label": "Confirm reset" }).children(
        h.p.children(`Reset ${model.confirmingReset.id}? This clears its error count and restarts it. It does not move its cursor, so it carries on from where it stopped.`),
        h.button.disabled(model.acting !== null).on("click", Message.ConfirmedReset()).children("Reset"),
        h.button.on("click", Message.CancelledReset()).children("Cancel")
      ),
  listView(processors, model, h),
  h.p.class("field-note").children(
    "Waiting counts the events a processor selects that come after its cursor (up to 100 000), and how long the first has waited. A paused or failed processor does not move its cursor."
  )
];

const page = (h: H, model: Model, processors: Processors, events: Events) =>
  h.main.children(
    h.h1.children(model.tab === "events" ? "Events" : "Processors"),
    h.p.class("muted").children(
      "The background processors of a Crablet application: what each is doing, and pause, resume or reset one; and its event log. The token is kept in this page's memory only."
    ),
    model.token === null
      ? h.form.attr("aria-label", "Connect form").on("submit", Message.SubmittedToken()).children(
          h.input.attrs({ type: "password", "aria-label": "Admin token", placeholder: "Admin bearer token" }).value(model.tokenInput).on("input", ({ value }) => Message.ChangedToken({ value })),
          h.button.attr("type", "submit").class("primary").children("Connect")
        )
      : [tabs(model, h), ...(model.tab === "events" ? [eventsView(events, model, h)] : processorsView(processors, model, h))]
  );

// UPDATE helpers

const isBlank = (value: string): boolean => value.trim() === "";

// One action at a time: while one is in flight, another is not sent. The Model the action waits in, and the Command, or null for nothing to do.
const startAction = (model: Model, action: "pause" | "resume" | "reset", kind: string, id: string) =>
  model.token === null || model.acting !== null
    ? null
    : { model: { ...model, acting: { kind, id, action }, notice: null }, command: ActOnProcessor.make({ token: model.token, session: model.session, action, kind, id }) };

// What the page is left with when the application refuses the token: it asks for another instead of retrying with one the application said no to.
const disconnected = (model: Model): Model => ({ ...model, token: null, acting: null, confirmingReset: null, notice: null, tab: "processors", eventFilter: null });

const filterOf = (model: Model) => ({ types: [...splitList(model.typesInput)], tags: [...splitList(model.tagsInput)] });

// A 401 on a read, as the query's `onChange` sees it: on the list itself, or on the event log's first pages or its next one.
const refused = <A>(result: AsyncResult.AsyncResult<A, Problem>) => Option.exists(AsyncResult.error(result), (problem) => problem._tag === "Unauthorized");

export const initialModel: Model = {
  tokenInput: "",
  token: null,
  session: 0,
  acting: null,
  confirmingReset: null,
  notice: null,
  autoRefresh: true,
  tab: "processors",
  typesInput: "",
  tagsInput: "",
  eventFilter: null
};

// THE PAGE, with what it needs still open: its two queries and two Commands. `entry.ts` provides them.
export const ProcessorsAdmin = Html.component({
  name: "ProcessorsAdmin",
  model: Model,
  message: Message,
  queries: {
    processors: {
      query: ListProcessors,
      args: ({ model }) => (model.token === null ? undefined : { token: model.token, session: model.session }),
      // An earlier session's list is not this one's.
      dropPrevious: true,
      onChange: (result) => (refused(result) ? Message.RefusedToken() : undefined)
    },
    events: {
      query: ListEvents,
      args: ({ model }) => (model.token === null || model.tab !== "events" || model.eventFilter === null ? undefined : { token: model.token, session: model.session, ...model.eventFilter }),
      // Another filter's events are not the answer to this one.
      dropPrevious: true,
      onChange: (result) => (refused(result) || (AsyncResult.isSuccess(result) && result.value.more._tag === "Failed" && result.value.more.error._tag === "Unauthorized") ? Message.RefusedToken() : undefined)
    }
  }
}).make({
  init: () => initialModel,
  update: {
    ChangedToken: ($, { value }) => $.evolve({ tokenInput: value }),
    SubmittedToken: ($) => (isBlank($.model.tokenInput) ? $.model : $.set({ ...disconnected($.model), token: $.model.tokenInput.trim(), session: $.model.session + 1, tokenInput: "" })),
    ClickedRefresh: ($) => ($.model.token === null ? $.model : $.run(RereadProcessors.make())),
    // Reading again would restart a read in flight, so a read slower than the tick would never finish.
    Ticked: ($) => ($.queries.processors.waiting ? $.model : $.run(RereadProcessors.make())),
    ToggledAutoRefresh: ($) => $.evolve({ autoRefresh: (on) => !on }),
    RefusedToken: ($) => disconnected($.model),

    ClickedPause: ($, { kind, id }) => {
      const started = startAction($.model, "pause", kind, id);
      return started === null ? $.model : $.set(started.model).run(started.command);
    },
    ClickedResume: ($, { kind, id }) => {
      const started = startAction($.model, "resume", kind, id);
      return started === null ? $.model : $.set(started.model).run(started.command);
    },
    ClickedReset: ($, { kind, id }) => $.evolve({ confirmingReset: { kind, id } }),
    ConfirmedReset: ($) => {
      const target = $.model.confirmingReset;
      const started = target === null ? null : startAction({ ...$.model, confirmingReset: null }, "reset", target.kind, target.id);
      // Not while another action is in flight: the question stays, with its Reset button disabled.
      return started === null ? $.model : $.set(started.model).run(started.command);
    },
    CancelledReset: ($) => $.evolve({ confirmingReset: null }),
    SucceededAction: ($, { session, action, id, status }) => session !== $.model.session ? $.model : $.evolve({ acting: null, notice: { ok: true, text: describeAction(action, id, status) } }),
    FailedAction: ($, { session, action, id, problem }) =>
      session !== $.model.session ? $.model : problem._tag === "Unauthorized" ? disconnected($.model) : $.evolve({ acting: null, notice: { ok: false, text: `Could not ${action} ${id}: ${describeProblem(problem)}` } }),

    // The event log is read when its tab is first opened, and for each search, from its first page. Coming back to the tab shows what was read.
    ClickedTab: ($, { tab }) => $.evolve({ tab, eventFilter: (filter) => (tab === "events" && filter === null ? filterOf($.model) : filter) }),
    ChangedTypes: ($, { value }) => $.evolve({ typesInput: value }),
    ChangedTags: ($, { value }) => $.evolve({ tagsInput: value }),
    SubmittedEventFilter: ($) => $.evolve({ eventFilter: () => filterOf($.model) }).reset("events"),
    ClickedMoreEvents: ($) => $.loadMore("events")
  },
  subscriptions: ({ model }) => (model.token !== null && model.autoRefresh && model.tab === "processors" ? [ticks] : []),
  head: ({ model }) => [Head.title(model.tab === "events" ? "Events" : "Processors")],
  view: (h, model) => page(h, model, h.queries.processors, h.queries.events)
});

