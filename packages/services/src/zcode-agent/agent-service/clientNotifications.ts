import {
  sessionLifecycleSnapshotSchema,
  offPeakLifecycleNotificationSchema,
  localTtftFactsSchema,
  resolveWorkspaceKey,
  isRemoteWorkspaceIdentity,
  zcodePluginOperationProgressNotificationSchema,
  zcodeComputerUseOperationEventSchema,
  zcodeProviderRuntimeHeadersCancelledSchema,
  zcodeProtocolMethods,
  zcodeProtocolNotifications,
  zcodeMcpTelemetryEventSchema,
  zcodeMcpResourceSamplesSchema,
  zcodeToolExecResourceSchema,
  zcodeProcessResourceSampleSchema,
  zcodeSessionEventSchema,
  zcodeStateUpdatedNotificationSchema,
  type ProcessResourceCliLane,
} from "@zcode/shared";
import { toAgentPluginDiscoveryTelemetry } from "#src/plugins/pluginManagementService.js";
import { pluginUiToolResultNotificationSchema } from "@zcode/shared/mcp-apps";
import type { ZCodeAgentWorkspaceTarget } from "../zcodeAgent.js";
import {
  conversationTopicWireCandidateSchema,
  conversationTelemetryFactSchema,
  turnAdmissionTelemetrySchema,
  turnFailureTelemetrySchema,
  cuaPermissionObservationSchema,
  sessionsIndexTopicWireCandidateSchema,
  V4_NOTIFICATIONS,
  workspaceConfigTopicWireCandidateSchema,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import { logger } from "./constants.js";
import type { ZCodeAgentServiceContext } from "./types.js";
import { providerRuntimeHeadersRequestKey } from "./helpers.js";
import type { EventRouting } from "./eventRouting.js";

export interface ClientNotificationContext {
  ctx: ZCodeAgentServiceContext;
  eventRouting: EventRouting;
  client: ZCodeProtocolClient;
  initialWorkspace: ZCodeAgentWorkspaceTarget;
  lane: ProcessResourceCliLane;
  message: { method: string; params?: unknown };
}

export function handleClientNotification({
  ctx,
  eventRouting,
  client,
  initialWorkspace,
  lane,
  message,
}: ClientNotificationContext): void {
  const { options, cuaOperationTurnTracker, contextComposition, state } = ctx;
  const {
    processResourceSampleEmitter,
    pluginStartupDegradedEmitter,
    toolExecResourceEmitter,
    mcpResourceSamplesEmitter,
    mcpTelemetryEmitter,
    pluginOperationProgressEmitters,
    sessionLifecycleEmitter,
    localTtftFactsEmitter,
    pluginUiToolResultEmitter,
    cuaPermissionObservationEmitter,
    pendingProviderRuntimeHeaders,
    activeClientsByWorkspaceKey,
  } = state;
  const {
    cancelProviderRuntimeHeaders,
    collectRemoteConversationFact,
    routeClientMessage,
    getConversationFrameEmitter,
    getConversationTelemetryFactEmitter,
    getOffPeakLifecycleEmitter,
    getSessionsIndexFrameEmitter,
    getWorkspaceConfigFrameEmitter,
    handleSessionEvent,
    handleStateUpdated,
  } = eventRouting;

  const routed = routeClientMessage(client, message.params);
  const data = message.params as {
    sessionId?: unknown;
    taskId?: unknown;
    topic?: unknown;
    workspace?: unknown;
  } | null;
  if (!routed && (data?.sessionId || data?.taskId || data?.topic || data?.workspace)) return;
  const workspace = routed ?? initialWorkspace;
  if (message.method === zcodeProtocolMethods.sessionLifecycleChanged) {
    if (activeClientsByWorkspaceKey.get(resolveWorkspaceKey(workspace))?.client !== client)
      return;
    const parsed = sessionLifecycleSnapshotSchema.safeParse(message.params);
    if (parsed.success)
      sessionLifecycleEmitter.fire({
        workspaceKey: resolveWorkspaceKey(workspace),
        snapshot: parsed.data,
      });
    return;
  }
  if (message.method === zcodeProtocolNotifications.pluginStartupDegraded) {
    if (client.pluginStartupDegraded && !client.isDisposed)
      pluginStartupDegradedEmitter.fire({
        workspaceKey: resolveWorkspaceKey(workspace),
        client,
      });
    return;
  }
  if (message.method === zcodeProtocolNotifications.providerRuntimeHeadersCancelled) {
    const parsed = zcodeProviderRuntimeHeadersCancelledSchema.safeParse(message.params);
    if (
      !parsed.success ||
      resolveWorkspaceKey(parsed.data.workspace) !== resolveWorkspaceKey(workspace)
    )
      return;
    const key = providerRuntimeHeadersRequestKey({
      ...workspace,
      sessionId: parsed.data.sessionId,
      requestId: parsed.data.requestId,
    });
    const pending = pendingProviderRuntimeHeaders.get(key);
    // 旧 client 或同路径不同 identity 的取消不能删除新 runtime/其他工作区的请求。
    if (pending?.client === client) cancelProviderRuntimeHeaders(key, pending);
    return;
  }
  if (message.method === zcodeProtocolNotifications.processResourceSample) {
    const parsed = zcodeProcessResourceSampleSchema.safeParse(message.params);
    if (parsed.success) {
      processResourceSampleEmitter.fire({ ...parsed.data, lane });
    } else {
      logger.debug(undefined, "丢弃无效 ZCode CLI 资源样本", {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          path: issue.path.join("."),
        })),
      });
    }
    return;
  }

  if (message.method === zcodeProtocolNotifications.toolExecResource) {
    const parsed = zcodeToolExecResourceSchema.safeParse(message.params);
    if (parsed.success) toolExecResourceEmitter.fire(parsed.data);
    return;
  }
  if (message.method === zcodeProtocolNotifications.mcpResourceSamples) {
    const parsed = zcodeMcpResourceSamplesSchema.safeParse(message.params);
    if (parsed.success) mcpResourceSamplesEmitter.fire(parsed.data);
    else logger.debug(undefined, "丢弃无效 MCP 资源样本");
    return;
  }

  if (message.method === zcodeProtocolNotifications.mcpTelemetry) {
    const parsed = zcodeMcpTelemetryEventSchema.safeParse(message.params);
    if (parsed.success) {
      mcpTelemetryEmitter.fire(parsed.data);
    } else {
      logger.debug(undefined, "丢弃无效 ZCode CLI MCP 遥测事件", {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          path: issue.path.join("."),
        })),
      });
    }
    return;
  }

  if (message.method === zcodeProtocolNotifications.pluginOperationProgress) {
    const parsed = zcodePluginOperationProgressNotificationSchema.safeParse(message.params);
    if (parsed.success) {
      pluginOperationProgressEmitters.get(parsed.data.operationId)?.fire(parsed.data);
    } else {
      logger.warn(undefined, "丢弃无效 ZCode Protocol 插件操作进度", {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path.join("."),
        })),
      });
    }
    return;
  }

  if (message.method === zcodeProtocolMethods.computerUseOperationEvent) {
    const parsed = zcodeComputerUseOperationEventSchema.safeParse(message.params);
    if (parsed.success) {
      // v4 会话不会投影 legacy session/event，CUA 提示必须直接消费 runtime sideband，
      // 避免把两条独立事件流的 sequenceNumber/seq 混为同一顺序域。
      cuaOperationTurnTracker?.accept(workspace, parsed.data);
    } else {
      logger.warn(undefined, "丢弃无效 ZCode Protocol Computer Use operation event", {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path.join("."),
        })),
        workspaceKey: resolveWorkspaceKey(workspace),
      });
    }
    return;
  }

  if (message.method === "session/event") {
    const parsed = zcodeSessionEventSchema.safeParse(message.params);
    if (parsed.success) {
      handleSessionEvent(workspace, parsed.data);
    } else {
      const rawParams =
        typeof message.params === "object" && message.params !== null
          ? (message.params as Record<string, unknown>)
          : {};
      logger.warn(
        typeof rawParams.traceId === "string" ? rawParams.traceId : undefined,
        "丢弃无效 ZCode Protocol session event",
        {
          eventId: rawParams.eventId,
          issues: parsed.error.issues.map((issue) => ({
            code: issue.code,
            message: issue.message,
            path: issue.path.join("."),
          })),
          sessionId: rawParams.sessionId,
          type: rawParams.type,
        },
      );
    }
    return;
  }

  if (message.method === "state.updated") {
    const parsed = zcodeStateUpdatedNotificationSchema.safeParse(message.params);
    if (parsed.success) {
      handleStateUpdated(workspace, parsed.data);
    }
    return;
  }

  if (message.method === V4_NOTIFICATIONS.localTtftFacts) {
    const parsed = localTtftFactsSchema.safeParse(message.params);
    if (parsed.success && !workspace.remoteSessionId && !workspace.workspaceIdentity?.trim())
      localTtftFactsEmitter.fire({
        workspaceKey: resolveWorkspaceKey(workspace),
        facts: parsed.data,
      });
    return;
  }
  if (message.method === V4_NOTIFICATIONS.turnAdmissionTelemetry) {
    const parsed = turnAdmissionTelemetrySchema.safeParse(message.params);
    if (parsed.success) {
      if (!collectRemoteConversationFact(workspace, parsed.data))
        getConversationTelemetryFactEmitter(workspace).fire(parsed.data);
    } else logger.debug(undefined, "丢弃无效会话接纳遥测通知");
    return;
  }
  if (message.method === V4_NOTIFICATIONS.turnFailureTelemetry) {
    const parsed = turnFailureTelemetrySchema.safeParse(message.params);
    if (parsed.success) {
      if (!collectRemoteConversationFact(workspace, parsed.data))
        getConversationTelemetryFactEmitter(workspace).fire(parsed.data);
    } else logger.debug(undefined, "丢弃无效失败轮归因遥测通知");
    return;
  }
  if (contextComposition.handleNotification(workspace, message)) return;
  if (message.method === V4_NOTIFICATIONS.conversationTelemetryFact) {
    const parsed = conversationTelemetryFactSchema.safeParse(message.params);
    if (parsed.success && parsed.data.kind === "plugin.discovery") {
      // 插件推荐事实只在 Host 上报一次，不进 renderer / 远控引擎，避免多窗口或手机重复计数。
      try {
        options?.reportPluginTelemetryEvent?.(
          toAgentPluginDiscoveryTelemetry(parsed.data, workspace),
        );
      } catch {
        /* 观测端故障与会话主链路隔离。 */
      }
    } else if (parsed.success) {
      // 远控事实由执行服务独占，避免桌面同时打开该会话时重复计 step。
      if (!collectRemoteConversationFact(workspace, parsed.data))
        getConversationTelemetryFactEmitter(workspace).fire(parsed.data);
    } else {
      // 严格丢弃未知字段，避免 CLI runtime 新字段未经审计穿透到 renderer reporter。
      logger.warn(undefined, "丢弃无效 v4 conversation telemetry fact", {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path.join("."),
        })),
        workspaceKey: resolveWorkspaceKey(workspace),
      });
    }
    return;
  }
  if (message.method === V4_NOTIFICATIONS.offPeakLifecycle) {
    const parsed = offPeakLifecycleNotificationSchema.safeParse(message.params);
    if (parsed.success) getOffPeakLifecycleEmitter(workspace).fire(parsed.data);
    else
      logger.warn(undefined, "丢弃无效闲时生命周期通知", {
        workspaceKey: resolveWorkspaceKey(workspace),
      });
    return;
  }

  if (message.method === V4_NOTIFICATIONS.pluginUiToolResult) {
    const parsed = pluginUiToolResultNotificationSchema.safeParse(message.params);
    // 只接受当前本地 runtime；旧进程迟到结果和远程客户端不能在本窗口创建 UI。
    if (
      parsed.success &&
      !workspace.remoteSessionId &&
      !isRemoteWorkspaceIdentity(workspace.workspaceIdentity ?? "") &&
      activeClientsByWorkspaceKey.get(resolveWorkspaceKey(workspace))?.client === client
    ) {
      pluginUiToolResultEmitter.fire({
        ...parsed.data,
        workspacePath: workspace.workspacePath,
        ...(workspace.workspaceIdentity
          ? { workspaceIdentity: workspace.workspaceIdentity }
          : {}),
      });
    }
    return;
  }
  if (message.method === V4_NOTIFICATIONS.cuaPermissionObservation) {
    const parsed = cuaPermissionObservationSchema.safeParse(message.params);
    if (
      parsed.success &&
      !workspace.remoteSessionId &&
      !(workspace.workspaceIdentity && isRemoteWorkspaceIdentity(workspace.workspaceIdentity))
    ) {
      cuaPermissionObservationEmitter.fire({
        ...parsed.data,
        workspacePath: workspace.workspacePath,
        ...(workspace.workspaceIdentity
          ? { workspaceIdentity: workspace.workspaceIdentity }
          : {}),
      });
    } else if (!parsed.success) {
      // 原因：权限观察会触发 renderer 副作用，未知字段必须 fail closed，不能宽松透传。
      logger.warn(undefined, "丢弃无效 v4 CUA 权限观察", {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path.join("."),
        })),
        workspaceKey: resolveWorkspaceKey(workspace),
      });
    }
    return;
  }

  if (message.method === V4_NOTIFICATIONS.conversationFrame) {
    // 同一通知也载 sessions-index 帧，按 topic 前缀分流到列表 emitter
    // （否则会被 conversation schema 校验丢弃）。
    const topic = (message.params as { topic?: unknown } | null)?.topic;
    if (typeof topic === "string" && topic.startsWith("sessions-index/")) {
      const indexParsed = sessionsIndexTopicWireCandidateSchema.safeParse(message.params);
      if (indexParsed.success) {
        getSessionsIndexFrameEmitter(workspace).fire(indexParsed.data);
      } else {
        logger.warn(undefined, "丢弃无效 v4 sessions-index frame", {
          issues: indexParsed.error.issues.map((issue) => ({
            code: issue.code,
            message: issue.message,
            path: issue.path.join("."),
          })),
          workspaceKey: resolveWorkspaceKey(workspace),
        });
      }
      return;
    }
    if (typeof topic === "string" && topic.startsWith("workspace-config/")) {
      const configParsed = workspaceConfigTopicWireCandidateSchema.safeParse(message.params);
      if (configParsed.success) {
        getWorkspaceConfigFrameEmitter(workspace).fire(configParsed.data);
      } else {
        logger.warn(undefined, "丢弃无效 v4 workspace-config frame", {
          issues: configParsed.error.issues.map((issue) => ({
            code: issue.code,
            message: issue.message,
            path: issue.path.join("."),
          })),
          workspaceKey: resolveWorkspaceKey(workspace),
        });
      }
      return;
    }
    const parsed = conversationTopicWireCandidateSchema.safeParse(message.params);
    if (parsed.success) {
      getConversationFrameEmitter(workspace).fire(parsed.data);
    } else {
      logger.warn(undefined, "丢弃无效 v4 conversation frame", {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path.join("."),
        })),
        workspaceKey: resolveWorkspaceKey(workspace),
      });
    }
    return;
  }
}
