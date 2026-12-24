// Runs a background processor while ONE of its connections goes silent, and measures what an operator cares about: does it work again by itself, and does
// `stop` end? The same steps for every module (docs/history/plans/resilience-tests.md, group S); it knows nothing of what the processor does.
//
//   1. The processor starts, its connections going through a proxy, and handles one piece of work: without a fault it works.
//   2. The connection goes silent at the chosen statement, under a second piece of work. A third is given after it.
//   3. It is watched: has it handled all three? Then it is told to stop, and that is watched too.
//   4. The network gives the connection up, so whatever hung ends. A successor, on a direct connection, handles what is left.
// The caller then checks its own guarantees (applied once, in order, none skipped), which must hold whether or not the processor recovered.
import assert from "node:assert/strict";
import { Client } from "pg";
import { startFaultProxy, type SilenceRule } from "./FaultProxy.ts";
import type { ConnInfo } from "./internal/PostgresContainer.ts";

export interface RunningProcessor {
  readonly stop: () => Promise<void>;
  // Closes its connections. Called after `stop` has ended.
  readonly dispose: () => Promise<void>;
}

export interface SilentConnectionScenario {
  // Where the connection goes silent. Null for the control: the same steps with no fault, which must recover, so that "stuck" is not a slow machine.
  readonly rule: SilenceRule | null;
  readonly connInfo: ConnInfo;
  readonly start: (connInfo: ConnInfo) => Promise<RunningProcessor>;
  // Gives one piece of work, on a connection that is not the processor's.
  readonly give: () => Promise<void>;
  // Whether everything given so far was handled.
  readonly allHandled: () => Promise<boolean>;
  // Called just before the work under which the connection goes silent: to make the handler fail, for example.
  readonly beforeFault?: (() => void) | undefined;
}

export interface SilentConnectionOutcome {
  // How long after the silence everything was handled, or null when it was not while watched.
  readonly recoveredMs: number | null;
  // How long `stop` took, or null when it had not ended while watched.
  readonly stoppedMs: number | null;
  // How long closing the connections took after `stop`, or null when it had not ended while watched (or `stop` had not).
  readonly closedMs: number | null;
}

// "Stuck" means no result for this long. The longest limit in the framework's way today is the driver's: 5 s for the answer to a cancel.
// WATCH_MS watches longer.
export const WATCH_MS = Number(process.env["WATCH_MS"] ?? 11_000);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// How long it took to end, or null when it had not in the time given. A failure is an end too.
export const endedWithin = async (work: Promise<unknown>, ms: number): Promise<number | null> => {
  const from = Date.now();
  return Promise.race([work.then(() => Date.now() - from, () => Date.now() - from), sleep(ms).then(() => null)]);
};

const becomes = async (check: () => Promise<boolean>, ms: number): Promise<number | null> => {
  const from = Date.now();
  while (Date.now() - from < ms) {
    if (await check()) return Date.now() - from;
    await sleep(50);
  }
  return null;
};

export const runSilentConnection = async (scenario: SilentConnectionScenario): Promise<SilentConnectionOutcome> => {
  const { allHandled, connInfo, give, rule, start } = scenario;
  const proxy = await startFaultProxy(connInfo);
  let outcome: SilentConnectionOutcome;
  try {
    const processor = await start({ ...connInfo, host: proxy.host, port: proxy.port });
    await give();
    assert.ok((await becomes(allHandled, 20_000)) !== null, "it does not work even without a fault");

    const lost = rule === null ? null : proxy.silence(rule);
    scenario.beforeFault?.();
    await give();
    if (lost !== null) assert.ok((await endedWithin(lost.happened, 20_000)) !== null, `the fault did not happen: no connection reached ${rule?.statement}`);
    await give();
    const recoveredMs = await becomes(allHandled, WATCH_MS);

    const stopping = processor.stop();
    const stoppedMs = await endedWithin(stopping, WATCH_MS);
    const closing = stopping.then(() => processor.dispose());
    const closedMs = stoppedMs === null ? null : await endedWithin(closing, WATCH_MS);
    outcome = { recoveredMs, stoppedMs, closedMs };

    proxy.reset();
    assert.ok((await endedWithin(stopping, 20_000)) !== null, "`stop` does not end even after the connection was closed");
    assert.ok((await endedWithin(closing, 20_000)) !== null, "the connections do not close even after the network gave them up");
  } finally {
    await proxy.stop();
  }

  const successor = await start(connInfo);
  try {
    assert.ok((await becomes(allHandled, 20_000)) !== null, "a successor does not handle what is left");
  } finally {
    await successor.stop();
    await successor.dispose();
  }
  return outcome;
};

// What every scenario must show: it works again, and it stops.
export const assertOutcome = (outcome: SilentConnectionOutcome): void =>
  assert.deepEqual({ recovers: outcome.recoveredMs !== null, stops: outcome.stoppedMs !== null }, { recovers: true, stops: true });

// A database of its own for one scenario, a copy of a migrated one on the same server: a module's leader lock is one for each database, so scenarios that run
// at the same time need one each. Nothing may be connected to the one that is copied.
export const copyDatabase = async (connInfo: ConnInfo, name: string): Promise<ConnInfo> => {
  const client = new Client({ host: connInfo.host, port: connInfo.port, database: "postgres", user: connInfo.username, password: connInfo.password });
  await client.connect();
  try {
    await client.query(`CREATE DATABASE ${client.escapeIdentifier(name)} TEMPLATE ${client.escapeIdentifier(connInfo.database)}`);
  } finally { await client.end(); }
  return { ...connInfo, database: name };
};
