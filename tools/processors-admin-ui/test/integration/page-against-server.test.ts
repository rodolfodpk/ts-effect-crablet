// Runs under Node (Testcontainers). The page against a REAL application (the wallet example, with its admin API mounted behind a token) on a real Postgres, without a browser.
//
// `HtmlPlay` mounts the real page on `TestHost` (no DOM) and plays it as a person would: type the token, click a button, read what is shown. Its queries and Commands are the real
// ones, over a real `FetchHttpClient` whose requests go to the application's base URL. A read or an action is real I/O, which a step does not wait for, so each check is retried
// until it holds (`eventually`). Nothing here is about wallets: the page only knows the admin API.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import type { Scope } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { PgClient } from "@effect/sql-pg";
import { Client } from "pg";
import { EventStoreLive } from "@crablet/eventstore";
import { CommandAuditStoreLive } from "@crablet/commands/CommandAuditStore";
import { CommandExecutorLive } from "@crablet/commands";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { startWalletAppForTest, type CoreServices, type RunningWalletApp } from "../../../../examples/wallet-example-app/test/support/startWalletAppForTest.ts";
import { applyAppMigrations } from "../../../../examples/wallet-example-app/test/support/applyAppMigrations.ts";
import { ActOnProcessor, ListEvents, ListProcessors, ProcessorsAdmin, RereadProcessors, describeProblem } from "../../src/main.ts";
import { actCall, problemFromError } from "../../src/api.ts";
import { ProcessConnectionsLive } from "@crablet/eventstore/ProcessConnections";

const TOKEN = "page-test-token";
let db: TestDb;
let runtime: ManagedRuntime.ManagedRuntime<CoreServices, never>;
let app: RunningWalletApp;

before(async () => {
  db = await startTestDb();
  await applyAppMigrations(db.connInfo);
  const pgLayer = PgClient.layer({ host: db.connInfo.host, port: db.connInfo.port, database: db.connInfo.database, username: db.connInfo.username, password: Redacted.make(db.connInfo.password) });
  const layer = Layer.provideMerge(Layer.provideMerge(CommandExecutorLive, Layer.mergeAll(EventStoreLive, CommandAuditStoreLive, ProcessConnectionsLive)), pgLayer).pipe(Layer.orDie);
  runtime = ManagedRuntime.make(layer);
  app = await startWalletAppForTest(runtime, undefined, TOKEN);
}, { timeout: 90_000 });
after(async () => {
  await app.stop();
  await runtime.dispose();
  await db.stop();
});

// The browser's HTTP client, with the application's base URL in front of the page's relative URLs.
const http = () =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      return (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl(app.baseUrl)));
    })
  ).pipe(Layer.provide(FetchHttpClient.layer));

// #region play
// The page with its real reads and writes, connected with `token`.
const open = (token: string) =>
  Effect.gen(function* () {
    const page = ProcessorsAdmin.pipe(Component.provide(Layer.mergeAll(ListProcessors.layer, ListEvents.layer, ActOnProcessor.layer, RereadProcessors.layer).pipe(Layer.provide(http()))));
    const play = yield* HtmlPlay.make(page, {});
    yield* play.type(HtmlLocator.label("Admin token"), token);
    yield* play.submit(HtmlLocator.role("form", { name: "Connect form" }));
    return play;
  });

// Real I/O happens outside the test host's scheduler: retry a check, 50 ms of real time apart, until it holds (10 s at most).
const realPause = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
const eventually = <A, E, R>(step: Effect.Effect<A, E, R>, tries = 200): Effect.Effect<A, E, R | TestHost.TestHost> =>
  tries <= 1 ? step : step.pipe(Effect.catchCause(() => realPause.pipe(Effect.andThen(TestHost.settle.pipe(Effect.ignore)), Effect.andThen(eventually(step, tries - 1)))));
const check = (assertion: () => void) => Effect.try(assertion);

