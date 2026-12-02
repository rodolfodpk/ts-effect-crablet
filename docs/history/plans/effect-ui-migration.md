# Plan: move the three pages from Foldkit 0.x to Effect UI

**Status:** accepted (2026-12-02): the four decisions below were taken as recommended. Phase 0 (Effect 4.2.0) in progress.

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

### 1. Spike (0.5 day, scratch directory, nothing committed)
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

### 2. `tools/chaos-ui` (0.5 day)
First, because it imports nothing from `@crablet/*` and has one test file. `FetchState` becomes a query (refetched after each `Send`); `Send` a
`Command.Service`; the "clear the database" confirmation stays a Model flag (or `AlertDialog`, decision 3). `page.test.ts` rewritten as Stories and Scenes
with the same cases. Foldkit removed from its `package.json`.

### 3. `tools/processors-admin-ui` (1 day)
The processors list and the event pages become queries; auto refresh a refetch interval that pauses during an action; Pause / Resume / Reset Commands that
invalidate the list. `problems.test.ts` and `api-base-url.test.ts` kept (they test `api.ts`, which barely changes). The integration test per decision 2.

### 4. `examples/course-enrolment-ui` and tutorial step 5 (1.5 days)
The course list and the lookup become queries, the SSE feed a stream query that invalidates them (debounced, reconnecting, the feed state still shown);
define and subscribe `Command.Service`s; the marker read after a write and the "just written, the seat map has not caught up" message kept (they are the
point of the page); `Validation` for the forms. Then `docs/tutorial/05-a-page-that-uses-it.md` rewritten on the new code (its tested blocks and the sync test
must pass), with the integration test per decision 2.

### 5. Close (0.25 day)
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

To be filled in by each phase.
