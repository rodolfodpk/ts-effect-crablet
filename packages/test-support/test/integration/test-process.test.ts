// Runs under Node, as the integration tests that use it do. No database.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { startTestProcess } from "../../src/TestProcess.ts";

const script = fileURLToPath(new URL("../fixtures/signalled-program.ts", import.meta.url));
const start = () => startTestProcess({ script, env: { GREETING: "hello" }, ready: /^ready/ });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isThere = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

describe("startTestProcess", { concurrency: true }, () => {
  it("runs the script in another process, with the environment it is given, and returns once it is ready", { timeout: 30_000 }, async () => {
    const child = await start();
    try {
      assert.notEqual(child.pid, process.pid);
      assert.ok(isThere(child.pid));
      assert.equal(child.lines[0], "ready hello");
    } finally { await child.stop(); }
    assert.equal(isThere(child.pid), false, "stop leaves nothing behind");
  });

  it("SIGTERM lets it end by itself; everything it wrote is read by the time it has exited", { timeout: 30_000 }, async () => {
    const child = await start();
    child.signal("SIGTERM");
    const exited = await child.exited;
    assert.deepEqual([exited.code, exited.signal], [0, null]);
    assert.equal(child.lines.at(-1), "goodbye");
  });

  it("SIGKILL ends it with no goodbye", { timeout: 30_000 }, async () => {
    const child = await start();
    child.signal("SIGKILL");
    const exited = await child.exited;
    assert.deepEqual([exited.code, exited.signal], [null, "SIGKILL"]);
    assert.ok(!child.lines.includes("goodbye"));
  });

  it("SIGSTOP freezes it and SIGCONT wakes it; a frozen one can be stopped too", { timeout: 30_000 }, async () => {
    const child = await start();
    try {
      await child.waitForLine(/^tick 2$/);
      child.signal("SIGSTOP");
      await sleep(200); // what it had written arrives
      const frozenAt = child.lines.length;
      await sleep(500);
      assert.equal(child.lines.length, frozenAt, "a frozen process writes nothing");
      child.signal("SIGCONT");
      await child.waitForLine(new RegExp(`^tick ${frozenAt + 3}$`));
      child.signal("SIGSTOP");
    } finally { await child.stop(); }
    assert.equal((await child.exited).signal, "SIGKILL");
  });

  it("a program that ends, or says nothing, before it is ready is an error that shows what it wrote", { timeout: 30_000 }, async () => {
    await assert.rejects(startTestProcess({ script, args: ["fail"], ready: /^ready/ }), /ended \(code 3[\s\S]*cannot start/);
    await assert.rejects(startTestProcess({ script, ready: /^never/, readyTimeoutMs: 1_000 }), /1000 ms passed[\s\S]*ready/);
  });

  it("a script that does not exist is an error, not a wait", { timeout: 30_000 }, async () => {
    await assert.rejects(startTestProcess({ script: `${script}.missing`, ready: /^ready/ }), /the process ended/);
  });
});
