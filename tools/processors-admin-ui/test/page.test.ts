// Story tests drive `update` (Messages and query results in; Model and Commands out); scene tests drive the real view like a person would. Both run under bun:test;
// no browser, no server: a query's result is given with `loaded`, a Command's with `resolve`.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { Scope } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Component } from "effect/ui";
import { Locator, Story } from "effect/ui/testing";
import { ActOnProcessor, ListEvents, ListProcessors, Message, ProcessorsAdmin, RereadProcessors, actionsFor, describeAction, describeProblem, formatAge, formatTags, formatWaiting, initialModel, splitList } from "../src/main.ts";
import type { EventPage, ProcessorInfo } from "../src/api.ts";

// A story or a scene is an Effect in a Scope; it fails (and so does the test) when a step does, or when work is left unresolved at the end.
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

const info = (over: Partial<ProcessorInfo> = {}): ProcessorInfo => ({
  kind: "views", id: "wallet-balance-view", description: "The balance of each wallet", status: "ACTIVE", errorCount: 0, lastError: null,
  cursorPosition: "120", cursor: "9:120", pendingEvents: 0, pendingCapped: false, oldestPendingSeconds: null, backedOff: false, ...over
});

// The queries the page has switched on (a disabled one is listed with no args).
const reading = <Q extends { readonly args: unknown }>(s: { readonly queryInfo: ReadonlyArray<Q> }) => s.queryInfo.filter((q) => q.args !== undefined);

const ticking = (s: { readonly subscriptions: ReadonlyArray<unknown> }) => s.subscriptions.length > 0;

// Connected with the token "t0ken", the list read once.
const connected = (processors: ReadonlyArray<ProcessorInfo>) =>
  Story.make(ProcessorsAdmin, {}).pipe(Effect.map((s) => s.send(Message.ChangedToken({ value: "t0ken" })).send(Message.SubmittedToken()).loaded("processors", processors)));
const connectedScene = (processors: ReadonlyArray<ProcessorInfo>) =>
  HtmlScene.make(ProcessorsAdmin, {}).pipe(Effect.map((s) => s.type(HtmlLocator.label("Admin token"), "t0ken").submit(HtmlLocator.role("form", { name: "Connect form" })).loaded("processors", processors)));

describe("connecting", () => {
  test("the page starts disconnected and reads nothing", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(ProcessorsAdmin, {});
        expect(s.model).toEqual(initialModel);
        expect(reading(s)).toEqual([]);
        s.expectNone();
      })
    ));

  test("submitting a token lists the processors with it, and the typed token is not kept in the input", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(ProcessorsAdmin, {});
        s.send(Message.ChangedToken({ value: "  s3cret " })).send(Message.SubmittedToken());
        expect(s.model.token).toBe("s3cret");
        expect(s.model.tokenInput).toBe("");
        expect(reading(s)).toEqual([{ name: "processors", query: ListProcessors.key, args: { token: "s3cret", session: 1 } }]);
        s.loaded("processors", [info()]);
      })
    ));

  test("a blank token reads nothing", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(ProcessorsAdmin, {});
        s.send(Message.ChangedToken({ value: "   " })).send(Message.SubmittedToken());
        expect(s.model.token).toBeNull();
        expect(reading(s)).toEqual([]);
      })
    ));

  test("a refused token ends the session: the page asks for another and does not read with the same one", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(ProcessorsAdmin, {});
        s.send(Message.ChangedToken({ value: "nope" })).send(Message.SubmittedToken()).loadFailed("processors", { _tag: "Unauthorized" });
        expect(s.model.token).toBeNull();
        expect(reading(s)).toEqual([]);
      })
    ));

  test("another failure keeps the session and shows the problem", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ProcessorsAdmin, {});
        s.type(HtmlLocator.label("Admin token"), "t0ken").submit(HtmlLocator.role("form", { name: "Connect form" })).loadFailed("processors", { _tag: "Unreachable" });
        s.expect(HtmlLocator.role("alert")).toHaveText("The application could not be reached.").expect(HtmlLocator.role("form", { name: "Connect form" })).toBeAbsent();
      })
    ));
});

