// Makes the record that checkRun.ts checks: clients that write down what they ask and what they are answered, over HTTP as real ones do, and the queries that
// read what the database holds.
import type { Client } from "pg";
import type { Answer, LogEvent, Operation, Place, Read, Refusal, Request, ViewSample } from "./History.ts";

export interface RecordingClient {
  readonly send: (request: Request) => Promise<Answer>;
  readonly read: (walletId: string) => Promise<Read["result"]>;
}

export interface Recorder {
  readonly operations: ReadonlyArray<Operation>;
  readonly reads: ReadonlyArray<Read>;
  // One client, which asks one thing at a time. `baseUrl` is asked for at each request, so a test can move a client to another process.
  readonly client: (name: string, baseUrl: () => string, options?: { readonly timeoutMs?: number }) => RecordingClient;
}

const field = (body: unknown, name: string): unknown => (typeof body === "object" && body !== null ? Reflect.get(body, name) : undefined);
const refusals = new Map<unknown, Refusal>([
  ["InsufficientFunds", "insufficient_funds"],
  ["WalletNotFound", "wallet_not_found"],
  ["WalletAlreadyExists", "wallet_already_exists"]
]);

// The marker as a client gets it: `"<transaction id>:<position>"`.
const placeOf = (marker: unknown): Place | null => {
  const parts = typeof marker === "string" ? /^(\d+):(\d+)$/.exec(marker) : null;
  return parts === null ? null : { transactionId: BigInt(parts[1] ?? ""), position: BigInt(parts[2] ?? "") };
};

export const answerOf = (status: number, body: unknown): Answer => {
  const marker = placeOf(field(body, "marker"));
  if (status === 201 && marker !== null) return { kind: "created", marker };
  if (status === 200) return { kind: "repeated", marker };
  // the server failed: a 500 can be a COMMIT whose answer it lost
  if (status >= 500) return { kind: "unknown", why: `${status} ${JSON.stringify(body)}` };
  const why = refusals.get(field(body, "errorType"));
  if (why !== undefined) return { kind: "refused", why };
  if (field(body, "violationCode") === "IDEMPOTENCY_MISMATCH") return { kind: "mismatch" };
  if (status === 409) return { kind: "conflict" };
  // the test asked for something the API does not take: not a result
  throw new Error(`an answer the recorder does not know: ${status} ${JSON.stringify(body)}`);
};

const commandOf = (request: Request): readonly [command: string, input: object] => {
  switch (request.kind) {
    case "open": return ["open_wallet", { walletId: request.walletId, owner: request.owner, initialBalance: request.initialBalance }];
    case "deposit": return ["deposit", { depositId: request.depositId, walletId: request.walletId, amount: request.amount, description: "" }];
    case "withdraw": return ["withdraw", { withdrawalId: request.withdrawalId, walletId: request.walletId, amount: request.amount, description: "" }];
    case "transfer":
      return ["transfer_money", { transferId: request.transferId, fromWalletId: request.fromWalletId, toWalletId: request.toWalletId, amount: request.amount, description: "" }];
    case "close": return ["close_wallet", { walletId: request.walletId }];
  }
};

export const makeRecorder = (): Recorder => {
  const operations: Array<Operation> = [];
  const reads: Array<Read> = [];
  const now = () => performance.now();

  const client: Recorder["client"] = (name, baseUrl, { timeoutMs = 10_000 } = {}) => {
    // a string when no answer came, and why: a lost connection, or none within the time
    const ask = async (path: string, init: RequestInit = {}): Promise<{ readonly status: number; readonly body: unknown } | string> => {
      try {
        const response = await fetch(`${baseUrl()}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        const text = await response.text();
        return { status: response.status, body: text === "" ? null : JSON.parse(text) };
      } catch (error) {
        return error instanceof Error ? `${error.message}${error.cause === undefined ? "" : `: ${String(error.cause)}`}` : String(error);
      }
    };
    return {
      send: async (request) => {
        const [command, input] = commandOf(request);
        const startedAt = now();
        const reply = await ask(`/api/commands/${command}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
        const endedAt = now();
        const answer: Answer = typeof reply === "string" ? { kind: "unknown", why: reply } : answerOf(reply.status, reply.body);
        operations.push({ client: name, request, startedAt, endedAt, answer });
        return answer;
      },
      read: async (walletId) => {
        const startedAt = now();
        const answered = await ask(`/api/wallets/${walletId}`);
        const reply = typeof answered === "string" ? null : answered;
        const endedAt = now();
        const balance = field(reply?.body, "balance");
        if (reply !== null && reply.status < 500 && reply.status !== 404 && typeof balance !== "number") {
          throw new Error(`an answer the recorder does not know: ${reply.status} ${JSON.stringify(reply.body)}`);
        }
        const result = reply?.status === 404 ? "not_found" : reply?.status === 200 && typeof balance === "number" ? balance : "unavailable";
        reads.push({ client: name, walletId, startedAt, endedAt, result });
        return result;
      }
    };
  };
  return { operations, reads, client };
};

export const readLog = async (db: Client): Promise<{ readonly log: ReadonlyArray<LogEvent>; readonly audit: ReadonlyArray<bigint> }> => {
  const events = await db.query<{ transaction_id: string; position: string; type: string; data: Record<string, unknown>; causation_id: string | null }>(
    "SELECT transaction_id::text, position::text, type, data, causation_id::text FROM crablet_events"
  );
  const commands = await db.query<{ transaction_id: string }>("SELECT transaction_id::text FROM crablet_commands");
  return {
    log: events.rows.map((row) => ({
      place: { transactionId: BigInt(row.transaction_id), position: BigInt(row.position) },
      type: row.type,
      data: row.data,
      causationId: row.causation_id === null ? null : BigInt(row.causation_id)
    })),
    audit: commands.rows.map((row) => BigInt(row.transaction_id))
  };
};

// A view of the wallets' balances, by its name and its table.
export interface BalanceView {
  readonly name: string;
  readonly table: string;
}
export const walletBalances: BalanceView = { name: "wallet-balance-view", table: "wallet_balance_view" };

// A balance view and its cursor. ONE statement, so one snapshot: two would let a batch commit between them.
export const sampleBalances = async (db: Client, view: BalanceView = walletBalances): Promise<ViewSample | null> => {
  const { rows } = await db.query<{ transaction_id: string; position: string; balances: Record<string, number> | null }>(
    `SELECT last_transaction_id::text AS transaction_id, last_position::text AS position,
            (SELECT json_object_agg(wallet_id, balance) FROM ${db.escapeIdentifier(view.table)}) AS balances
       FROM crablet_view_progress WHERE view_name = $1`,
    [view.name]
  );
  const row = rows[0];
  if (row === undefined) return null;
  return { cursor: { transactionId: BigInt(row.transaction_id), position: BigInt(row.position) }, balances: new Map(Object.entries(row.balances ?? {})) };
};
