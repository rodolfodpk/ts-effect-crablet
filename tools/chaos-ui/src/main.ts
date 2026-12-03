// The chaos lab page: who leads each module, the load generator, the pods, a run of chosen faults for N minutes, a check that the data is consistent afterwards, and a way to start from an empty database.
// It does nothing by itself: every button is a call to the lab server (server/server.ts), which runs kubectl on your computer. `import type` for types: Node strips types but does not drop imports.
import { Effect, Schema, Stream } from "effect";
import { HttpClient } from "effect/http";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Head, Query, Subscription, UiSchema } from "effect/ui";
import type { View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Problem, problemFromError, sendCall, stateCall } from "./api.ts";
import { Leaders, State, scenarios } from "./contract.ts";
import type { SetLoad, StartRun } from "./contract.ts";

// MODEL: what the page holds of its own. The lab's state is not here: it is the `ReadState` query's.

const Notice = Schema.Struct({ ok: Schema.Boolean, text: Schema.String });
const LeaderChange = Schema.Struct({ at: Schema.String, text: Schema.String });

export const Model = Schema.Struct({
  // what the last button did, until the next one
  notice: Schema.NullOr(Notice),
  // The load form is text, so a half-typed number is not lost; it is filled from the server once and then left alone (a refresh must not overwrite what you are typing).
  load: Schema.Struct({ interval: Schema.String, min: Schema.String, max: Schema.String, wallets: Schema.String, filled: Schema.Boolean }),
  run: Schema.Struct({ selected: Schema.Array(Schema.String), minutes: Schema.String, interval: Schema.String, hold: Schema.String, verifyAfter: Schema.Boolean }),
  confirmingClear: Schema.Boolean,
  // the leaders as last seen, and the changes since the page opened
  leaders: Schema.NullOr(Leaders),
  changes: Schema.Array(LeaderChange)
});
export type Model = typeof Model.Type;

// MESSAGE

export const Message = UiSchema.TaggedEnum({
  // a new read of the lab's state arrived (from the query's `onChange`)
  SawState: { state: State },
  SucceededSend: { ok: Schema.Boolean, text: Schema.String },
  FailedSend: { label: Schema.String, problem: Problem },

  ChangedLoad: { field: Schema.Literals(["interval", "min", "max", "wallets"]), value: Schema.String },
  ClickedStartLoad: {},
  ClickedPauseLoad: {},
  ClickedApplyLoad: {},

  ToggledScenario: { id: Schema.String },
  ChangedRun: { field: Schema.Literals(["minutes", "interval", "hold"]), value: Schema.String },
  ToggledVerifyAfter: {},
  ClickedStartRun: {},
  ClickedStopRun: {},
  ClickedPauseRun: {},
  ClickedResumeRun: {},

  ClickedKill: { pod: Schema.String },
  ClickedVerify: {},
  ClickedClear: {},
  ConfirmedClear: {},
  CancelledClear: {},
  Ticked: {}
});
export type Message = typeof Message.Type;

// THE SERVER: one read and one write. Each captures the HTTP client when its Layer is built.

// The lab's state, read every two seconds while the page is open (`ticks`, below), and again after each action.
export class ReadState extends Query.Service<ReadState>()("chaos/ReadState", {
  args: {},
  success: State,
  error: Problem,
  staleTime: "0 seconds"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return () => stateCall.pipe(Effect.mapError(problemFromError), Effect.provideService(HttpClient.HttpClient, http));
    })
  );
}

// One call to the server that does something. The server answers with an Ack (ok or not, and a sentence), shown as the notice; the state is read again after it.
export class Send extends Command.Service<Send>()("chaos/Send", {
  args: { path: Schema.String, body: Schema.String, label: Schema.String },
  success: Message,
  invalidates: () => [ReadState]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return ({ path, body, label }) =>
        sendCall(path, body).pipe(
          Effect.match({
            onSuccess: (ack) => Message.SucceededSend({ ok: ack.ok, text: ack.text }),
            onFailure: (error) => Message.FailedSend({ label, problem: problemFromError(error) })
          }),
          Effect.provideService(HttpClient.HttpClient, http)
        );
    })
  );
}

// FORMS: text in, a request or a sentence about what is wrong out

const whole = (text: string): number | null => (/^\s*[0-9]+(\.[0-9]+)?\s*$/.test(text) ? Number(text) : null);

