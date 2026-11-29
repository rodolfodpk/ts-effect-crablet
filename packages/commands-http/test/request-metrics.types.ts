// Compile-time tests (never executed): the request metrics need nothing but the router, and fail with nothing, so `serveApi` adds them without
// adding a requirement or an error to every application's API (ADR-0056).
import type { Layer } from "effect";
import type { HttpRouter } from "effect/http";
import { requestMetricsLayer } from "../src/RequestMetrics.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

export const needsOnlyTheRouter: [
  Equal<Layer.Services<typeof requestMetricsLayer>, HttpRouter.HttpRouter>,
  Equal<Layer.Error<typeof requestMetricsLayer>, never>,
  Equal<Layer.Success<typeof requestMetricsLayer>, never>
] = [true, true, true];

// a layer that needed another service would not pass for it
declare const needsMore: Layer.Layer<never, never, HttpRouter.HttpRouter | { readonly _: "AnotherService" }>;
// @ts-expect-error: the requirements differ
export const notTheSame: [Equal<Layer.Services<typeof needsMore>, HttpRouter.HttpRouter>] = [true];
