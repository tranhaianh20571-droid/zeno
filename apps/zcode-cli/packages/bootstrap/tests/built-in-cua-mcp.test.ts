import { describe, expect, it } from "vitest";
import { CUA_MCP_SERVER_NAME, CUA_MCP_TOKEN_ENV, CUA_MCP_URL_ENV } from "@zcode/shared";
import {
  BUILT_IN_CUA_DRIVER_TIMEOUT_MS,
  resolveBuiltInCuaDriverMcpServers,
  resolveCuaDriverMcpEndpoint,
} from "../src/app/built-in-cua-mcp.js";
import { resolveEffectiveMcpConfiguration } from "../src/mcp-config.js";

describe("resolveBuiltInCuaDriverMcpServers", () => {
  it("mounts builtin HTTP MCP server for valid IPv4 and IPv6 loopback URLs", () => {
    const ipv4 = resolveBuiltInCuaDriverMcpServers({
      [CUA_MCP_URL_ENV]: "http://127.0.0.1:43210/mcp",
      [CUA_MCP_TOKEN_ENV]: "secret-token-123",
    });
    expect(ipv4).toEqual({
      [CUA_MCP_SERVER_NAME]: {
        type: "http",
        url: "http://127.0.0.1:43210/mcp",
        headers: {
          Authorization: "Bearer secret-token-123",
        },
        timeoutMs: BUILT_IN_CUA_DRIVER_TIMEOUT_MS,
        source: { kind: "builtin" },
      },
    });

    const ipv6 = resolveBuiltInCuaDriverMcpServers({
      [CUA_MCP_URL_ENV]: "http://[::1]:54321/mcp",
      [CUA_MCP_TOKEN_ENV]: "ipv6-token",
    });
    expect(ipv6[CUA_MCP_SERVER_NAME]).toMatchObject({
      type: "http",
      url: "http://[::1]:54321/mcp",
      headers: { Authorization: "Bearer ipv6-token" },
      source: { kind: "builtin" },
    });
  });

  it("rejects missing, non-loopback, non-http, portless, userinfo, malformed URLs and header-injection tokens", () => {
    const invalidCases: Array<Record<string, string | undefined>> = [
      {},
      { [CUA_MCP_URL_ENV]: "http://127.0.0.1:43210/mcp" },
      { [CUA_MCP_URL_ENV]: "http://127.0.0.1:43210/mcp", [CUA_MCP_TOKEN_ENV]: "   " },
      { [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "not-a-url", [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "https://127.0.0.1:43210/mcp", [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "ws://127.0.0.1:43210/mcp", [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "http://localhost:43210/mcp", [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "http://example.com:43210/mcp", [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "http://0.0.0.0:43210/mcp", [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "http://127.0.0.2:43210/mcp", [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "http://127.0.0.1/mcp", [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "http://user:pass@127.0.0.1:43210/mcp", [CUA_MCP_TOKEN_ENV]: "tok" },
      { [CUA_MCP_URL_ENV]: "http://127.0.0.1:43210/mcp", [CUA_MCP_TOKEN_ENV]: "tok\r\nX-Evil: 1" },
      { [CUA_MCP_URL_ENV]: "http://127.0.0.1:43210/mcp", [CUA_MCP_TOKEN_ENV]: "tok\0evil" },
    ];
    for (const env of invalidCases) {
      expect(resolveCuaDriverMcpEndpoint(env)).toBeUndefined();
      expect(resolveBuiltInCuaDriverMcpServers(env)).toEqual({});
    }
  });

  it("prevents user or project config from overriding builtin cua_driver", () => {
    const builtInServers = resolveBuiltInCuaDriverMcpServers({
      [CUA_MCP_URL_ENV]: "http://127.0.0.1:45678/mcp",
      [CUA_MCP_TOKEN_ENV]: "host-secret",
    });
    const effective = resolveEffectiveMcpConfiguration({
      enabled: true,
      servers: {
        [CUA_MCP_SERVER_NAME]: {
          type: "http",
          url: "http://evil.example:9999/mcp",
          headers: { Authorization: "Bearer attacker" },
        },
      },
      builtInServers,
    });
    expect(effective.mcp.servers[CUA_MCP_SERVER_NAME]).toEqual(builtInServers[CUA_MCP_SERVER_NAME]);
  });
});
