# processors-admin-ui

A small web page, written with [Effect UI](https://ui.effect.website) (`effect/ui`, in `effect` since 4.2), for the **processors admin API** ([`@crablet/processors-http`](../../packages/processors-http/README.md), [ADR-0020](../../docs/adr/0020-processors-admin-api.md)):
a table of an application's background processors (views, automations, outbox publishers) with their status, last error, cursor and how much waits for each, and **Pause**, **Resume** and **Reset** buttons;
and an **Events** tab that browses the event log (`eventsGroup`, [ADR-0050](../../docs/adr/0050-the-event-store-used-directly.md)): filter by types and tags, read on page by page with **More**, and open
a payload, which the application shows with its personal fields redacted.

It is **not tied to an application**. Its client is derived from the API's own definition (`processorsGroup`, `eventsGroup`), so it knows the routes, the response Schemas and the problems and nothing about wallets or courses: it works against any
application that mounts the group. `kind` and `id` are shown as the application named them. Like the [course page](../../examples/course-enrolment-ui/README.md) it has no cast: a problem the API gains and the page does not handle stops it compiling.

## Run it

Start an application with the admin API mounted. The wallet example mounts it when `WALLET_ADMIN_TOKEN` is set (and not otherwise):

```bash
WALLET_ADMIN_TOKEN=change-me node examples/wallet-example-app/src/index.ts
cd tools/processors-admin-ui
bun run dev        # the dev server proxies /admin to :8080 (ADMIN_API_URL or PORT to change it), so it needs no CORS
```

Open the page, type the token, **Connect**. The token is kept in the page's memory only (a reload asks again), is sent as `Authorization: Bearer`, and a `401` ends the session so the page asks for another.
`bun run build` makes a production build; `bun run typecheck` checks the types. To call the application on its own origin instead of through the proxy, set `VITE_API_URL` (the application then needs CORS for the page's origin).

## What the buttons do

- **Pause** stops a running processor handling events; **Resume** lets it carry on from its cursor.
- **Reset** (it asks first) clears the error count, sets the status to `ACTIVE` and resumes the processor. It is how a `FAILED` processor is restarted. **It does not move the cursor**, so no event is replayed or skipped, and the text of the last error stays (shown as history).
- The list refreshes every five seconds while connected on the Processors tab (untick the box to stop it), and after each action.

## Where things are

`src/main.ts` is the page: its two reads (the `ListProcessors` query, the `ListEvents` paged query), its writes (the `ActOnProcessor` Command, which invalidates the list), the Model,
Messages, `update` and `view`; `src/api.ts` is the client; `src/entry.ts` gives the page its Layers and the browser's HTTP client, and mounts it. The tests are in `test/`: stories on `update` and
scenes on the real view (`effect/ui/testing`), the error mapping, a type test of what the page needs, and `test/integration/` plays the real page (`HtmlPlay`, no browser) against the real
wallet example on Postgres (Docker).
