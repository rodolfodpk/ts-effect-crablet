import * as Schema from "effect/Schema";
import { HttpApiSchema } from "effect/http-api"; // also registers the `httpApiStatus` schema annotation used below
import type { Cause } from "effect";
import { kindOf, type DomainErrorKind, type ErrorKind, type KindedError } from "@crablet/commands/Errors";

// RFC 7807 (Problem Details for HTTP APIs) response bodies for the command API.
//
// Deliberately plain Schema.Class, NOT Schema.TaggedError: TaggedError's automatic `_tag` field
// leaks into the encoded JSON body (and no `type`/`title` fields are added for you), so it is not
// RFC 7807-shaped. A plain Schema.Class encodes to exactly its declared fields, nothing more. The
// `httpApiStatus` class annotation sets the real HTTP status line independently of the body shape
// (verified against a running server on Effect 4).
//
// One shared "bad request" shape covers every 400 case (invalid or malformed payload, malformed
// correlation header), plus dedicated shapes for a DCB conflict (409), a database that is late (503) and the catch-all (500). A
// command's own domain errors each get a response schema of their own (`problemSchemaOf` below).
// Every problem is served as `application/problem+json` (RFC 7807's media type).

export const CommandApiBadRequestType = "urn:crablet:problem:command-api:bad-request";
export const CommandApiDcbConcurrencyType = "urn:crablet:problem:command-api:dcb-concurrency";
export const CommandApiUnexpectedErrorType = "urn:crablet:problem:command-api:unexpected-error";
export const CommandApiDatabaseLateType = "urn:crablet:problem:command-api:database-late";
export const CommandApiIdempotencyMismatchType = "urn:crablet:problem:command-api:idempotency-mismatch";

// One thing wrong with the request body: where (a path into it: property names and array indexes) and what, in the
// schema check's own words. Never the received value.
export const InputIssueProblem = Schema.Struct({
  path: Schema.Array(Schema.Union([Schema.String, Schema.Int])).annotate({
    description: "Where in the request body: property names and array indexes, outermost first."
  }),
  message: Schema.String
}).annotate({ identifier: "InputIssue" });

export class CommandApiBadRequest extends Schema.Class<CommandApiBadRequest>("CommandApiBadRequest")(
  {
    type: Schema.Literal(CommandApiBadRequestType),
    title: Schema.Literal("Bad Request"),
    status: Schema.Literal(400),
    detail: Schema.String,
    // Present when the body parsed but did not match the command's input: one entry per failed field (RFC 7807 allows
    // extension members). Absent for a body that is not valid JSON, and for the other 400s (an unknown view, a bad header).
    errors: Schema.optionalKey(Schema.Array(InputIssueProblem))
  },
  { httpApiStatus: 400 }
) {
  static of(detail: string, errors?: ReadonlyArray<{ readonly path: ReadonlyArray<string | number>; readonly message: string }>): CommandApiBadRequest {
    return new CommandApiBadRequest({
      type: CommandApiBadRequestType,
      title: "Bad Request",
      status: 400,
      detail,
      ...(errors !== undefined && errors.length > 0 ? { errors } : {})
    });
  }
}

// A refused append: the command's decision went stale (`Conflict`, after its retries ran out). See CommandApiLive.ts for the
// translation. `violationCode` says which check refused it: DCB_VIOLATION (the decision model changed) or GUARD_VIOLATION (a
// lifecycle guard changed). An id that is already taken is not this: a command decides it and fails with its own domain error.
export class CommandConflict extends Schema.Class<CommandConflict>("CommandConflict")(
  {
    type: Schema.Literal(CommandApiDcbConcurrencyType),
    title: Schema.Literal("Conflict"),
    status: Schema.Literal(409),
    detail: Schema.String,
    violationCode: Schema.String,
    hint: Schema.Literal("Refresh state and retry the command if it is still valid.")
  },
  { httpApiStatus: 409 }
) {
  static of(detail: string, violationCode: string): CommandConflict {
    return new CommandConflict({
      type: CommandApiDcbConcurrencyType,
      title: "Conflict",
      status: 409,
      detail,
      violationCode,
      hint: "Refresh state and retry the command if it is still valid."
    });
  }
}