export const parseLoad = (form: Model["load"], on: boolean): SetLoad | string => {
  const intervalSeconds = whole(form.interval);
  const minCommands = whole(form.min);
  const maxCommands = whole(form.max);
  const wallets = whole(form.wallets);
  if (intervalSeconds === null || intervalSeconds < 1 || intervalSeconds > 3600) return "The interval must be a number of seconds from 1 to 3600.";
  if (minCommands === null || minCommands < 1 || minCommands > 5000) return "The smallest burst must be from 1 to 5000 commands.";
  if (maxCommands === null || maxCommands < 1 || maxCommands > 5000) return "The largest burst must be from 1 to 5000 commands.";
  if (minCommands > maxCommands) return "The smallest burst cannot be larger than the largest.";
  if (wallets === null || wallets < 2 || wallets > 5000) return "The number of wallets must be from 2 to 5000.";
  return { on, intervalSeconds, minCommands: Math.floor(minCommands), maxCommands: Math.floor(maxCommands), wallets: Math.floor(wallets) };
};

export const parseRun = (form: Model["run"]): StartRun | string => {
  const minutes = whole(form.minutes);
  const intervalSeconds = whole(form.interval);
  const holdSeconds = whole(form.hold);
  if (form.selected.length === 0) return "Choose at least one fault.";
  if (minutes === null || minutes < 1 || minutes > 240) return "Minutes must be from 1 to 240.";
  if (intervalSeconds === null || intervalSeconds < 5 || intervalSeconds > 600) return "The time between faults must be from 5 to 600 seconds.";
  if (holdSeconds === null || holdSeconds < 5 || holdSeconds > 300) return "How long a cut or a pause lasts must be from 5 to 300 seconds.";
  return { scenarios: form.selected, minutes, intervalSeconds, holdSeconds, verifyAfter: form.verifyAfter };
};

// Which module changed hands since the last look, in words.
export const leaderChanges = (before: typeof Leaders.Type | null, after: typeof Leaders.Type, at: string): ReadonlyArray<typeof LeaderChange.Type> =>
  before === null
    ? []
    : (["views", "automations", "outbox"] as const).flatMap((module) =>
        before[module] === after[module]
          ? []
          : [{ at, text: `${module}: ${before[module] ?? "nobody"} → ${after[module] ?? "nobody"}` }]
      );

// HELPERS: pure, tested on their own

export const describeProblem = (problem: Problem): string =>
  problem._tag === "Unreachable"
    ? "The lab server is not reachable. Start it with: node tools/chaos-ui/server/server.ts"
    : `The server's answer does not match the contract: ${problem.detail.replaceAll("\n", " ")}`;

// "42 s", "3 min 05 s", "2 h 10 min"
export const formatDuration = (seconds: number): string => {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")} min`;
};
export const clock = (iso: string): string => iso.slice(11, 19);

type State_ = typeof State.Type;

// Where a pod's own account of its leadership and the database's (who holds the advisory lock) differ: a pod that says it leads what the lock says another holds, or the reverse. A pod that did not answer says nothing.
export const disagreements = (s: State_): ReadonlyArray<string> =>
  (["views", "automations", "outbox"] as const).flatMap((module) => {
    const holder = s.leaders[module];
    const claims = s.reports.filter((r) => r.answered && r.modules.some((m) => m.kind === module && m.leads)).map((r) => r.pod);
    const wrong = claims.filter((pod) => pod !== holder);
    return wrong.length > 0 ? [`${wrong.join(", ")} says it leads ${module}, the lock is held by ${holder ?? "nobody"}`] : holder !== null && s.reports.some((r) => r.answered) && !claims.includes(holder) && s.reports.some((r) => r.pod === holder && r.answered) ? [`${holder} holds the ${module} lock but does not say it leads`] : [];
  });

