// Checks a run of the wallet against the consistency rules of docs/history/plans/resilience-tests.md, and returns every violation. A pure function: it knows
// the wallet's rules and nothing of how the run was made. It must not cry wolf, so where the record cannot tell, the run gets the benefit of the doubt.
import { comparePlaces, showPlace, type LogEvent, type Operation, type Place, type Request, type Run } from "./History.ts";

export type Rule = "serial decisions" | "real time" | "answers" | "idempotency" | "audit" | "view is a prefix" | "reads are not stale" | "reads never go back" | "delivery" | "cause before effect";

export interface Violation {
  readonly rule: Rule;
  readonly detail: string;
}

const text = (event: LogEvent, field: string): string => String(event.data[field]);
const amount = (event: LogEvent, field: string): number => Number(event.data[field]);

// The request key an event was appended under, or null for an event no client asked for (a statement, a welcome).
const keyOfEvent = (event: LogEvent): string | null => {
  switch (event.type) {
    case "WalletOpened": return `open ${text(event, "walletId")}`;
    case "DepositMade": return `deposit ${text(event, "depositId")}`;
    case "WithdrawalMade": return `withdraw ${text(event, "withdrawalId")}`;
    case "MoneyTransferred": return `transfer ${text(event, "transferId")}`;
    case "WalletClosed": return `close ${text(event, "walletId")}`;
    default: return null;
  }
};
const keyOf = (request: Request): string => {
  switch (request.kind) {
    case "open": return `open ${request.walletId}`;
    case "deposit": return `deposit ${request.depositId}`;
    case "withdraw": return `withdraw ${request.withdrawalId}`;
    case "transfer": return `transfer ${request.transferId}`;
    case "close": return `close ${request.walletId}`;
  }
};
// Whether the event is what this request asks for, and not another request under the same key.
const isFrom = (event: LogEvent, request: Request): boolean => {
  switch (request.kind) {
    case "open": return text(event, "owner") === request.owner && amount(event, "initialBalance") === request.initialBalance;
    case "deposit":
    case "withdraw": return text(event, "walletId") === request.walletId && amount(event, "amount") === request.amount;
    case "transfer":
      return text(event, "fromWalletId") === request.fromWalletId && text(event, "toWalletId") === request.toWalletId && amount(event, "amount") === request.amount;
    case "close": return text(event, "walletId") === request.walletId;
  }
};
const walletsOf = (request: Request): ReadonlyArray<string> => (request.kind === "transfer" ? [request.fromWalletId, request.toWalletId] : [request.walletId]);

// What an event does to the balance of each wallet it touches. The opening is a change from nothing.
const changesOf = (event: LogEvent): ReadonlyArray<readonly [walletId: string, change: number]> => {
  switch (event.type) {
    case "WalletOpened": return [[text(event, "walletId"), amount(event, "initialBalance")]];
    case "DepositMade": return [[text(event, "walletId"), amount(event, "amount")]];
    case "WithdrawalMade": return [[text(event, "walletId"), -amount(event, "amount")]];
    case "MoneyTransferred": return [[text(event, "fromWalletId"), -amount(event, "amount")], [text(event, "toWalletId"), amount(event, "amount")]];
    default: return [];
  }
};

// The wallets an event says something about: a closing changes no balance.
const walletsIn = (event: LogEvent): ReadonlyArray<string> => (event.type === "WalletClosed" ? [text(event, "walletId")] : changesOf(event).map(([walletId]) => walletId));

// Balances are decimals with two places; the sums here are of doubles.
const same = (a: number, b: number): boolean => Math.abs(a - b) < 0.005;

// Applies one event to the balances, as the balance view does.
const apply = (balances: Map<string, number>, event: LogEvent): void => {
  if (event.type === "WalletClosed") balances.delete(text(event, "walletId"));
  else for (const [walletId, change] of changesOf(event)) if (event.type === "WalletOpened" || balances.has(walletId)) balances.set(walletId, (balances.get(walletId) ?? 0) + change);
};

