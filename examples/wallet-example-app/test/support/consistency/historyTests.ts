// The two tests a scenario of group K gets: on the framework as it is, no rule is broken; on the framework broken on purpose, the checker finds the break (K16 of
// docs/history/plans/resilience-tests.md). Without the second, the first proves nothing.
//
// SEED=n repeats the random choices. ROUNDS=n runs each scenario that many times, REQUESTS=n makes the clients ask for more.
import { it } from "node:test";
import assert from "node:assert/strict";
import type { ConnInfo } from "@crablet/test-support";
import { copyDatabase } from "@crablet/test-support/SilentConnection";
import { assertRun } from "./assertRun.ts";
import type { BrokenClient } from "./breaks.ts";
import { checkRun, type Rule } from "./checkRun.ts";
import type { Run } from "./History.ts";
import { describeRun } from "./randomRun.ts";
import type { Setting } from "./scenarios.ts";

export const SEED = Number(process.env["SEED"] ?? Math.floor(Math.random() * 1_000_000));
const ROUNDS = Number(process.env["ROUNDS"] ?? 1);
// A break is a race that a run can miss. Every one is found within this many runs.
const TRIES = 5;

export type Scenario = (setting: Setting) => Promise<Run>;
export const count = (run: Run, kind: string): number => run.operations.filter((o) => o.answer.kind === kind).length;
// Every answer the rules are about was given.
export const everyAnswer = (run: Run): void => { for (const kind of ["created", "repeated", "refused", "mismatch"]) assert.ok(count(run, kind) > 0, `no ${kind}`); };

export interface Broken {
  readonly what: string;
  readonly rule: Rule;
  // Which violations of the rule count. Default: all.
  readonly about?: RegExp | undefined;
  // How it is broken: in the database, or through a client that a part of the wallet is given.
  readonly prepare?: ((at: ConnInfo) => Promise<void>) | undefined;
  readonly client?: BrokenClient | undefined;
}

// `template`: the migrated database that each run gets a copy of. Nothing may be connected to it.
export const historyTests = (template: () => ConnInfo) => {
  let databases = 0;
  const inItsDatabase = async (scenario: Scenario, settles: boolean, prepare?: (at: ConnInfo) => Promise<void>): Promise<Run> => {
    const at = await copyDatabase(template(), `random_histories_${++databases}`);
    await prepare?.(at);
    return scenario({ at, settles, seed: SEED + databases });
  };
  const timeout = 180_000 * ROUNDS;
  return {
    holds: (id: string, what: string, scenario: Scenario, worthwhile: (run: Run) => void = everyAnswer): void => {
      it(`${id}: ${what}: no rule is broken`, { timeout }, async () => {
        for (let round = 0; round < ROUNDS; round++) {
          const run = await inItsDatabase(scenario, true);
          console.log(`DIAG ${id}: ${describeRun(run)}`);
          assertRun(run);
          worthwhile(run);
        }
      });
    },
    finds: ({ about = /./, client, prepare, rule, what }: Broken, scenario: Scenario): void => {
      it(`K16: ${what}: the checker finds it (${rule})`, { timeout }, async () => {
        for (let round = 0; round < ROUNDS; round++) {
          let found = 0;
          let tries = 0;
          let last = "";
          while (found === 0 && tries < TRIES) {
            tries++;
            const run = await inItsDatabase(scenario, false, prepare);
            last = describeRun(run);
            found = checkRun(run).filter((v) => v.rule === rule && about.test(v.detail)).length;
            assert.ok(client === undefined || client.used() > 0, "nothing was broken: this break is out of date");
          }
          console.log(`DIAG K16, ${what}: ${found} violations in run ${tries}, ${last}`);
          assert.ok(found > 0, `not found in ${TRIES} runs`);
        }
      });
    }
  };
};