// IS IT HEALTHY? One look, with the reasons: what an on-call person needs before reading anything else. "bad" is something that is broken now; "warn" is something to watch.
export type Health = { readonly level: "ok" | "warn" | "bad"; readonly reasons: ReadonlyArray<string> };
export const healthOf = (s: State_): Health => {
  const bad: string[] = [];
  const warn: string[] = [];
  for (const [module, pod] of Object.entries(s.leaders)) if (pod === null) bad.push(`nobody leads ${module}`);
  const disagree = disagreements(s);
  if (disagree.length > 0) warn.push(`a pod and the database disagree about leadership (${disagree.join("; ")})`);
  const notReady = s.pods.filter((p) => (p.role === "api" || p.role === "workers") && p.phase !== "Terminating" && !p.ready);
  if (notReady.length > 0) bad.push(`${notReady.length === 1 ? "a pod is" : `${notReady.length} pods are`} not ready (${notReady.map((p) => p.name.replace(/^wallet-/, "")).join(", ")})`);
  if (s.pulse.behindSeconds !== null && s.pulse.behindSeconds >= 30) bad.push(`a processor is ${formatDuration(s.pulse.behindSeconds)} behind`);
  else if (s.pulse.behindSeconds !== null && s.pulse.behindSeconds >= 5) warn.push(`a processor is ${formatDuration(s.pulse.behindSeconds)} behind`);
  if (s.pulse.behindSeconds === null) warn.push("the admin API did not answer (it may be busy)");
  const restarted = s.pods.filter((p) => (p.role === "api" || p.role === "workers") && p.restarts > 0);
  if (restarted.length > 0) warn.push(`${restarted.length === 1 ? "a pod has" : `${restarted.length} pods have`} restarted`);
  if (s.storage?.nodeDiskFreeBytes != null && s.storage.nodeDiskSizeBytes != null) {
    const level = diskLevel(s.storage.nodeDiskFreeBytes, s.storage.nodeDiskSizeBytes);
    if (level === "bad") bad.push(`the nodes' disk is nearly full (${formatBytes(s.storage.nodeDiskFreeBytes)} free)`);
    else if (level === "warn") warn.push(`the nodes' disk is filling (${formatBytes(s.storage.nodeDiskFreeBytes)} free)`);
  }
  if (!s.load.running) warn.push("the load is paused");
  return bad.length > 0 ? { level: "bad", reasons: [...bad, ...warn] } : warn.length > 0 ? { level: "warn", reasons: warn } : { level: "ok", reasons: [] };
};

export const formatBytes = (bytes: number): string => {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
};
// The disk is a problem when under 10 GB or 10 % is left, worth watching under 25 GB or 20 %.
export const diskLevel = (free: number, size: number): "ok" | "warn" | "bad" => {
  const gb = 1024 ** 3;
  return free < 10 * gb || free / size < 0.1 ? "bad" : free < 25 * gb || free / size < 0.2 ? "warn" : "ok";
};

// How long ago, from the server's clock.
export const ago = (now: string, at: string): string => `${formatDuration((Date.parse(now) - Date.parse(at)) / 1000)} ago`;

// What kind of line a log entry is, for its colour: what was done to the system, what was undone, or the system's answer.
export const logKind = (text: string): "fault" | "heal" | "info" => (/^(fault:|killed|cut |paused|rolling)/.test(text) ? "fault" : /^(healed|resumed|run (finished|stopped|started|resumed)|reset)/.test(text) ? "heal" : "info");

// VIEW

type H = Html.H<Message>;
type Child = View.Content<Message> | string | null;

const chip = (h: H, kind: string, text: string) => h.span.class(`chip ${kind}`).children(h.span.class("dot"), text);

const leaderCard = (h: H, module: string, pod: string | null, hint: string, tookOver: string | null) =>
  h.div.class(pod === null ? "leader none" : tookOver === null ? "leader" : "leader fresh").children(
    h.div.class("leader-head").children(h.span.class("leader-module").children(module), tookOver === null ? null : h.span.class("took-over").children(`took over ${tookOver}`)),
    h.div.class("leader-pod").children(pod ?? "nobody leads"),
    h.div.class("leader-hint").children(hint)
  );

const pulseTile = (h: H, label: string, value: string, level: "ok" | "warn" | "bad" | "plain" = "plain") =>
  h.div.class(`pulse-tile ${level}`).children(h.div.class("pulse-value").children(value), h.div.class("pulse-label").children(label));

const numberInput = (h: H, label: string, value: string, min: number, max: number, on: (value: string) => Message, hint?: string) =>
  h.label.class("field").children(
    h.span.class("field-label").children(label),
    h.input.attrs({ type: "number", min: String(min), max: String(max), "aria-label": label }).value(value).on("input", ({ value }) => on(value)),
    hint === undefined ? null : h.span.class("field-hint").children(hint)
  );

const card = (h: H, title: string, body: ReadonlyArray<Child>, aside?: Child) =>
  h.section.class("card").attr("aria-label", title).children(h.header.class("card-head").children(h.h2.children(title), aside), ...body);

