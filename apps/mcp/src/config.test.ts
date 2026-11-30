import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertDatabasePathConfigured, DEFAULT_HTTP_PORT, resolveServerConfig } from "./config.js";

const existingFile = fileURLToPath(import.meta.url);

describe("assertDatabasePathConfigured", () => {
  it.each([undefined, "", "data/demo.db", " /tmp/demo.db", "/tmp/demo.db "])(
    "DB_PATH=%sを拒否する",
    (databasePath) => {
      expect(() => assertDatabasePathConfigured({ DB_PATH: databasePath })).toThrow(
        "DB_PATH is required and must be an absolute path",
      );
    },
  );

  it.each([
    ["存在しないパス", `${existingFile}.missing`],
    ["ディレクトリ", fileURLToPath(new URL(".", import.meta.url))],
  ])("%sを拒否する", (_case, databasePath) => {
    expect(() => assertDatabasePathConfigured({ DB_PATH: databasePath })).toThrow(
      "DB_PATH must reference an existing file",
    );
  });

  it("既存の絶対ファイルパスを受け入れる", () => {
    expect(() => assertDatabasePathConfigured({ DB_PATH: existingFile })).not.toThrow();
  });
});

describe("resolveServerConfig", () => {
  it("MCP_TRANSPORT未指定ではstdioになる", () => {
    expect(resolveServerConfig({})).toEqual({ transport: "stdio" });
  });

  it("httpでは既定ポートになる", () => {
    expect(resolveServerConfig({ MCP_TRANSPORT: "http" })).toEqual({
      transport: "http",
      port: DEFAULT_HTTP_PORT,
    });
  });

  it("httpでは指定ポートを受け入れる", () => {
    expect(resolveServerConfig({ MCP_TRANSPORT: "http", MCP_PORT: "9999" })).toEqual({
      transport: "http",
      port: 9999,
    });
  });

  it.each(["sse", "HTTP", ""])("未知のMCP_TRANSPORT=%sを拒否する", (transport) => {
    expect(() => resolveServerConfig({ MCP_TRANSPORT: transport })).toThrow(
      "MCP_TRANSPORT must be either stdio or http",
    );
  });

  it.each(["0", "65536", "abc", "1.5"])("不正なMCP_PORT=%sを拒否する", (port) => {
    expect(() => resolveServerConfig({ MCP_TRANSPORT: "http", MCP_PORT: port })).toThrow(
      "MCP_PORT must be an integer between 1 and 65535",
    );
  });
});
