import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { migrationFiles, sqlDir } from "@crablet/db-migrations";
import { applyMigrations, connInfoOf, POSTGRES_IMAGE, REQUIRED_ARGS, startContainer, type ConnInfo } from "./internal/PostgresContainer.ts";

// for tests of a migration itself (see `StartTestDbOptions`)
export { migrationFiles, sqlDir };
export type { ConnInfo };

export interface TestDb {
  readonly container: StartedPostgreSqlContainer;
  readonly connInfo: ConnInfo;
  stop(): Promise<void>;
}

// A test database is thrown away with its container, so it gives up durability for speed: no
// fsync, no waiting for the WAL flush at commit, no full-page images, and the data directory (the
// image's volume, PGDATA is below it) in memory. Visibility, locking and isolation are unchanged,
// so the tests still see Postgres's real concurrency behaviour. Arguments a caller passes come
// after these and win on a repeated setting.
const THROWAWAY_DB_ARGS = ["-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"];

// PATTERN NOTE: this function is plain `async`/`await` and raw `pg.Client`, not `Effect`/
// `SqlClient` - deliberately. It runs *before* any test's Effect `Layer` exists yet (spinning up
// the container and applying migrations is bootstrapping, not part of the system under test), so
// there's no ambient `SqlClient` service to `yield*` and no meaningful typed-error/dependency
// story to gain from wrapping it. Compare to eventstore's NotifyPayload.ts: reach for plain
// async/await at the edges of a program (test setup, CLI entry points) where Effect's extra
// structure isn't buying you anything; reach for `Effect` once you're inside the system that
// actually composes with the rest of this Effect-based codebase.
//
// Testcontainers-node hangs indefinitely under Bun (see docs/history/NOTES.md) - this must run under Node.
export interface StartTestDbOptions {
  // The migration files to apply, in order (default: all of them). A test of a migration starts the database at the schema BEFORE it, puts data in, then applies
  // the migration itself: `startTestDb({ migrations: migrationFiles.slice(0, -1) })`.
  readonly migrations?: ReadonlyArray<string>;
  // Extra arguments for the postgres server, for a diagnostic that needs one (for example ["-c", "shared_preload_libraries=pg_stat_statements"]).
  readonly postgresArgs?: ReadonlyArray<string>;
}

export async function startTestDb(options: StartTestDbOptions = {}): Promise<TestDb> {
  const container = await startContainer(() =>
    new PostgreSqlContainer(POSTGRES_IMAGE)
      .withTmpFs({ "/var/lib/postgresql": "rw" })
      .withCommand(["postgres", ...REQUIRED_ARGS, ...THROWAWAY_DB_ARGS, ...(options.postgresArgs ?? [])])
  );
  const connInfo = connInfoOf(container);
  await applyMigrations(connInfo, options.migrations);

  return {
    container,
    connInfo,
    stop: async () => {
      await container.stop();
    }
  };
}
