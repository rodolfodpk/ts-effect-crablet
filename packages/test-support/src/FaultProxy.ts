// A TCP proxy in front of a test's Postgres that breaks the network on purpose. (Over TLS it cannot tell the statements apart: only `cut` works.) It can make every connection silent, as a partition does, or ONE
// connection silent at a chosen statement. Silent means no FIN and no RST: the packets stop, the sockets stay open, and neither end is told.
//
//     const proxy = await startFaultProxy(db.connInfo);
//     const lost = proxy.silence({ statement: /^COMMIT/, after: /INSERT INTO orders/, side: "answer" });
//     ... run the work through { host: proxy.host, port: proxy.port } ...
//     await lost.happened;   // the server has committed, and its answer went nowhere
import net from "node:net";
import { FrontendReader } from "./internal/FrontendMessages.ts";

export interface SilenceRule {
  // The statement at which the connection goes silent.
  readonly statement: RegExp;
  // Only on a connection that sent a statement like this one before: it tells one transaction's COMMIT from another's.
  readonly after?: RegExp | undefined;
  // `request`: the statement never reaches the server. `answer`: the server runs it, and its answer never comes back.
  readonly side: "request" | "answer";
}

export interface Silenced {
  readonly statement: string;
  // `Date.now()` when the statement was held back, or when the server's answer to it was.
  readonly at: number;
}

export interface Silence {
  // Resolves when the fault has happened. A test waits for it, so that it cannot pass because nothing went wrong.
  readonly happened: Promise<Silenced>;
  readonly silenced: () => Silenced | null;
}

export interface FaultProxy {
  readonly host: string;
  readonly port: number;
  // Makes one connection silent, the first that matches; the others work. Each call silences one more.
  readonly silence: (rule: SilenceRule) => Silence;
  // Makes every connection silent, and the new ones too, until `reset`.
  readonly cut: () => void;
  // Ends the connections that `silence` made silent, on both sides, and no other: the operating systems have given up on them.
  readonly giveUp: () => void;
  // Ends every connection, on both sides, and lets new ones through: the network is back, and the operating systems have given up on the old connections.
  readonly reset: () => void;
  readonly stop: () => Promise<void>;
}

interface Armed {
  readonly rule: SilenceRule;
  taken: boolean;
  readonly happen: (statement: string) => void;
}

export const startFaultProxy = async (target: { readonly host: string; readonly port: number }): Promise<FaultProxy> => {
  const armed: Array<Armed> = [];
  const sockets = new Set<net.Socket>();
  const silentSockets = new Set<net.Socket>();
  let cut = false;

  // `noDelay` on both sides: it passes a statement on in several small writes, and Linux would hold each back for the answer to the one before, 46 ms a statement.
  const server = net.createServer({ noDelay: true }, (client) => {
    const upstream = net.connect({ port: target.port, host: target.host, noDelay: true });
    const reader = new FrontendReader();
    // the rules whose `after` this connection has satisfied
    const ready = new Set<Armed>();
    let silent: { readonly side: SilenceRule["side"]; readonly by: Armed; readonly statement: string } | null = null;

    // The statement whose answer is to be lost was sent, and the `Sync` that ends it was not: without that the server would not answer.
    let unfinished = false;

    // Whether the message goes on to the server.
    const pass = (statement: string | null, runs: boolean): boolean => {
      if (cut || silent !== null) return false;
      if (statement === null) return true;
      for (const one of armed) {
        const { rule } = one;
        if (!one.taken && (rule.after === undefined || ready.has(one)) && (runs || rule.side === "request") && rule.statement.test(statement)) {
          one.taken = true;
          silent = { side: rule.side, by: one, statement };
          silentSockets.add(client).add(upstream);
          if (rule.side === "answer") return true;
          one.happen(statement);
          return false;
        }
        if (rule.after?.test(statement) === true) ready.add(one);
      }
      return true;
    };

    client.on("data", (chunk) => {
      for (const message of reader.push(chunk)) {
        if (pass(message.statement, message.runs)) {
          upstream.write(message.bytes);
          unfinished = silent !== null && !message.ends;
        } else if (unfinished && !cut) {
          upstream.write(message.bytes);
          unfinished = !message.ends;
        }
      }
    });
    upstream.on("data", (chunk) => {
      if (cut) return;
      if (silent === null) client.write(chunk);
      else if (silent.side === "answer") silent.by.happen(silent.statement);
    });

    const end = (one: net.Socket, other: net.Socket) => () => {
      sockets.delete(one);
      silentSockets.delete(one);
      // a silent connection does not tell the other end that it is gone
      if (!cut && silent === null) other.destroy();
    };
    for (const [one, other] of [[client, upstream], [upstream, client]] as const) {
      sockets.add(one);
      one.on("close", end(one, other));
      one.on("error", () => {}); // `close` follows, and is what matters here
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the proxy has no port");

  const reset = () => {
    for (const socket of [...sockets]) socket.destroy();
    cut = false;
  };

  return {
    host: "127.0.0.1",
    port: address.port,
    silence: (rule) => {
      if (rule.statement.global || rule.after?.global === true) throw new Error("a rule's pattern must not have the g flag: it remembers where it stopped");
      let silenced: Silenced | null = null;
      const { promise, resolve } = Promise.withResolvers<Silenced>();
      armed.push({
        rule,
        taken: false,
        happen: (statement) => {
          if (silenced !== null) return;
          silenced = { statement, at: Date.now() };
          resolve(silenced);
        }
      });
      return { happened: promise, silenced: () => silenced };
    },
    giveUp: () => { for (const socket of [...silentSockets]) socket.destroy(); },
    cut: () => { cut = true; },
    reset,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        reset();
      })
  };
};