// Replays the log in its order: was each event a valid decision on what came before it? Debits are strict, so the balance one records is exact; a deposit is
// concurrent, so the balance it records may be old, and is not checked.
const serialDecisions = (log: ReadonlyArray<LogEvent>): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const balances = new Map<string, number>();
  for (const event of log) {
    const at = `${event.type} at ${showPlace(event.place)}`;
    if (event.type === "WalletOpened" && balances.has(text(event, "walletId"))) problems.push(`${at}: the wallet was open already`);
    if (event.type !== "WalletOpened") for (const walletId of walletsIn(event)) if (!balances.has(walletId)) problems.push(`${at}: there is no wallet ${walletId}`);
    const from = event.type === "WithdrawalMade" ? text(event, "walletId") : event.type === "MoneyTransferred" ? text(event, "fromWalletId") : null;
    const before = from === null ? undefined : balances.get(from);
    if (from !== null && before !== undefined) {
      const taken = amount(event, "amount");
      const recorded = amount(event, event.type === "WithdrawalMade" ? "newBalance" : "fromBalance");
      if (before < taken) problems.push(`${at}: ${from} had ${before}, and ${taken} was taken`);
      if (!same(before - taken, recorded)) problems.push(`${at}: it was decided on a balance of ${recorded + taken}, and ${from} had ${before}`);
    }
    apply(balances, event);
  }
  return problems;
};

// A command that began after another was answered comes after it in the log, when they share a wallet.
const realTime = (operations: ReadonlyArray<Operation>): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const byWallet = new Map<string, Array<{ readonly operation: Operation; readonly place: Place }>>();
  for (const operation of operations) {
    if (operation.answer.kind !== "created") continue;
    for (const walletId of walletsOf(operation.request)) byWallet.set(walletId, [...(byWallet.get(walletId) ?? []), { operation, place: operation.answer.marker }]);
  }
  for (const [walletId, written] of byWallet) {
    const byEnd = [...written].sort((a, b) => a.operation.endedAt - b.operation.endedAt);
    let next = 0;
    let latest: (typeof written)[number] | undefined; // of those answered already, the last in the log
    for (const one of [...written].sort((a, b) => a.operation.startedAt - b.operation.startedAt)) {
      for (let done = byEnd[next]; done !== undefined && done.operation.endedAt < one.operation.startedAt; done = byEnd[++next]) {
        if (latest === undefined || comparePlaces(done.place, latest.place) > 0) latest = done;
      }
      if (latest !== undefined && comparePlaces(one.place, latest.place) <= 0) {
        problems.push(`${walletId}: ${keyOf(one.operation.request)} began after ${keyOf(latest.operation.request)} was answered, and is before it in the log`);
      }
    }
  }
  return problems;
};

// The refusals of the domain are decisions too. A refusal appends nothing, so its place in the log is not known: it is wrong only if no choice of the
// writes that were under way makes it right.
const unjustified = (operation: Operation, why: string, onWallet: ReadonlyMap<string, ReadonlyArray<Known>>): string | null => {
  const { request } = operation;
  const before = (walletId: string) => (onWallet.get(walletId) ?? []).filter((one) => one.answeredAt < operation.startedAt);
  // Its own write is no excuse: a request that finds the money gone because it took it itself is "already done", not refused.
  const possible = (walletId: string) => (onWallet.get(walletId) ?? []).filter((one) => one.askedAt < operation.endedAt && keyOfEvent(one.event) !== keyOf(request));
  const isOpen = (one: Known) => one.event.type === "WalletOpened";
  const isClosed = (one: Known) => one.event.type === "WalletClosed";
  switch (why) {
    case "wallet_not_found":
      return walletsOf(request).every((walletId) => before(walletId).some(isOpen) && !possible(walletId).some(isClosed)) ? "every wallet it names was open" : null;
    case "wallet_already_exists":
      return (onWallet.get(walletsOf(request)[0] ?? "") ?? []).some((one) => one.askedAt < operation.endedAt && isOpen(one) && !isFrom(one.event, request)) ? null : "nobody else had opened it";
    default: {
      if (request.kind !== "withdraw" && request.kind !== "transfer") return "it takes no money";
      const walletId = request.kind === "withdraw" ? request.walletId : request.fromWalletId;
      const certain = new Set(before(walletId));
      if ([...certain].some(isClosed)) return `${walletId} was closed`;
      // the least the wallet can have had: every credit still under way left out, every debit taken in
      const least = possible(walletId).reduce((sum, one) => {
        const change = changesOf(one.event).find(([id]) => id === walletId)?.[1] ?? 0;
        return certain.has(one) || change < 0 ? sum + change : sum;
      }, 0);
      return least < request.amount ? null : `${walletId} had at least ${least}, and ${request.amount} was asked for`;
    }
  }
};

// An event of a client's request, with the time it was first asked for and the time a client first knew it was done.
interface Known {
  readonly event: LogEvent;
  readonly askedAt: number;
  readonly answeredAt: number;
}

