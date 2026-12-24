// What the processes of process-signals.test.ts work on. Each effect names the process that made it.
import * as Schema from "effect/Schema";
import { defineEvent } from "@crablet/eventstore/Event";

export type ModuleKind = "views" | "automations";
export const PRODUCT = "signals";

export const Given = defineEvent("SignalGiven", { schema: Schema.Struct({ n: Schema.Number }), tags: () => ({}) });
export const Done = defineEvent("SignalDone", { schema: Schema.Struct({ n: Schema.Number, by: Schema.String }), tags: (d) => ({ n: String(d.n) }) });
