// Story tests drive `update` (Messages and query results in; Model and Commands out); scene tests drive the real view. Both run under bun:test; no browser, no server.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { Scope } from "effect";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { ChaosLab, Message, ReadState, RereadState, Send, ago, clock, describeProblem, diskLevel, disagreements, formatBytes, formatDuration, healthOf, initialModel, leaderChanges, logKind, parseLoad, parseRun } from "../src/main.ts";
import type { State } from "../src/contract.ts";

// A story or a scene is an Effect in a Scope; it fails (and so does the test) when a step does, or when a Command is left unresolved at the end.
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

const state = (over: Partial<State> = {}): State => ({
  now: "2026-10-09T12:00:10.000Z",
  context: "kind-crablet-lab",
  pods: [
    { name: "wallet-api-a", role: "api", phase: "Running", ready: true, restarts: 0, node: "crablet-lab-worker", ageSeconds: 120 },
    { name: "wallet-workers-a", role: "workers", phase: "Running", ready: true, restarts: 0, node: "crablet-lab-worker2", ageSeconds: 120 },
    { name: "postgres-a", role: "postgres", phase: "Running", ready: true, restarts: 0, node: "crablet-lab-control-plane", ageSeconds: 600 }
  ],
  leaders: { views: "wallet-workers-a", automations: "wallet-workers-a", outbox: null },
  reports: [],
  storage: null,
  run: { running: false, paused: false, scenarios: [], minutes: 0, intervalSeconds: 0, holdSeconds: 0, startedAt: null, endsAt: null, faults: 0, log: [] },
  verify: { running: false, step: "", result: null },
  pulse: { commandsPerSecond: 12.3, eventsPerSecond: 15, pendingEvents: 40, behindSeconds: 0.4 },
  load: { running: true, intervalSeconds: 5, minCommands: 10, maxCommands: 1000, wallets: 200, bursting: false, lastBurst: "514 commands in 3012 ms" },
  commands: 1200,
  events: 1500,
  ...over
});

// The page with the state read once.
const story = (s: State = state()) => Story.make(ChaosLab, {}).pipe(Effect.map((steps) => steps.loaded("state", s)));
const scene = (s: State = state()) => HtmlScene.make(ChaosLab, {}).pipe(Effect.map((steps) => steps.loaded("state", s)));

describe("the forms", () => {
  test("the load form becomes a request, or says what is wrong", () => {
    const form = { interval: "5", min: "10", max: "1000", wallets: "200", filled: true };
    expect(parseLoad(form, true)).toEqual({ on: true, intervalSeconds: 5, minCommands: 10, maxCommands: 1000, wallets: 200 });
    expect(parseLoad({ ...form, interval: "0" }, true)).toMatch(/interval/);
    expect(parseLoad({ ...form, min: "50", max: "10" }, true)).toMatch(/smallest burst cannot be larger/);
    expect(parseLoad({ ...form, wallets: "1" }, true)).toMatch(/wallets/);
    expect(parseLoad({ ...form, max: "ten" }, true)).toMatch(/largest/);
  });
  test("the run form needs a fault and sane numbers", () => {
    const form = { selected: ["kill-views-leader"], minutes: "5", interval: "30", hold: "20", verifyAfter: true };
    expect(parseRun(form)).toEqual({ scenarios: ["kill-views-leader"], minutes: 5, intervalSeconds: 30, holdSeconds: 20, verifyAfter: true });
    expect(parseRun({ ...form, selected: [] })).toMatch(/at least one/);
    expect(parseRun({ ...form, minutes: "0" })).toMatch(/Minutes/);
    expect(parseRun({ ...form, interval: "1" })).toMatch(/between faults/);
    expect(parseRun({ ...form, hold: "9999" })).toMatch(/lasts/);
  });
});

