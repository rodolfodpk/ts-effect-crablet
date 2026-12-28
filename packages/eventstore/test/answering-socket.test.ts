// Where the socket that ends itself connects to, and when it ends (AnsweringSocket.ts), with a plain TCP server in the place of Postgres.
import { describe, expect, test } from "bun:test";
import { Redacted } from "effect";
import net from "node:net";
import type { Duplex } from "node:stream";
import { addressOf, answersWithin } from "../src/AnsweringSocket.ts";

const LIMIT_MS = 100;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// A server that answers "ping" with "pong", says "hello" by itself when `greets`, and answers nothing else.
const withSocket = async (test: (socket: Duplex, seen: { readonly data: () => string; readonly closed: () => boolean; readonly error: () => string | undefined }) => Promise<void>) => {
  const server = net.createServer((peer) => {
    peer.on("data", (chunk) => { if (chunk.toString() === "ping") peer.write("pong"); });
    peer.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  const socket = answersWithin(LIMIT_MS, { host: "127.0.0.1", port }).stream!();
  let data = "";
  let closed = false;
  let error: string | undefined;
  socket.on("data", (chunk) => { data += String(chunk); });
  socket.on("close", () => { closed = true; });
  socket.on("error", (e) => { error = e.message; });
  try {
    await test(socket, { data: () => data, closed: () => closed, error: () => error });
  } finally {
    socket.destroy();
    server.close();
  }
};

describe("answersWithin", () => {
  test("something sent and not answered in time: it ends, with an error that says so, and then `close`", () =>
    withSocket(async (socket, seen) => {
      socket.write("anyone?");
      await sleep(LIMIT_MS / 2);
      expect(seen.closed()).toBe(false);
      await sleep(LIMIT_MS);
      expect(seen.error()).toBe(`the server did not answer in ${LIMIT_MS} ms: the connection is taken for dead`);
      expect(seen.closed()).toBe(true);
    }));

  test("the limit runs from the first thing not answered: more of them do not put it off", () =>
    withSocket(async (socket, seen) => {
      for (let i = 0; i < 4; i++) {
        socket.write("anyone?");
        await sleep(LIMIT_MS / 3);
      }
      expect(seen.closed()).toBe(true);
    }));

  test("answered, it stays, and idle for longer than the limit too", () =>
    withSocket(async (socket, seen) => {
      for (const answers of ["pong", "pongpong"]) {
        socket.write("ping");
        await sleep(LIMIT_MS * 2.5);
        expect(seen.data()).toBe(answers);
      }
      expect(seen.closed()).toBe(false);
    }));

  test("nothing to connect to: the error is the socket's own", async () => {
    const free = net.createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    const { port } = free.address() as net.AddressInfo;
    await new Promise<void>((r) => free.close(() => r()));
    const socket = answersWithin(LIMIT_MS, { host: "127.0.0.1", port }).stream!();
    const error = await new Promise<Error>((r) => socket.on("error", r));
    expect(error.message).toContain("ECONNREFUSED");
  });

  test("a config with a stream of its own, a Unix socket or a URL that is not one is left as it is", () => {
    const own = { stream: () => new net.Socket() };
    for (const config of [own, { path: "/tmp/.s.PGSQL.5432" }, { host: "/tmp" }, { url: Redacted.make("not a url") }]) expect(answersWithin(LIMIT_MS, config)).toBe(config);
  });
});

describe("addressOf: as the driver reads it", () => {
  const url = (text: string) => ({ url: Redacted.make(text) });
  test("the fields, over the URL's, over the defaults", () => {
    expect(addressOf({})).toEqual({ host: "localhost", port: 5432 });
    expect(addressOf({ host: "db", port: 6000 })).toEqual({ host: "db", port: 6000 });
    expect(addressOf(url("postgres://u:p@db:6000/app"))).toEqual({ host: "db", port: 6000 });
    expect(addressOf(url("postgres://u:p@db/app"))).toEqual({ host: "db", port: 5432 });
    expect(addressOf(url("postgres:///app"))).toEqual({ host: "localhost", port: 5432 });
    expect(addressOf({ ...url("postgres://db:6000/app"), host: "other", port: 7000 })).toEqual({ host: "other", port: 7000 });
  });
  test("an IPv6 host, an encoded one, and the URL's parameters", () => {
    expect(addressOf(url("postgres://[::1]:6000/app"))).toEqual({ host: "::1", port: 6000 });
    expect(addressOf(url("postgres://d%62/app"))).toEqual({ host: "db", port: 5432 });
    expect(addressOf(url("postgres://ignored/app?host=db&port=6000"))).toEqual({ host: "db", port: 6000 });
  });
  test("a Unix socket, or a port that is not one, has none", () => {
    expect(addressOf(url("postgres:///app?host=/tmp"))).toBeNull();
    expect(addressOf(url("postgres://db/app?port=x"))).toBeNull();
  });
});
