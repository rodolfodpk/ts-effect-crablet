import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import * as Schema from "effect/Schema";
import * as Tag from "../src/Tag.ts";
import * as Query from "../src/Query.ts";
import { defineEvent } from "../src/Event.ts";

const DepositMade = defineEvent("DepositMade", {
  schema: Schema.Struct({
    walletId: Schema.String,
    depositId: Schema.String,
    amount: Schema.Number,
    note: Schema.optional(Schema.String)
  }),
  tags: (d) => ({ wallet_id: d.walletId, deposit_id: d.depositId, amount_band: d.amount > 100 ? "large" : undefined })
});

describe("defineEvent", () => {
  test("building an event sets the type, the payload, and the tags derived from it", () => {
    const event = DepositMade({ walletId: "w1", depositId: "d1", amount: 5 });
    expect(event.type).toBe("DepositMade");
    expect(event.eventData).toEqual({ walletId: "w1", depositId: "d1", amount: 5 });
    expect(event.tags).toEqual([Tag.of("wallet_id", "w1"), Tag.of("deposit_id", "d1")]);
  });

  test("tags with a null/undefined value are skipped; numbers become strings; keys are lower-cased", () => {
    const Numbered = defineEvent("Numbered", {
      schema: Schema.Struct({ n: Schema.Number }),
      tags: (d) => ({ Seq: d.n, absent: null, missing: undefined })
    });
    expect(Numbered({ n: 7 }).tags).toEqual([{ key: "seq", value: "7" }]);
    // a derived tag is only present when the payload gives it a value
    expect(DepositMade({ walletId: "w", depositId: "d", amount: 500 }).tags.map((t) => t.key)).toContain("amount_band");
  });

  test("extra tags are appended after the derived ones", () => {
    const event = DepositMade({ walletId: "w1", depositId: "d1", amount: 5 }, [Tag.of("year", "2026")]);
    expect(event.tags.map((t) => `${t.key}=${t.value}`)).toEqual(["wallet_id=w1", "deposit_id=d1", "year=2026"]);
  });

  test("the event type is exposed as a literal for use as a key", () => {
    const type: "DepositMade" = DepositMade.type;
    expect(type).toBe("DepositMade");
  });

  test("decode narrows valid stored data and throws on data that does not match the schema", () => {
    expect(DepositMade.decode({ walletId: "w1", depositId: "d1", amount: 5 }).amount).toBe(5);
    expect(() => DepositMade.decode({ walletId: "w1" })).toThrow();
    expect(() => DepositMade.decode({ walletId: "w1", depositId: "d1", amount: "5" })).toThrow();
  });

  test("where() builds a query for the type, restricted to the given tag values", () => {
    expect(DepositMade.where({ deposit_id: "d1" })).toEqual(Query.forEventAndTags("DepositMade", [Tag.of("deposit_id", "d1")]));
    expect(DepositMade.where({ wallet_id: "w1", deposit_id: "d1" })).toEqual(
      Query.forEventAndTags("DepositMade", [Tag.of("wallet_id", "w1"), Tag.of("deposit_id", "d1")])
    );
    // no filter: every event of the type
    expect(DepositMade.where()).toEqual(Query.forEvent("DepositMade"));
    // an undefined filter value is ignored
    expect(DepositMade.where({ wallet_id: undefined })).toEqual(Query.forEvent("DepositMade"));
  });

  test("where() only accepts tag keys the event declares (checked by the type checker)", () => {
    // @ts-expect-error - "dposit_id" is not one of DepositMade's tags
    DepositMade.where({ dposit_id: "d1" });
    expect(true).toBe(true);
  });
});

describe("defineEvent: list-valued tags", () => {
  const Ordered = defineEvent("Ordered", {
    schema: Schema.Struct({ orderId: Schema.String, productIds: Schema.Array(Schema.String) }),
    tags: (d) => ({ order_id: d.orderId, product_id: d.productIds })
  });
  const tagsOf = (e: { tags: ReadonlyArray<{ key: string; value: string }> }) => e.tags.map((t) => `${t.key}=${t.value}`).sort();

  test("a list becomes one tag per element, same key", () => {
    expect(tagsOf(Ordered({ orderId: "o1", productIds: ["p2", "p1"] }))).toEqual(["order_id=o1", "product_id=p1", "product_id=p2"]);
  });

  test("duplicates collapse, and numbers and their string forms count as the same value", () => {
    const Nums = defineEvent("Nums", { schema: Schema.Struct({}), tags: () => ({ n: [1, "1", 2, 2] }) });
    expect(tagsOf(Nums({}))).toEqual(["n=1", "n=2"]);
    expect(tagsOf(Ordered({ orderId: "o1", productIds: ["p1", "p1"] }))).toEqual(["order_id=o1", "product_id=p1"]);
  });

  test("an empty list adds no tag for that key", () => {
    expect(tagsOf(Ordered({ orderId: "o1", productIds: [] }))).toEqual(["order_id=o1"]);
  });

  test("where() finds the event through any one of its list values, and the key is still typed", () => {
    expect(Ordered.where({ product_id: "p1" })).toEqual(Query.of([Query.queryItemOf(["Ordered"], [Tag.of("product_id", "p1")])]));
    // @ts-expect-error - "nope" is not a tag key of Ordered
    Ordered.where({ nope: "x" });
  });
});

describe("defineEvent: an error that is not a schema failure is passed on as it is", () => {
  // A guard that throws is a bug in the schema, not a payload that does not fit: the sync decoder reports it as a plain Error.
  const Broken = Schema.declare((u: unknown): u is string => {
    if (u === "boom") throw new Error("a bug in a guard");
    return typeof u === "string";
  });
  const Probe = defineEvent("Probe", { schema: Schema.Struct({ s: Broken }), tags: () => ({}) });
  const isSchemaFailure = (e: unknown) => e instanceof Error && /Probe/.test(e.message);

  test("decode rethrows it, not as an EventDecodingFailure", () => {
    let thrown: unknown;
    try {
      Probe.decode({ s: "boom" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown?.constructor.name).toBe("Error");
    expect(isSchemaFailure(thrown)).toBe(false);
  });

  test("building the event rethrows it, not as \"cannot be built\"", () => {
    expect(() => Probe({ s: "boom" })).toThrow();
    expect(() => Probe({ s: "boom" })).not.toThrow(/cannot be built/);
  });

  test("decodeStored makes it a defect, not a typed EventDecodingError", async () => {
    const exit = await Effect.runPromiseExit(Probe.decodeStored({ data: { s: "boom" }, position: 1n, transactionId: "9" }));
    expect(Exit.isFailure(exit) && exit.cause.reasons.some((r) => r._tag === "Die")).toBe(true);
  });
});