describe("what the page notices", () => {
  test("a leader that changed hands is a line with the old and the new pod", () => {
    const before = { views: "a", automations: "a", outbox: "a" };
    expect(leaderChanges(null, before, "2026-10-09T12:00:00.000Z")).toEqual([]);
    expect(leaderChanges(before, { views: "b", automations: "a", outbox: null }, "2026-10-09T12:00:00.000Z").map((c) => c.text)).toEqual(["views: a → b", "outbox: a → nobody"]);
  });
  test("durations and clocks read well", () => {
    expect(formatDuration(42)).toBe("42 s");
    expect(formatDuration(185)).toBe("3 min 05 s");
    expect(formatDuration(7500)).toBe("2 h 05 min");
    expect(clock("2026-10-09T12:34:56.789Z")).toBe("12:34:56");
    expect(describeProblem({ _tag: "Unreachable" })).toMatch(/node tools\/chaos-ui\/server\/server\.ts/);
  });
});

describe("is it healthy", () => {
  test("sizes read in the largest unit, and the disk is bad under 10 GB or 10 %", () => {
    expect(formatBytes(77 * 1024 ** 2)).toBe("77.0 MB");
    expect(formatBytes(135 * 1024 ** 3)).toBe("135 GB");
    expect(diskLevel(135 * 1024 ** 3, 197 * 1024 ** 3)).toBe("ok");
    expect(diskLevel(20 * 1024 ** 3, 197 * 1024 ** 3)).toBe("warn");
    expect(diskLevel(22 * 1024 ** 3, 200 * 1024 ** 3)).toBe("warn");
    expect(diskLevel(9 * 1024 ** 3, 197 * 1024 ** 3)).toBe("bad");
    expect(healthOf(state({ leaders: { views: "a", automations: "a", outbox: "a" }, storage: { databaseBytes: 1, walBytes: 1, nodeDiskFreeBytes: 5 * 1024 ** 3, nodeDiskSizeBytes: 100 * 1024 ** 3 } })).level).toBe("bad");
  });

  test("a pod and the database that agree about leadership raise nothing; a pod that claims what the lock says another holds is a warning", () => {
    const m = (kind: "views" | "automations" | "outbox", leads: boolean) => ({ kind, runs: true, leads });
    const leaders = { views: "a", automations: "a", outbox: "a" };
    const agree = [{ pod: "a", answered: true, uptimeSeconds: 5, modules: [m("views", true), m("automations", true), m("outbox", true)] }, { pod: "b", answered: true, uptimeSeconds: 5, modules: [m("views", false), m("automations", false), m("outbox", false)] }];
    expect(disagreements(state({ leaders, reports: agree }))).toEqual([]);
    const claims = [agree[0]!, { pod: "b", answered: true, uptimeSeconds: 5, modules: [m("views", true), m("automations", false), m("outbox", false)] }];
    expect(disagreements(state({ leaders, reports: claims }))).toEqual(["b says it leads views, the lock is held by a"]);
    expect(healthOf(state({ leaders, reports: claims })).level).toBe("warn");
    expect(disagreements(state({ leaders, reports: [{ pod: "a", answered: false, uptimeSeconds: 0, modules: [] }] }))).toEqual([]);
  });

  test("a system with leaders, ready pods, nothing behind and the load running is healthy, with no reasons", () => {
    expect(healthOf(state({ leaders: { views: "a", automations: "a", outbox: "a" } }))).toEqual({ level: "ok", reasons: [] });
  });
  test("a module with no leader, or a pod that is not ready, needs attention, and says which", () => {
    expect(healthOf(state({ leaders: { views: "a", automations: null, outbox: "a" } }))).toEqual({ level: "bad", reasons: ["nobody leads automations"] });
    const pods = [{ name: "wallet-workers-x", role: "workers" as const, phase: "Running", ready: false, restarts: 0, node: "n", ageSeconds: 1 }];
    expect(healthOf(state({ leaders: { views: "a", automations: "a", outbox: "a" }, pods })).reasons[0]).toMatch(/pod is not ready \(workers-x\)/);
  });
  test("being behind is a warning from 5 s and a problem from 30 s; a paused load and an unanswering admin API are only worth a look", () => {
    const base = { leaders: { views: "a", automations: "a", outbox: "a" } };
    expect(healthOf(state({ ...base, pulse: { commandsPerSecond: 0, eventsPerSecond: 0, pendingEvents: 5, behindSeconds: 8 } })).level).toBe("warn");
    expect(healthOf(state({ ...base, pulse: { commandsPerSecond: 0, eventsPerSecond: 0, pendingEvents: 5, behindSeconds: 45 } })).level).toBe("bad");
    expect(healthOf(state({ ...base, pulse: { commandsPerSecond: 0, eventsPerSecond: 0, pendingEvents: null, behindSeconds: null } })).reasons).toEqual(["the admin API did not answer (it may be busy)"]);
    expect(healthOf(state({ ...base, load: { running: false, intervalSeconds: 5, minCommands: 1, maxCommands: 2, wallets: 2, bursting: false, lastBurst: null } })).reasons).toEqual(["the load is paused"]);
  });
  test("log lines are told apart: what was done, what was undone, and the rest", () => {
    expect(logKind("fault: Kill a worker")).toBe("fault");
    expect(logKind("killed wallet-workers-x (workers)")).toBe("fault");
    expect(logKind("cut wallet-workers-x from Postgres for 20 s (packets dropped)")).toBe("fault");
    expect(logKind("healed wallet-workers-x; another pod led views after 18.0 s")).toBe("heal");
    expect(logKind("run finished")).toBe("heal");
    expect(logKind("no pod leads views right now")).toBe("info");
    expect(ago("2026-10-09T12:00:30.000Z", "2026-10-09T12:00:00.000Z")).toBe("30 s ago");
  });
});

