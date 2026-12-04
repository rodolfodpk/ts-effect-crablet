# ADR-0058: The pages are built with Effect UI

## Status

**Accepted** (2026-12-02, the maintainer's decisions, each as recommended in the [migration plan](../history/plans/effect-ui-migration.md)). Built: the
three pages, `tools/chaos-ui`, `tools/processors-admin-ui` and `examples/course-enrolment-ui` (with tutorial step 5), are on `effect/ui`; `foldkit` and
`@effect/platform-browser` are gone from every `package.json` and from `bun.lock`.

## Context

The repository has three web pages: the chaos lab's page, the processors admin page and the course-enrolment page that tutorial step 5 walks through.
They were written with [Foldkit](https://foldkit.dev), an Elm-style framework on Effect (a Model, Messages, one `update`, Commands for side effects).

Effect 4.2.0 ships Effect UI (`effect/ui`), Foldkit's successor, inside `effect` itself. Foldkit's last release peers `effect ~4.1.0`, so after the move to
4.2.0 ([ADR-0009](0009-build-on-effect-4-pinned.md), addendum of 2026-12-02) bun installed a nested `effect@4.1.7` for it, so each page ran two copies
of Effect. Foldkit would not follow Effect's releases any more.

Every module of `effect/ui` is marked `@stability unstable`. This project is still experimental, and the maintainer accepted that.

## Decision

The pages are written with Effect UI, in the framework's own idiom:

1. **Reads are queries, writes are Commands.** A page's fetched data is not in its Model: each read is a `Query.Service` (or a `Query.InfiniteService` for
   a list read page by page), and the Model holds only what to read, its args. A write is a `Command.Service` that ends in a message; a write that
   changes what a read shows names that query in `invalidates`. Each query and Command captures the HTTP client when its Layer is built, so a page's
   requirements (`R`) list exactly its queries, its Commands and its services, and `entry.ts` provides them and the browser's HTTP client. A type test
   per page pins that.
   - The course page drives its reads by their args: after a write the args carry the write's marker (read your own
     writes, [ADR-0015](0015-read-consistency-by-marker.md)), a ping from the live feed asks for a plain read, and a read number makes a repeated
     read a new one. Its list is the exception: new args are a new list, held from its first page, so a ping invalidates a list that is already read
     plainly (Effect UI reads again as many pages as it holds, one request each) and changes the args only of one that is a write's read-back.
   - A read in flight is abandoned when its query's args change, and restarted when it is invalidated. So what reads on its own (a ping, a tick) waits:
     a tick does nothing while a read is in flight, and a ping that finds one is owed a read after it. A write's read-back is never replaced by a ping's.
   - What must run while the tab is hidden, or be switched from the Model, is a tick Subscription and not the query's `refetchInterval`, which pauses
     while hidden or offline and belongs to one cache entry. What identifies a read (a session, a filter) is in its args, so one is never shown as another.
   - A long-lived source (the course page's live feed) is a service read by a Subscription, so a test can give the page a feed of its own.
2. **The tests use the framework's harness.** Stories drive `update`, scenes drive the real view (`effect/ui/testing`, under `bun test`). The integration
   tests mount the real page on `TestHost` with `HtmlPlay` (no DOM, under `node --test`), with its real queries and Commands over a real
   `FetchHttpClient`, against the real application on Postgres. What only shows with a real
   cache (a slow read, a feed that pings, a refusal kept from before) is played the same way with a fake server, under `bun test`. They replace the drivers each page kept by hand. Real I/O is outside the test
   scheduler, so each check is retried until it holds.
3. **The kit (`effect/ui/kit`) only where it replaces code we wrote.** The pages are examples of Crablet's API, not of the kit. None uses it today: the
   one candidate, the chaos page's confirm step, stayed a Model flag as small as the kit's dialog would have been.
   - Components come only from Effect's official library, `effect/ui` and its kit (the maintainer's decision, 2026-12-03): no third-party component
     library, and no Foldkit.
4. **Forms use `Validation`**, with the field rules as before; a field that holds only whitespace is empty (`isEmpty`).

## Consequences

- One copy of Effect per page, the same one the server code uses.
- The pages track Effect's releases: moving `effect` moves them (ADR-0009's pinning applies to `effect/ui` too). An unstable module can change in a minor
  release; a page that breaks is fixed in the same commit that moves the pin.
- Behaviour a page left to the framework changes with it. A query keeps its last result on screen while it reads again (the
  admin page sets `dropPrevious`, and the course page hides its lookup's, where an old answer would mislead), and a focus reads stale queries again (the
  admin page's event log, which holds many pages, never goes stale).
- Tutorial step 5 teaches Effect UI's idiom (queries, Commands, a Subscription) to an adopter of Crablet. Its code blocks are taken from the tested files,
  as before.
- Server rendering, an optional spike under Foldkit ([API follow-ups](../history/plans/api-follow-ups.md), item G), would now use Effect UI's
  `HtmlServer` and `HtmlHydrate`. It is still not scheduled.
