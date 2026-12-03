// What the page makes of an answer, told apart as the user must act on it: no server (start it) or an answer the contract does not know (a bug).
import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { problemFromError, sendCall, stateCall } from "../src/api.ts";

// The page calls its own origin; there is none here.
const withOrigin = HttpClient.mapRequest(HttpClientRequest.prependUrl("http://lab.test"));

const answering = (status: number, body: string) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status, headers: { "content-type": body === "" ? "text/plain" : "application/json" } })))).pipe(withOrigin)
  );
const refusing = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) => Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) }))).pipe(withOrigin)
);

const calls = {
  state: stateCall.pipe(Effect.asVoid, Effect.mapError(problemFromError)),
  send: sendCall("/api/verify", "{}").pipe(Effect.asVoid, Effect.mapError(problemFromError))
};

for (const [name, call] of Object.entries(calls)) {
  const problem = (layer: Layer.Layer<HttpClient.HttpClient>) => Effect.runPromise(call.pipe(Effect.flip, Effect.provide(layer))).then((p) => p._tag);

  describe(`the ${name} call`, () => {
    test("a refused connection is a server that is not there", async () => {
      expect(await problem(refusing)).toBe("Unreachable");
    });

    test("so is the proxy's answer when the server is down: vite says 500 with nothing in it, others 502 to 504", async () => {
      for (const status of [500, 502, 503, 504]) expect(await problem(answering(status, ""))).toBe("Unreachable");
    });

    test("any other answer the contract does not know is a mismatch", async () => {
      expect(await problem(answering(200, "{}"))).toBe("Mismatch");
      expect(await problem(answering(404, JSON.stringify({ error: "not found" })))).toBe("Mismatch");
    });
  });
}

test("a refusal of the server's (a 200 that says no) is an answer, not a problem", async () => {
  const ack = await Effect.runPromise(sendCall("/api/verify", "{}").pipe(Effect.provide(answering(200, JSON.stringify({ ok: false, text: "a run is going" })))));
  expect(ack).toEqual({ ok: false, text: "a run is going" });
});