describe("the page over time", () => {
  test("it starts loading and reads the state", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(ChaosLab, {});
        expect(s.model).toEqual(initialModel);
        expect(s.queryInfo).toEqual([{ name: "state", query: ReadState.key, args: {} }]);
        s.keepPending("state");
        const shown = yield* HtmlScene.make(ChaosLab, {});
        shown.expect(Locator.text("Loading...")).toExist();
        shown.loaded("state", state());
      })
    ));

  test("the state fills the load form once, and a later read does not overwrite what is typed; a change of leader is noted", () =>
    run(
      Effect.gen(function* () {
        const s = yield* story();
        expect(s.model.load).toEqual({ interval: "5", min: "10", max: "1000", wallets: "200", filled: true });
        expect(s.model.changes).toEqual([]);
        s.send(Message.ChangedLoad({ field: "max", value: "300" })).loaded("state", state({ leaders: { views: "wallet-workers-b", automations: "wallet-workers-a", outbox: null } }));
        expect(s.model.load.max).toBe("300");
        expect(s.model.changes.map((c) => c.text)).toEqual(["views: wallet-workers-a → wallet-workers-b"]);
      })
    ));

  test("starting the run sends the chosen faults, and the state is read again after it; a bad form sends nothing and says why", () =>
    run(
      Effect.gen(function* () {
        const s = yield* story();
        s.send(Message.ClickedStartRun()).expectExact(Send);
        const issued = s.pending[0]?.command;
        expect(issued?.args).toEqual({ path: "/api/run", body: JSON.stringify({ scenarios: ["kill-views-leader"], minutes: 5, intervalSeconds: 30, holdSeconds: 20, verifyAfter: true }), label: "Start the run" });
        expect(issued?.invalidates).toEqual([ReadState]);
        s.resolve(Send, Message.SucceededSend({ ok: true, text: "run started" }));
        expect(s.model.notice).toEqual({ ok: true, text: "run started" });

        s.send(Message.ToggledScenario({ id: "kill-views-leader" })).send(Message.ClickedStartRun()).expectNone();
        expect(s.model.notice).toEqual({ ok: false, text: "Choose at least one fault." });
      })
    ));

  test("pausing and resuming the run send their requests", () =>
    run(
      Effect.gen(function* () {
        const s = yield* story();
        s.send(Message.ClickedPauseRun()).expectExact(Send);
        expect(s.pending[0]?.command.args).toEqual({ path: "/api/run/pause", body: JSON.stringify({ paused: true }), label: "Pause the run" });
        s.resolve(Send, Message.SucceededSend({ ok: true, text: "ok" })).send(Message.ClickedResumeRun()).expectExact(Send);
        expect(s.pending[0]?.command.args).toEqual({ path: "/api/run/pause", body: JSON.stringify({ paused: false }), label: "Resume the run" });
        s.resolve(Send, Message.SucceededSend({ ok: true, text: "ok" }));
      })
    ));

  test("applying the load settings keeps the load as the server says it is", () =>
    run(
      Effect.gen(function* () {
        const s = yield* story(state({ load: { ...state().load, running: false } }));
        s.send(Message.ClickedApplyLoad()).expectExact(Send);
        expect(JSON.parse(String((s.pending[0]?.command.args as { body: string }).body)).on).toBe(false);
        s.resolve(Send, Message.SucceededSend({ ok: true, text: "ok" }));
      })
    ));

  test("a scenario is chosen and unchosen by its checkbox", () =>
    run(
      Effect.gen(function* () {
        const s = yield* story();
        s.send(Message.ToggledScenario({ id: "kill-api" }));
        expect(s.model.run.selected).toEqual(["kill-views-leader", "kill-api"]);
        s.send(Message.ToggledScenario({ id: "kill-views-leader" }));
        expect(s.model.run.selected).toEqual(["kill-api"]);
      })
    ));

  test("clearing the database asks first, and sends only after the yes", () =>
    run(
      Effect.gen(function* () {
        const s = yield* story();
        s.send(Message.ClickedClear()).expectNone();
        expect(s.model.confirmingClear).toBe(true);
        s.send(Message.CancelledClear());
        expect(s.model.confirmingClear).toBe(false);
        s.send(Message.ClickedClear()).send(Message.ConfirmedClear()).expectExact(Send);
        expect(s.pending[0]?.command.args).toEqual({ path: "/api/reset", body: JSON.stringify({ confirm: true }), label: "Clear the database" });
        s.resolve(Send, Message.SucceededSend({ ok: true, text: "cleared" }));
        expect(s.model.confirmingClear).toBe(false);
      })
    ));

  test("each tick reads the state again, with the tab hidden too, but never while a read is in flight", () =>
    run(
      Effect.gen(function* () {
        const s = yield* Story.make(ChaosLab, {});
        s.keepPending("state").subscription("ticks", Message.Ticked()).expectNone();
        s.loaded("state", state()).subscription("ticks", Message.Ticked()).expectExact(RereadState);
        expect(s.pending[0]?.command.invalidates).toEqual([ReadState]);
        s.resolve(RereadState, Component.noop);
      })
    ));

  test("a refused action and an unreachable server are shown as a notice", () =>
    run(
      Effect.gen(function* () {
        const s = yield* story();
        s.send(Message.ClickedVerify()).resolve(Send, Message.SucceededSend({ ok: false, text: "a run is already going" }));
        expect(s.model.notice).toEqual({ ok: false, text: "a run is already going" });
        s.send(Message.ClickedKill({ pod: "wallet-api-a" })).resolve(Send, Message.FailedSend({ label: "Kill wallet-api-a", problem: { _tag: "Unreachable" } }));
        expect(s.model.notice?.text).toMatch(/^Kill wallet-api-a: The lab server is not reachable/);
      })
    ));
});

