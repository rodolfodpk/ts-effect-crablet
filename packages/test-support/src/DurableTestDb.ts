// A test database that survives its server: Postgres can be restarted, crashed, or taken down for a while, in place, with the same address and the same
// data. The usual test database (`startTestDb`) gives up durability for speed (`synchronous_commit=off`), so a crash could lose a commit that Postgres had
// confirmed, and a test would blame the framework for it. This one keeps Postgres's own defaults.
//
// Postgres is not the container's first process here, so the container outlives it. What this cannot show is a power loss: the files are written through the
// same running kernel.
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { applyMigrations, connInfoOf, POSTGRES_IMAGE, REQUIRED_ARGS, startContainer } from "./internal/PostgresContainer.ts";
import type { StartTestDbOptions, TestDb } from "./index.ts";

export interface DurableTestDb extends TestDb {
  // Stops the server as an administrator does (`-m fast`: transactions are rolled back, clients are disconnected). Ends when it is down.
  readonly down: () => Promise<void>;
  // Stops it as a crash does (`-m immediate`: no checkpoint, so the next start recovers from the log).
  readonly crash: () => Promise<void>;
  // Starts it again. Ends when it accepts connections.
  readonly up: () => Promise<void>;
}

// The image's own entry point, in the background of a shell that stays.
const KEEP_CONTAINER = `trap 'exit 0' TERM; docker-entrypoint.sh "$@" & while :; do sleep 1; done`;

export const startDurableTestDb = async (options: StartTestDbOptions = {}): Promise<DurableTestDb> => {
  const args = [...REQUIRED_ARGS, ...(options.postgresArgs ?? [])];
  const container = await startContainer(() =>
    new PostgreSqlContainer(POSTGRES_IMAGE).withEntrypoint(["sh", "-c", KEEP_CONTAINER, "sh"]).withCommand(["postgres", ...args])
  );
  const connInfo = connInfoOf(container);
  await applyMigrations(connInfo, options.migrations);

  const pgCtl = async (...command: ReadonlyArray<string>): Promise<void> => {
    const result = await container.exec(["pg_ctl", "-w", "-t", "60", ...command], { user: "postgres" });
    if (result.exitCode === 0) return;
    // the reason is in the server's own log, which goes away with the container
    const log = await container.exec(["sh", "-c", "tail -n 40 /tmp/postgres.log; cat \"$PGDATA/postmaster.pid\"; ps -o pid,ppid,stat,time,args"]);
    throw new Error(`pg_ctl ${command.join(" ")} failed: ${result.output}\n${log.output}`);
  };
  // `-o` is one string that a shell splits again
  const quoted = args.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");

  return {
    container,
    connInfo,
    down: () => pgCtl("stop", "-m", "fast"),
    crash: () => pgCtl("stop", "-m", "immediate"),
    up: () => pgCtl("start", "-l", "/tmp/postgres.log", "-o", quoted),
    stop: async () => {
      await container.stop();
    }
  };
};
