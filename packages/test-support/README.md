# @crablet/test-support

A throwaway PostgreSQL for integration tests, through Testcontainers. It needs Docker and is a development dependency only.

## What it gives you

- **`startTestDb`** - starts a container, applies the migrations from [`@crablet/db-migrations`](../db-migrations/README.md) and returns `{ container, connInfo, stop() }`.
  `startTestDb({ migrations })` applies a chosen subset, for testing a migration itself. The server runs with `idle_in_transaction_session_timeout` at 15 s, which the framework requires; `postgresArgs` can change it. `migrationFiles` and `sqlDir` are re-exported for that.
- **`startFaultProxy`** (`/FaultProxy`) - a TCP proxy in front of the database that makes ONE connection silent at a chosen statement (`silence`; before the server gets it, or before its answer comes back), or every connection (`cut`, until `reset`). `giveUp` ends only the silent ones, as the operating system does in the end. `await silence(...).happened` proves that the fault took place.
- **`runSilentConnection`** (`/SilentConnection`) - runs a background processor while one of its connections goes silent, and measures whether it works again and whether `stop` ends. `assertOutcome` asks for both. `copyDatabase` gives each scenario a database of its own.
- **`runLateDatabase`** (`/LateDatabase`) - runs a background processor while a lock is held, a statement is slow or the pool is full (`holdLock`, `holdWriterLock`, `fillPool`), and measures whether the failures are counted, whether it gives up, and whether it goes on by itself.
- **`startTestProcess`** (`/TestProcess`) - runs a script in a process of its own, waits for the line that says it is ready, and sends it signals. For what only a real process shows: `SIGTERM`, `SIGKILL`, `SIGSTOP`.
- **`startDurableTestDb`** (`/DurableTestDb`) - a database whose server can go `down()`, `crash()` and come back `up()`, in place. It keeps Postgres's own durability, which `startTestDb` gives up for speed.
- **`CatalogDump`** (`/CatalogDump`) - `catalogDump(client)` reads the schema from the catalog (tables and columns in order, constraints, indexes, functions with their definitions, sequences, comments), sorted and with no OIDs, so two databases with the same schema give the same dump. The schema snapshot test compares it with `packages/db-migrations/schema-snapshot.json` ([ADR-0047](../../docs/adr/0047-the-migrations-are-the-schemas-shape.md)).
- **`BrowserSafety`** (`/BrowserSafety`) - `bundleForBrowser(entry)` bundles a module a browser page imports (a contracts module) in-process and reports what it pulled in, so a unit test can fail if it reaches a server-only module (`serverOnly` lists the patterns). Bun-only: use it from `bun test`, not from the Node integration tests.

## Depends on

`@crablet/db-migrations`, `pg`, `@testcontainers/postgresql`.

## Read more

Any `packages/*/test/integration/*.test.ts` is an example of use. Integration tests run with `bun run test:integration` (under Node).
