import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Component } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import { ChaosLab, ReadState, RereadState, Send } from "./main.ts";

// The page with its read and its write; what is left to provide is the HTTP client, the browser's.
export const ChaosLabLive = ChaosLab.pipe(Component.provide(Layer.mergeAll(ReadState.layer, RereadState.layer, Send.layer)));

BrowserHost.mount(ChaosLabLive, {}, document.getElementById("root")!).pipe(Layer.provide(FetchHttpClient.layer), Layer.launch, Effect.runFork);
