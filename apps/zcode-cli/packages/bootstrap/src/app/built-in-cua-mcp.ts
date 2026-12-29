import type { McpServerConfig } from "@zcode/contracts";
import { CUA_MCP_SERVER_NAME, CUA_MCP_TOKEN_ENV, CUA_MCP_URL_ENV } from "@zcode/shared";

export const BUILT_IN_CUA_DRIVER_SERVER_NAME = CUA_MCP_SERVER_NAME;
export const BUILT_IN_CUA_DRIVER_TIMEOUT_MS = 120_000;

/**
 * 校验 Main 注入的 cua_driver HTTP MCP 连接信息。
 * 严格限定 http://127.0.0.1:<port>/... 或 http://[::1]:<port>/...，且拒绝 userinfo 与含控制字符的 token，
 * 防止环境变量误配导致 Bearer Token 泄露到非 loopback 地址或请求头注入。
 */
export function resolveCuaDriverMcpEndpoint(
  env: Readonly<Record<string, string | undefined>>,
): { readonly url: string; readonly token: string } | undefined {
  const rawUrl = env[CUA_MCP_URL_ENV]?.trim();
  const token = env[CUA_MCP_TOKEN_ENV]?.trim();
  if (!rawUrl || !token || /[\r\n\0]/u.test(token)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") return undefined;
  const port = Number(parsed.port);
  if (!parsed.port || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return { url: parsed.toString(), token };
}

/**
 * Native CLI 静态挂载的 cua_driver HTTP MCP 配置：只要存在合法 loopback URL 与 token 就注册。
 * cuaEnabled=false 由 Main 桥实时返回 CUA_DISABLED，中途切换开关不增删工具、不破坏 Prompt Cache。
 */
export function resolveBuiltInCuaDriverMcpServers(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, McpServerConfig> {
  const endpoint = resolveCuaDriverMcpEndpoint(env);
  if (!endpoint) return {};
  return {
    [CUA_MCP_SERVER_NAME]: {
      type: "http",
      url: endpoint.url,
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
      },
      timeoutMs: BUILT_IN_CUA_DRIVER_TIMEOUT_MS,
      source: { kind: "builtin" },
    },
  };
}
