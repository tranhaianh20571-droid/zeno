import { join } from "node:path";
import type { AgentRuntimeConfig } from "@zcode/core";
import type { PluginLoadOutcome } from "@zcode/contracts";
import type { AntigravityHostCapabilitiesSnapshot } from "@zcode/adapters/antigravity";
import { OFFICIAL_BROWSER_USE_PLUGIN_ID } from "./official-plugin-definitions.js";

export type RuntimeFeaturesConfig = NonNullable<AgentRuntimeConfig["runtimeFeatures"]>;

export function resolvePluginRuntimeFeatures(
  pluginOutcome: Pick<PluginLoadOutcome, "plugins">,
): RuntimeFeaturesConfig {
  const browserUsePlugin = pluginOutcome.plugins.find(
    (plugin) => plugin.id === OFFICIAL_BROWSER_USE_PLUGIN_ID && plugin.enabled,
  );
  if (!browserUsePlugin) {
    return {};
  }
  return {
    // Node REPL 已迁到真实 MCP server；这里仅启用 BrowserControlPort 注入，不再注册 core 裸 js*。
    browserUse: true,
    browserDocumentationRoot: join(browserUsePlugin.rootPath, "docs"),
  };
}

/**
 * Builds the Antigravity host-capability snapshot from plugin enablement.
 * Only the embedded browser capability remains; the legacy Computer Use
 * `node_repl` passthrough was retired (2026-12-27, spec §2.1) and new CUA is
 * exposed solely through the `zcode-host` MCP `zcode_cua_*` tools.
 */
export function resolveAntigravityHostCapabilities(input: {
  runtimeFeatures: RuntimeFeaturesConfig;
}): AntigravityHostCapabilitiesSnapshot {
  // 旧 CUA MCP 直通退役（2026-12-27，Spec §2.1）：不再读取 MCP 配置，也不再产出
  // cuaPluginEnabled/cuaMcpServer；Antigravity 只保留 Browser Use 能力位，
  // 新 CUA 统一由 zcode-host MCP 的 zcode_cua_* 提供（Track C 接线）。
  return {
    browserPluginEnabled: input.runtimeFeatures.browserUse === true,
  };
}
