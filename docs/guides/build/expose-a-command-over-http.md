# Expose a command over HTTP

*Guide · developers · the [tutorial](../../tutorial/README.md) step 3 · 10 minutes*

[← All guides](../../README.md#build-tasks-while-writing-an-application)

You list the command's **contract** (its name, input Schema and domain errors) and get `POST /api/commands/<name>`, validated against the input, with every failure
documented in a generated OpenAPI description. No HTTP code is written per command. The example is the course app; [tutorial step 3](../../tutorial/03-an-http-api.md)
runs it with `curl`.

## 1. Declare the contract

Its own file, importing nothing that decides anything, so a browser can import it too: the module that declares the API, and a typed client, then
load `name`, `input` and `errors` without `decide`, the models or the events. The command spreads it in, so the input schema is written once. A contract
is optional: a command that is not a public API (an automation's command) writes `name`, `input` and `errors` inline.

<!-- file: examples/course-enrolment-app/src/slices/enrolment/enrolment.contract.ts#contracts -->
```ts
export const DefineCourseContract = defineContract({
  name: "define_course",
  input: Schema.Struct({ courseId: Schema.String, capacity: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
  errors: [CourseAlreadyDefined]
});

export const SubscribeContract = defineContract({
  name: "subscribe",
  input: Schema.Struct({ studentId: Schema.String, courseId: Schema.String }),
  errors: [CourseNotFound, CourseFull, StudentAtLimit, CourseWasCancelled]
});
```

Each error class carries a `kind` (`not_found`, `invalid`, `conflict`, `forbidden`); the API maps it to 404, 400, 409 or 403.

## 2. Build the command from the contract

Spread the contract into `defineCommand` and add the decision ([tutorial step 2](../../tutorial/02-postgres-and-the-second-rule.md)).

**Say how a repeat is recognised.** A client retries a request whose answer it lost, so the server refuses, when it starts, a command with no `idempotentBy`
([ADR-0034](../../adr/0034-a-repeat-must-be-the-same-request.md)):

- an effect that can happen many times (a deposit, a transfer): a query on a request id the client sends, `idempotentBy: (c) => DepositMade.where({ deposit_id: c.depositId })`.
  A repeat is `200` "already done"; the same id with a different body is `422` `IDEMPOTENCY_MISMATCH`;
- an effect that happens once per key (define course `math`, subscribe `ann` to it): `idempotentBy: byModel()`, and `decide` answers the repeat with `noop(...)`.
  It needs a model and takes no `consistency`: it decides under `strict()`, so a repeat racing the first request conflicts and reloads instead of appending too.

Either way a repeat answers with the earlier write's marker. Check the answer in a test with `assertRepeatHarmless(Command, input, history?)` from
`@crablet/commands/testing/Scenario`.

## 3. List the contracts

<!-- file: examples/course-enrolment-app/src/CourseApi.ts#expose -->
```ts
// The write API: one route per contract, POST /api/commands/<name>. A contract's declared `errors` are what the API presents
// (status from each error's kind) and documents; there is no HTTP code to write per command. This module imports only the
// CONTRACTS, never how a decision is made, so a browser can import it.
// Do not annotate this list (`ReadonlyArray<...>`): that forgets the contract names, and the API's type (and so a client derived
// from it) is typed per command only while the names stay literal.
export const courseContracts = [DefineCourseContract, SubscribeContract];
```

## 4. Give the server the commands

A missing or extra command does not compile.

<!-- file: examples/course-enrolment-app/src/CourseApp.ts#implementations -->
```ts
// The server's side of the contracts: the command built from each one. A missing or extra command does not compile, and one that was not
// built from its contract is refused when the layer is built.
const courseImplementations: Implementations<typeof courseContracts> = { define_course: DefineCourse, subscribe: Subscribe };
```

## 5. Serve it

`serveApi` (`@crablet/commands-http/ServeApi`) serves the whole API in one layer: the commands, your other groups (here the reads and the live feed), the
OpenAPI document and, when asked for, a documentation page and CORS. A group the API declares and you do not implement stays a requirement of the layer,
so it does not compile. Write each group against the API's own type (`HttpApiBuilder.group(api, "courseQueries", ...)`, `api: CourseApi`): its
handlers are then checked against their endpoints, and a hand-written endpoint fails with `problemOf(new CourseNotFound(...))`, typed from the error.
Provide what the groups need once, to the whole layer: the reads and the feed then share one view progress hub, one database `LISTEN`.

<!-- file: examples/course-enrolment-app/src/CourseApp.ts#serve -->
```ts
export const makeCourseApiLayer = (config: CourseAppConfig = {}) => {
  const basePath = (config.basePath ?? "/api/commands") as `/${string}`;
  const api = makeCourseApi(basePath);
  return serveApi(api, {
    commands: { contracts: courseContracts, implementations: courseImplementations, basePath },
    groups: [makeCourseQueryApiLive(api), makeCourseFeedApiLive(api, { views: [CourseSeatsView], maxLifetime: config.maxFeedLifetime })],
    openApiPath: config.openApiPath,
    docs: config.docs,
    cors: config.cors
  }).pipe(Layer.provide(config.viewProgressHub ?? ViewProgressHubLive));
};
```

## 6. Regenerate the description

The OpenAPI document is checked in ([`docs/api/`](../../api)) and a unit test fails if it is stale, so an API change shows up as a diff. CI also runs `bun run docs:api:breaking`, which compares it with the base branch and fails on a change that could break a client (a route, an answer or a response field removed or retyped; a new required request field), unless a commit of the change has a line that starts with `BREAKING:` saying what breaks ([ADR-0013](../../adr/0013-api-evolution-additive-vs-breaking.md)). In the course app:
`node scripts/generate-openapi.ts` from `examples/course-enrolment-app`. A command answers with a **marker**; a read that carries it sees that write
([tutorial step 4](../../tutorial/04-read-your-own-writes.md)). Reference: [`@crablet/commands-http`](../../../packages/commands-http/README.md).

## 7. Use it from a client

There are two kinds of client, and they are not promised the same things ([the comparison](../../reference/http.md#two-kinds-of-client)):

- **A TypeScript client of your own product** (an Effect UI page, a service in the same deployment) derives its client from the API definition, with `HttpApiClient.make(makeCourseApi())`
  and no codegen. A command is then typed per command: a misspelt payload field does not compile, and the call fails with exactly the problems that command declares. Read them with
  `matchDomainProblem` from `@crablet/commands-http/ClientErrors` (it imports nothing, so a page can bundle it): one handler per declared error, so a command that gains a declared
  error stops the page compiling until it is handled. [Tutorial step 5](../../tutorial/05-a-page-that-uses-it.md) builds one.
  These types are checked **when the client is built**. They do not replace compatibility on the wire: a page that is already deployed talks to a newer server like any other client.
- **Any other client** (curl, another language, another team, another product) reads `/openapi.json`: each command's input as JSON Schema, and every failure as `application/problem+json` with
  `errorType` and `fields`. [Tutorial step 3](../../tutorial/03-an-http-api.md) uses `curl`.

Between products, do not import another product's API definition to get its types: that couples the two deployments and hides the difference between the versions that are running.
Use the OpenAPI description, or messages.
