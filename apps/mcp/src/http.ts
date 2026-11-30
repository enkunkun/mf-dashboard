import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Db } from "@mf-dashboard/db";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createCurrentMcpServer } from "./server.js";

const MAX_BODY_BYTES = 1_048_576;

function sendJson(res: ServerResponse, statusCode: number, body: unknown) {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendJsonRpcError(res: ServerResponse, statusCode: number, message: string) {
  sendJson(res, statusCode, {
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;

    if (totalBytes > MAX_BODY_BYTES) {
      throw new Error("Request body too large");
    }

    chunks.push(buffer);
  }

  const text = Buffer.concat(chunks).toString("utf-8");

  return text.length === 0 ? undefined : JSON.parse(text);
}

/**
 * Serves the MCP tools over Streamable HTTP in stateless mode.
 *
 * The server itself performs no authentication: deployments must put an
 * authenticating reverse proxy (for example Cloudflare Access) in front
 * of it and must not expose the port directly. Each request creates a
 * fresh MCP server instance bound to the group currently selected in
 * the database, mirroring the stdio server's per-call group resolution.
 */
export function createHttpMcpServer(db: Db): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    if (url.pathname !== "/mcp") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (req.method !== "POST") {
      sendJsonRpcError(res, 405, "Method not allowed: stateless mode accepts POST only");
      return;
    }

    let parsedBody: unknown;

    try {
      parsedBody = await readJsonBody(req);
    } catch {
      sendJsonRpcError(res, 400, "Invalid JSON body");
      return;
    }

    const server = await createCurrentMcpServer(db);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch {
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, "Internal server error");
      }
    }
  });
}

export async function startHttpMcpServer(db: Db, port: number): Promise<Server> {
  const server = createHttpMcpServer(db);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, resolve);
  });

  return server;
}
