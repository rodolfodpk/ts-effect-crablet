# Plan: move the three pages from Foldkit 0.x to Effect UI

**Status:** done (2026-12-02): the four decisions below were taken as recommended, and every phase is done. The decision is recorded in [ADR-0058](../../adr/0058-the-pages-are-built-with-effect-ui.md).

## Context

Foldkit, the framework of the three pages in this repository, became **Effect UI** and ships inside `effect` from **4.2.0** (2026-12-02):
`effect/ui` (components, Commands, queries, routing, validation, shared state), `effect/ui/html` (HTML builders, the browser host and router, server
rendering), `effect/ui/kit` (unstyled, accessible components), and `effect/ui/testing` / `effect/ui/html/testing` (`Story`, `Scene`, `Play`). The 4.2 release
notes say the API "is unstable and may change in minor releases".

Foldkit's own position: "We no longer recommend starting new projects with Foldkit 0.x"; 0.x gets critical fixes only "until Effect UI ships with an upgrade
guide", and the move "will be an upgrade, not a rewrite", with API changes "some of them substantial". **There is no upgrade guide yet** (checked
2026-12-02: none on ui.effect.website, effect.website, the Foldkit blog or in the Effect repository).

Two facts force the move rather than leave it optional:
- **Foldkit 0.171.1 (the latest) peers `effect ~4.1.0`.** With the repository on 4.2.0, bun installs a nested `effect@4.1.7` (and
  `@effect/platform-browser@4.1.7`) for Foldkit alone, so each page runs two copies of Effect. Typecheck, unit and integration tests stay green on 4.2.0, but a
  value crossing between the copies is the kind of thing a unit test does not see. That state should be short.
- Every future Effect bump (ADR-0009) would wait on a Foldkit release that may not come.

The project is experimental, so the unstable API is not a reason to wait: the pages follow it, as they followed Foldkit 0.x.

## What exists (verified 2026-12-02)

| Page | Lines (src + test) | Uses from Foldkit | Talks to | Tests |
|---|---|---|---|---|
| `tools/chaos-ui` | ~780 | `Runtime.makeApplication`, `Command.define` (2), `AsyncData` (server state in the Model), `Subscription.make`, `foldkit/html`, `Http.layer` | the lab server (`server/server.ts`), no `@crablet/*` import | `page.test.ts` (Story / Scene) |
| `tools/processors-admin-ui` | ~600 + tests | the same, plus a polling Subscription (`Stream.tick("5 seconds")` while auto refresh is on) | `@crablet/processors-http` (typed client) | `page.test.ts`, `problems.test.ts`, `api-base-url.test.ts`, an integration test against the wallet app on Postgres |
| `examples/course-enrolment-ui` | ~750 + tests | the same, plus `foldkit/fieldValidation` and an SSE Subscription (`/api/views/changes`, debounced, reconnecting) | `@crablet/commands-http` and the course API definition | six unit test files, an integration test that drives the page's `update` and Commands against the real course app |

Shared shape: `defineMessageUnion` Messages, an `update` returning `{ model, commands }`, `Command.define(..., Http.layer)`, results kept in the Model as
`AsyncData` (`Idle` / `Loading` / `Success` / `Failure`), tests in `bun:test` with `foldkit/test` (Story, Scene), integration tests in `node:test` that set
`globalThis.location` and run the page's own Commands (see `foldkit-ui-example.md`, phase 4).

What Effect UI changes, from its guides (`ai-docs/src/90_ui` in Effect-TS/effect):
- **A component**, not an application: `Html.component({ name, props, model, message, events }).make({ init, update, view })`, mounted with
  `BrowserHost.mount(...)` and `Layer.launch`. `update` is one handler per Message tag, `($, msg) => $.evolve({...}).run(SomeCommand.make(...))`.
- **Messages** with `UiSchema.TaggedEnum`. **Commands** are services: `Command.Service<...>()(name, { args, success })` with a `toLayer`, provided with
  `Component.provide`. The page's HTTP client comes from a platform Layer (`FetchHttpClient.layer`) at the entry, not from `Http.layer` inside each Command.