const loadCard = (model: Model, s: State_, h: H) => {
  const load = s.load;
  const status = load.bursting ? chip(h, "busy", "sending a burst") : load.running ? chip(h, "ok", "running") : chip(h, "paused", "paused");
  return card(
    h,
    "Load",
    [
      h.div.class("grid four").children(
        numberInput(h, "Seconds between bursts", model.load.interval, 1, 3600, (value) => Message.ChangedLoad({ field: "interval", value })),
        numberInput(h, "Fewest commands", model.load.min, 1, 5000, (value) => Message.ChangedLoad({ field: "min", value })),
        numberInput(h, "Most commands", model.load.max, 1, 5000, (value) => Message.ChangedLoad({ field: "max", value })),
        numberInput(h, "Wallets", model.load.wallets, 2, 5000, (value) => Message.ChangedLoad({ field: "wallets", value }), "more wallets, less contention")
      ),
      h.div.class("actions").children(
        load.running ? h.button.class("btn").on("click", Message.ClickedPauseLoad()).children("Pause") : h.button.class("btn primary").on("click", Message.ClickedStartLoad()).children("Start"),
        h.button.class("btn").on("click", Message.ClickedApplyLoad()).children("Apply settings"),
        h.span.class("muted").children(load.lastBurst === null ? "no burst yet" : `last burst: ${load.lastBurst}`)
      ),
      h.p.class("note").children("Settings change while it runs, with no restart. Each burst sends a random number of commands between the smallest and the largest, all at once.")
    ],
    status
  );
};

const roleLabel: Record<string, string> = { api: "API", workers: "worker", loadgen: "load", grafana: "grafana", postgres: "postgres", other: "other" };
const podRole = (role: string) => roleLabel[role] ?? role;

const podLink = (h: H, pod: string, path: string) => h.a.class("muted").attrs({ href: `/api/pod/${pod}/${path}`, target: "_blank", rel: "noreferrer" }).children(path);

const podsCard = (s: State_, h: H) =>
  card(
    h,
    "Pods",
    [
      h.div.class("table-wrap").children(
        h.table.class("pods").attr("aria-label", "Pods").children(
          h.thead.children(h.tr.children(["Pod", "Role", "State", "Restarts", "Node", "Age", ""].map((title) => h.th.attr("scope", "col").children(title)))),
          h.tbody.children(
            s.pods.map((pod) =>
              h.tr.key(pod.name).class(pod.phase === "Terminating" && "terminating").children(
                h.td.class("mono").children(pod.name),
                h.td.children(h.span.class(`role ${pod.role}`).children(podRole(pod.role))),
                h.td.children(chip(h, pod.phase === "Running" && pod.ready ? "ok" : pod.phase === "Terminating" ? "paused" : "bad", pod.phase === "Running" && !pod.ready ? "not ready" : pod.phase.toLowerCase())),
                h.td.class("num").children(String(pod.restarts)),
                h.td.class("mono muted").children(pod.node.replace("crablet-lab-", "")),
                h.td.class("num muted").children(formatDuration(pod.ageSeconds)),
                h.td.class("actions-cell").children(
                  pod.role === "api" || pod.role === "workers"
                    ? [
                        ...(pod.phase === "Running"
                          ? [podLink(h, pod.name, "healthz"), " ", podLink(h, pod.name, "status"), " ", ...(pod.role === "api" ? [podLink(h, pod.name, "readyz"), " "] : [])]
                          : []),
                        h.button.class("btn small danger").attr("aria-label", `Kill ${pod.name}`).on("click", Message.ClickedKill({ pod: pod.name })).children("Kill")
                      ]
                    : []
                )
              )
            )
          )
        )
      )
    ],
    h.span.class("muted").children(`${s.pods.length} pods`)
  );