describe("refreshing", () => {
  test("the button reads the list again; nothing to refresh while disconnected", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connected([info()]);
        s.send(Message.ClickedRefresh()).expectExact(RereadProcessors);
        expect(s.pending[0]?.command.invalidates).toEqual([ListProcessors]);
        s.resolve(RereadProcessors, Component.noop);
        const off = yield* Story.make(ProcessorsAdmin, {});
        off.send(Message.ClickedRefresh()).expectNone();
      })
    ));

  test("auto refresh is on while connected on the Processors tab, and follows the checkbox and the tab", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connected([info()]);
        s.subscription("ticks", Message.Ticked()).expectExact(RereadProcessors).resolve(RereadProcessors, Component.noop);
        const args = reading(s);
        s.send(Message.ToggledAutoRefresh());
        expect(ticking(s)).toBe(false);
        // switching it is not another list: the one on screen is the one the next read replaces
        expect(reading(s)).toEqual(args);
        s.send(Message.ToggledAutoRefresh());
        expect(ticking(s)).toBe(true);
        s.send(Message.ClickedTab({ tab: "events" })).loaded("events", []);
        expect(ticking(s)).toBe(false);
        const off = yield* Story.make(ProcessorsAdmin, {});
        expect(ticking(off)).toBe(false);
      })
    ));

  test("a tick while the list is being read does not restart the read", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(ProcessorsAdmin, {});
        s.send(Message.ChangedToken({ value: "t0ken" })).send(Message.SubmittedToken()).keepPending("processors").subscription("ticks", Message.Ticked()).expectNone();
      })
    ));

  test("an answer to an action of an earlier session changes nothing in this one", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connected([info()]);
        s.send(Message.ClickedPause({ kind: "views", id: "x" })).expectExact(ActOnProcessor).keepPending(ActOnProcessor);
        s.send(Message.RefusedToken()).send(Message.ChangedToken({ value: "other" })).send(Message.SubmittedToken()).loaded("processors", [info()]);
        s.resolve(ActOnProcessor, Message.FailedAction({ session: 1, action: "pause", kind: "views", id: "x", problem: { _tag: "Unauthorized" } }));
        expect(s.model.token).toBe("other");
        s.send(Message.SucceededAction({ session: 1, action: "pause", kind: "views", id: "x", status: "PAUSED" }));
        expect(s.model.notice).toBeNull();
      })
    ));

  test("a reset cannot be confirmed while another action is in flight, and the button says so", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connectedScene([info(), info({ id: "b", status: "FAILED", errorCount: 1 })]);
        const yes = Locator.inside(HtmlLocator.role("alertdialog", { name: "Confirm reset" }), HtmlLocator.role("button", { name: "Reset" }));
        s.click(HtmlLocator.role("button", { name: "Reset b" })).expect(yes).toBeDisabled(false);
        s.click(HtmlLocator.role("button", { name: "Pause wallet-balance-view" })).expectExact(ActOnProcessor).keepPending(ActOnProcessor).expect(yes).toBeDisabled();
        s.resolve(ActOnProcessor, Message.SucceededAction({ session: 1, action: "pause", kind: "views", id: "wallet-balance-view", status: "PAUSED" })).expect(yes).toBeDisabled(false);
      })
    ));
});

