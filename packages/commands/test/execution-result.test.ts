import { describe, expect, test } from "bun:test";
import * as LogPoint from "@crablet/eventstore/LogPoint";
import { created, idempotent, wasCreated } from "../src/ExecutionResult.ts";

describe("ExecutionResult", () => {
  test("wasCreated: a write that appended, not a repeat", () => {
    expect(wasCreated(created(LogPoint.of("9", 1n)))).toBe(true);
    expect(wasCreated(idempotent("already done"))).toBe(false);
  });
});
