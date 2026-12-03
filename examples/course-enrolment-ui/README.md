# course-enrolment-ui

A small web page for the course-enrolment API, written with [Effect UI](https://ui.effect.website) (`effect/ui`, in `effect` since 4.2). It is the first real **client** of the
HTTP API: it builds a typed client from the same contracts as the server, sends the write's marker on its next read, shows domain refusals as typed problems, and
updates a second tab through the live-updates ping. [Tutorial step 5](../../docs/tutorial/05-a-page-that-uses-it.md) walks through it.

## Run it

Start the API first (see [course-enrolment-app](../course-enrolment-app/README.md)), then:

```bash
cd examples/course-enrolment-ui
bun run dev        # the dev server proxies the API, so it needs no CORS
```

`bun run build` makes a production build; `bun run typecheck` checks the types. To call the API on its own origin instead of through the proxy, set `VITE_API_URL`
(the API then needs its opt-in CORS).

Where it sits among the containers: [C4 models](../../docs/concepts/c4-examples.md#course-enrolment).

## Where things are

`src/main.ts` is the page: its two reads (the `ListCourses` paged query and the `GetCourse` query), its writes (the `DefineCourse` and `SubscribeStudent` Commands; `RereadCourses` is a ping asking for the list again), the live
feed (`SeatMapFeed`, a Subscription), the Model, Messages, `update` and `view`; `src/api.ts` is the client; `src/entry.ts` gives the page its Layers and the browser's HTTP
client, and mounts it. The tests are in `test/`: stories on `update` and scenes on the real view (`effect/ui/testing`), the error mapping, the reconnecting feed, a type test
of what the page needs, and `test/integration/` plays the real page (`HtmlPlay`, no browser) against the real course app on Postgres (Docker).
