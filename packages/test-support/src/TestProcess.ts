// Runs a TypeScript program in an operating-system process of its own, for the tests that need a real one: a signal reaches a process, not a fiber. It
// knows nothing of what the program does: a test gives it the script and the line that says it is ready.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface TestProcessOptions {
  readonly script: string;
  readonly args?: ReadonlyArray<string> | undefined;
  // Added to this process's environment.
  readonly env?: Readonly<Record<string, string>> | undefined;
  // The process is ready when it writes a line like this one.
  readonly ready: RegExp;
  readonly readyTimeoutMs?: number | undefined;
}

export interface Exited {
  // The exit code, or null when a signal ended it.
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  // `Date.now()` when it ended.
  readonly at: number;
}

export interface TestProcess {
  readonly pid: number;
  // Every line it wrote, on either stream.
  readonly lines: ReadonlyArray<string>;
  // The first line like this one, whether it was written already or comes within the time.
  readonly waitForLine: (pattern: RegExp, timeoutMs?: number) => Promise<string>;
  readonly signal: (signal: NodeJS.Signals) => void;
  readonly exited: Promise<Exited>;
  // Kills it if it is still there (a frozen one too), and waits until it is gone.
  readonly stop: () => Promise<void>;
}

export const startTestProcess = async (options: TestProcessOptions): Promise<TestProcess> => {
  const child = spawn(process.execPath, [options.script, ...(options.args ?? [])], {
    env: { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const lines: Array<string> = [];
  const listeners = new Set<() => void>();
  let ended: Exited | null = null;

  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      lines.push(line);
      for (const listener of [...listeners]) listener();
    });
  }
  // A test run that ends early must not leave the program running.
  const kill = () => { child.kill("SIGKILL"); };
  process.once("exit", kill);

  const { promise: exited, resolve } = Promise.withResolvers<Exited>();
  // `close` and not `exit`: by then everything it wrote has been read.
  child.once("close", (code, signal) => {
    process.off("exit", kill);
    ended = { code, signal, at: Date.now() };
    resolve(ended);
    for (const listener of [...listeners]) listener();
  });

  const spawned = new Promise<number>((ok, fail) => {
    child.once("error", fail);
    child.once("spawn", () => {
      if (child.pid === undefined) fail(new Error("the process has no pid"));
      else ok(child.pid);
    });
  });

  const waitForLine = (pattern: RegExp, timeoutMs = 10_000): Promise<string> =>
    new Promise((ok, fail) => {
      const failWith = (why: string) => fail(new Error(`${why} before it wrote ${pattern}. What it wrote:\n${lines.slice(-40).join("\n")}`));
      const look = () => {
        const found = lines.find((line) => pattern.test(line));
        if (found === undefined && ended === null) return;
        listeners.delete(look);
        clearTimeout(timer);
        if (found !== undefined) ok(found);
        else failWith(`the process ended (code ${ended?.code}, signal ${ended?.signal})`);
      };
      const timer = setTimeout(() => {
        listeners.delete(look);
        failWith(`${timeoutMs} ms passed`);
      }, timeoutMs);
      listeners.add(look);
      look();
    });

  const stop = async () => {
    if (ended === null) child.kill("SIGKILL");
    await exited;
  };

  const pid = await spawned;
  try {
    await waitForLine(options.ready, options.readyTimeoutMs ?? 30_000);
  } catch (error) {
    await stop();
    throw error;
  }
  return { pid, lines, waitForLine, signal: (signal) => { child.kill(signal); }, exited, stop };
};
