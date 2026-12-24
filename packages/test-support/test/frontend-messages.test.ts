import { describe, expect, test } from "bun:test";
import { FrontendReader } from "../src/internal/FrontendMessages.ts";

const int32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const text = (s: string) => Buffer.from(`${s}\0`);
const message = (type: string, ...parts: ReadonlyArray<Buffer>) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};
const startup = Buffer.concat([int32(16), int32(196608), Buffer.from("user\0\0\0\0")]);
const sslRequest = Buffer.concat([int32(8), int32(80877103)]);
const parse = (name: string, sql: string) => message("P", text(name), text(sql), Buffer.alloc(2));
const bind = (portal: string, name: string) => message("B", text(portal), text(name), Buffer.alloc(6));
const execute = (portal: string) => message("E", text(portal), int32(0));
const sync = message("S");
const query = (sql: string) => message("Q", text(sql));

const seen = (reader: FrontendReader, ...chunks: ReadonlyArray<Buffer>) =>
  chunks.flatMap((chunk) => reader.push(chunk)).map(({ statement, runs, ends }) => ({ statement, runs, ends }));
const quiet = { statement: null, runs: false, ends: false };

describe("FrontendReader", () => {
  test("a simple query runs and ends at once", () => {
    expect(seen(new FrontendReader(), startup, query("COMMIT"))).toEqual([quiet, { statement: "COMMIT", runs: true, ends: true }]);
  });

  test("an extended query: only Execute runs it, only Sync ends it, and each message names the statement", () => {
    expect(seen(new FrontendReader(), startup, Buffer.concat([parse("", "SELECT 1"), bind("", ""), execute(""), sync]))).toEqual([
      quiet,
      { statement: "SELECT 1", runs: false, ends: false },
      { statement: "SELECT 1", runs: false, ends: false },
      { statement: "SELECT 1", runs: true, ends: false },
      { statement: null, runs: false, ends: true }
    ]);
  });

  test("a prepared statement run again by its name is recognised, though its text is not sent", () => {
    const reader = new FrontendReader();
    seen(reader, startup, parse("s1", "INSERT 1"), parse("s2", "INSERT 2"));
    expect(seen(reader, bind("p", "s1"), execute("p")).map((m) => m.statement)).toEqual(["INSERT 1", "INSERT 1"]);
    expect(seen(reader, bind("p", "s2"), execute("p")).map((m) => m.statement)).toEqual(["INSERT 2", "INSERT 2"]);
  });

  test("a request for TLS comes before the startup message, not instead of it", () => {
    expect(seen(new FrontendReader(), sslRequest, startup, query("SELECT 1")).map((m) => m.statement)).toEqual([null, null, "SELECT 1"]);
  });

  test("over TLS every chunk goes on as it is, about no statement", () => {
    const [hello, more] = [Buffer.from([0x16, 3, 1, 0, 200]), query("COMMIT")];
    const reader = new FrontendReader();
    reader.push(sslRequest);
    expect(reader.push(hello)).toEqual([{ bytes: hello, ...quiet }]);
    expect(reader.push(more)).toEqual([{ bytes: more, ...quiet }]);
  });

  test("messages split anywhere are put together, and no byte is lost or changed", () => {
    const all = Buffer.concat([startup, parse("", "SELECT 'é'"), bind("", ""), execute(""), sync, query("COMMIT")]);
    const whole = new FrontendReader().push(all);
    for (let size = 1; size <= 7; size++) {
      const reader = new FrontendReader();
      const out = [];
      for (let i = 0; i < all.length; i += size) out.push(...reader.push(all.subarray(i, i + size)));
      expect(out.map((m) => m.statement)).toEqual(whole.map((m) => m.statement));
      expect(Buffer.concat(out.map((m) => m.bytes)).equals(all)).toBe(true);
    }
  });
});
