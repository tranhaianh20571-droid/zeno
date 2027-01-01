import { CUA_MCP_SERVER_NAME, CUA_MCP_TOKEN_ENV, CUA_MCP_URL_ENV } from "@zcode/shared";
import {
  MEMORY_SEARCH_TOOL_NAME,
  type CuaHost,
  type ExternalTurnAutomationHost,
  type ExternalTurnDocEditHost,
  type ExternalTurnExecutionRequest,
  type ExternalTurnHost,
  type ExternalTurnPluginDiscoveryHost,
  type ExternalTurnSessionControlHost,
  type ExternalTurnTopicResourceHost,
  type ExternalTurnWorkerHost,
} from "@zcode/contracts";
import type { AntigravityAcpInitializeInfo } from "./acp-process-manager.js";
import type { AntigravitySessionEntryStorage } from "./acp-session-bindings.js";
import type {
  AntigravityAcpTurnExecutorOptions,
  AntigravityHostCapabilitiesSnapshot,
} from "./acp-turn-executor-helpers.js";
import { defaultHandoffHistoryStore } from "./handoff-builder.js";
import type { AntigravityAcpMcpServer } from "./plain-mcp-sync.js";
import {
  buildAntigravitySystemPromptAppend,
  withAntigravitySessionMeta,
} from "./system-prompt-append.js";
import { filterAntigravityMcpServers } from "./tool-boundary.js";
import {
  startZcodeHostMcpServer,
  ZCODE_HOST_MCP_SERVER_NAME,
  type ZcodeHostMcpServerHandle,
  type ZcodeHostMcpServerOptions,
} from "./zcode-host-mcp-server.js";

import {
  resolveAntigravityClaudeMemTurnContext,
  type AntigravityClaudeMemRuntime,
  type AntigravityClaudeMemTurnContext,
} from "./antigravity-claude-mem.js";

export interface AntigravityZcodeHostState {
  zcodeHost?: ZcodeHostMcpServerHandle;
  zcodeHostStartPromise?: Promise<ZcodeHostMcpServerHandle>;
  activeHost?: ExternalTurnHost;
  /** 空闲时保留最近一轮 Worker 宿主供进程池判断，MCP 派发仅在普通轮活跃时使用。 */
  workerHost?: ExternalTurnWorkerHost;
  docEditHost?: ExternalTurnDocEditHost;
  pluginDiscoveryHost?: ExternalTurnPluginDiscoveryHost;
  automationHost?: ExternalTurnAutomationHost;
  sessionControlHost?: ExternalTurnSessionControlHost;
  topicResourceHost?: ExternalTurnTopicResourceHost;
  governanceMode?: "native" | "intent";
  cuaHost?: CuaHost;
  cuaOrigin?: { childSessionId?: string; subagentRole?: string };
}

export function hostSessionEntryStorage(
  host: ExternalTurnHost | undefined,
): AntigravitySessionEntryStorage | undefined {
  if (!host?.listSessionEntries || !host.saveSessionEntry) return undefined;
  const list = host.listSessionEntries;
  const save = host.saveSessionEntry;
  return {
    async sessionEntries(input) {
      return await list(input.type ? { type: input.type } : {});
    },
    async saveSessionEntry(entry) {
      await save(entry);
    },
  };
}