describe("pause, resume and reset", () => {
  test("pause sends the action with the token, waits, says what it did, and the list is read again", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connected([info()]);
        s.send(Message.ClickedPause({ kind: "views", id: "wallet-balance-view" })).expectExact(ActOnProcessor);
        expect(s.model.acting).toEqual({ kind: "views", id: "wallet-balance-view", action: "pause" });
        const issued = s.pending[0]?.command;
        expect(issued?.args).toEqual({ token: "t0ken", session: 1, action: "pause", kind: "views", id: "wallet-balance-view" });
        expect(issued?.invalidates).toEqual([ListProcessors]);
        s.resolve(ActOnProcessor, Message.SucceededAction({ session: 1, action: "pause", kind: "views", id: "wallet-balance-view", status: "PAUSED" }));
        expect(s.model.acting).toBeNull();
        expect(s.model.notice).toEqual({ ok: true, text: describeAction("pause", "wallet-balance-view", "PAUSED") });
      })
    ));

  test("while one action is in flight another is not sent", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connected([info()]);
        s.send(Message.ClickedPause({ kind: "views", id: "a" })).expectExact(ActOnProcessor).keepPending(ActOnProcessor).send(Message.ClickedResume({ kind: "views", id: "b" }));
        expect(s.pending.map((p) => p.command.args)).toEqual([{ token: "t0ken", session: 1, action: "pause", kind: "views", id: "a" }]);
        s.resolve(ActOnProcessor, Message.SucceededAction({ session: 1, action: "pause", kind: "views", id: "a", status: "PAUSED" }));
      })
    ));

  test("reset asks first: clicking only opens the confirmation, confirming sends it, cancelling sends nothing", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connected([info({ status: "FAILED", errorCount: 10 })]);
        s.send(Message.ClickedReset({ kind: "views", id: "wallet-balance-view" })).expectNone();
        expect(s.model.confirmingReset).toEqual({ kind: "views", id: "wallet-balance-view" });
        s.send(Message.ConfirmedReset()).expectExact(ActOnProcessor);
        expect(s.model.confirmingReset).toBeNull();
        expect(s.model.acting).toEqual({ kind: "views", id: "wallet-balance-view", action: "reset" });
        s.resolve(ActOnProcessor, Message.SucceededAction({ session: 1, action: "reset", kind: "views", id: "wallet-balance-view", status: "ACTIVE" }));
        s.send(Message.ClickedReset({ kind: "views", id: "x" })).send(Message.CancelledReset()).expectNone();
        expect(s.model.confirmingReset).toBeNull();
        s.send(Message.ConfirmedReset()).expectNone();
      })
    ));

  test("a refusal is shown as such, and a 401 ends the session", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connected([info()]);
        s.send(Message.ClickedPause({ kind: "views", id: "gone" })).resolve(ActOnProcessor, Message.FailedAction({ session: 1, action: "pause", kind: "views", id: "gone", problem: { _tag: "NotFound", detail: 'No processor "gone" of kind "views".' } }));
        expect(s.model.notice).toEqual({ ok: false, text: 'Could not pause gone: No processor "gone" of kind "views".' });
        expect(s.model.acting).toBeNull();
        s.send(Message.ClickedPause({ kind: "views", id: "x" })).resolve(ActOnProcessor, Message.FailedAction({ session: 1, action: "pause", kind: "views", id: "x", problem: { _tag: "Unauthorized" } }));
        expect(s.model.token).toBeNull();
      })
    ));
});

describe("what the page says", () => {
  test("the buttons a processor gets follow its status", () => {
    expect(actionsFor({ status: "ACTIVE", errorCount: 0 })).toEqual(["pause"]);
    expect(actionsFor({ status: "ACTIVE", errorCount: 2 })).toEqual(["pause", "reset"]);
    expect(actionsFor({ status: "PAUSED", errorCount: 0 })).toEqual(["resume"]);
    expect(actionsFor({ status: "FAILED", errorCount: 10 })).toEqual(["reset"]);
    expect(actionsFor({ status: "ACTIVE", errorCount: null })).toEqual(["pause"]);
  });

  test("what waits, in words: nothing, unknown, a count with the age of the oldest, and a count that hit its cap", () => {
    expect(formatWaiting({ pendingEvents: 0, pendingCapped: false, oldestPendingSeconds: null })).toBe("nothing");
    expect(formatWaiting({ pendingEvents: null, pendingCapped: false, oldestPendingSeconds: null })).toBe("unknown");
    expect(formatWaiting({ pendingEvents: 1234, pendingCapped: false, oldestPendingSeconds: 42 })).toBe("1,234, oldest 42 s");
    expect(formatWaiting({ pendingEvents: 100000, pendingCapped: true, oldestPendingSeconds: 7200 })).toBe("at least 100,000, oldest 2.0 h");
  });

  test("ages", () => {
    expect([formatAge(12), formatAge(89), formatAge(120), formatAge(3000), formatAge(5400), formatAge(36000)]).toEqual(["12 s", "89 s", "2 min", "50 min", "1.5 h", "10.0 h"]);
  });

  test("reset says it does not move the cursor", () => {
    expect(describeAction("reset", "v", "ACTIVE")).toContain("cursor did not move");
  });

  test("every problem has words", () => {
    expect(describeProblem({ _tag: "Unauthorized" })).toBe("The application refused this token.");
    expect(describeProblem({ _tag: "Unreachable" })).toBe("The application could not be reached.");
    expect(describeProblem({ _tag: "NotFound", detail: "x" })).toBe("x");
    expect(describeProblem({ _tag: "Mismatch", detail: "a\nb" })).toContain("a b");
  });
});