describe("the page on screen", () => {
  test("a server that is not there is explained, with the command to start it", () =>
    run(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ChaosLab, {});
        s.loadFailed("state", { _tag: "Unreachable" }).expect(HtmlLocator.role("alert")).toHaveText(/node tools\/chaos-ui\/server\/server\.ts/);
      })
    ));

  test("the leaders, the load, the faults, the pods and the checks are all there", () =>
    run(
      Effect.gen(function* () {
        const s = yield* scene();
        s.expect(HtmlLocator.role("group", { name: "Leaders" }))
          .toExist()
          .expect(HtmlLocator.role("status"))
          .toHaveText(/Needs attention: nobody leads outbox/)
          .expect(HtmlLocator.role("button", { name: "Kill wallet-workers-a" }))
          .toExist()
          .expect(HtmlLocator.role("button", { name: "Kill wallet-api-a" }))
          .toExist()
          .expect(HtmlLocator.role("button", { name: "Kill postgres-a" }))
          .toBeAbsent()
          .expect(HtmlLocator.label("Seconds between bursts"))
          .toHaveValue("5");
      })
    ));

  test("typing in the load form and clicking a pod's Kill reach update", () =>
    run(
      Effect.gen(function* () {
        const s = yield* scene();
        s.type(HtmlLocator.label("Most commands"), "300").expect(HtmlLocator.label("Most commands")).toHaveValue("300");
        s.click(HtmlLocator.role("button", { name: "Kill wallet-api-a" })).expectExact(Send);
        expect(s.pending[0]?.command.args).toEqual({ path: "/api/kill", body: JSON.stringify({ pod: "wallet-api-a" }), label: "Kill wallet-api-a" });
        s.resolve(Send, Message.SucceededSend({ ok: true, text: "killed wallet-api-a" })).expect(Locator.text("killed wallet-api-a")).toExist();
      })
    ));

  test("a run going offers Pause, a paused one offers Resume, and an idle one offers neither", () =>
    run(
      Effect.gen(function* () {
        const going = { running: true, paused: false, scenarios: ["kill-api"], minutes: 5, intervalSeconds: 30, holdSeconds: 20, startedAt: "2026-10-09T12:00:00.000Z", endsAt: "2026-10-09T12:05:00.000Z", faults: 1, log: [] };
        const button = (name: string) => HtmlLocator.role("button", { name });
        (yield* scene(state({ run: going }))).expect(button("Pause the run")).toExist().expect(button("Resume the run")).toBeAbsent();
        (yield* scene(state({ run: { ...going, paused: true } }))).expect(button("Resume the run")).toExist().expect(button("Pause the run")).toBeAbsent();
        (yield* scene()).expect(button("Pause the run")).toBeAbsent().expect(button("Resume the run")).toBeAbsent();
      })
    ));

  test("clearing the database shows the confirmation, and its yes sends", () =>
    run(
      Effect.gen(function* () {
        const s = yield* scene();
        s.click(HtmlLocator.role("button", { name: "Clear the database" }))
          .expect(HtmlLocator.role("alertdialog", { name: "Confirm clearing the database" }))
          .toExist()
          .click(HtmlLocator.role("button", { name: "Yes, clear it" }))
          .expectExact(Send)
          .resolve(Send, Message.SucceededSend({ ok: true, text: "cleared" }))
          .expect(HtmlLocator.role("alertdialog"))
          .toBeAbsent();
      })
    ));

  test("a finished verification shows each check with its verdict", () =>
    run(
      Effect.gen(function* () {
        const result = { at: "2026-10-09T12:00:00.000Z", ok: false, waitedSeconds: 12, checks: [{ name: "The balance view equals the sum of the log", info: false, ok: false, detail: "22 wallets with another balance" }, { name: "No wallet was ever overdrawn", info: false, ok: true, detail: "0 moments" }] };
        (yield* scene(state({ verify: { running: false, step: "", result } })))
          .expect(HtmlLocator.role("list", { name: "Checks" }))
          .toExist()
          .expect(Locator.text("1 of 2 checks do not hold."))
          .toExist();
      })
    ));
});
