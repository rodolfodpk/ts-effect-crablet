// Runs under Node (Testcontainers). The socket that ends itself (AnsweringSocket.ts) under the real driver and a real Postgres, in the clear and over TLS: it carries
// what the driver's own carries, an idle or listening connection outlives the limit, and one that goes silent gives its place in the pool back.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect, Exit, Fiber, Layer, ManagedRuntime, Queue, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import { startTestDb, type TestDb } from "@crablet/test-support";
import { startFaultProxy } from "@crablet/test-support/FaultProxy";
import { answersWithin } from "../../src/AnsweringSocket.ts";

const LIMIT_MS = 1_000;
let db: TestDb;

// Gives the server a certificate made for this run, and turns TLS on.
const enableTls = async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "crablet-tls-"));
  try {
    const [key, cert] = [path.join(dir, "server.key"), path.join(dir, "server.crt")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
    await db.container.copyContentToContainer([{ content: readFileSync(key), target: "/tmp/server.key" }, { content: readFileSync(cert), target: "/tmp/server.crt" }]);
  } finally { rmSync(dir, { recursive: true }); }
  const { exitCode, output } = await db.container.exec(["sh", "-c", "chown postgres /tmp/server.key /tmp/server.crt && chmod 600 /tmp/server.key"], { user: "root" });
  assert.equal(exitCode, 0, output);
  const runtime = runtimeOf({});
  try {
    await runtime.runPromise(
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        Effect.forEach(["ALTER SYSTEM SET ssl_cert_file = '/tmp/server.crt'", "ALTER SYSTEM SET ssl_key_file = '/tmp/server.key'", "ALTER SYSTEM SET ssl = on", "SELECT pg_reload_conf()"], (text) => sql.unsafe(text), { discard: true })
      )
    );
  } finally { await runtime.dispose(); }
  await sleep(500); // the reload is a signal
};

const runtimeOf = (config: PgClient.PgPoolConfig) => {
  const { database, host, password, port, username } = db.connInfo;
  return ManagedRuntime.make(PgClient.layer(answersWithin(LIMIT_MS, { host, port, database, username, password: Redacted.make(password), ...config })).pipe(Layer.orDie));
};
type Rt = ReturnType<typeof runtimeOf>;
const query = <A extends object>(rt: Rt, text: string) => rt.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<A>(text)));

before(async () => {
  db = await startTestDb();
  await enableTls();
}, { timeout: 90_000 });
after(async () => { await db.stop(); });

for (const [name, ssl] of [["in the clear", false], ["over TLS", { rejectUnauthorized: false }]] as const) {
  describe(`a socket that ends itself, ${name}`, { concurrency: true }, () => {
    it("carries small and large answers, a large parameter, an error and a transaction", { timeout: 30_000 }, async () => {
      const rt = runtimeOf({ ssl });
      try {
        assert.deepEqual(await query(rt, "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()"), [{ ssl: ssl !== false }]);
        assert.equal((await query(rt, "SELECT repeat('x', 500) AS v FROM generate_series(1, 20000)")).length, 20_000);
        const large = "x".repeat(3_000_000);
        const [row] = await rt.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ n: number }>`SELECT length(${large}) AS n`));
        assert.equal(row?.n, large.length);
        await assert.rejects(query(rt, "SELECT 1/0"));
        await rt.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(sql`SELECT 1`)));
      } finally { await rt.dispose(); }
    });

    it("idle for longer than the limit it stays, and one that listens still hears", { timeout: 30_000 }, async () => {
      const rt = runtimeOf({ ssl, maxConnections: 2 });
      const channel = ssl === false ? "clear" : "tls";
      try {
        const pid = () => query<{ pid: number }>(rt, "SELECT pg_backend_pid() AS pid").then((rows) => rows[0]?.pid);
        const heard = rt.runFork(Effect.scoped(Effect.flatMap(Effect.flatMap(PgClient.PgClient, (pg) => pg.listen(channel)), Queue.take)));
        const first = await pid();
        await sleep(LIMIT_MS * 2);
        assert.equal(await pid(), first, "the idle connection was replaced");
        await query(rt, `NOTIFY ${channel}, 'here'`);
        const exit = await Effect.runPromise(Effect.timeoutOption(Fiber.await(heard), 3_000));
        assert.match(JSON.stringify(exit), /here/u);
      } finally { await rt.dispose(); }
    });

    it("a connection that goes silent at BEGIN fails after the limit, and the pool of one has its place back", { timeout: 30_000 }, async () => {
      const proxy = await startFaultProxy(db.connInfo);
      const rt = runtimeOf({ ssl, host: proxy.host, port: proxy.port, maxConnections: 1 });
      try {
        await query(rt, "SELECT 1");
        proxy.cut();
        const from = Date.now();
        const exit = await rt.runPromiseExit(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(sql`SELECT 1`)));
        const tookMs = Date.now() - from;
        console.log(`DIAG a silent BEGIN ${name} failed after ${tookMs} ms`);
        assert.ok(Exit.isFailure(exit));
        assert.match(String(exit.cause), /ConnectionError|SqlError/u);
        assert.ok(tookMs >= LIMIT_MS * 0.9 && tookMs < LIMIT_MS + 3_000);
        proxy.reset();
        assert.equal((await query(rt, "SELECT 1")).length, 1);
      } finally {
        proxy.reset();
        await rt.dispose();
        await proxy.stop();
      }
    });
  });
}

it("what the limit costs: a statement that takes longer is cut off, though the server is well", { timeout: 30_000 }, async () => {
  const rt = runtimeOf({});
  try {
    await assert.rejects(query(rt, "SELECT pg_sleep(3)"));
    assert.equal((await query(rt, "SELECT pg_sleep(0.5)")).length, 1);
  } finally { await rt.dispose(); }
});

it("a connection given as a URL is guarded too", { timeout: 30_000 }, async () => {
  const { database, host, password, port, username } = db.connInfo;
  const rt = ManagedRuntime.make(PgClient.layer(answersWithin(LIMIT_MS, { url: Redacted.make(`postgres://${username}:${password}@${host}:${port}/${database}`) })).pipe(Layer.orDie));
  try {
    assert.equal((await query(rt, "SELECT 1")).length, 1);
    await assert.rejects(query(rt, "SELECT pg_sleep(3)"));
  } finally { await rt.dispose(); }
});
