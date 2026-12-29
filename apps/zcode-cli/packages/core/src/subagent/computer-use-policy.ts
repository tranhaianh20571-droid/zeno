import { relative, isAbsolute } from "node:path";
import {
  ZCODE_CUA_OFFICIAL_MCP_NAMESPACE_NAME as ZCODE_CUA_OFFICIAL_MCP_SERVER_NAME,
  ZCODE_CUA_OFFICIAL_PLUGIN_ID,
} from "@zcode/shared";
import type { McpToolDescriptor, PluginReferenceCatalog, SkillMetadata } from "@zcode/contracts";
import { toMcpToolName, toModelVisibleMcpNamePart } from "../mcp/name.js";

/**
 * 旧官方 `computer-use` 插件的子代理兼容策略（deprecated，2026-12-27）。
 *
 * 新 CUA 由 core 原生工具 `CuaApps` / `CuaOverlay` / `CuaTask` 与 Antigravity `zcode-host`
 * 的 `zcode_cua_apps` / `zcode_cua_overlay` / `zcode_cua_task` 提供，子代理 / Worker 可直接调用
 * （Spec §2.1），不再经过这里的 MCP/Skill 禁用逻辑。本文件只保留旧官方 `mcp__computer-use__*`
 * / `mcp__computer_use__*` MCP server 与旧 `computer-use` skill 的历史回放兼容，并且显式
 * 排除新原生 CUA 工具名，避免未来命名相近时误伤新工具。
 */
export const SUBAGENT_COMPUTER_USE_UNAVAILABLE_CODE = "SUBAGENT_COMPUTER_USE_UNAVAILABLE" as const;
export const SUBAGENT_COMPUTER_USE_UNAVAILABLE_MESSAGE =
  "Computer Use is not available in subagent" as const;

const OFFICIAL_CUA_CANONICAL_PREFIX = "mcp__computer-use__";
const OFFICIAL_CUA_ALIAS_PREFIX = "mcp__computer_use__";
const OFFICIAL_CUA_SERVER_PARTS = new Set([
  "computer-use",
  "computer_use",
  toModelVisibleMcpNamePart(ZCODE_CUA_OFFICIAL_MCP_SERVER_NAME),
]);
/** 新原生 CUA 工具（Core 原生与 Antigravity `zcode-host`）永远不受旧插件禁用策略约束。 */
const NATIVE_CUA_TOOL_NAMES = new Set([
  "CuaApps",
  "CuaOverlay",
  "CuaTask",
  "zcode_cua_apps",
  "zcode_cua_overlay",
  "zcode_cua_task",
]);
const CUA_DRIVER_MCP_SERVER_NAME = "cua_driver";
const CUA_DRIVER_TOOL_PREFIXES = ["mcp__cua_driver__", "mcp_cua_driver_"];
const ZCODE_HOST_CUA_TOOL_PREFIXES = [
  "mcp__zcode-host__zcode_cua_",
  "mcp__zcode_host__zcode_cua_",
  "mcp_zcode-host_zcode_cua_",
];

