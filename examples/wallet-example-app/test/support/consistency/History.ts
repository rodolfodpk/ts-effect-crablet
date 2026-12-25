// What a consistency test knows after a run: what each client asked, when, and what it was answered (kept by the clients), and what the database holds (read
// at the end, or while the run goes on). Plain data, so that a failed run can be written to a file and checked again.

// A place in the log. Events are ordered by it: the transaction first, then the position (ADR-0012).
export interface Place {
  readonly transactionId: bigint;
  readonly position: bigint;
}

export type Request =
  | { readonly kind: "open"; readonly walletId: string; readonly owner: string; readonly initialBalance: number }
  | { readonly kind: "deposit"; readonly depositId: string; readonly walletId: string; readonly amount: number }
  | { readonly kind: "withdraw"; readonly withdrawalId: string; readonly walletId: string; readonly amount: number }
  | { readonly kind: "transfer"; readonly transferId: string; readonly fromWalletId: string; readonly toWalletId: string; readonly amount: number }
  | { readonly kind: "close"; readonly walletId: string };

export type Refusal = "insufficient_funds" | "wallet_not_found" | "wallet_already_exists";

export type Answer =
  // "Done" by this request, and where in the log.
  | { readonly kind: "created"; readonly marker: Place }
  // "Already done", and where the earlier write is.
  | { readonly kind: "repeated"; readonly marker: Place | null }
  // The domain said no.
  | { readonly kind: "refused"; readonly why: Refusal }
  // The key belongs to another request.
  | { readonly kind: "mismatch" }
  // The framework says that nothing was written: a conflict out of retries.
  | { readonly kind: "conflict" }
  // No answer, or one that does not say: the write may be there or not.
  // `why`: what came instead, for whoever reads a run that failed; no rule looks at it.
  | { readonly kind: "unknown"; readonly why?: string | undefined };

export interface Operation {
  readonly client: string;
  readonly request: Request;
  // On one clock, the recorder's.
  readonly startedAt: number;
  readonly endedAt: number;
  readonly answer: Answer;
}

// A strict read of one wallet's balance: a number, no such wallet, or no answer (a `503`, a lost connection).
export interface Read {
  readonly client: string;
  readonly walletId: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly result: number | "not_found" | "unavailable";
}

export interface LogEvent {
  readonly place: Place;
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
  // The position of the event that caused it.
  readonly causationId: bigint | null;
}

// A view and its own cursor, read in one snapshot.
export interface ViewSample {
  readonly cursor: Place;
  readonly balances: ReadonlyMap<string, number>;
}

// What a consumer was given, in the order it was given it, repeats included.
export interface Delivery {
  readonly consumer: string;
  readonly types: ReadonlySet<string>;
  readonly received: ReadonlyArray<Place>;
}

export interface Run {
  readonly operations: ReadonlyArray<Operation>;
  readonly reads: ReadonlyArray<Read>;
  readonly log: ReadonlyArray<LogEvent>;
  // The transaction of each row of the command audit.
  readonly audit: ReadonlyArray<bigint>;
  readonly samples: ReadonlyArray<ViewSample>;
  readonly deliveries: ReadonlyArray<Delivery>;
  // Whether everything had caught up when the log was read: only then must every consumer have every event, and every wallet its welcome.
  readonly settled: boolean;
}

export const comparePlaces = (a: Place, b: Place): number =>
  a.transactionId !== b.transactionId ? (a.transactionId < b.transactionId ? -1 : 1) : a.position === b.position ? 0 : a.position < b.position ? -1 : 1;

export const showPlace = (place: Place): string => `${place.transactionId}:${place.position}`;

// The file form of a run: JSON has no bigint, map or set.
export const runToJson = (run: Run): string =>
  JSON.stringify(run, (_, value: unknown) =>
    typeof value === "bigint" ? { $bigint: value.toString() } : value instanceof Map ? { $map: [...value] } : value instanceof Set ? { $set: [...value] } : value
  );
const tagged = (value: unknown, tag: string): unknown => (typeof value === "object" && value !== null && tag in value ? Reflect.get(value, tag) : undefined);
export const runFromJson = (json: string): Run =>
  JSON.parse(json, (_, value: unknown) => {
    const int = tagged(value, "$bigint");
    if (typeof int === "string") return BigInt(int);
    const map = tagged(value, "$map");
    if (Array.isArray(map)) return new Map(map);
    const set = tagged(value, "$set");
    return Array.isArray(set) ? new Set(set) : value;
  }) as Run;