// The modules each pod runs and leads, by what the pod itself says (GET /status), with a flag where the database says otherwise.
const modulesCard = (s: State_, h: H) => {
  const modules = ["views", "automations", "outbox"] as const;
  const wrong = disagreements(s);
  return card(
    h,
    "Modules by pod",
    [
      h.div.class("table-wrap").children(
        h.table.class("pods").attr("aria-label", "Modules by pod").children(
          h.thead.children(h.tr.children(["Pod", ...modules, "Up"].map((title) => h.th.attr("scope", "col").children(title)))),
          h.tbody.children(
            s.reports.map((r) =>
              h.tr.key(r.pod).children(
                h.td.class("mono").children(r.pod),
                modules.map((module) => {
                  const m = r.modules.find((x) => x.kind === module);
                  return h.td.children(!r.answered ? chip(h, "bad", "no answer") : m === undefined || !m.runs ? h.span.class("muted").children("not run here") : m.leads ? chip(h, s.leaders[module] === r.pod ? "ok" : "bad", "leads") : chip(h, "paused", "standby"));
                }),
                h.td.class("num muted").children(r.answered ? formatDuration(r.uptimeSeconds) : "")
              )
            )
          )
        )
      ),
      wrong.length > 0 ? h.p.class("note").children(`The pod and the database disagree: ${wrong.join("; ")}.`) : null
    ],
    h.span.class("muted").children("each pod's own account (GET /status)")
  );
};

const runCard = (model: Model, s: State_, h: H) => {
  const run = s.run;
  const progress = (() => {
    if (!run.running || run.startedAt === null || run.endsAt === null) return 0;
    const total = Date.parse(run.endsAt) - Date.parse(run.startedAt);
    return total <= 0 ? 0 : Math.min(100, Math.max(0, ((Date.parse(s.now) - Date.parse(run.startedAt)) / total) * 100));
  })();
  const remaining = run.running && run.endsAt !== null ? (Date.parse(run.endsAt) - Date.parse(s.now)) / 1000 : 0;
  return card(
    h,
    "Chaos run",
    [
      h.div.class("scenarios").attr("aria-label", "Faults").children(
        scenarios.map((scenario) =>
          h.label.key(scenario.id).class(model.run.selected.includes(scenario.id) ? "scenario on" : "scenario").children(
            h.input
              .attrs({ type: "checkbox", "aria-label": scenario.label })
              .checked(model.run.selected.includes(scenario.id))
              .disabled(run.running)
              .on("change", Message.ToggledScenario({ id: scenario.id })),
            h.span.class("scenario-text").children(h.span.class("scenario-label").children(scenario.label), h.span.class("scenario-desc").children(scenario.description))
          )
        )
      ),
      h.div.class("grid three").children(
        numberInput(h, "Run for (minutes)", model.run.minutes, 1, 240, (value) => Message.ChangedRun({ field: "minutes", value })),
        numberInput(h, "Fault every (seconds)", model.run.interval, 5, 600, (value) => Message.ChangedRun({ field: "interval", value }), "a random one of those chosen"),
        numberInput(h, "Cut or pause lasts (seconds)", model.run.hold, 5, 300, (value) => Message.ChangedRun({ field: "hold", value }))
      ),
      h.label.class("check").children(
        h.input.attrs({ type: "checkbox", "aria-label": "Verify when the run ends" }).checked(model.run.verifyAfter).on("change", Message.ToggledVerifyAfter()),
        "Verify the data when the run ends"
      ),
      h.div.class("actions").children(
        run.running ? h.button.class("btn danger").on("click", Message.ClickedStopRun()).children("Stop the run") : h.button.class("btn primary").on("click", Message.ClickedStartRun()).children("Start the run"),
        run.running ? (run.paused ? h.button.class("btn primary").on("click", Message.ClickedResumeRun()).children("Resume the run") : h.button.class("btn").on("click", Message.ClickedPauseRun()).children("Pause the run")) : null,
        run.running ? h.span.class("muted").children(`${run.faults} faults so far, ${formatDuration(remaining)} left${run.paused ? " (the clock is held)" : ""}`) : null
      ),
      run.running ? h.div.class("progress").attr("aria-label", "Run progress").children(h.div.class("progress-bar").style({ width: `${progress.toFixed(1)}%` })) : null
    ],
    run.running ? (run.paused ? chip(h, "paused", "run paused") : chip(h, "busy", "running")) : chip(h, "paused", "idle")
  );
};

const logCard = (s: State_, model: Model, h: H) =>
  card(h, "What happened", [
    model.changes.length === 0
      ? null
      : h.div.class("changes").children(h.div.class("changes-title").children("Leader changes"), model.changes.map((c) => h.div.class("change").children(h.span.class("time").children(clock(c.at)), h.span.children(c.text)))),
    s.run.log.length === 0
      ? h.p.class("muted").children("Nothing yet. Start a run, or kill a pod above.")
      : h.ul.class("log").attr("aria-label", "Log").children(
          [...s.run.log].reverse().map((entry) =>
            h.li.class(`log-line ${logKind(entry.text)}${entry.ok ? "" : " bad"}`).children(h.span.class("time").attr("title", entry.at).children(`${clock(entry.at)} · ${ago(s.now, entry.at)}`), h.span.children(entry.text))
          )
        )
  ]);

