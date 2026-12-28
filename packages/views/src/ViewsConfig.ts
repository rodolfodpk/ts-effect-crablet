import type { PollingSettings } from "@crablet/event-poller/ProcessorConfig";

// The views module's configuration: how its processors poll, back off and give up. Everything is optional: what is left out takes its value from
// `defaultPollingConfig` (@crablet/event-poller/ProcessorConfig). A single view can still override the
// polling and backoff settings of its own.
//
// `batchTimeoutMs`: how long a projector may take over one batch (ADR-0060). Past it the batch is rolled back, counts as a failure, and is tried again.
export type ViewsConfig = PollingSettings & { readonly batchTimeoutMs?: number | undefined };
export const defaultViewBatchTimeoutMs = 30_000;
