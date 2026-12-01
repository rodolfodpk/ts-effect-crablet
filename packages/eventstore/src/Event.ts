import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { Effect } from "effect";
import { EventDecodingFailure, decodingErrorOf, reportDecodingError, type DecodingIssue, type EventDecodingError } from "./EventDecoding.ts";
import type { StoredEvent } from "./EventStore.ts";
import * as AppendEvent from "./AppendEvent.ts";
import * as Query from "./Query.ts";
import * as Tag from "./Tag.ts";
import { hasPersonalData, personalValues } from "./Personal.ts";

// An event definition is the single source of truth for one kind of event: its type name, its
// payload schema, which tags it carries, and how to query for it. Command handlers, models and
// idempotency checks all go through it, so a type string or a tag key is never retyped (and a typo
// in one is a compile error, not a silent "matches nothing").
//
//     export const DepositMade = defineEvent("DepositMade", {
//       schema: Schema.Struct({ walletId: Schema.String, depositId: Schema.String, amount: Schema.Number }),
//       tags: (d) => ({ wallet_id: d.walletId, deposit_id: d.depositId })
//     });
//
//     DepositMade({ walletId: "w1", depositId: "d1", amount: 10 })   // -> AppendEvent with both tags
//     DepositMade.where({ deposit_id: "d1" })                        // -> Query; unknown tag keys don't compile
//
// A tag value may be a LIST: one tag per distinct element, same key. For an event that concerns many
// entities at once (each extra tag is one more append lock, so keep such lists modest):
//
//     tags: (d) => ({ product_id: d.items.map((i) => i.productId) })   // -> product_id=p1, product_id=p2
//
// PATTERN PRIMER - a function with properties: `EventDef` below has a *call signature* (you call it
// to build an event) AND properties (`type`, `decode`, `where`). TypeScript models this directly; at
// runtime it is a plain function with extra fields attached via `Object.assign`.

type TagValue = string | number;

export interface EventDef<Type extends string, Data, TagKeys extends string> {
  // Build the event to append. `extraTags` are added after the tags derived from the payload - for
  // tags that are scoping context rather than part of the event's own data (e.g. a period).
  (data: Data, extraTags?: ReadonlyArray<Tag.Tag>): AppendEvent.AppendEvent;
  readonly type: Type;
  // The payload's type, for annotations: `type Deposit = typeof DepositMade.Type`, as with an Effect `Schema`. Type-only: at run time it is undefined.
  readonly Type: Data;
  // The payload schema (what the event log API documents, and what personal-data handling reads: see Personal.ts).
  readonly schema: Schema.Constraint;
  // Validate and narrow a stored event's raw JSON payload. Throws an `EventDecodingFailure` (paths and messages, never the value) if the stored data does
  // not match the schema; `EventStore.project` turns it into a typed `EventDecodingError` that names the event's position and type (ADR-0017).
  readonly decode: (raw: unknown) => Data;
  // The same for a STORED EVENT, as an Effect for the readers that are not models (view projectors, automations, the outbox): a payload this definition
  // cannot read fails with the typed `EventDecodingError` (position, transaction, type, issues), is logged once and counted, and is never skipped. In a
  // processor that failure is recorded against it (and, after `maxErrors`, marks it FAILED) instead of silently projecting something wrong. Casting
  // `event.data` instead validates nothing (ADR-0017).
  readonly decodeStored: (event: Pick<StoredEvent, "data" | "position" | "transactionId">) => Effect.Effect<Data, EventDecodingError>;
  // Query for events of this type, optionally restricted to events carrying these tag values.
  // Only tag keys this event declares are accepted.
  readonly where: (filter?: { readonly [K in TagKeys]?: TagValue | undefined }) => Query.Query;
}

// `Instant`, the type of an instant in a payload, is in its own module (it imports only Effect, so a browser can import it); re-exported here.
export { Instant } from "./Instant.ts";

export const defineEvent = <
  Type extends string,
  S extends Schema.Constraint,
  T extends Record<string, TagValue | ReadonlyArray<TagValue> | null | undefined>
