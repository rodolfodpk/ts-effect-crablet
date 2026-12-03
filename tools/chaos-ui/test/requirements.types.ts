// What the page needs, pinned: the bare page needs its read, its write and its re-read, and nothing else; with their Layers, only the HTTP client, which entry.ts gives it.
import type { HttpClient } from "effect/http";
import type { Component } from "effect/ui";
import type { ChaosLabLive } from "../src/entry.ts";
import type { ChaosLab, ReadState, RereadState, Send } from "../src/main.ts";

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

export const bare: Equals<Component.Requirements<typeof ChaosLab>, ReadState | RereadState | Send> = true;
export const provided: Equals<Component.Requirements<typeof ChaosLabLive>, HttpClient.HttpClient> = true;
// @ts-expect-error -- once provided, the page no longer needs ReadState
export const stillNeedsTheRead: Equals<Component.Requirements<typeof ChaosLabLive>, ReadState | HttpClient.HttpClient> = true;
