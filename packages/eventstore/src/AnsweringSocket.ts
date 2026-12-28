// A connection to Postgres that ends itself when the server does not answer (ADR-0060). The driver runs BEGIN, COMMIT and ROLLBACK uninterruptibly, so on a
// connection that went silent (no FIN, no RST) such a statement, and the connection's place in the pool, wait until the operating system gives the connection up:
// about 15 minutes with Linux's default settings. A pool can lose every place that way (app/test/integration/exhausted-pool.test.ts). TCP keepalives do not help: they are
// not sent while sent data has no acknowledgement. Node offers no TCP_USER_TIMEOUT, so the limit is on the answer, not on the acknowledgement: it must be longer
// than the longest statement.
//
// The driver takes a transport of ours (`stream`), and closes the connection like any other that broke: the statement fails with a `ConnectionError`.
import { Duration, Option, Redacted } from "effect";
import net from "node:net";
import { Duplex } from "node:stream";
import type { PgClient } from "@effect/sql-pg";

export const defaultAnswerTimeoutMs = 60_000;

// A `Duplex` around the TCP socket, and not the socket itself: over TLS, Node reads and writes a real socket's handle directly, and nothing would be seen here.
class AnsweringSocket extends Duplex {
  readonly #socket: net.Socket;
  readonly #limitMs: number;
  // Runs from the first thing sent since the server was last heard from. So an idle connection has none, one that LISTENs included.
  #waiting: NodeJS.Timeout | undefined;

  constructor(socket: net.Socket, limitMs: number) {
    super({ allowHalfOpen: true });
    this.#socket = socket;
    this.#limitMs = limitMs;
    socket.on("data", (chunk) => {
      this.#heard();
      if (!this.push(chunk)) socket.pause();
    });
    socket.on("end", () => this.push(null));
    socket.on("error", (error) => this.destroy(error));
    socket.on("close", () => this.destroy());
  }

  #heard(): void {
    clearTimeout(this.#waiting);
    this.#waiting = undefined;
  }

  override _read(): void {
    this.#socket.resume();
  }

  override _write(chunk: Uint8Array, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.#waiting ??= setTimeout(() => {
      this.destroy(new Error(`the server did not answer in ${this.#limitMs} ms: the connection is taken for dead`));
    }, this.#limitMs).unref();
    this.#socket.write(chunk, done);
  }

  override _final(done: (error?: Error | null) => void): void {
    this.#socket.end(() => done());
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.#heard();
    this.#socket.destroy();
    done(error);
  }
}

// Where a config connects to, as the driver reads it: its fields first, then its URL's. Null for what is not TCP (a Unix socket does not go silent) and for a URL
// that is not one, which the driver refuses with its own message.
export const addressOf = (config: Pick<PgClient.PgPoolConfig, "url" | "host" | "port" | "path">): { readonly host: string; readonly port: number } | null => {
  if (config.path !== undefined) return null;
  const url = config.url === undefined ? null : URL.parse(Redacted.value(config.url));
  if (config.url !== undefined && url === null) return null;
  const inUrl = url === null ? "" : (url.searchParams.get("host") ?? decodeURIComponent(url.hostname.replace(/^\[(.*)\]$/u, "$1")));
  const host = config.host ?? (inUrl === "" ? "localhost" : inUrl);
  const portInUrl = url === null ? "" : (url.searchParams.get("port") ?? url.port);
  const port = config.port ?? (portInUrl === "" ? 5432 : Number(portInUrl));
  return host.startsWith("/") || !Number.isInteger(port) ? null : { host, port };
};

// `config`, whose connections end themselves when the server has not answered for `limitMs`. One that brings a `stream` of its own keeps it.
export const answersWithin = (limitMs: number, config: PgClient.PgPoolConfig): PgClient.PgPoolConfig => {
  const address = addressOf(config);
  if (config.stream !== undefined || address === null) return config;
  // The driver sets keepalives on the sockets it opens only, so they are set here; it still refuses a value that is not one.
  const keepAlive = Option.map(Option.flatMap(Option.fromNullishOr(config.keepAlive), Duration.fromInput), Duration.toMillis);
  return {
    ...config,
    stream: () =>
      new AnsweringSocket(
        net.connect({ ...address, noDelay: true, ...(Option.isSome(keepAlive) ? { keepAlive: true, keepAliveInitialDelay: keepAlive.value } : {}) }),
        limitMs
      )
  };
};