export async function ensureAntigravityTurnHost(
  options: AntigravityAcpTurnExecutorOptions,
  state: AntigravityZcodeHostState,
  request: ExternalTurnExecutionRequest,
  memoryRuntime: AntigravityClaudeMemRuntime,
) {
  const governanceMode =
    request.governanceMode ??
    (request.planEnabled || request.mode === "plan" ? "intent" : "native");
  state.governanceMode = governanceMode;
  const claudeMem = await resolveAntigravityClaudeMemTurnContext(memoryRuntime, request);
  const current = state.zcodeHost;
  // MCP 工具清单在启服时冻结；门控变化时换宿主，由 ACP 会话恢复重新挂载，不能复用旧工具面。
  if (current && current.tools.includes(MEMORY_SEARCH_TOOL_NAME) !== Boolean(claudeMem)) {
    state.zcodeHost = undefined;
    await current.close().catch(() => undefined);
  }
  // 压缩先启服时没有普通轮 host，所有动态回调必须在 MCP 调用时取当前会话状态。
  await ensureAntigravityZcodeHostServer({
    options,
    sessionId: String(request.sessionId),
    state,
    governanceMode,
    getGovernanceMode: () => state.governanceMode ?? governanceMode,
    getWorkerHost: () => (state.activeHost ? state.workerHost : undefined),
    getDocEditHost: () => state.docEditHost,
    getPluginDiscoveryHost: () => state.pluginDiscoveryHost,
    getAutomationHost: () => state.automationHost,
    getSessionControlHost: () => state.sessionControlHost,
    getTopicResourceHost: () => state.topicResourceHost,
    readImageAttachment: async (ref) => {
      const host = state.activeHost;
      const image = await host?.readImageAttachment?.(ref);
      return host === state.activeHost ? image : undefined;
    },
    getCuaHost: () => state.cuaHost ?? options.getCuaHost?.(),
    getCuaOrigin: () => state.cuaOrigin ?? options.getCuaOrigin?.(),
    sessionEntryStorage: options.sessionEntryStore ?? {
      async sessionEntries(input) {
        return (await hostSessionEntryStorage(state.activeHost)?.sessionEntries(input)) ?? [];
      },
      async saveSessionEntry(entry) {
        await hostSessionEntryStorage(state.activeHost)?.saveSessionEntry(entry);
      },
    },
    ...(claudeMem ? { claudeMem } : {}),
  });
  return { claudeMem, governanceMode };
}

export function resolveAntigravityHostCapabilities(
  options: AntigravityAcpTurnExecutorOptions,
): AntigravityHostCapabilitiesSnapshot {
  const nested = options.hostCapabilities;
  return {
    browserPluginEnabled: nested?.browserPluginEnabled ?? options.browserPluginEnabled ?? false,
    pluginDiscoveryEnabled: nested?.pluginDiscoveryEnabled === true,
    automationEnabled: nested?.automationEnabled === true,
    ...(nested?.sessionControlKind ? { sessionControlKind: nested.sessionControlKind } : {}),
    topicResourceEnabled: nested?.topicResourceEnabled === true,
  };
}

