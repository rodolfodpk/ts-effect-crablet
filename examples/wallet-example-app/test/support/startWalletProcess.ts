// The wallet as it is deployed: its entry point (src/index.ts), in an operating-system process of its own, on a port of its own choice. For the tests that
// need two instances, or one that dies.
import { fileURLToPath } from "node:url";
import type { ConnInfo } from "@crablet/test-support";
import { startTestProcess, type TestProcess } from "@crablet/test-support/TestProcess";

export interface WalletProcess extends TestProcess {
  readonly baseUrl: string;
}

const script = fileURLToPath(new URL("../../src/index.ts", import.meta.url));

// `roles`: WALLET_ROLES, such as "api" or "api,views". `session`: the direct connection for the leader locks and LISTEN when `connInfo` is a pooler's. The
// schema must be there already.
export const startWalletProcess = async (connInfo: ConnInfo, roles: string, session?: ConnInfo | undefined): Promise<WalletProcess> => {
  const child = await startTestProcess({
    script,
    env: {
      PORT: "0",
      WALLET_DB_HOST: connInfo.host,
      WALLET_DB_PORT: String(connInfo.port),
      WALLET_DB_NAME: connInfo.database,
      WALLET_DB_USER: connInfo.username,
      WALLET_DB_PASSWORD: connInfo.password,
      ...(session === undefined ? {} : { WALLET_DB_SESSION_HOST: session.host, WALLET_DB_SESSION_PORT: String(session.port) }),
      WALLET_ROLES: roles,
      WALLET_MIGRATE: "off",
      WALLET_POLL_MS: "50",
      WALLET_BACKOFF_MAX_SECONDS: "1"
    },
    ready: /Listening on http/
  });
  const port = /Listening on http\S*:(\d+)/.exec(await child.waitForLine(/Listening on http/))?.[1];
  if (port === undefined) {
    await child.stop();
    throw new Error("the wallet did not say which port it listens on");
  }
  return { ...child, baseUrl: `http://127.0.0.1:${port}` };
};