// A request id (`idempotentBy`) already used by a DIFFERENT request: the same key with another body (`IdempotencyMismatch`, ADR-0034). The earlier request
// stands and this one was not applied. Not a conflict to retry: a retry with the same body gets the same answer. Send a new request id, or the original body.
export class CommandIdempotencyMismatch extends Schema.Class<CommandIdempotencyMismatch>("CommandIdempotencyMismatch")(
  {
    type: Schema.Literal(CommandApiIdempotencyMismatchType),
    title: Schema.Literal("Unprocessable Content"),
    status: Schema.Literal(422),
    detail: Schema.String,
    violationCode: Schema.Literal("IDEMPOTENCY_MISMATCH"),
    hint: Schema.Literal("This request id was already used with a different body. Send a new request id for a new request.")
  },
  { httpApiStatus: 422 }
) {
  static of(detail: string): CommandIdempotencyMismatch {
    return new CommandIdempotencyMismatch({
      type: CommandApiIdempotencyMismatchType,
      title: "Unprocessable Content",
      status: 422,
      detail,
      violationCode: "IDEMPOTENCY_MISMATCH",
      hint: "This request id was already used with a different body. Send a new request id for a new request."
    });
  }
}

// A command's own domain error (a `DomainError`, see @crablet/commands/Errors) presented generically:
// the error's KIND decides the HTTP status, with no per-command code needed.
//   not_found -> 404   invalid -> 400   conflict -> 409   forbidden -> 403
// `errorType` is the error's tag, `detail` its message (or the tag when it has none), and `fields` its
// declared fields (RFC 7807 allows extension members).
export const problemStatusOf = { not_found: 404, invalid: 400, conflict: 409, forbidden: 403 } as const;
const problemTitleOf = { not_found: "Not Found", invalid: "Bad Request", conflict: "Conflict", forbidden: "Forbidden" } as const;

// The problem body of a domain error, as `domainProblemOf` builds it and a command endpoint declares it (one `<Tag>Problem` per declared error).
export interface DomainProblemBody {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly errorType: string;
  readonly fields: { readonly [x: string]: unknown };
}

// Is this a domain error's problem body (as `domainProblemOf` builds it)?
export const isDomainProblemBody = (value: unknown): value is DomainProblemBody =>
  typeof value === "object" && value !== null && "errorType" in value && typeof value.errorType === "string" && "fields" in value && typeof value.fields === "object" && value.fields !== null &&
  "type" in value && "title" in value && "status" in value && "detail" in value;

export const domainProblemOf = (kind: ErrorKind, error: unknown): DomainProblemBody => {
  const tag = (error as { _tag?: string })._tag ?? "DomainError";
  const message = (error as { message?: string }).message;
  const declared = (error as { constructor?: { fields?: Record<string, Schema.Top> } }).constructor?.fields ?? {};
  const values = Object.fromEntries(Object.keys(declared).map((key) => [key, (error as Record<string, unknown>)[key]]));
  // Encoded by the error's own field schemas, as an event's payload is: a field that transforms (an `Instant`) goes out as its text.
  // type escape: `declared` is read off the error instance's constructor at run time, so the compiler cannot know its field schemas need no services to encode
  const fields = Schema.encodeUnknownSync(Schema.Struct(declared as never))(values);
  return {
    type: `urn:crablet:problem:command-api:${kind.replace("_", "-")}`,
    title: problemTitleOf[kind],
    status: problemStatusOf[kind],
    detail: message || tag,
    errorType: tag,
    fields
  };
};

// A domain error's problem body, typed from the error itself: what a hand-written endpoint fails with for an error its schema declares
// (`problemSchemaOf(CourseNotFound)`), so the handler is checked against it. The kind comes from the error's class.
//
//     if (!row) return yield* Effect.fail(problemOf(new CourseNotFound({ courseId })));
export interface ProblemOf<E extends { readonly _tag: string }> {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly errorType: E["_tag"];
  readonly fields: Omit<E, keyof Cause.YieldableError | "_tag" | typeof DomainErrorKind>;
}
export const problemOf = <E extends KindedError & { readonly _tag: string }>(error: E): ProblemOf<E> =>
  domainProblemOf(kindOf(error) ?? "invalid", error) as ProblemOf<E>;

