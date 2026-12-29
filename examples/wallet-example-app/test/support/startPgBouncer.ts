// PgBouncer in transaction mode in front of a test's Postgres, for any of its databases (the docker CLI, and the image edoburu/pgbouncer).
import { execFileSync } from "node:child_process";
import { Client } from "pg";
import type { ConnInfo } from "@crablet/test-support";

const IMAGE = "edoburu/pgbouncer:latest";
const docker = (...args: ReadonlyArray<string>): string => execFileSync("docker", args).toString().trim();

export interface PgBouncer {
  readonly host: string;
  readonly port: number;
  readonly stop: () => void;
}

// The database's address as the PgBouncer container sees it, as an IPv4 LITERAL. `host.docker.internal` (Docker Desktop) resolves to an IPv6 address as well, PgBouncer tries it first, gets
// "Network unreachable", and waits `server_login_retry` (15 s) before the next attempt: it then opens one server connection every 15 s and runs everything on that one, serialised. The
// earlier version of pgbouncer-e2e.test.ts, and of the diagnostic, ran like that without anyone noticing (20 transactions of 300 ms took 6 s instead of 1).
const hostIPv4 = (): string =>
  docker("run", "--rm", "--add-host", "host.docker.internal:host-gateway", "--entrypoint", "sh", IMAGE, "-c", "getent ahostsv4 host.docker.internal | awk 'NR==1{print $1}'");

export interface PgBouncerOptions {
  // `server_login_retry`: after a login to the server failed, how long until it tries again. PgBouncer's default is 15 s.
  readonly serverLoginRetrySeconds?: number | undefined;
}

// A pool of 8 server connections for each database, opened at once. Everything else is PgBouncer's default.
export const startPgBouncer = async (db: ConnInfo, options: PgBouncerOptions = {}): Promise<PgBouncer> => {
  const env = {
    DB_HOST: hostIPv4(), DB_PORT: String(db.port), DB_USER: db.username, DB_PASSWORD: db.password,
    POOL_MODE: "transaction", AUTH_TYPE: "scram-sha-256", DEFAULT_POOL_SIZE: "8", MIN_POOL_SIZE: "8", MAX_CLIENT_CONN: "200", ADMIN_USERS: db.username,
    ...(options.serverLoginRetrySeconds === undefined ? {} : { SERVER_LOGIN_RETRY: String(options.serverLoginRetrySeconds) })
  };
  const id = docker("run", "-d", "--rm", "-p", "127.0.0.1::5432", "--add-host", "host.docker.internal:host-gateway", ...Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]), IMAGE);
  const stop = () => {
    try { docker("stop", "-t", "1", id); } catch { /* it removes itself */ }
  };
  try {
    const port = Number(docker("port", id, "5432/tcp").split("\n")[0]?.split(":").pop());
    for (let attempt = 1; ; attempt++) {
      const client = new Client({ host: "127.0.0.1", port, database: db.database, user: db.username, password: db.password });
      try {
        await client.connect();
        await client.query("SELECT 1");
        await client.end();
        return { host: "127.0.0.1", port, stop };
      } catch (error) {
        await client.end().catch(() => {});
        if (attempt === 100) throw error;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  } catch (error) {
    stop();
    throw error;
  }
};
