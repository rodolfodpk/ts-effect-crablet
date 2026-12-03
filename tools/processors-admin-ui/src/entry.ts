import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Component } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import { ActOnProcessor, ListEvents, ListProcessors, ProcessorsAdmin, RereadProcessors } from "./main.ts";

// The page with its reads and its writes; what is left to provide is the HTTP client, the browser's.
export const ProcessorsAdminLive = ProcessorsAdmin.pipe(Component.provide(Layer.mergeAll(ListProcessors.layer, ListEvents.layer, ActOnProcessor.layer, RereadProcessors.layer)));

BrowserHost.mount(ProcessorsAdminLive, {}, document.getElementById("root")!).pipe(Layer.provide(FetchHttpClient.layer), Layer.launch, Effect.runFork);