// The response schema of ONE declared domain error: exactly what `domainProblemOf` produces for it, with
// the error's own fields typed. Used to document and to encode the response; the API description gets one
// component per error (`<Tag>Problem`). The same class always yields the same schema instance.
export interface DeclaredDomainError {
  readonly kind: ErrorKind;
  readonly tag: string;
  readonly fields: Record<string, Schema.Top>;
}
// A domain error's problem body, typed from the error class itself (its `tag` and `fields` statics). `title` and `status` are
// wider than the runtime literals because a class carries its `kind` as a union; `errorType` and `fields` are exact.
export type ProblemBody<E> = E extends { readonly tag: infer Tag extends string; readonly fields: infer F extends Record<string, Schema.Top> }
  ? Schema.Codec<{
      readonly type: string;
      readonly title: string;
      readonly status: number;
      readonly detail: string;
      readonly errorType: Tag;
      readonly fields: Schema.Schema.Type<Schema.Struct<F>>;
    }>
  : never;
const problemSchemaCache = new WeakMap<object, Schema.Top>();
export const problemSchemaOf = <E extends DeclaredDomainError>(error: E): ProblemBody<E> => {
  const cached = problemSchemaCache.get(error);
  // type escape: the schema is built from the error class at run time; `ProblemBody<E>` is the type that construction yields, asserted here and at the return below
  if (cached !== undefined) return cached as unknown as ProblemBody<E>;
  const schema = Schema.Struct({
    type: Schema.String,
    title: Schema.Literal(problemTitleOf[error.kind]),
    status: Schema.Literal(problemStatusOf[error.kind]),
    detail: Schema.String,
    errorType: Schema.Literal(error.tag),
    fields: Schema.Struct(error.fields)
  })
    .annotate({ httpApiStatus: problemStatusOf[error.kind], identifier: `${error.tag}Problem` })
    .pipe(HttpApiSchema.asJson({ contentType: "application/problem+json" }));
  problemSchemaCache.set(error, schema);
  // type escape: see above
  return schema as unknown as ProblemBody<E>;
};

// The server's `lock_timeout` (after the retries) or `statement_timeout` ended the command (ADR-0060): it was rolled back, so nothing of it was applied, and the same
// request can be sent again after `Retry-After`. Only these two. A lost connection stays the generic 500, a full pool with it: the command may have been applied.
export class CommandDatabaseLate extends Schema.Class<CommandDatabaseLate>("CommandDatabaseLate")(
  {
    type: Schema.Literal(CommandApiDatabaseLateType),
    title: Schema.Literal("Service Unavailable"),
    status: Schema.Literal(503),
    detail: Schema.Literal("The database took too long. The command was not applied: send it again."),
    retryAfterSeconds: Schema.Int
  },
  { httpApiStatus: 503 }
) {
  static readonly instance = new CommandDatabaseLate({
    type: CommandApiDatabaseLateType,
    title: "Service Unavailable",
    status: 503,
    detail: "The database took too long. The command was not applied: send it again.",
    retryAfterSeconds: 1
  });
}

export class CommandApiUnexpectedError extends Schema.Class<CommandApiUnexpectedError>(
  "CommandApiUnexpectedError"
)(
  {
    type: Schema.Literal(CommandApiUnexpectedErrorType),
    title: Schema.Literal("Internal Server Error"),
    status: Schema.Literal(500),
    detail: Schema.Literal("Unexpected command API error")
  },
  { httpApiStatus: 500 }
) {
  static readonly instance = new CommandApiUnexpectedError({
    type: CommandApiUnexpectedErrorType,
    title: "Internal Server Error",
    status: 500,
    detail: "Unexpected command API error"
  });
}
