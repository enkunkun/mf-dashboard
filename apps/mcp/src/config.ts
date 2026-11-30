import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

export function assertDatabasePathConfigured(environment: NodeJS.ProcessEnv = process.env) {
  const databasePath = environment.DB_PATH;

  if (!databasePath || databasePath !== databasePath.trim() || !isAbsolute(databasePath)) {
    throw new Error("DB_PATH is required and must be an absolute path");
  }

  if (!statSync(databasePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("DB_PATH must reference an existing file");
  }
}

export type ServerConfig = { transport: "stdio" } | { transport: "http"; port: number };

export const DEFAULT_HTTP_PORT = 8780;

export function resolveServerConfig(environment: NodeJS.ProcessEnv = process.env): ServerConfig {
  const transport = environment.MCP_TRANSPORT ?? "stdio";

  if (transport === "stdio") {
    return { transport: "stdio" };
  }

  if (transport !== "http") {
    throw new Error("MCP_TRANSPORT must be either stdio or http");
  }

  const rawPort = environment.MCP_PORT;

  if (rawPort === undefined) {
    return { transport: "http", port: DEFAULT_HTTP_PORT };
  }

  const port = Number(rawPort);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("MCP_PORT must be an integer between 1 and 65535");
  }

  return { transport: "http", port };
}
