# Turn a period

*Guide · developers with per-period state · [commands and models](../../reference/commands.md) · 15 minutes*

[← All guides](../../README.md#build-tasks-while-writing-an-application)

Some state is kept **per period**: a wallet's statement for a month, a till's shift, a ledger page. When the first command of a new period arrives, the old period must be closed and the new one opened with the
state carried forward ("closing the books"). Declare the period once on the model and the framework turns it **inside the command's own append**, under the command's own condition: the turn and the command's
events are written together or not at all, two commands racing to turn it cannot both do it, and a command that decided in a period that has closed since conflicts and runs again in the new one.

## Declare the period on the model

The model is the same fold you already write; `.period(...)` adds what turns it. `opened` must already have a handler (`.on(opened, ...)`) that folds what `open` carries forward (an opening balance, say).

<!-- file: examples/wallet-example-app/src/shared/WalletModel.ts#period-model -->
```ts
export const WalletPeriodModel = walletFold.period(periodFromEnv(), {
  opened: WalletStatementOpened,
  closed: WalletStatementClosed,
  open: (carry, p) => ({
    walletId: p.id,
    statementId: statementIdOf(p.id, p.key),
    ...p.fields,
    openingBalance: carry.balance,
    openedAt: p.at
  }),
  close: (state, p) => ({
    walletId: p.id,
    statementId: statementIdOf(p.id, p.key),
    ...p.fields,
    // Until 2026-10-11 this was `state.balance`, so closings written before then carry their closing balance here too; the statement view
    // takes the opening balance from WalletStatementOpened, so nothing read the wrong value.
    openingBalance: state.openingBalance,
    closingBalance: state.balance,
    closedAt: p.at
  })
});
```

Two rules for what you write:

- **Keep `open` and `close` total.** `open(carry, p)` builds the opening event from the state the old period ended with; `close(state, p)` builds the
  closing event. `p` is `{ id, key, fields, at }`, with `at` the instant of the turn as a `DateTime.Utc` (the command's `now`), which an `Instant` field
  takes as it is. Both also run for an entity that does not exist yet (the command then refuses, and the turn is dropped).
- **Give both events the model's binding tag and the level's tags** (`wallet_id`, and `year`, `month`). Without them a period's query never finds its own
  opening, and every command opens it again. The framework checks this the first time it turns a period and names the missing tag.

Choosing the level:

- `Period.month` is a value, not a string: it carries the type of its fields (`{ year, month }`), and the framework derives from it the period "now" falls
  in, the tags that scope the model, a canonical key (`"2026-10"`) and which period an opening event opened.
- The levels are `Period.year`, `Period.month`, `Period.day` and `Period.week`, in UTC; called with a zone (`Period.day({ timeZone: "America/Sao_Paulo" })`)
  they follow that zone's calendar. A week is an ISO week (starting on Monday, belonging to the year that holds most of its days: 1 January 2027 is still
  week 53 of 2026), or `Period.week({ startsOn: "sunday" })`. `Period.custom({ fieldsAt, fieldsOf, key, tagKeys })` is the way to a fiscal year or a shift.
- The wallet's period comes from `periodFromEnv()` ([`WalletPeriod.ts`](../../../examples/wallet-example-app/src/shared/WalletPeriod.ts)): `Period.month`
  by default, or `Period.custom` with a slot of N minutes when `WALLET_PERIOD=minutes:N`, which the kind lab uses to turn a period every few minutes
  ([run the lab](../operate/run-the-kind-lab.md)). Choose the level for a **new database**: statements written as months carry no `bucket`, so the framework
  cannot find the period of a wallet whose last statement was written the other way.

## Write the command

The model is built from the id alone; the state `decide` receives carries `period: { key, fields, tags }`. The period's tags go on the events the command appends by themselves: the framework adds
them to every event the command's model reads, so the next load and the boundary find it ([ADR-0041](../../adr/0041-the-framework-adds-a-models-tags.md)). An event tagged with another period is refused.
The wallet adds only its own tag, the statement an event belongs to. Stamp the events with `now`: it is the instant the period was decided at, so a timestamp and a period agree, also under a test clock.

<!-- file: examples/wallet-example-app/src/slices/deposit/DepositCommand.ts#period-command -->
```ts
export const Deposit = defineCommand({
  ...DepositContract,
  model: (c) => WalletPeriodModel.of({ id: c.walletId }),
  consistency: (c) => concurrent({ guard: WalletPeriodModel.lifecycleQuery(c.walletId) }),
  idempotentBy: (c) => DepositMade.where({ [WalletTags.DEPOSIT_ID]: c.depositId }),
  decide: (wallet, c, { now }) =>
    wallet.exists
      ? emit(DepositMade({ ...c, newBalance: wallet.balance + c.amount, depositedAt: now }, statementTags(c.walletId, wallet.period)))
      : fail(new WalletNotFound({ walletId: c.walletId }))
});
```

A command that only needs to commute with itself (a deposit) still conflicts with the closing of **its own period**; the framework adds that as a guard. A command that turns the period is strict for that call.
A refusal, a no-op or an idempotent repeat writes nothing of the turn.

## Test it with a clock

`given(...).at(now)` is the same scenario with the clock fixed at `now`, a `DateTime.Utc` (`DateTime.makeUnsafe(...)` builds one); the log is shared, so a test walks through time.

<!-- file: examples/wallet-example-app/test/wallet-commands.test.ts#period-scenarios -->
```ts
test("the first deposit of the next month closes this month's statement and opens the next, carrying the balance", async () => {
  const s = given(opened("w1", 100));
  await s.at(DateTime.makeUnsafe(Date.UTC(2026, 9, 31, 23, 59))).when(Deposit, dep("w1", "d1", 25));
  const r = await s.at(DateTime.makeUnsafe(Date.UTC(2026, 10, 1, 0, 1))).when(Deposit, dep("w1", "d2", 5));
  expect(r.events.map((e) => e.type)).toEqual(["WalletStatementClosed", "WalletStatementOpened", "DepositMade"]);
  const [closed, opened2, deposit] = r.events;
  expect(closed!.data).toMatchObject({ month: 10, openingBalance: 100, closingBalance: 125 }); // the October statement opened with 100
  expect(opened2!.data).toMatchObject({ month: 11, openingBalance: 125 });
  expect(deposit!.data).toMatchObject({ newBalance: 130 });
});

test("a pod whose clock is still in October never turns the month back", async () => {
  const s = given(opened("w1", 0));
  await s.at(DateTime.makeUnsafe(Date.UTC(2026, 10, 1, 0, 1))).when(Deposit, dep("w1", "d1", 5));
  const r = await s.at(DateTime.makeUnsafe(Date.UTC(2026, 9, 31, 23, 59))).when(Deposit, dep("w1", "d2", 7));
  expect(r.events.map((e) => e.type)).toEqual(["DepositMade"]);
  expect(tags(r.events[0]!)).toMatchObject({ month: "11" });
});
```

To move the Effect clock in an integration test, wrap the command in a clock of your own (see `examples/wallet-example-app/test/support/clocked-commands.ts`) and build the event store with
`makeEventStoreLayer({ wakeupMode: "off" })`: the wake-up window measures time with that same clock, and a clock in the future makes it schedule a timer for days.

## What to know

- **A clock behind never turns a period back.** If another pod's clock says October and November is already open, the command decides in November; `crablet.period.clock_behind` counts it ([Monitor it](../operate/monitor-it.md)).
- **A period is turned once per entity.** An idle entity jumps straight to the current period: one closing, one opening. The turn reads every opening and closing the entity has ever had: 3 ms with 100 periods,
  9 ms with 1,000, 75 ms with 10,000 (`examples/wallet-example-app/diagnostics/period-tracking.diagnostic.ts`, one run), so months, weeks and days are comfortable for years and hours are not yet built. In a zone with daylight saving a local day can be 23 or 25 hours long; the period follows the calendar, not the length.
- **It does not repair a duplicate opening that is already stored.** The framework no longer creates one (the opening is written in the command's own append, under its condition), but a log that already holds a second opening of the same period - written by an older writer without that condition, or by another system - makes the fold start the period over from what that opening carried, and what was credited before it drops out of the balance. Which of the two openings is right cannot be told from the log alone, so nothing guesses: if you have such a log, find the duplicates first (`crablet_events` of the opening type, grouped by entity and period) and decide.
- **It protects the commands that declare the period.** Something that writes events with the period's tags but does not use the model is not covered.
- The design, the algorithm and why the cursor must be the earliest horizon of the reads: [ADR-0025](../../adr/0025-the-framework-turns-the-period.md) and [`period-rollover.md`](../../history/plans/period-rollover.md).