describe("the page as a person uses it", () => {
  test("connect with a token, see the processors, and a FAILED one offers Reset behind a confirmation", () =>
    run(
      Effect.gen(function* () {
        const failed = info({ id: "wallet-summary-view", status: "FAILED", errorCount: 10, lastError: "projection exploded" });
        const s = yield* HtmlScene.make(ProcessorsAdmin, {});
        s.type(HtmlLocator.label("Admin token"), "s3cret")
          .submit(HtmlLocator.role("form", { name: "Connect form" }))
          .loaded("processors", [info(), failed])
          .expect(Locator.text("projection exploded"))
          .toExist()
          .expect(Locator.text("The balance of each wallet"))
          .toExist()
          .click(HtmlLocator.role("button", { name: "Reset wallet-summary-view" }))
          .expect(HtmlLocator.role("alertdialog", { name: "Confirm reset" }))
          .toExist()
          .click(Locator.inside(HtmlLocator.role("alertdialog", { name: "Confirm reset" }), HtmlLocator.role("button", { name: "Reset" })))
          .expectExact(ActOnProcessor);
        expect(s.pending[0]?.command.args).toEqual({ token: "s3cret", session: 1, action: "reset", kind: "views", id: "wallet-summary-view" });
        s.resolve(ActOnProcessor, Message.SucceededAction({ session: 1, action: "reset", kind: "views", id: "wallet-summary-view", status: "ACTIVE" }))
          .loaded("processors", [info(), { ...failed, status: "ACTIVE", errorCount: 0, lastError: null }])
          .expect(Locator.text("Reset wallet-summary-view: its error count is cleared and it is ACTIVE. Its cursor did not move."))
          .toExist();
      })
    ));

  test("an error with a zero count is shown as history; one with a count is shown as current", () =>
    run(
      Effect.gen(function* () {
        (yield* connectedScene([info({ id: "recovered", errorCount: 0, lastError: "broker down" })])).expect(Locator.text("the last error, from before it was reset or recovered")).toExist();
        (yield* connectedScene([info({ id: "failing", errorCount: 2, lastError: "broker down" })]))
          .expect(Locator.text("broker down"))
          .toExist()
          .expect(Locator.text("the last error, from before it was reset or recovered"))
          .toBeAbsent();
      })
    ));

  test("an empty application says so", () =>
    run(Effect.gen(function* () {
      (yield* connectedScene([])).expect(Locator.text("The application reports no processors.")).toExist();
    })));

  test("a paused processor offers Resume, not Pause; the buttons wait while an action is in flight", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connectedScene([info({ status: "PAUSED" })]);
        s.expect(HtmlLocator.role("button", { name: "Resume wallet-balance-view" }))
          .toBeDisabled(false)
          .expect(HtmlLocator.role("button", { name: "Pause wallet-balance-view" }))
          .toBeAbsent()
          .click(HtmlLocator.role("button", { name: "Resume wallet-balance-view" }))
          .expectExact(ActOnProcessor)
          .expect(HtmlLocator.role("button", { name: "Resume wallet-balance-view" }))
          .toBeDisabled()
          .resolve(ActOnProcessor, Message.SucceededAction({ session: 1, action: "resume", kind: "views", id: "wallet-balance-view", status: "ACTIVE" }));
      })
    ));
});