- **Fetched data lives in queries, not in the Model**: a component declares `queries`; the runtime fetches, caches and refetches them (`Query.Service`, a
  `RefetchInterval`, `Query.StreamService` for server-pushed data). There is no `AsyncData` in the Model.
- **Forms**: `Validation` derives each field's errors from form state in the Model (replaces `foldkit/fieldValidation`).
- **Views**: `h.div.class(...).children(...)` chains instead of `h.div([attrs], [children])`; `h.isRunning(Command)` for pending state.
- **Tests**: `Story` (drive `update`, resolve Commands by hand), `HtmlScene` (the real view, queried by role, no DOM), `HtmlPlay` (mount on `TestHost` with
  real Commands over test Layers, `TestClock`). The installed `effect/ui/testing` imports no test runner.
- Needs `strict` and `exactOptionalPropertyTypes`, which every tsconfig here already has.

## Decisions (taken by the maintainer, 2026-12-02, each as recommended)

1. **Fetched data in queries or in the Model.** (a) The idiomatic way: reads become queries (the admin page's polling becomes a refetch interval, the
   course page's SSE a stream query), writes stay Commands. Tests of reads move from Stories on the Model to Scenes with `loaded` results. (b) Keep `AsyncData`
   in the Model and fetch with Commands, as today: a smaller diff, but against the framework's grain and its devtools. **Recommendation: (a)**; it is what an
   adopter reading the tutorial should copy.
2. **The integration tests.** (a) Keep the hand-written driver (feed a Message, run the Commands it returns) over the new `update`/`Command.Service` shapes.
   (b) Replace it with `HtmlPlay` on `TestHost`, real Commands over a real `FetchHttpClient` against the real server. **Recommendation: (b) if the spike shows
   `HtmlPlay` runs under `node:test` without a DOM**; it removes a driver we maintain and tests queries too, which (a) cannot.
3. **`effect/ui/kit`.** Use its components (a confirm `AlertDialog` for the chaos page's "clear the database", `Field`/`Form` for the course forms) or keep
   plain elements. **Recommendation: plain elements first, kit only where it replaces code we wrote** (the confirm step); the pages are examples of the API,
   not of the kit.
4. **One PR per page, or all three at once.** **Recommendation: one per page** (below); the two copies of Effect last until the third is merged.

## Phases (each ends with `bun run typecheck`, `bun run test:unit`, `bun run test:integration` green, the type-escape counts not grown, and the page used once in a browser; one PR each)

### 0. Effect 4.2.0 (ready)
Branch `chore/effect-4.2.0`: every `effect` / `@effect/*` at 4.2.0, no code change; tsc, 1531 unit and 581 integration tests green. Before merging: open the
three pages in a browser (each runs Foldkit on its nested Effect 4.1.7) and check they load, read and write. An ADR-0009 addendum records the bump and the
nested copy. If a page breaks on the two copies, this phase merges with phase 2 for that page.

### 1. Spike (0.5 day, scratch directory, nothing committed) - DONE, see "Results"
Answer, and record here:
- (a) `Story` and `HtmlScene` under `bun:test`; `HtmlPlay` under `node:test` with no DOM (decision 2).
- (b) The derived `HttpApiClient` (`@crablet/processors-http`, the course API) inside a `Command.Service` and a `Query.Service`, with `FetchHttpClient.layer`
  at the entry: does `R` come out exact, with no cast (CLAUDE.md rule 1)? Today `runCommand` in the course page holds one documented escape; does it stay,
  move or go?
- (c) A query with a refetch interval switched on and off from the Model (the admin page's auto refresh), and a `Query.StreamService` over the SSE feed with
  the reconnect the course page has today.
- (d) `Validation` against the course page's rules (required, capacity a positive integer) and how a server refusal is shown (`reject`).
- (e) The Vite build: bundle size against today's, and no Node module pulled in (the browser-safe tests stay).
- (f) Relative URLs: does the integration test still need `globalThis.location`, or does `HtmlPlay` take a base URL?

### 2. `tools/chaos-ui` (0.5 day) - DONE, see "Results"
First, because it imports nothing from `@crablet/*` and has one test file. `FetchState` becomes a query (refetched after each `Send`); `Send` a
`Command.Service`; the "clear the database" confirmation stays a Model flag (or `AlertDialog`, decision 3). `page.test.ts` rewritten as Stories and Scenes
with the same cases. Foldkit removed from its `package.json`.

### 3. `tools/processors-admin-ui` (1 day) - DONE, see "Results"
The processors list and the event pages become queries; auto refresh a refetch interval that pauses during an action; Pause / Resume / Reset Commands that
invalidate the list. `problems.test.ts` and `api-base-url.test.ts` kept (they test `api.ts`, which barely changes). The integration test per decision 2.

### 4. `examples/course-enrolment-ui` and tutorial step 5 (1.5 days) - DONE, see "Results"
The course list and the lookup become queries, the SSE feed a stream query that invalidates them (debounced, reconnecting, the feed state still shown);
define and subscribe `Command.Service`s; the marker read after a write and the "just written, the seat map has not caught up" message kept (they are the
point of the page); `Validation` for the forms. Then `docs/tutorial/05-a-page-that-uses-it.md` rewritten on the new code (its tested blocks and the sync test
must pass), with the integration test per decision 2.

### 5. Close (0.25 day) - DONE, see "Results"
- `foldkit` gone from every `package.json` and from `bun.lock`; no nested `effect` left (`grep '"foldkit/' bun.lock` is empty).
- Docs that name Foldkit: `docs/tutorial/README.md`, `docs/concepts/c4-examples.md` (three containers), `docs/reference/README.md`, `docs/reference/http.md`,
  `docs/guides/build/expose-a-command-over-http.md`, `CONTRIBUTING.md`, the comments in `packages/commands-http/src/ClientErrors.ts` and its browser-safe test,
  the three pages' READMEs. ADRs 0009, 0011, 0013 and 0020 keep their text (they are records); 0009 gets the addendum.
- `ROADMAP.md`: "Server rendering of the Foldkit pages" becomes Effect UI's `HtmlServer` (still optional).
- An ADR: "the pages are built with Effect UI" (why, the unstable API accepted, decisions 1-3).
- This plan's results section filled in, and its row in `README.md` marked done.

## Risks

- **The API moves in a 4.x minor.** Each Effect bump may now touch the pages. Accepted: the versions are pinned (ADR-0009) and the bump is one PR with the
  full suite.
- **An upgrade guide arrives mid-way** and says something different. Read it at the start of each phase.
- **The spike finds a blocker** (tests need vitest, `R` cannot be exact without a cast, no SSE story). Then this plan stops at phase 1 and the finding goes to
  the maintainer with options.

## Results

### Phase 0 (2026-12-02)
Typecheck clean, 1531 unit and 581 integration tests green on 4.2.0. In a browser, on Foldkit's nested `effect@4.1.7`, nothing broke:
- the course page defined a course, subscribed a student, read back with the marker, and its list followed over SSE;
- the admin page listed, paused and resumed a processor against the wallet app;
- the chaos page rendered (no lab behind it).

No console errors.

### Phase 1, the spike (2026-12-02)
A cut-down admin page in an untracked `tools/effect-ui-spike`, deleted afterwards. It has the processors list as a query with switchable polling and Pause as a `Command.Service`, both over the client derived from `@crablet/processors-http`.

- **(a) Tests.**
  - `Story` and `HtmlScene` run under `bun:test` with no vitest: `Effect.runPromise(Effect.scoped(Story.make(...)))`. A Command left unresolved fails the end check, as a negative control.
  - Each story must give every query a result first (`s.loaded("processors", [...])`, typed by the query's Schema), or the next step throws. That is stricter than Foldkit, and useful.
  - `HtmlPlay` runs under `node:test` with no DOM.
- **(a, f) `HtmlPlay` against a real server needs one helper.** A Play's steps settle the test scheduler, but a real `fetch` runs outside it. A step therefore reads the tree before the answer arrives, and `TestClock` makes `Schedule`-based retries instantaneous. Six lines fix it: retry the step with `Effect.catchCause`, wait 50 ms of real time with `setTimeout`, and call `TestHost.settle` before the next try. With it, the Play listed the processors, paused one, and saw the list refetched with the new status (the server log shows list, pause, list). A wrong expected text fails after 5 s. **No `globalThis.location`:** the base URL goes on the HTTP client (`HttpClient.mapRequest(HttpClientRequest.prependUrl(base))`).
- **(b) `R` is exact, with no cast.**
  - `Component.Requirements` of the bare component is `ListProcessors | PauseProcessor`. After `Component.provide(layers)` it is `HttpClient`. A type equality pins both, and a wrong one fails to compile.
  - The fetchers capture `HttpClient` when their Layer is built (`toLayer` + `Effect.provideService`), so `api.ts` is reused unchanged, and its one escape (`import.meta.env`) stays as it is.
  - `Query.Service` requires `staleTime`. A Command's `invalidates` is a function of its args, not an array.
- **(c) Polling.** `refetchInterval: (_, { poll }) => poll ? "5 seconds" : undefined` with `poll` taken from the Model in the query's args. In the browser, a processor resumed out of band showed within 5 s. With the box unticked, a pause out of band did not show. Each value of `poll` is its own cache entry, which is harmless here.
- **(c) SSE, designed and not run.** An `effect/ui` `Subscription` keeps today's `reconnecting(seatMapChanges())` stream and its messages (`ReceivedSeatMapPing`, `LostSeatMapFeed`). On a ping, `update` runs a Command whose `invalidates` names the list and lookup queries. The invalidation half ran in the spike; the SSE half is phase 4's to prove.
- **(d) Forms, from the guide, not run.** `Validation.make({ field: { required, rules: [[predicate, message]] } })` with its `State` in the Model covers "required" and "capacity a whole number, 1 or more". Phase 4 checks whether `required` treats whitespace as empty, which `isBlank` does today.
- **(e) The build.** 373 kB (130 kB gzip) for the spike, against 400 kB (135 kB gzip) for today's whole admin page, which also has the events tab. No `node:` module in the bundle.
- **`BrowserHost.mount`** worked in Chrome against the wallet app through the Vite proxy.

No blocker: phase 2 can start.

### Phase 2, `tools/chaos-ui` (2026-12-02)
- **The read is a query, the write a `Command.Service`.** `ReadState` (no args, `staleTime` 0, `refetchInterval` 2 s) replaces `FetchState` and the tick Subscription; `Send` replaces the Foldkit Command and `invalidates` `ReadState`, so each action is followed by a read with no message for it. `AsyncData` and `ServerState` are gone from the Model.
- **What the page derives from successive reads stays in the Model**, through the query entry's `onChange`: each Success sends `SawState`, whose `update` compares the leaders with the last read (the "Leader changes" list) and fills the load form once. `ClickedApplyLoad` reads the state from `$.queries`. A read that comes back with only its `waiting` flag changed sends `SawState` again with the same state, which changes nothing.
- **The confirm step stays a Model flag** (decision 3): an `AlertDialog` would not replace code we wrote, only the three lines of the flag.
- **`R` is pinned.** `test/requirements.types.ts`: the bare page needs `ReadState | Send`; `ChaosLabLive` (the page with their Layers, in `entry.ts`) needs only `HttpClient`, which `FetchHttpClient.layer` gives. Both equalities and the `@ts-expect-error` bite.
- **Tests.** The 18 tests became 24: the pure functions' tests unchanged; the Stories on `Story.make` with `loaded("state", ...)`, `expectExact(Send)`, the issued args and `invalidates`, `resolve`; Scenes on `HtmlScene` that type in the load form, click Kill and the clear confirmation. Three deliberate breaks (no `invalidates`, no confirm step, no `onChange`) each fail a test. A story that ends with the query unloaded fails ("has no result"), so the first test keeps it pending explicitly.
- **Type escapes:** test 18 → 4 (the scene matchers' `as never` / `as any` are gone); src unchanged (3, in `api.ts` and `contract.ts`).
- **Dependencies:** `foldkit` and `@effect/platform-browser` out of `tools/chaos-ui/package.json` (`FetchHttpClient` is in `effect/http`).
- **Build:** 340 kB (119 kB gzip); no `node:` import (the one match is `effect`'s guarded `getBuiltinModule` lookup).
- **In Chrome**, against a throwaway stand-in for the lab server (no kind cluster): the page rendered, Kill and Start the run each sent their request and were followed by a read, the views leader change was listed, the run controls switched to Stop / Pause; no console error.
- **Corrected after a code review:** the query's `refetchInterval` pauses while the tab is hidden or the browser is offline, so a leader change that reverted
  meanwhile was lost. A tick Subscription is back: it runs `RereadState`, which only invalidates `ReadState`, and does nothing while a read is in flight
  (an invalidation restarts it, so a read slower than the tick would never finish). `test/polling.test.ts` plays the page hidden and offline with a slow read.
  The bare page now needs `ReadState | RereadState | Send`.
- **Found, not changed (it predates the migration):** with the lab server stopped, Vite's proxy answers 500 and the page says the answer "does not match the contract" instead of "not reachable" (`api.ts` decodes any status). Phase 0 saw the same on Foldkit.

### Phase 3, `tools/processors-admin-ui` (2026-12-02)
- **Two reads, two writes.**
  - `ListProcessors` is a query with args `{ token, poll }`; it is off while disconnected.
  - `ListEvents` is a `Query.InfiniteService`: "More" is `$.loadMore`, and a Search with the same filter is `$.reset`, which reads the list again from its first page. A new filter is a new list.
  - `ActOnProcessor` (Pause, Resume, Reset) is a `Command.Service` that invalidates the list.
  - `RereadProcessors` (the Refresh button) has no call of its own, only the invalidation; its success is `Component.noop`.
  - `AsyncData`, the `processors` / `events` / `loadingMore` fields and the tick Subscription are gone from the Model.
- **Auto refresh no longer pauses during an action** (the plan said it would). The pause was there so a timed read could not overwrite an action's result. With the cache, the action's invalidation always leaves a read owed after it, so the last read follows the action.
  - `poll` is `autoRefresh && tab === "processors"`.
  - Each value of `poll` is its own cache entry, so switching the box or the tab costs one read.
- **A 401** on either read (or on a next page of the log) reaches `update` through the query entries' `onChange` (`RefusedToken`), and ends the session as before.
- **One action at a time** stays a Model field (`acting`), as a pure `startAction` over the Model. A helper over `$` would have needed a hand-written type for it.
- **`R` is pinned** in `test/requirements.types.ts`:
  - the bare page needs `ListProcessors | ListEvents | ActOnProcessor | RereadProcessors`;
  - once provided, it needs only `HttpClient`;
  - all three checks bite.
- **Unit tests: 24 became 23.**
  - "A refresh keeps the list on screen" is gone: a query keeps its last Success while it reads again, so that is now the framework's behaviour.
  - Stories cover the token, the refresh, the actions and the confirmation, and the event log (`loaded`, `loadedMore`, `loadFailed`).
  - `reset` is checked on the step `update` returns (`.lists`), because a story records it but does not show it.
  - Disabled queries appear in `queryInfo` with `args: undefined`, so the tests filter them.
  - Each of four deliberate breaks fails a test: no `invalidates`, no 401 handling, no one-at-a-time guard, no re-read on the same search.
- **Integration test (decision 2): the hand-written driver is gone.**
  - `HtmlPlay` plays the real page on `TestHost` against the real wallet app: type the token, click, read the rows.
  - The HTTP client prepends the app's base URL, so `globalThis.location` is no longer needed.
  - Each check is retried until it holds (the spike's `eventually`).
  - The pause test switches auto refresh off first, so the list changes only through the invalidation; without `invalidates` it fails.
  - "An action on a processor that is not there" has no button to click, so it became a call-level check against the same app (`actCall` → `NotFound` → the page's sentence).
  - Six tests, as before.
  - `problems.test.ts` and `api-base-url.test.ts` are unchanged.
- **Corrected after a code review** (what the bullets above say of `poll` and of the reset no longer holds):
  - auto refresh is a tick Subscription that runs `RereadProcessors` unless a read is in flight; with `poll` in the args each value had its own cached
    list, and an old one was shown on switching;
  - the args of both reads carry a session number: a 401 kept in the cache disconnected a later connection with the same token before it asked. An action's
    answer carries it too, and one from an earlier session is ignored;
  - the event log is read only on its tab, when it opens and for each search (always from the first page), never on focus; another filter's events are
    not left on screen (`dropPrevious`);
  - Reset in the dialog is disabled while another action is in flight.
  - `test/cache.test.ts` plays the page with a real query cache and a fake application.
- **Type escapes:** test 18 → 2, src unchanged (1).
- **Dependencies:** `foldkit` and `@effect/platform-browser` removed.
- **Build:** 394 kB (137 kB gzip), against 400 kB (135 kB) on Foldkit. No `node:` import.
- **In Chrome**, against the wallet app on a throwaway Postgres:
  - connected with a token and listed the 6 processors;
  - Pause showed its notice and the list re-read itself to "1 paused"; Resume brought it back;
  - the Events tab; after a wallet was opened out of band, Search with the same filter showed the 4 new events;
  - no console error.

### Phase 4, `examples/course-enrolment-ui` and tutorial step 5 (2026-12-02)
- **Two reads, two writes, one feed.**
  - `ListCourses` is a `Query.InfiniteService` (More is `$.loadMore`); `GetCourse` is a query, off until something is looked up.
  - `DefineCourse` and `SubscribeStudent` are `Command.Service`s that end in a Succeeded or Failed message, as before. They invalidate nothing.
  - The live feed is a `SeatMapFeed` service (its Layer captures the HTTP client and keeps `reconnecting(seatMapChanges())` with the 150 ms debounce), read
    by a Subscription that sends `ReceivedSeatMapPing` / `LostSeatMapFeed`. A test gives the page a quiet feed of its own.
  - `AsyncData`, the Fetch Commands and their messages are gone; the Model holds each query's args, and the writes' results as `Idle | Working | Done | Failed`.
- **A read is driven by its args, not by invalidation (the plan said a ping would invalidate).** Each query's args carry the consistency (`consistentWith`,
  `eventual`) and a read number. After a write, `update` sets them to the write's marker (or `latest`, or `eventual` with the box unticked), so the
  read-back is the marker read it always was. A ping sets them to a plain read with a new number. Invalidation would have read again with the current args,
  which may carry a write's marker or `eventual`; the page's rule is that a ping is a hint and reads without either. The read number also makes looking the
  same course up again, or applying the same filter again, a new read instead of the cached answer.
- **"Not in the seat map yet" stays**, now worked out in the view (`lookupProblem`) from the query's error and `justWrote`.
- **Behaviour that changed, small:**
  - a ping now also re-reads a lookup that failed (the old page re-read only one that succeeded), so "not caught up yet" corrects itself once the seat
    map has the write; the tutorial's "things to try" says so;
  - a list read again keeps the old list on screen until the new one arrives (the framework's default), where the old page showed "Loading courses...";
  - a lookup, or a write's read-back, shows "Working..." and never the course before it;
  - "More" reads with the same consistency as the first page (the old page sent none).
- **Corrected after a code review: a ping waits for what is being read.** Changing a query's args abandons the read in flight, so pings faster than the reads
  left none to finish, a ping during a write's read-back replaced it with a read without the marker while the page still said "with this write's marker",
  and (with `dropPrevious`) the course turned to "Working..." at each ping. Invalidating, as the plan had it, would not have helped: it restarts a read in
  flight too. A ping that finds something being read now sets `owed`, and each query's `onChange` (`SettledRead`) does the one read owed once nothing is
  in flight. `refreshing` (a ping asked for this read) keeps the course on screen. Reads numbered by args are entries of their own, so
  `idleTimeToLive` is 0. The tests had a quiet feed, which could not show this; `test/pings.test.ts` plays the page with a feed faster than its reads.
- **Found in Chrome, then fixed: "Loading..." flickered under the list at each ping.** A list kept on screen while its args change says its next page is
  loading, whether or not it has one. The page remembers whether it had one (`hasMore`) and shows that. A "More" clicked meanwhile would have been dropped
  (nothing is held at the new args yet), so it is remembered (`moreOwed`) and asked for before a ping's read.
- **Validation:** `Validation.make` with `isEmpty: isBlank`, so whitespace alone is "Required." as before; `mode: "onChange"` shows a field's result once
  it was edited, every field after a tried submit.
- **`R` is pinned** in `test/requirements.types.ts`: the bare page needs `ListCourses | GetCourse | DefineCourse | SubscribeStudent | SeatMapFeed`; once
  provided, only `HttpClient`; the `@ts-expect-error` (the feed is a requirement of its own) bites.
- **Unit tests: 49 runs became 47.** Stories and scenes on the real page; the backoff and `reconnecting` tests are unchanged. Gone: two that checked the
  shape of `init`'s Commands and a success replacing a failure (now the query's). Each of eleven deliberate breaks fails a test (the marker dropped, a ping
  that reads nothing or skips the course, no "not in the seat map yet", whitespace accepted, untrimmed filter or id, no `dropPrevious`, a lost feed
  ignored, a click that opens nothing, the same filter answered from the cache); the last two needed a test each, added.
- **Integration test (decision 2): the driver is gone**, `HtmlPlay` plays the page against the real course app: ten tests, as before. A call-level
  check replaces the old "run the Command by hand" one (the client refuses capacity 0, naming the field). The two-tab test runs the real feed, and tab A
  writes through the client. The others use the quiet feed, because a ping would re-read what they look at.
- **Tutorial step 5** rewritten on the new code: Effect UI in place of Foldkit, reads as queries, the `#play` region in place of `#driver`; the sync test
  passes. `docs/tutorial/README.md` names Effect UI.
- **Type escapes:** test 18 → 1, src unchanged (1).
- **Dependencies:** `foldkit` and `@effect/platform-browser` removed. This was the last page on Foldkit, so `bun.lock` has no `foldkit` left.
- **Build:** 407 kB (141 kB gzip). No `node:` import (only Effect's guarded `getBuiltinModule` probe).
- **In Chrome**, against the course app on a throwaway Postgres (view held back 400 ms):
  - defined `math` (1 seat): read back with the marker, in the list and the lookup; `ann` subscribed (0 of 1 left); `bob` refused, "full";
  - box unticked, defined `physics`: "may be stale", then the lookup right once the feed pinged;
  - a second tab got `art` in its list without a reload;
  - spaces only: "Required." under both fields;
  - no console error from the page.

### Phase 5, close (2026-12-02)
- **No Foldkit left:** no `package.json` names `foldkit` or `@effect/platform-browser`, and `bun.lock` has neither (phase 4 removed the last of them).
- **Docs:** `docs/concepts/c4-examples.md` (the three containers), `docs/reference/README.md`, `docs/reference/http.md`,
  `docs/guides/build/expose-a-command-over-http.md`, `CONTRIBUTING.md` (the typecheck covers three pages, not two) and the comments in
  `packages/commands-http/src/ClientErrors.ts` and its browser-safe test name Effect UI or no framework. The tutorial and the three READMEs changed with
  their pages. ADRs 0011, 0013 and 0020 keep their text; 0009's 4.2.0 addendum says the nested copy is gone.
- **ROADMAP:** "Server rendering of the pages", still an optional spike, now with Effect UI's `HtmlServer` and `HtmlHydrate`; item G of the API follow-ups
  plan has an update saying the same.
- **ADR-0058**, "The pages are built with Effect UI": why, the unstable API accepted, decisions 1 to 3, and Validation for the forms. The kit is used
  nowhere: the one candidate (the chaos page's confirm step) stayed a Model flag.

### After the migration: a ping keeps the list's pages (2026-12-03)
- A ping changed the list's args, so the pages loaded with "More" were gone at the next ping (as on the old page). It now runs `RereadCourses`, a Command
  that invalidates `ListCourses`, which reads again as many pages as are held and swaps them in together. It keeps the args, so it may only do so when
  they are plain; a list that is a write's read-back gets plain args, as before.
- Still from the first page: a write's read-back (its marker changes the args) and the first ping after one.
- The cost: a ping with N pages open is N requests, one after the other.