async function ensureAntigravityZcodeHostServer(input: {
  readonly options: AntigravityAcpTurnExecutorOptions;
  readonly sessionEntryStorage?: AntigravitySessionEntryStorage;
  readonly sessionId: string;
  readonly state: AntigravityZcodeHostState;
  readonly claudeMem?: AntigravityClaudeMemTurnContext;
  readonly governanceMode?: "native" | "intent";
  readonly getGovernanceMode?: () => "native" | "intent";
  readonly readImageAttachment?: ZcodeHostMcpServerOptions["readImageAttachment"];
  readonly getWorkerHost?: () => ExternalTurnWorkerHost | undefined;
  readonly getDocEditHost?: () => ExternalTurnDocEditHost | undefined;
  readonly getPluginDiscoveryHost?: () => ExternalTurnPluginDiscoveryHost | undefined;
  readonly getAutomationHost?: () => ExternalTurnAutomationHost | undefined;
  readonly getSessionControlHost?: () => ExternalTurnSessionControlHost | undefined;
  readonly getTopicResourceHost?: () => ExternalTurnTopicResourceHost | undefined;
  readonly getCuaHost?: () => CuaHost | undefined;
  readonly getCuaOrigin?: () =>
    | { readonly childSessionId?: string; readonly subagentRole?: string }
    | undefined;
}): Promise<ZcodeHostMcpServerHandle> {
  const { options, state } = input;
  if (state.zcodeHost) return state.zcodeHost;
  if (!state.zcodeHostStartPromise) {
    const capabilities = resolveAntigravityHostCapabilities(options);
    const starting = startZcodeHostMcpServer({
      browserControlPort: options.browserControlPort,
      browserPluginEnabled: capabilities.browserPluginEnabled === true,
      ...(options.genUiOutputDirectory
        ? { genUiOutputDirectory: options.genUiOutputDirectory }
        : {}),
      ...(options.genUiInspectPort ? { genUiInspectPort: options.genUiInspectPort } : {}),
      ...(options.imageGenerationPort ? { imageGenerationPort: options.imageGenerationPort } : {}),
      ...(options.webSearchPort ? { webSearchPort: options.webSearchPort } : {}),
      ...(input.governanceMode ? { governanceMode: input.governanceMode } : {}),
      ...(input.getGovernanceMode ? { getGovernanceMode: input.getGovernanceMode } : {}),
      pluginDiscoveryEnabled: capabilities.pluginDiscoveryEnabled === true,
      automationEnabled: capabilities.automationEnabled === true,
      ...(capabilities.sessionControlKind
        ? { sessionControlKind: capabilities.sessionControlKind }
        : {}),
      topicResourceEnabled: capabilities.topicResourceEnabled === true,
      handoffStore: defaultHandoffHistoryStore,
      ...(input.readImageAttachment ? { readImageAttachment: input.readImageAttachment } : {}),
      logger: options.logger,
      sessionId: input.sessionId,
      ...(input.getWorkerHost ? { getWorkerHost: input.getWorkerHost } : {}),
      ...(input.getDocEditHost ? { getDocEditHost: input.getDocEditHost } : {}),
      ...(input.getPluginDiscoveryHost
        ? { getPluginDiscoveryHost: input.getPluginDiscoveryHost }
        : {}),
      ...(input.getAutomationHost ? { getAutomationHost: input.getAutomationHost } : {}),
      ...(input.getSessionControlHost
        ? { getSessionControlHost: input.getSessionControlHost }
        : {}),
      ...(input.getTopicResourceHost ? { getTopicResourceHost: input.getTopicResourceHost } : {}),
      ...(input.getCuaHost ? { getCuaHost: input.getCuaHost } : {}),
      ...(input.getCuaOrigin ? { getCuaOrigin: input.getCuaOrigin } : {}),
      ...(input.sessionEntryStorage ? { sessionEntryStorage: input.sessionEntryStorage } : {}),
      ...(input.claudeMem
        ? {
            claudeMem: {
              client: input.claudeMem.runtime.client,
              cwd: input.claudeMem.cwd,
              project: input.claudeMem.project,
            },
          }
        : {}),
    });
    const startPromise = starting.then(
      (handle) => {
        state.zcodeHost = handle;
        state.zcodeHostStartPromise = undefined;
        return handle;
      },
      (error: unknown) => {
        state.zcodeHostStartPromise = undefined;
        throw error;
      },
    );
    state.zcodeHostStartPromise = startPromise;
  }
  return await state.zcodeHostStartPromise;
}

/**
 * Assembles `session/new` / `session/resume` parameters: the slim zcode-host
 * server, optional `cua_driver` loopback HTTP MCP server, MCP boundary filtering,
 * system-prompt append and `_meta.antigravity.eagerMcpServers` (agy >= 1.5.26).
 *
 * 2026-12-29：退役旧 `zcode_cua_*` 壳工具与旧 CUA MCP 直通，改由 Main 注入的
 * `cua_driver` HTTP MCP（2b 紧凑门面：`apps` / `computer`）静态挂载。
 */