describe("the event log tab", () => {
  const event = (position: string, over: Record<string, unknown> = {}): EventPage["events"][number] => ({
    eventId: `e${position}`, type: "WalletOpened", tags: [{ key: "wallet_id", value: "w1" }], position, transactionId: "9", occurredAt: "2026-10-30T10:00:00.000Z",
    correlationId: null, causationId: null, data: { owner: "[redacted]" }, dataShown: true, metadata: null, metadataShown: true, ...over
  });

  test("opening the tab reads the first page with the filter as types and tags; More reads on and appends; the same search reads again", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connected([]);
        s.send(Message.ChangedTypes({ value: "WalletOpened, DepositMade" })).send(Message.ChangedTags({ value: "wallet_id=w1" })).send(Message.ClickedTab({ tab: "events" }));
        expect(s.model.tab).toBe("events");
        expect(s.queryInfo.find((q) => q.name === "events")).toEqual({ name: "events", query: ListEvents.key, args: { token: "t0ken", session: 1, types: ["WalletOpened", "DepositMade"], tags: ["wallet_id=w1"] } });
        s.loaded("events", [{ events: [event("1")], cursor: "9/1", more: true }]);
        s.send(Message.ClickedMoreEvents());
        expect(s.loadingMore).toEqual(["events"]);
        s.loadedMore("events", { events: [event("2")], cursor: "9/2", more: false });
        // the same search again: the list is read again from its first page (a story records `reset` but does not show it, so ask `update`)
        expect(ProcessorsAdmin.update(s.model, Message.SubmittedEventFilter(), {}).lists).toEqual([{ name: "events", op: "reset" }]);
        // another search is another list
        s.send(Message.ChangedTypes({ value: "DepositMade" })).send(Message.SubmittedEventFilter());
        expect(s.queryInfo.find((q) => q.name === "events")?.args).toEqual({ token: "t0ken", session: 1, types: ["DepositMade"], tags: ["wallet_id=w1"] });
        s.loaded("events", [{ events: [], cursor: "0/0", more: false }]);
        // off its tab, the log is not read
        s.send(Message.ClickedTab({ tab: "processors" }));
        expect(reading(s).map((q) => q.name)).toEqual(["processors"]);
      })
    ));

  test("what is on screen is an answer to what was asked: not another filter's events, nor another session's list", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connectedScene([info()]);
        s.click(HtmlLocator.role("button", { name: "Events" })).loaded("events", [{ events: [event("1")], cursor: "9/1", more: false }]).expect(Locator.text("WalletOpened")).toExist();
        s.type(HtmlLocator.label("Event types"), "DepositMade").submit(HtmlLocator.role("form", { name: "Event filter" }));
        s.expect(Locator.text("Loading events...")).toExist().expect(Locator.text("WalletOpened")).toBeAbsent();
        s.loadFailed("events", { _tag: "Unauthorized" });
        s.type(HtmlLocator.label("Admin token"), "other").submit(HtmlLocator.role("form", { name: "Connect form" }));
        s.expect(Locator.text("The balance of each wallet")).toBeAbsent();
        s.loaded("processors", [info()]);
      })
    ));

  test("a refused token on the event log ends the session", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connected([]);
        s.send(Message.ClickedTab({ tab: "events" })).loadFailed("events", { _tag: "Unauthorized" });
        expect(s.model.token).toBeNull();
        expect(s.model.tab).toBe("processors");
      })
    ));

  test("as a person uses it: the Events tab lists the log, a payload behind a disclosure, a withheld one said so", () =>
    run(
      Effect.gen(function* () {
        const s = yield* connectedScene([]);
        s.click(HtmlLocator.role("button", { name: "Events" }))
          .loaded("events", [{ events: [event("1"), event("2", { eventId: "e2", type: "Legacy", data: null, dataShown: false, metadataShown: false })], cursor: "9/2", more: false }])
          .expect(Locator.text("metadata withheld: the application shows none"))
          .toExist()
          .expect(Locator.text("WalletOpened"))
          .toExist()
          .expect(Locator.text("wallet_id=w1"))
          .toExist()
          .expect(Locator.text("withheld: no definition of this type was given to the API"))
          .toExist()
          .expect(Locator.text("2 events: no more finished events now."))
          .toExist();
        expect(formatTags([{ key: "a", value: "1" }, { key: "b", value: "2" }])).toBe("a=1, b=2");
        expect(splitList(" A, ,B ")).toEqual(["A", "B"]);
        expect(describeProblem({ _tag: "BadRequest", detail: "a tag is key=value" })).toBe("a tag is key=value");
      })
    ));
});
