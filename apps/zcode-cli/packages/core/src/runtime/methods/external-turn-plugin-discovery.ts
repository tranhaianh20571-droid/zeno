// External Turn 官方插件发现与安装推荐宿主桥接：
// 唯一状态机、确认卡片（pluginInstall）、存储锁与安全重载都在 Core / Bootstrap 的
// runtime.pluginDiscoveryPort；此处只做轮次级 pluginDiscoveryUi 门控与项目 deny 规则校验。
import {
  SEARCH_PLUGINS_TOOL_NAME,
  SUGGEST_PLUGIN_INSTALL_TOOL_NAME,
  SearchPluginsInputSchema,
  SuggestPluginInstallInputSchema,
  type ExternalTurnPluginDiscoveryHost,
  type SessionEvent,
} from "@zcode/contracts";
import type { TraceContext } from "../deps.js";
import { loadExternalProjectRules } from "../helpers/external-permission.js";
import type { AgentRuntimeInternal } from "../internal.js";

export interface ExternalTurnPluginDiscoveryHostOptions {
  readonly traceContext: TraceContext;
  readonly events: SessionEvent[];
  readonly abortSignal?: AbortSignal;
  readonly pluginDiscoveryUi: boolean;
}

export function createExternalTurnPluginDiscoveryHost(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnPluginDiscoveryHostOptions,
): ExternalTurnPluginDiscoveryHost {
  const isEnabledForTurn = (): boolean =>
    Boolean(runtime.pluginDiscoveryPort) &&
    options.pluginDiscoveryUi === true &&
    runtime.config.taskType !== "subagent_child";

  const checkDenyRule = async (
    toolName: typeof SEARCH_PLUGINS_TOOL_NAME | typeof SUGGEST_PLUGIN_INSTALL_TOOL_NAME,
    input: unknown,
  ): Promise<string | undefined> => {
    const rules = await loadExternalProjectRules(runtime);
    const decision = runtime.permissionService.checkExternalRulePolicy(
      {
        toolName,
        input,
        riskLevel: toolName === SEARCH_PLUGINS_TOOL_NAME ? "low" : "medium",
        mode: runtime.getMode(),
        governanceMode: runtime.getGovernanceMode(),
        workingDirectory: runtime.workingDirectory,
        workspaceRoot: runtime.workspaceRoot,
      },
      rules,
    );
    return decision?.decision === "deny"
      ? (decision.reason ?? `${toolName} is denied by project permission rules.`)
      : undefined;
  };

  const makeSignal = (callSignal?: AbortSignal): AbortSignal => {
    const signals = [options.abortSignal, callSignal].filter(
      (item): item is AbortSignal => item !== undefined,
    );
    return signals.length === 0
      ? new AbortController().signal
      : signals.length === 1
        ? signals[0]!
        : AbortSignal.any(signals);
  };

  const emitEvent = async (event: SessionEvent): Promise<void> => {
    await runtime.appendEvent(event, options.traceContext);
    options.events.push(event);
  };

  return {
    isEnabledForTurn,
    async search(rawInput, callOptions) {
      if (!isEnabledForTurn() || !runtime.pluginDiscoveryPort) {
        return {
          unavailable: true,
          error:
            "Plugin discovery is disabled for this turn. Enable automatic plugin recommendation in Settings (and use a client that supports install confirmation cards) to search official plugins.",
        };
      }
      const parsed = SearchPluginsInputSchema.parse(rawInput);
      const denied = await checkDenyRule(SEARCH_PLUGINS_TOOL_NAME, parsed);
      if (denied) return { unavailable: true, error: denied };
      return await runtime.pluginDiscoveryPort.search(parsed, {
        sessionId: String(runtime.sessionId),
        turnId: options.traceContext.turnId ? String(options.traceContext.turnId) : undefined,
        traceId: String(options.traceContext.traceId),
        toolCallId: callOptions?.toolCallId ?? `zcode_search_plugins_${crypto.randomUUID()}`,
        signal: makeSignal(callOptions?.signal),
        emitEvent,
      });
    },
    async suggest(rawInput, callOptions) {
      const parsed = SuggestPluginInstallInputSchema.parse(rawInput);
      if (!isEnabledForTurn() || !runtime.pluginDiscoveryPort) {
        return {
          pluginId: parsed.pluginId,
          status: "unavailable",
          message:
            "Plugin installation suggestions are disabled for this turn. Direct the user to Settings → Plugin Management.",
        };
      }
      const denied = await checkDenyRule(SUGGEST_PLUGIN_INSTALL_TOOL_NAME, parsed);
      if (denied) {
        return { pluginId: parsed.pluginId, status: "unavailable", message: denied };
      }
      return await runtime.pluginDiscoveryPort.suggest(parsed, {
        sessionId: String(runtime.sessionId),
        turnId: options.traceContext.turnId ? String(options.traceContext.turnId) : undefined,
        traceId: String(options.traceContext.traceId),
        toolCallId: callOptions?.toolCallId ?? `zcode_suggest_plugin_install_${crypto.randomUUID()}`,
        signal: makeSignal(callOptions?.signal),
        emitEvent,
      });
    },
  };
}
