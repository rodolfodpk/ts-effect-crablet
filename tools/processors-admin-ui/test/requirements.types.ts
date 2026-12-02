// What the page needs, pinned: the bare page needs its two queries and its two Commands and nothing else; with their Layers, only the HTTP client, which entry.ts gives it.
import type { HttpClient } from "effect/http";
import type { Component } from "effect/ui";
import type { ProcessorsAdminLive } from "../src/entry.ts";
import type { ActOnProcessor, ListEvents, ListProcessors, ProcessorsAdmin, RereadProcessors } from "../src/main.ts";

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

export const bare: Equals<Component.Requirements<typeof ProcessorsAdmin>, ListProcessors | ListEvents | ActOnProcessor | RereadProcessors> = true;
export const provided: Equals<Component.Requirements<typeof ProcessorsAdminLive>, HttpClient.HttpClient> = true;
// @ts-expect-error -- once provided, the page no longer needs ListEvents
export const stillNeedsTheLog: Equals<Component.Requirements<typeof ProcessorsAdminLive>, ListEvents | HttpClient.HttpClient> = true;
