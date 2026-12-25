// What the generated API description says about the command routes (no server, no database).
import { describe, expect, test } from "bun:test";
import * as Schema from "effect/Schema";
import { OpenApi } from "effect/http-api";
import { defineContract } from "@crablet/commands/Contract";
import { DomainError } from "@crablet/commands/Errors";
import { makeCommandApi } from "../src/CommandApi.ts";
import { inputJsonSchemaProblems } from "../src/InputJsonSchema.ts";

class WalletNotFound extends DomainError("WalletNotFound", { fields: { walletId: Schema.String }, kind: "not_found" }) {}
class InsufficientFunds extends DomainError("InsufficientFunds", {
  fields: { walletId: Schema.String, balance: Schema.Number },
  kind: "invalid"
}) {}

// The API is declared from CONTRACTS: a name, an input Schema and the domain errors. That is all the description needs.
const DepositContract = defineContract({
  name: "deposit",
  errors: [WalletNotFound],
  input: Schema.Struct({ walletId: Schema.String, amount: Schema.Finite.check(Schema.isGreaterThan(0)) })
});
const WithdrawContract = defineContract({
  name: "withdraw",
  errors: [WalletNotFound, InsufficientFunds],
  input: Schema.Struct({ walletId: Schema.String, amount: Schema.Finite })
});
const OpenContract = defineContract({ name: "open", input: Schema.Struct({ walletId: Schema.String }) });

const contracts = [DepositContract, WithdrawContract, OpenContract];

const spec = OpenApi.fromApi(makeCommandApi("/api/commands", contracts)) as any;
const post = (name: string) => spec.paths[`/api/commands/${name}`].post;

describe("the API description of the command routes", () => {
  test("one POST route per command, plus the listing", () => {
    expect(Object.keys(spec.paths).sort()).toEqual(["/api/commands", "/api/commands/deposit", "/api/commands/open", "/api/commands/withdraw"]);
    expect(spec.paths["/api/commands"].get).toBeDefined();
  });

  test("each route's request body is the command's own input schema, constraints included", () => {
    const body = post("deposit").requestBody.content["application/json"].schema;
    expect(body.required).toEqual(["walletId", "amount"]);
    expect(body.properties.amount).toEqual({ type: "number", exclusiveMinimum: 0 });
    expect(post("open").requestBody.content["application/json"].schema.required).toEqual(["walletId"]);
  });

  test("success responses: 201 when created, 200 for an idempotent repeat", () => {
    const responses = post("deposit").responses;
    expect(Object.keys(responses)).toEqual(expect.arrayContaining(["201", "200"]));
  });

  test("failures: the framework's own on every route, a command's declared errors only on its own", () => {
    const statuses = (name: string) => Object.keys(post(name).responses).sort();
    // open: bad payload 400, stale decision 409, a request id reused with a different body 422, unexpected 500, a database that is late 503
    expect(statuses("open")).toEqual(["200", "201", "400", "409", "422", "500", "503"]);
    // deposit adds WalletNotFound (404); withdraw adds it and InsufficientFunds (kind invalid -> 400)
    expect(statuses("deposit")).toEqual(["200", "201", "400", "404", "409", "422", "500", "503"]);
    expect(statuses("withdraw")).toEqual(["200", "201", "400", "404", "409", "422", "500", "503"]);
  });

  test("the 503 is one typed problem, with its Retry-After header", () => {
    const late = post("open").responses["503"];
    expect(late.content["application/problem+json"].schema).toEqual({ $ref: "#/components/schemas/CommandDatabaseLateEncoded" });
    expect(late.headers["retry-after"]).toBeDefined();
  });

  test("problems are application/problem+json; a declared error is its own typed component", () => {
    const notFound = post("deposit").responses["404"].content;
    expect(Object.keys(notFound)).toEqual(["application/problem+json"]);
    expect(notFound["application/problem+json"].schema).toEqual({ $ref: "#/components/schemas/WalletNotFoundProblem" });

    const component = spec.components.schemas.WalletNotFoundProblem;
    expect(component.properties.errorType).toEqual({ type: "string", enum: ["WalletNotFound"] });
    expect(component.properties.fields.properties.walletId).toEqual({ type: "string" });
    expect(Object.keys(spec.components.schemas)).toContain("InsufficientFundsProblem");
  });

  test("the same error class is ONE component shared by every route that declares it", () => {
    const ref = (name: string) => post(name).responses["404"].content["application/problem+json"].schema.$ref;
    expect(ref("deposit")).toBe(ref("withdraw"));
  });
});

describe("how optional fields are described", () => {
  const specOf = (input: Schema.Constraint) => {
    const api = OpenApi.fromApi(makeCommandApi("/api/commands", [defineContract({ name: "probe", input: input as never })])) as any;
    return api.paths["/api/commands/probe"].post.requestBody.content["application/json"].schema;
  };

  test("Schema.optionalKey: not required, and described as its own type", () => {
    const body = specOf(Schema.Struct({ id: Schema.String, note: Schema.optionalKey(Schema.String), count: Schema.optionalKey(Schema.Int) }));
    expect(body.required).toEqual(["id"]);
    expect(body.properties.note).toEqual({ type: "string" });
    // Since Effect 4.0.6 an Int carries the bounds JavaScript can represent exactly.
    expect(body.properties.count).toEqual({ type: "integer", minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER });
  });

  test("Schema.optional is described as nullable, which the decoder would refuse: the lint reports it", () => {
    const input = Schema.Struct({ id: Schema.String, note: Schema.optional(Schema.String), nested: Schema.Struct({ deep: Schema.optional(Schema.Int) }) });
    expect(specOf(input).properties.note).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });

    const problems = inputJsonSchemaProblems(defineContract({ name: "probe", input }));
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain('field "note"');
    expect(problems.join("\n")).toContain('field "nested.deep"');
  });

  test("a legitimate NullOr is not flagged", () => {
    const command = defineContract({ name: "probe", input: Schema.Struct({ id: Schema.String, memo: Schema.NullOr(Schema.String) }) });
    expect(inputJsonSchemaProblems(command)).toEqual([]);
  });

  test("the description accepts no properties the command does not declare", () => {
    expect(specOf(Schema.Struct({ id: Schema.String })).additionalProperties).toBe(false);
  });
});

describe("a command route (it answers once the command has committed, with the write's marker)", () => {
  const description = OpenApi.fromApi(makeCommandApi("/api/commands", contracts)) as any;

  test("takes no query parameters: a command does not wait for views (a read asks for consistency, see @crablet/views-http)", () => {
    for (const name of ["deposit", "withdraw", "open"]) {
      expect(post(name).parameters ?? []).toEqual([]);
    }
  });

  test("the created response carries the write's position, transaction and marker, and nothing about views", () => {
    const created = description.components.schemas.CommandCreated;
    expect(created.required).toEqual(["status", "reason", "lastPosition", "lastTransactionId", "marker"]);
    expect(Object.keys(created.properties)).toEqual(["status", "reason", "lastPosition", "lastTransactionId", "marker"]);
    expect(description.components.schemas.ViewWaitResult).toBeUndefined();
  });

  test("the write's marker is a string on a created response, and on an idempotent one the earlier write's marker or null (ADR-0034)", () => {
    expect(description.components.schemas.CommandCreated.properties.marker.type).toBe("string");
    const idempotent = description.components.schemas.CommandIdempotent;
    expect(idempotent.required).toContain("marker");
    expect(idempotent.properties.marker).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(Object.keys(idempotent.properties)).toEqual(["status", "reason", "lastPosition", "lastTransactionId", "marker"]);
  });
});