>(
  type: Type,
  def: { readonly schema: S; readonly tags: (data: Schema.Schema.Type<S>) => T }
): EventDef<Type, Schema.Schema.Type<S>, Extract<keyof T, string>> => {
  const decodeRaw = Schema.decodeUnknownSync(def.schema as never) as unknown as (raw: unknown, options?: { readonly errors?: "first" | "all" }) => Schema.Schema.Type<S>;
  const encodeRaw = Schema.encodeUnknownSync(def.schema as never) as unknown as (value: unknown, options?: { readonly errors?: "first" | "all" }) => unknown;
  const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();
  const issuesOf = (error: unknown): ReadonlyArray<DecodingIssue> | undefined => {
    // Stryker disable next-line ConditionalExpression,OptionalChaining: what the sync decoder throws is an Error: a SchemaError, or another without an `issue`, read the same way.
    const issue = (error as { _tag?: string; issue?: SchemaIssue.Issue } | null)?._tag === "SchemaError" ? (error as { issue: SchemaIssue.Issue }).issue : undefined;
    if (issue === undefined) return undefined;
    return formatIssues(issue).issues.map((i) => ({
      // Stryker disable next-line ArrayDeclaration,ConditionalExpression,EqualityOperator: Effect's formatter always gives a path of keys, never segment objects; the fallbacks follow the Standard Schema type (as in @crablet/commands/Errors).
      path: (i.path ?? []).map((segment) => (typeof segment === "object" && segment !== null && "key" in segment ? (segment as { key: PropertyKey }).key : segment)).map((k) => (typeof k === "number" ? k : String(k))),
      message: i.message
    }));
  };
  // Every problem is reported (`errors: "all"`), as paths and messages only: the schema's default messages do not echo the value, so they are safe to log
  // for events that carry personal data (ADR-0017). Anything that is not a schema failure is rethrown as it is.
  const decode = (raw: unknown): Schema.Schema.Type<S> => {
    try {
      return decodeRaw(raw, { errors: "all" });
    } catch (error) {
      const issues = issuesOf(error);
      if (issues === undefined) throw error;
      throw new EventDecodingFailure(type, issues);
    }
  };

  // What is stored is the payload ENCODED by its schema, the shape `decode` reads back: a field that transforms (an `Instant`, stored as ISO text and read
  // as a DateTime) is stored as its text, and a command folding the events it is about to append reads them as it reads stored ones. A payload that does
  // not fit its schema is a defect, caught where the event is built; the message names paths, never values (personal data).
  const encode = (data: Schema.Schema.Type<S>): unknown => {
    try {
      return encodeRaw(data, { errors: "all" });
    } catch (error) {
      const issues = issuesOf(error);
      if (issues === undefined) throw error;
      throw new Error(`event "${type}" cannot be built: ${issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
    }
  };

  const hasPersonal = hasPersonalData(def.schema as never);

  // Tags are stored as plain, indexed text and can never be encrypted or redacted: personal data must not be in one.
  // When the payload marks fields `personal(...)`, building the event fails (a defect, caught in tests) if any tag value
  // equals one of them (compared trimmed and lower-cased, because tags are lower-cased). It catches direct reuse only: a
  // value derived from a personal field (a hash, an opaque id) is exactly what a tag SHOULD use, and is not detected.
  const guardTags = (data: Schema.Schema.Type<S>, tags: ReadonlyArray<Tag.Tag>): void => {
    if (!hasPersonal) return;
    const personalSet = new Set(personalValues(def.schema as never, data));
    for (const tag of tags) {
      if (personalSet.has(tag.value.trim().toLowerCase())) {
        throw new Error(
          `event "${type}": the tag "${tag.key}" carries a value that is also in a field marked personal(...). Tags are stored as plain indexed text and cannot be erased or redacted: tag an opaque id (or a hash) instead.`
        );
      }
    }
  };

  const build = (data: Schema.Schema.Type<S>, extraTags: ReadonlyArray<Tag.Tag> = []) => {
    const builder = AppendEvent.builder(type);
    // `tag` lower-cases the key and skips null/undefined values. A list value becomes one tag per
    // distinct element (same key repeated), e.g. an order touching several products.
    for (const [key, value] of Object.entries(def.tags(data))) {
      const values: ReadonlyArray<TagValue | null | undefined> = Array.isArray(value)
        ? [...new Set((value as ReadonlyArray<TagValue>).map(String))]
        : [value as TagValue | null | undefined];
      for (const one of values) builder.tag(key, one);
    }
    const built = builder.tags(extraTags).data(encode(data)).build();
    guardTags(data, built.tags);
    return built;
  };

  const where = (filter: Record<string, TagValue | undefined> = {}) =>
    Query.forEventAndTags(
      type,
      Object.entries(filter)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => Tag.of(key, String(value)))
    );

  const decodeStored = (event: Pick<StoredEvent, "data" | "position" | "transactionId">): Effect.Effect<Schema.Schema.Type<S>, EventDecodingError> =>
    Effect.suspend(() => {
      try {
        return Effect.succeed(decode(event.data));
      } catch (error) {
        if (!(error instanceof EventDecodingFailure)) throw error;
        return reportDecodingError(decodingErrorOf(error, event));
      }
    });

  return Object.assign(build, { type, schema: def.schema as Schema.Constraint, decode, decodeStored, where }) as EventDef<
    Type,
    Schema.Schema.Type<S>,
    Extract<keyof T, string>
  >;
};