const verifyCard = (s: State_, h: H) => {
  const v = s.verify;
  const result = v.result;
  return card(h, "Is the data consistent?", [
    h.p.class("note").children("Pauses the load, waits for every processor to catch up, then compares the event log with what was built from it: balances, duplicates, overdrafts, notifications, the audit, the leaders."),
    h.div.class("actions").children(
      h.button.class("btn primary").disabled(v.running).on("click", Message.ClickedVerify()).children(v.running ? "Working..." : result === null ? "Verify now" : "Verify again"),
      v.running ? h.span.class("muted").children(v.step) : null
    ),
    result === null
      ? null
      : h.div.class(result.ok ? "verdict ok" : "verdict bad").children(
            h.span.children(result.ok ? "Everything that must hold, holds." : `${result.checks.filter((c) => !c.info && !c.ok).length} of ${result.checks.filter((c) => !c.info).length} checks do not hold.`),
            h.span.class("verdict-time").children(`checked at ${clock(result.at)} (${ago(s.now, result.at)}), after ${formatDuration(result.waitedSeconds)}`)
          ),
    result === null
      ? null
      : h.ul.class("checks").attr("aria-label", "Checks").children(
            // what does not hold first, then what does, then what is only information
            [...result.checks]
              .sort((a, b) => Number(a.info) - Number(b.info) || Number(a.ok) - Number(b.ok))
              .map((check) =>
                h.li.class(check.info ? "check-row info" : check.ok ? "check-row ok" : "check-row bad").children(
                  h.span.class("badge").children(check.info ? "INFO" : check.ok ? "PASS" : "FAIL"),
                  h.span.class("check-text").children(h.span.class("check-name").children(check.name), h.span.class("check-detail").children(check.detail))
                )
              )
          )
  ]);
};

const dangerCard = (model: Model, h: H) =>
  card(h, "Start from zero", [
    h.p.class("note").children("Empties the log, the commands, the views and the processors' progress, restarts the positions, and has the load open new wallets. The schema stays. Grafana keeps its history."),
    model.confirmingClear
      ? h.div.class("confirm").attrs({ role: "alertdialog", "aria-label": "Confirm clearing the database" }).children(
          h.p.children("Delete all the data in the lab database?"),
          h.div.class("actions").children(h.button.class("btn danger").on("click", Message.ConfirmedClear()).children("Yes, clear it"), h.button.class("btn").on("click", Message.CancelledClear()).children("Cancel"))
        )
      : h.div.class("actions").children(h.button.class("btn danger").on("click", Message.ClickedClear()).children("Clear the database"))
  ]);

const content = (model: Model, s: State_, h: H) =>
  h.div.class("stack").children(
    h.div.class("leaders").attrs({ role: "group", "aria-label": "Leaders" }).children(
      ([["views", "Views", "builds the read tables"], ["automations", "Automations", "reacts to events"], ["outbox", "Outbox", "publishes events"]] as const).map(([key, title, hint]) => {
        const change = model.changes.find((c) => c.text.startsWith(`${key}:`));
        const recent = change !== undefined && Date.parse(s.now) - Date.parse(change.at) < 120_000;
        return leaderCard(h, title, s.leaders[key], hint, recent ? ago(s.now, change.at) : null);
      })
    ),
    h.div.class("pulse").attr("aria-label", "Right now").children(
      pulseTile(h, "commands per second", s.pulse.commandsPerSecond.toFixed(1)),
      pulseTile(h, "events per second", s.pulse.eventsPerSecond.toFixed(1)),
      pulseTile(h, "events waiting for processors", s.pulse.pendingEvents === null ? "?" : s.pulse.pendingEvents.toLocaleString("en"), s.pulse.pendingEvents === null ? "plain" : s.pulse.pendingEvents > 5000 ? "bad" : s.pulse.pendingEvents > 500 ? "warn" : "ok"),
      pulseTile(h, "slowest processor behind by", s.pulse.behindSeconds === null ? "?" : formatDuration(s.pulse.behindSeconds), s.pulse.behindSeconds === null ? "plain" : s.pulse.behindSeconds >= 30 ? "bad" : s.pulse.behindSeconds >= 5 ? "warn" : "ok"),
      pulseTile(h, "commands in the log", s.commands.toLocaleString("en")),
      pulseTile(h, "events in the log", s.events.toLocaleString("en")),
      pulseTile(h, "database size (WAL " + (s.storage === null ? "?" : formatBytes(s.storage.walBytes)) + ")", s.storage === null ? "?" : formatBytes(s.storage.databaseBytes)),
      pulseTile(h, "free on the nodes' disk", s.storage?.nodeDiskFreeBytes == null ? "?" : formatBytes(s.storage.nodeDiskFreeBytes), s.storage?.nodeDiskFreeBytes == null || s.storage.nodeDiskSizeBytes == null ? "plain" : diskLevel(s.storage.nodeDiskFreeBytes, s.storage.nodeDiskSizeBytes))
    ),
    loadCard(model, s, h),
    h.div.class("two").children(runCard(model, s, h), logCard(s, model, h)),
    podsCard(s, h),
    modulesCard(s, h),
    verifyCard(s, h),
    dangerCard(model, h)
  );

