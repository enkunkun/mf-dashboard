import { getDb } from "@mf-dashboard/db";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { assertDatabasePathConfigured, resolveServerConfig } from "./config.js";
import { startHttpMcpServer } from "./http.js";
import { startMcpServer } from "./server.js";

async function main() {
  assertDatabasePathConfigured();
  const config = resolveServerConfig();

  if (config.transport === "http") {
    await startHttpMcpServer(getDb(), config.port);
    console.error(`mf-dashboard MCP server listening on port ${config.port} (streamable http)`);
    return;
  }

  await startMcpServer(getDb(), new StdioServerTransport());
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
