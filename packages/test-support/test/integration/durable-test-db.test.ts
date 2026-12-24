// Runs under Node (Testcontainers). The database for the tests that take Postgres away: what it confirmed is still there after a crash, at the same address.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import { startDurableTestDb, type DurableTestDb } from "../../src/DurableTestDb.ts";

let db: DurableTestDb;
const connect = async (): Promise<Client> => {
  const client = new Client({ host: db.connInfo.host, port: db.connInfo.port, database: db.connInfo.database, user: db.connInfo.username, password: db.connInfo.password });
  client.on("error", () => {}); // the server goes away under it
  await client.connect();
  return client;
};
const valueOf = async (sql: string): Promise<unknown> => {
  const client = await connect();
  try { return Object.values((await client.query<Record<string, unknown>>(sql)).rows[0] ?? {})[0]; } finally { await client.end(); }
};

before(async () => {
  db = await startDurableTestDb({ postgresArgs: ["-c", "deadlock_timeout=1234ms"] });
  const client = await connect();
  await client.query("CREATE TABLE kept (id text)");
  await client.end();
}, { timeout: 120_000 });
after(async () => { await db.stop(); });

describe("startDurableTestDb", () => {
  it("keeps Postgres's own durability, and has the framework's schema", async () => {
    for (const setting of ["fsync", "synchronous_commit", "full_page_writes"]) assert.equal(await valueOf(`SHOW ${setting}`), "on", setting);
    assert.equal(await valueOf("SELECT count(*)::int FROM crablet_events"), 0);
  });

  for (const how of ["down", "crash"] as const) {
    it(`${how}, then up: the client is cut off, a commit is still there, an open transaction is not, the settings are the same`, { timeout: 60_000 }, async () => {
      const client = await connect();
      await client.query("INSERT INTO kept VALUES ($1)", [`${how}-committed`]);
      await client.query("BEGIN");
      await client.query("INSERT INTO kept VALUES ($1)", [`${how}-open`]);
      await db[how]();
      await assert.rejects(client.query("SELECT 1"));
      await assert.rejects(connect(), "nothing answers while it is down");
      await db.up();
      assert.equal(await valueOf(`SELECT string_agg(id, ',') FROM kept WHERE id LIKE '${how}%'`), `${how}-committed`);
      assert.equal(await valueOf("SHOW deadlock_timeout"), "1234ms");
      // a crash leaves its trace: the next start recovers from the log
      const log = await db.container.exec(["cat", "/tmp/postgres.log"]);
      assert.equal(/database system was not properly shut down/.test(log.output), how === "crash");
    });
  }

  it("a server that cannot start is an error that says so", { timeout: 60_000 }, async () => {
    await assert.rejects(db.up(), /pg_ctl start.* failed/); // it is running already
  });
});