const healthBanner = (s: State_, h: H) => {
  const health = healthOf(s);
  return h.div.class(`banner ${health.level}`).attr("role", "status").children(
    h.strong.children(health.level === "ok" ? "Healthy" : health.level === "warn" ? "Worth watching" : "Needs attention"),
    health.reasons.length === 0 ? " every module has a leader, every pod is ready, the processors are caught up" : `: ${health.reasons.join("; ")}`
  );
};

const page = (h: H, model: Model, state: AsyncResult.AsyncResult<State_, Problem>) => {
  const shown = AsyncResult.isSuccess(state) ? state.value : null;
  return h.main.children(
    h.header.class("page-head").children(
      h.div.children(h.h1.children("Chaos lab"), h.p.class("muted").children("Break the wallet's pods on purpose and see who takes over, whether anything is lost, and that the data is still consistent.")),
      h.nav.class("links").attr("aria-label", "Other pages of the lab").children(
        h.a.attrs({ href: "http://localhost:3000/d/crablet-overview/crablet?orgId=1&from=now-15m&to=now&refresh=5s&var-fresh=20", target: "_blank", rel: "noreferrer" }).children("Grafana ↗"),
        h.a.attrs({ href: "http://localhost:5173", target: "_blank", rel: "noreferrer" }).children("Processors ↗"),
        h.a.attrs({ href: "http://localhost:8081/api/wallets", target: "_blank", rel: "noreferrer" }).children("Wallets ↗"),
        shown === null ? null : h.span.class("context").children(shown.context)
      )
    ),
    shown === null ? null : healthBanner(shown, h),
    model.notice === null ? null : h.p.class(model.notice.ok ? "notice" : "notice bad").attr("role", "status").children(model.notice.text),
    AsyncResult.matchWithError(state, {
      onInitial: () => h.p.class("muted").children("Loading..."),
      onError: (problem) => h.p.class("notice bad").attr("role", "alert").children(describeProblem(problem)),
      onDefect: (defect) => h.p.class("notice bad").attr("role", "alert").children(`The page failed: ${String(defect)}`),
      onSuccess: ({ value }) => content(model, value, h)
    })
  );
};

// THE PAGE

export const initialModel: Model = {
  notice: null,
  load: { interval: "5", min: "10", max: "1000", wallets: "200", filled: false },
  run: { selected: ["kill-views-leader"], minutes: "5", interval: "30", hold: "20", verifyAfter: true },
  confirmingClear: false,
  leaders: null,
  changes: []
};

const send = (path: string, payload: unknown, label: string) => Send.make({ path, body: JSON.stringify(payload), label });

// The tick calls nothing itself: it asks for the query to be read again.
export class RereadState extends Command.Service<RereadState>()("chaos/RereadState", { invalidates: () => [ReadState] }) {
  static readonly layer = this.toLayer(() => Effect.succeed(Component.noop));
}

// A tick of the page's own, not the query's `refetchInterval`: that pauses while the tab is hidden or the browser is offline, and a leader change must be
// seen while you look at Grafana, or while the laptop has no network (the lab is local).
export const refreshEvery = "2 seconds";
const ticks = Subscription.make("ticks", Stream.tick(refreshEvery).pipe(Stream.map(() => Message.Ticked())));

