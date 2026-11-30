import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Db } from "@mf-dashboard/db";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createHttpMcpServer } from "./http.js";

vi.mock("@mf-dashboard/analytics/insights/tools", () => ({
  createFinancialTools: () => ({
    getLatestMonthlySummary: {
      description: "最新月の収支サマリーを取得",
      inputSchema: z.object({}),
      execute: async () => ({ month: "2026-08", expense: 1200 }),
    },
  }),
}));

vi.mock("@mf-dashboard/analytics/insights/analysis-tools", () => ({
  createAnalysisTools: () => ({}),
}));

function createDbWithCurrentGroup(groupId: string) {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          get: async () => ({ id: groupId }),
        }),
      }),
    }),
  } as unknown as Db;
}

let server: Server;
let baseUrl: URL;

beforeAll(async () => {
  server = createHttpMcpServer(createDbWithCurrentGroup("group-a"));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = new URL(`http://127.0.0.1:${port}`);
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

describe("createHttpMcpServer", () => {
  it("healthzがデータを含まない応答を返す", async () => {
    const response = await fetch(new URL("/healthz", baseUrl));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("未知のパスは404になる", async () => {
    const response = await fetch(new URL("/unknown", baseUrl));

    expect(response.status).toBe(404);
  });

  it("/mcpへのGETは405になる", async () => {
    const response = await fetch(new URL("/mcp", baseUrl));

    expect(response.status).toBe(405);
  });

  it("Streamable HTTPでtoolsを一覧・実行できる", async () => {
    const client = new Client({ name: "mcp-http-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", baseUrl));

    await client.connect(transport);

    const list = await client.listTools();
    expect(list.tools.map(({ name }) => name)).toEqual(["getLatestMonthlySummary"]);

    const result = await client.callTool({ name: "getLatestMonthlySummary", arguments: {} });
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify({ month: "2026-08", expense: 1200 }, null, 2) },
    ]);

    await client.close();
  });
});