const play = <A, E>(body: Effect.Effect<A, E, TestHost.TestHost | Scope.Scope>) => Effect.runPromise(body.pipe(Effect.scoped, Effect.provide(TestHost.layer())));
// #endregion play

type Play = Effect.Success<ReturnType<typeof open>>;
// What the page shows: the processors' rows ("kind/id", and the row's text), and the text of one row.
const rows = (p: Play) =>
  p.root.all(Locator.inside(HtmlLocator.role("table", { name: "Processors" }), Locator.tag("tr"))).slice(1).map((tr) => {
    const [kind, id] = [Locator.query(tr, Locator.className("kind")), Locator.query(tr, Locator.className("id"))].map((n) => (n === undefined ? "" : Locator.textOf(n)));
    return { name: `${kind}/${id}`, text: Locator.textOf(tr) };
  });
const row = (p: Play, kind: string, id: string) => rows(p).find((r) => r.name === `${kind}/${id}`)?.text ?? "";
const shown = (p: Play, locator: Locator.Locator) => {
  const node = p.root.query(locator);
  return node === undefined ? null : Locator.textOf(node);
};

const sql = async (text: string) => {
  const client = new Client({ host: db.connInfo.host, port: db.connInfo.port, database: db.connInfo.database, user: db.connInfo.username, password: db.connInfo.password });
  await client.connect();
  try { await client.query(text); } finally { await client.end(); }
};
const OUTBOX_ID = '["wallet-events","LogPublisher"]';