// The page with what it needs still open: `ReadState`, `RereadState` and `Send`. `entry.ts` provides them.
export const ChaosLab = Html.component({
  name: "ChaosLab",
  model: Model,
  message: Message,
  queries: {
    state: {
      query: ReadState,
      args: () => ({}),
      // each read of the state goes through `update` too: the leaders are compared with the last read, and the load form is filled once
      onChange: (result) => (AsyncResult.isSuccess(result) ? Message.SawState({ state: result.value }) : undefined)
    }
  }
}).make({
  init: () => initialModel,
  update: {
    // Reading again would restart a read in flight, so a read slower than the tick would never finish.
    Ticked: ($) => ($.queries.state.waiting ? $.model : $.run(RereadState.make())),
    SawState: ($, { state }) =>
      $.evolve({
        leaders: state.leaders,
        changes: (changes) => [...leaderChanges($.model.leaders, state.leaders, state.now), ...changes].slice(0, 12),
        load: (load) =>
          load.filled ? load : { interval: String(state.load.intervalSeconds), min: String(state.load.minCommands), max: String(state.load.maxCommands), wallets: String(state.load.wallets), filled: true }
      }),
    SucceededSend: ($, { ok, text }) => $.evolve({ notice: { ok, text } }),
    FailedSend: ($, { label, problem }) => $.evolve({ notice: { ok: false, text: `${label}: ${describeProblem(problem)}` } }),

    ChangedLoad: ($, { field, value }) => $.evolve({ load: (load) => ({ ...load, [field]: value }) }),
    ClickedStartLoad: ($) => {
      const request = parseLoad($.model.load, true);
      return typeof request === "string" ? $.evolve({ notice: { ok: false, text: request } }) : $.evolve({ notice: null }).run(send("/api/load", request, "Start the load"));
    },
    ClickedPauseLoad: ($) => {
      const request = parseLoad($.model.load, false);
      return typeof request === "string" ? $.evolve({ notice: { ok: false, text: request } }) : $.evolve({ notice: null }).run(send("/api/load", request, "Pause the load"));
    },
    ClickedApplyLoad: ($) => {
      const state = $.queries.state;
      const request = parseLoad($.model.load, AsyncResult.isSuccess(state) ? state.value.load.running : false);
      return typeof request === "string" ? $.evolve({ notice: { ok: false, text: request } }) : $.evolve({ notice: null }).run(send("/api/load", request, "Apply the load settings"));
    },

    ToggledScenario: ($, { id }) => $.evolve({ run: (run) => ({ ...run, selected: run.selected.includes(id) ? run.selected.filter((s) => s !== id) : [...run.selected, id] }) }),
    ChangedRun: ($, { field, value }) => $.evolve({ run: (run) => ({ ...run, [field]: value }) }),
    ToggledVerifyAfter: ($) => $.evolve({ run: (run) => ({ ...run, verifyAfter: !run.verifyAfter }) }),
    ClickedStartRun: ($) => {
      const request = parseRun($.model.run);
      return typeof request === "string" ? $.evolve({ notice: { ok: false, text: request } }) : $.evolve({ notice: null }).run(send("/api/run", request, "Start the run"));
    },
    ClickedStopRun: ($) => $.evolve({ notice: null }).run(send("/api/run/stop", {}, "Stop the run")),
    ClickedPauseRun: ($) => $.evolve({ notice: null }).run(send("/api/run/pause", { paused: true }, "Pause the run")),
    ClickedResumeRun: ($) => $.evolve({ notice: null }).run(send("/api/run/pause", { paused: false }, "Resume the run")),

    ClickedKill: ($, { pod }) => $.evolve({ notice: null }).run(send("/api/kill", { pod }, `Kill ${pod}`)),
    ClickedVerify: ($) => $.evolve({ notice: null }).run(send("/api/verify", {}, "Verify")),
    ClickedClear: ($) => $.evolve({ confirmingClear: true }),
    CancelledClear: ($) => $.evolve({ confirmingClear: false }),
    ConfirmedClear: ($) => $.evolve({ confirmingClear: false, notice: null }).run(send("/api/reset", { confirm: true }, "Clear the database"))
  },
  subscriptions: () => [ticks],
  head: () => [Head.title("Chaos lab")],
  view: (h, model) => page(h, model, h.queries.state)
});