export async function buildAntigravitySessionParams(input: {
  readonly hookMcpServers: readonly unknown[];
  readonly initialize: AntigravityAcpInitializeInfo;
  readonly options: AntigravityAcpTurnExecutorOptions;
  readonly platform: NodeJS.Platform;
  readonly request: ExternalTurnExecutionRequest;
  readonly syncedMcpServers?: readonly AntigravityAcpMcpServer[];
  readonly zcodeHostEntry?: AntigravityAcpMcpServer;
  readonly claudeMemPromptMode?: "claude-mem";
  readonly claudeMemTimeline?: string | null;
  /** Exact stored append text from `session/new`, reused byte-identically on `session/resume`. */
  readonly systemPromptAppendOverride?: string;
}): Promise<Record<string, unknown>> {
  const { options, request } = input;
  const zcodeHostEntry = input.zcodeHostEntry;
  const cuaDriverEntry = resolveBuiltInCuaDriverAcpMcpServer(options.baseEnv ?? process.env);
  const reservedServerNames = new Set(
    [
      zcodeHostEntry?.name ?? ZCODE_HOST_MCP_SERVER_NAME,
      ...(cuaDriverEntry ? [CUA_MCP_SERVER_NAME] : []),
    ]
      .filter((name): name is string => Boolean(name))
      .map((name) => name.toLowerCase()),
  );
  const externalMcpServers = [...(input.syncedMcpServers ?? []), ...input.hookMcpServers].filter(
    (server) => {
      const name = readServerName(server);
      return !name || !reservedServerNames.has(name.toLowerCase());
    },
  );
  const mcpServers = filterAntigravityMcpServers([
    ...externalMcpServers,
    ...(zcodeHostEntry ? [zcodeHostEntry] : []),
    ...(cuaDriverEntry ? [cuaDriverEntry] : []),
  ]);
  const governanceMode =
    request.governanceMode ??
    (request.planEnabled || request.mode === "plan" ? "intent" : "native");
  const collaborationMode = request.mode === "plan" ? "build" : request.mode;
  let systemPromptAppend: string;
  if (input.systemPromptAppendOverride !== undefined) {
    // 修复原因：session/new 持久化的 append 已是 host+custom 合并后的完整文本；
    // session/resume 必须原样复用，否则 custom append 会被再次拼接导致重复。
    systemPromptAppend = input.systemPromptAppendOverride;
  } else {
    const hostSystemPromptAppend = await buildAntigravitySystemPromptAppend({
      collaborationMode,
      governanceMode,
      ...(request.additionalDirectories?.length
        ? { additionalDirectories: request.additionalDirectories }
        : {}),
      env: options.baseEnv ?? process.env,
      genUiOutputDirectory: options.genUiOutputDirectory,
      desktopVisualGuidance: options.desktopVisualGuidance,
      platform: input.platform,
      workingDirectory: request.workingDirectory,
      workspaceRoot: request.workspaceRoot,
      ...(input.claudeMemPromptMode ? { memoryPromptMode: input.claudeMemPromptMode } : {}),
      ...(input.claudeMemTimeline !== undefined ? { memoryTimeline: input.claudeMemTimeline } : {}),
    });
    const customSystemPromptAppend = options.hooks?.buildSystemPromptAppend?.({
      mode: request.mode,
      platform: input.platform,
      selection: request.selection,
      workingDirectory: request.workingDirectory,
      workspaceRoot: request.workspaceRoot,
    });
    systemPromptAppend = [hostSystemPromptAppend, customSystemPromptAppend?.trim()]
      .filter((value): value is string => Boolean(value && value.trim()))
      .join("\n\n");
  }
  const eagerMcpServers = input.initialize.capabilities.supportsEagerMcpServers
    ? [ZCODE_HOST_MCP_SERVER_NAME, ...(cuaDriverEntry ? [CUA_MCP_SERVER_NAME] : [])]
    : [];
  return withAntigravitySessionMeta(
    {
      cwd: request.workingDirectory,
      mcpServers,
    },
    input.initialize.raw,
    systemPromptAppend,
    { eagerMcpServers },
  );
}

function resolveBuiltInCuaDriverAcpMcpServer(
  env: Readonly<Record<string, string | undefined>>,
): AntigravityAcpMcpServer | undefined {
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
  return {
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    name: CUA_MCP_SERVER_NAME,
    type: "http",
    url: parsed.toString(),
  };
}

function readServerName(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = record.name ?? record.serverName;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}
