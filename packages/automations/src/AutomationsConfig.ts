import type { PollingSettings } from "@crablet/event-poller/ProcessorConfig";

// The automations module's configuration: how its processors poll, back off and give up. Everything is optional: what is left out takes its value from
// `defaultPollingConfig` (@crablet/event-poller/ProcessorConfig). A single automation can still override the
// polling and backoff settings of its own.
//
// `eventTimeoutMs`: how long an automation may take over one event, its `decide` and the commands it decided (ADR-0060). Past it the event counts as a failure and
// is tried again; a command that had committed is answered by its `idempotentBy`, or by the backstop (ADR-0035).
export type AutomationsConfig = PollingSettings & { readonly eventTimeoutMs?: number | undefined };
export const defaultAutomationEventTimeoutMs = 30_000;