export function isNativeCuaToolName(name: string): boolean {
  const normalized = name.trim();
  return (
    normalized === CUA_DRIVER_MCP_SERVER_NAME ||
    NATIVE_CUA_TOOL_NAMES.has(normalized) ||
    CUA_DRIVER_TOOL_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    ZCODE_HOST_CUA_TOOL_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

export interface OfficialCuaPolicy {
  readonly serverNames: ReadonlySet<string>;
  isOfficialToolRequest(name: string): boolean;
  isOfficialServerSelector(name: string): boolean;
  isOfficialSkillRequest(name: string): boolean;
  isOfficialSkill(metadata: SkillMetadata): boolean;
}

export function createOfficialCuaPolicy(
  officialServerNames: ReadonlySet<string>,
  descriptors: readonly McpToolDescriptor[],
  catalog: PluginReferenceCatalog | undefined,
): OfficialCuaPolicy {
  const toolNames = new Set<string>();
  let officialDescriptorCount = 0;
  for (const descriptor of descriptors) {
    if (!officialServerNames.has(descriptor.serverName)) continue;
    officialDescriptorCount += 1;
    toolNames.add(toMcpToolName(descriptor));
    if (descriptor.serverName === ZCODE_CUA_OFFICIAL_MCP_SERVER_NAME) {
      const suffix = toModelVisibleMcpNamePart(descriptor.toolName);
      toolNames.add(`${OFFICIAL_CUA_CANONICAL_PREFIX}${suffix}`);
      toolNames.add(`${OFFICIAL_CUA_ALIAS_PREFIX}${suffix}`);
    }
  }

  const officialToolPrefixes = new Set<string>();
  for (const serverName of officialServerNames) {
    officialToolPrefixes.add(`mcp__${toModelVisibleMcpNamePart(serverName)}__`);
  }
  if (officialServerNames.has(ZCODE_CUA_OFFICIAL_MCP_SERVER_NAME)) {
    officialToolPrefixes.add(OFFICIAL_CUA_CANONICAL_PREFIX);
    officialToolPrefixes.add(OFFICIAL_CUA_ALIAS_PREFIX);
  }

  const officialServerSelectorParts = new Set<string>();
  for (const serverName of officialServerNames) {
    if (serverName === ZCODE_CUA_OFFICIAL_MCP_SERVER_NAME) {
      for (const part of OFFICIAL_CUA_SERVER_PARTS) officialServerSelectorParts.add(part);
      continue;
    }
    officialServerSelectorParts.add(toModelVisibleMcpNamePart(serverName));
  }

  const officialPlugin = catalog?.plugins.find(
    (plugin) => plugin.pluginId === ZCODE_CUA_OFFICIAL_PLUGIN_ID,
  );
  const skillQualifiedNames = new Set(officialPlugin?.skillQualifiedNames ?? []);
  const skillBareNames = new Set(
    [...skillQualifiedNames]
      .map((name) => name.slice(name.indexOf(":") + 1))
      .filter((name) => name.length > 0),
  );
  const officialRootPath = officialPlugin?.rootPath;
  const officialPluginName = officialPlugin?.name;

  return {
    serverNames: new Set(officialServerNames),
    isOfficialToolRequest(name) {
      const normalized = name.trim();
      // 2026-12-27：新原生 CUA 工具对子代理直接可用，旧策略不得匹配它们。
      if (isNativeCuaToolName(normalized)) return false;
      if (toolNames.has(normalized)) return true;
      // Parent MCP 尚无启动快照时，只能依赖已认证 server 的 namespace；一旦收到
      // descriptor，就收窄为精确工具集合，避免第三方同名工具被误判成官方 CUA。
      if (officialDescriptorCount > 0 || officialToolPrefixes.size === 0) return false;
      return [...officialToolPrefixes].some(
        (prefix) => normalized.startsWith(prefix) && normalized.length > prefix.length,
      );
    },
    isOfficialServerSelector(name) {
      const normalized = name.trim();
      if (isNativeCuaToolName(normalized)) return false;
      if (officialServerNames.size === 0) return false;
      if (!normalized.startsWith("mcp__") || !normalized.endsWith("__*")) return false;
      const serverPart = normalized.slice("mcp__".length, -"__*".length);
      return officialServerSelectorParts.has(serverPart);
    },
    isOfficialSkillRequest(name) {
      const normalized = name.trim();
      // Bare names are resolved against live Skill metadata below. Treating a bare
      // name as official here would reject a third-party Skill with the same name.
      return skillQualifiedNames.has(normalized);
    },
    isOfficialSkill(metadata) {
      if (metadata.source !== "plugin") return false;
      if (!officialPluginName || !officialRootPath) return false;
      if (metadata.pluginName !== officialPluginName) return false;
      if (!isPathWithin(officialRootPath, metadata.rootPath)) return false;
      return metadata.qualifiedName !== undefined
        ? skillQualifiedNames.has(metadata.qualifiedName)
        : skillBareNames.has(metadata.name);
    },
  };
}

function isPathWithin(rootPath: string, candidatePath: string): boolean {
  const relativePath = relative(rootPath, candidatePath);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}