export const checkRun = (run: Run): ReadonlyArray<Violation> => {
  const violations: Array<Violation> = [];
  const report = (rule: Rule, ...details: ReadonlyArray<string>) => { for (const detail of details) violations.push({ rule, detail }); };
  const log = [...run.log].sort((a, b) => comparePlaces(a.place, b.place));

  report("serial decisions", ...serialDecisions(log));
  report("real time", ...realTime(run.operations));

  // --- what each client was answered, against the log ---
  const events = new Map<string, Array<LogEvent>>();
  for (const event of log) {
    const key = keyOfEvent(event);
    if (key !== null) events.set(key, [...(events.get(key) ?? []), event]);
  }
  const asked = new Map<string, Array<Operation>>();
  for (const operation of run.operations) {
    const key = keyOf(operation.request);
    asked.set(key, [...(asked.get(key) ?? []), operation]);
  }
  for (const [key, written] of events) {
    if (written.length > 1) report("idempotency", `${key}: done ${written.length} times, at ${written.map((e) => showPlace(e.place)).join(" and ")}`);
    const operations = asked.get(key) ?? [];
    const possible = operations.some((o) => ["created", "repeated", "unknown"].includes(o.answer.kind) && written.some((e) => isFrom(e, o.request)));
    if (operations.length === 0) report("answers", `${key}: it is in the log, and nobody asked for it`);
    else if (!possible) report("answers", `${key}: it is in the log, and everyone who asked for it was told it was not done`);
  }
  for (const [key, operations] of asked) {
    const written = events.get(key) ?? [];
    const created = operations.filter((o) => o.answer.kind === "created").length;
    if (created > 1) report("idempotency", `${key}: ${created} requests were each told that they did it`);
    for (const { answer, request } of operations) {
      const mine = written.find((e) => isFrom(e, request));
      switch (answer.kind) {
        case "created":
          if (mine === undefined) report("answers", `${key}: answered "done", and it is not in the log`);
          else if (mine.place.transactionId !== answer.marker.transactionId) report("answers", `${key}: its marker is ${showPlace(answer.marker)}, and it is at ${showPlace(mine.place)}`);
          break;
        case "repeated":
          if (written.length === 0) report("idempotency", `${key}: answered "already done", and it is not in the log`);
          else if (mine === undefined) report("idempotency", `${key}: answered "already done" for what another request did under its key`);
          else if (answer.marker === null || comparePlaces(answer.marker, mine.place) < 0) {
            report("idempotency", `${key}: the marker of its repeat, ${answer.marker === null ? "none" : showPlace(answer.marker)}, does not cover the write at ${showPlace(mine.place)}`);
          }
          break;
        case "mismatch":
          if (!written.some((e) => !isFrom(e, request))) report("idempotency", `${key}: refused as another request's key, and no other request used it`);
          break;
        default:
      }
    }
  }

  // --- the writes on each wallet, for what depends on when they were asked and answered ---
  const onWallet = new Map<string, Array<Known>>();
  for (const event of log) {
    const key = keyOfEvent(event);
    if (key === null) continue;
    const mine = (asked.get(key) ?? []).filter((o) => isFrom(event, o.request));
    const known: Known = {
      event,
      askedAt: Math.min(...mine.map((o) => o.startedAt)),
      answeredAt: Math.min(...mine.filter((o) => o.answer.kind === "created" || o.answer.kind === "repeated").map((o) => o.endedAt))
    };
    for (const walletId of walletsIn(event)) onWallet.set(walletId, [...(onWallet.get(walletId) ?? []), known]);
  }
  for (const operation of run.operations) {
    if (operation.answer.kind !== "refused") continue;
    const why = unjustified(operation, operation.answer.why, onWallet);
    if (why !== null) report("serial decisions", `${keyOf(operation.request)}: refused as ${operation.answer.why}, but ${why}`);
  }

  // --- the audit ---
  const audited = new Map<bigint, number>();
  for (const transactionId of run.audit) audited.set(transactionId, (audited.get(transactionId) ?? 0) + 1);
  const writers = new Set(log.map((e) => e.place.transactionId));
  for (const transactionId of writers) if (audited.get(transactionId) !== 1) report("audit", `transaction ${transactionId} wrote events and has ${audited.get(transactionId) ?? 0} commands`);
  for (const transactionId of audited.keys()) if (!writers.has(transactionId)) report("audit", `transaction ${transactionId} has a command and no events`);

  // --- the views, at every moment they were looked at ---
  const balances = new Map<string, number>();
  let applied = 0;
  for (const sample of [...run.samples].sort((a, b) => comparePlaces(a.cursor, b.cursor))) {
    for (let event = log[applied]; event !== undefined && comparePlaces(event.place, sample.cursor) <= 0; event = log[++applied]) apply(balances, event);
    for (const walletId of new Set([...balances.keys(), ...sample.balances.keys()])) {
      const [expected, found] = [balances.get(walletId), sample.balances.get(walletId)];
      if (expected === undefined || found === undefined ? expected !== found : !same(expected, found)) {
        report("view is a prefix", `at ${showPlace(sample.cursor)}, ${walletId} is ${found ?? "missing"}, and the log says ${expected ?? "no wallet"}`);
      }
    }
  }

  // --- the reads ---
  // What a reader may see of a wallet: the state after each of its events, from the last one known to be done when the read began. The balance before the first is
  // `undefined`: no such wallet.
  const furthest = new Map<string, number>(); // by client and wallet: how many of the wallet's events its reads have shown for sure
  for (const read of [...run.reads].sort((a, b) => a.startedAt - b.startedAt)) {
    if (read.result === "unavailable") continue;
    const known = onWallet.get(read.walletId) ?? [];
    const states: Array<number | undefined> = [undefined];
    for (const { event } of known) states.push(event.type === "WalletClosed" ? undefined : (states.at(-1) ?? 0) + (changesOf(event).find(([id]) => id === read.walletId)?.[1] ?? 0));
    const least = known.findLastIndex((one) => one.answeredAt < read.startedAt) + 1;
    const most = known.findLastIndex((one) => one.askedAt < read.endedAt) + 1;
    const shown = (from: number): number =>
      states.findIndex((state, i) => i >= from && i <= most && (read.result === "not_found" ? state === undefined : state !== undefined && same(state, Number(read.result))));
    const who = `${read.client} ${read.walletId}`;
    const floor = furthest.get(who) ?? 0;
    const found = shown(Math.max(least, floor));
    if (shown(least) < 0) report("reads are not stale", `${who}: read ${read.result}, and what it could see was ${states.slice(least, most + 1).map((s) => s ?? "no wallet").join(", ")}`);
    else if (found < 0) report("reads never go back", `${who}: read ${read.result}, older than what it had read before`);
    else furthest.set(who, found);
  }

  // --- what the consumers were given ---
  for (const { consumer, received, types } of run.deliveries) {
    const seen = new Set<string>();
    let last: Place | null = null;
    for (const place of received) {
      const id = showPlace(place);
      if (seen.has(id)) continue; // a repeat, which a consumer that is told at least once must expect
      seen.add(id);
      if (last !== null && comparePlaces(place, last) < 0) report("delivery", `${consumer}: given ${id} after ${showPlace(last)}`);
      last = place;
    }
    const newest = last;
    for (const event of log) {
      // skipped for good, or not reached yet
      const due = run.settled || (newest !== null && comparePlaces(event.place, newest) < 0);
      if (types.has(event.type) && due && !seen.has(showPlace(event.place))) report("delivery", `${consumer}: never given ${event.type} at ${showPlace(event.place)}`);
    }
  }
  const byPosition = new Map(log.map((event) => [event.place.position, event]));
  for (const event of log) {
    if (event.causationId === null) continue;
    const cause = byPosition.get(event.causationId);
    if (cause === undefined) report("cause before effect", `${event.type} at ${showPlace(event.place)}: its cause, ${event.causationId}, is not in the log`);
    else if (comparePlaces(cause.place, event.place) >= 0) report("cause before effect", `${event.type} at ${showPlace(event.place)} is before its cause at ${showPlace(cause.place)}`);
  }
  // The automation: a wallet is welcomed once, however many times its opening is delivered.
  const welcomes = new Map<string, number>();
  for (const event of log) if (event.type === "WelcomeNotificationSent") welcomes.set(text(event, "walletId"), (welcomes.get(text(event, "walletId")) ?? 0) + 1);
  for (const event of log) {
    if (event.type !== "WalletOpened") continue;
    const sent = welcomes.get(text(event, "walletId")) ?? 0;
    if (sent > 1 || (run.settled && sent === 0)) report("idempotency", `${text(event, "walletId")}: welcomed ${sent} times`);
  }
  return violations;
};