describe("the processors page against a real application", () => {
  it("a wrong token ends the session (the page asks again); the right one lists every processor of every kind", () =>
    play(
      Effect.gen(function* () {
        const refused = yield* open("not-the-token");
        yield* eventually(refused.expect(HtmlLocator.role("form", { name: "Connect form" })).toExist());
        yield* eventually(check(() => assert.strictEqual(rows(refused).length, 0)));

        // A processor writes its progress row on the FIRST tick of its loop, which `start` forks and does not wait for: wait until every one has a row.
        const p = yield* open(TOKEN);
        yield* eventually(check(() => assert.ok(rows(p).length === 6 && rows(p).every((r) => !r.text.includes("no progress row yet")), JSON.stringify(rows(p)))));
        assert.deepStrictEqual(rows(p).map((r) => r.name), [
          "automations/wallet-opened-welcome-notification", `outbox/${OUTBOX_ID}`,
          "views/wallet-balance-view", "views/wallet-statement-view", "views/wallet-summary-view", "views/wallet-transaction-view"
        ]);
        assert.deepStrictEqual(rows(p).filter((r) => !r.text.includes("ACTIVE") || !r.text.includes("none")), [], "every processor starts ACTIVE with no errors");
      })
    ));

  it("pause then resume, through the page: the status in the list follows, and the notice says what happened", () =>
    play(
      Effect.gen(function* () {
        const p = yield* open(TOKEN);
        // auto refresh off: the list then changes only because the action invalidated it
        yield* p.click(HtmlLocator.label("Refresh every few seconds"));
        yield* eventually(p.click(HtmlLocator.role("button", { name: "Pause wallet-balance-view" })));
        yield* eventually(p.expect(HtmlLocator.role("status")).toHaveText("Paused wallet-balance-view: it handles nothing until it is resumed."));
        yield* eventually(check(() => assert.match(row(p, "views", "wallet-balance-view"), /PAUSED/)));
        yield* eventually(p.click(HtmlLocator.role("button", { name: "Resume wallet-balance-view" })));
        yield* eventually(check(() => assert.match(row(p, "views", "wallet-balance-view"), /ACTIVE/)));
      })
    ));

  it("a FAILED processor shows its error, and Reset (asked, then confirmed) brings it back with no errors", () =>
    play(
      Effect.gen(function* () {
        yield* Effect.promise(() => sql("UPDATE crablet_view_progress SET status = 'FAILED', error_count = 10, last_error = 'projection exploded' WHERE view_name = 'wallet-summary-view'"));
        const p = yield* open(TOKEN);
        yield* eventually(check(() => assert.match(row(p, "views", "wallet-summary-view"), /FAILED.*10 in a row.*projection exploded/)));

        yield* p.click(HtmlLocator.role("button", { name: "Reset wallet-summary-view" }));
        yield* p.expect(HtmlLocator.role("alertdialog", { name: "Confirm reset" })).toExist();
        assert.match(row(p, "views", "wallet-summary-view"), /FAILED/, "asking changed nothing");
        yield* p.click(Locator.inside(HtmlLocator.role("alertdialog", { name: "Confirm reset" }), HtmlLocator.role("button", { name: "Reset" })));
        // reset clears the error COUNT; the text of the last error stays, shown as history
        yield* eventually(check(() => assert.match(row(p, "views", "wallet-summary-view"), /ACTIVE.*none.*projection exploded.*from before it was reset/)));
        assert.strictEqual(shown(p, HtmlLocator.role("alertdialog")), null);
      })
    ));

  it("an outbox publisher, whose id is a JSON pair, can be paused from the page", () =>
    play(
      Effect.gen(function* () {
        const p = yield* open(TOKEN);
        yield* eventually(p.click(HtmlLocator.role("button", { name: `Pause ${OUTBOX_ID}` })));
        yield* eventually(check(() => assert.match(row(p, "outbox", OUTBOX_ID), /PAUSED/)));
        yield* eventually(p.click(HtmlLocator.role("button", { name: `Resume ${OUTBOX_ID}` })));
        yield* eventually(check(() => assert.match(row(p, "outbox", OUTBOX_ID), /ACTIVE/)));
      })
    ));

  // The page offers no button for a processor that is not there, so this one is the call the action makes, against the same application: a refusal, in words.
  it("an action on a processor that is not there is a refusal, not a crash", async () => {
    const problem = await Effect.runPromise(actCall(TOKEN, "pause", "views", "gone").pipe(Effect.flip, Effect.map(problemFromError), Effect.provide(http())));
    assert.strictEqual(`Could not pause gone: ${describeProblem(problem)}`, 'Could not pause gone: No processor "gone" of kind "views".');
  });

  it("the Events tab: a wallet's events, the owner redacted, filtered by tag; a malformed tag is a refusal", async () => {
    const walletId = `w-page-${crypto.randomUUID().slice(0, 8)}`;
    for (const [command, body] of [["open_wallet", { walletId, owner: "Grace Hopper", initialBalance: 10 }], ["deposit", { depositId: `d1-${walletId}`, walletId, amount: 1, description: "a" }], ["deposit", { depositId: `d2-${walletId}`, walletId, amount: 2, description: "b" }]] as const) {
      const res = await fetch(`${app.baseUrl}/api/commands/${command}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      assert.strictEqual(res.status, 201, command);
    }
    await play(
      Effect.gen(function* () {
        const p = yield* open(TOKEN);
        yield* eventually(p.click(HtmlLocator.role("button", { name: "Events" })));
        yield* p.type(HtmlLocator.label("Tags"), `wallet_id=${walletId}`);
        yield* p.submit(HtmlLocator.role("form", { name: "Event filter" }));
        const events = () => p.root.all(Locator.inside(HtmlLocator.role("table", { name: "Events" }), Locator.className("kind"))).map(Locator.textOf);
        // the wallet's own events (and what the processors appended under its tag): opened first, both deposits there
        yield* eventually(check(() => assert.ok(events()[0] === "WalletOpened" && events().filter((type) => type === "DepositMade").length === 2, `${events()}`)));
        const table = shown(p, HtmlLocator.role("table", { name: "Events" })) ?? "";
        assert.match(table, /"owner": "\[redacted\]"/);
        assert.doesNotMatch(table, /Grace Hopper/);

        yield* p.type(HtmlLocator.label("Tags"), "not-a-tag");
        yield* p.submit(HtmlLocator.role("form", { name: "Event filter" }));
        yield* eventually(p.expect(HtmlLocator.role("alert")).toExist());
      })
    );
  });
});
