import { RemoteConversationTelemetry } from "#src/conversation-telemetry/remoteConversationTelemetry.js";
import { remoteConversationTelemetryEventSchema } from "@zcode/shared/conversation-telemetry";
import {
  resolveWorkspaceTelemetryDetail,
  type OffPeakLifecycleNotification,
  ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
  resolveWorkspaceKey,
  type TraceId,
  type ZCodeSessionStateSnapshot,
  type ZCodePluginOperationProgressNotification,
  type ZCodeSessionEvent,
  type ZCodeStateUpdatedNotification,
} from "@zcode/shared";
import { Emitter } from "@zcode/rpc";
import type {
  ZCodeAgentServiceEvent,
  ZCodeAgentProviderRuntimeHeadersRequest,
  ZCodeAgentSessionTarget,
  ZCodeAgentWorkspaceTarget,
} from "../zcodeAgent.js";
import {
  parseConversationTopic,
  parseSessionsIndexTopic,
  parseWorkspaceConfigTopic,
  type ConversationTopicWireCandidate,
  type ConversationTelemetryInput,
  type SessionsIndexTopicWireCandidate,
  type WorkspaceConfigTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import { logger, MAX_TRACKED_SESSION_EVENT_IDS } from "./constants.js";
import type {
  PendingProviderRuntimeHeadersRequest,
  PendingSessionRuntimePreferencesRequest,
  SessionEventSequenceState,
  ZCodeAgentServiceContext,
} from "./types.js";
import { sessionEventKey, rememberBoundedEventId } from "./helpers.js";
import type { V4SubscriptionRoutes } from "./v4SubscriptionRoutes.js";

export function createEventRouting(
  ctx: ZCodeAgentServiceContext,
  v4Routes: V4SubscriptionRoutes,
) {
  const {
    cuaOperationTurnTracker,
    contextComposition,
    state,
  } = ctx;
  const {
    sessionEmitters,
    providerRuntimeHeadersWorkspaceEmitters,
    providerRuntimeHeadersCancelledEmitters,
    sessionRuntimePreferencesRequestEmitter,
    processResourceSampleEmitter,
    pluginStartupDegradedEmitter,
    toolExecResourceEmitter,
    mcpResourceSamplesEmitter,
    mcpTelemetryEmitter,
    pluginOperationProgressEmitters,
    sessionLifecycleEmitter,
    conversationFrameEmitters,
    localTtftFactsEmitter,
    conversationTelemetryFactEmitters,
    remoteConversationTelemetryEmitter,
    remoteConversationTelemetry,
    offPeakLifecycleEmitters,
    pluginUiToolResultEmitter,
    cuaPermissionObservationEmitter,
    sessionsIndexFrameEmitters,
    workspaceConfigFrameEmitters,
    v4ConnectionId,
    sessionEventSequenceStates,
    clientWorkspaces,
    clientSessions,
    clientDisposables,
    pendingPermissions,
    pendingUserInputs,
    pendingProviderRuntimeHeaders,
    pendingSessionRuntimePreferences,
    activeClientsByWorkspaceKey,
    waitingWorkspaceStartups,
    sessionTraceIdBySessionKey,
  } = state;
  const { clearV4SubscriptionRoutes } = v4Routes;

  function cancelProviderRuntimeHeaders(
    key: string,
    pending: PendingProviderRuntimeHeadersRequest,
  ): void {
    pendingProviderRuntimeHeaders.delete(key);
    const { requestId, sessionId, workspace } = pending.request;
    // 先删除再投递，确保晚订阅不会重新启动已取消的请求校验。
    providerRuntimeHeadersCancelledEmitters
      .get(resolveWorkspaceKey(workspace))
      ?.fire({ requestId, sessionId, workspace });
    logger.info(undefined, "请求校验已取消", {
      requestId,
      sessionId,
      workspaceKey: resolveWorkspaceKey(workspace),
    });
  }

  function collectRemoteConversationFact(
    workspace: ZCodeAgentWorkspaceTarget,
    fact: ConversationTelemetryInput,
  ): boolean {
    const key = resolveWorkspaceKey(workspace);
    let collector = remoteConversationTelemetry.get(key);
    if (!collector) {
      collector = new RemoteConversationTelemetry({
        workspaceScopeKey: `${v4ConnectionId}\0${key}`,
        workspaceTelemetryDetail: resolveWorkspaceTelemetryDetail(workspace),
        report: async (event) =>
          remoteConversationTelemetryEmitter.fire(
            remoteConversationTelemetryEventSchema.parse(event),
          ),
      });
      remoteConversationTelemetry.set(key, collector);
    }
    return collector.acceptFact(fact);
  }

  function rememberClientTarget(
    client: ZCodeProtocolClient,
    target: ZCodeAgentWorkspaceTarget,
    sessionId?: string,
  ): void {
    let workspaces = clientWorkspaces.get(client);
    if (!workspaces) clientWorkspaces.set(client, (workspaces = new Map()));
    const key = resolveWorkspaceKey(target);
    // 运行归属只保存地址，避免长寿命共享连接保留首发 envelope 与完整消息内容。
    workspaces.set(key, {
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
    });
    const request = target as ZCodeAgentWorkspaceTarget & {
      sessionId?: string;
      envelope?: { sessionId?: string | null };
    };
    const id = sessionId ?? request.sessionId ?? request.envelope?.sessionId;
    if (!id) return;
    let sessions = clientSessions.get(client);
    if (!sessions) clientSessions.set(client, (sessions = new Map()));
    const previous = sessions.get(id);
    if (previous && previous !== key)
      throw new Error("Session workspace does not match its runtime owner");
    sessions.set(id, key);
  }

  function routeClientMessage(
    client: ZCodeProtocolClient,
    value: unknown,
  ): ZCodeAgentWorkspaceTarget | undefined {
    const workspaces = clientWorkspaces.get(client);
    if (!workspaces) return undefined;
    const data = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    let key: string | undefined;
    if (data.workspace && typeof data.workspace === "object") {
      const ref = data.workspace as {
        workspaceKey?: unknown;
        workspacePath?: unknown;
        workspaceIdentity?: unknown;
      };
      // Bug 根因：worktree 任务的 ref 中 workspacePath 是会话 cwd（worktree），workspaceKey 才是
      // 所属 workspace（项目，docs/git/worktree.md §1.1）。按 identity || path 重新计算会得到
      // worktree 路径，把项目 CLI 的反向请求误拒为"不属于本 CLI"。ref 自带的 workspaceKey 是唯一身份。
      if (typeof ref.workspaceKey === "string" && ref.workspaceKey.trim()) key = ref.workspaceKey;
      else if (typeof ref.workspacePath === "string")
        key =
          (typeof ref.workspaceIdentity === "string" && ref.workspaceIdentity.trim()) ||
          ref.workspacePath;
    }
    // 同上的 Bug：interaction/browserList、browserExecute 等请求的参数是顶层
    // workspaceKey/workspacePath/workspaceIdentity（无 workspace 对象），worktree 任务下 workspacePath
    // 是 worktree 目录，按 identity || path 算出的 key 与 clientSessions 登记的项目 key 不一致，被误拒为
    // "Request workspace is not owned by this CLI"。顶层 workspaceKey 同样作为唯一身份优先；
    // 仍须与 session 登记 key 一致且存在于 workspaces，不会放行他人工作区。
    if (!key && typeof data.workspaceKey === "string" && data.workspaceKey.trim())
      key = data.workspaceKey;
    if (!key && typeof data.workspacePath === "string") {
      key =
        (typeof data.workspaceIdentity === "string" && data.workspaceIdentity.trim()) ||
        data.workspacePath;
    }
    if (typeof data.topic === "string")
      key ??=
        parseSessionsIndexTopic(data.topic) ?? parseWorkspaceConfigTopic(data.topic) ?? undefined;
    const sessionId =
      typeof data.sessionId === "string"
        ? data.sessionId
        : typeof data.taskId === "string"
          ? data.taskId
          : typeof data.targetTaskId === "string"
            ? data.targetTaskId
            : typeof data.boundSessionId === "string"
              ? data.boundSessionId
              : typeof data.topic === "string"
                ? (parseConversationTopic(data.topic) ?? undefined)
                : undefined;
    const sessionWorkspaceKey = sessionId ? clientSessions.get(client)?.get(sessionId) : undefined;
    if (key && sessionWorkspaceKey && key !== sessionWorkspaceKey) return undefined;
    key ??= sessionWorkspaceKey;
    if (!key && typeof data.directorySessionId === "string")
      key = clientSessions.get(client)?.get(data.directorySessionId);
    // 单工作区兼容旧 CLI；共享连接有明确归属却无法解析时，禁止借用首次连接目录。
    if (!key && workspaces.size === 1) key = workspaces.keys().next().value;
    if (!key) return undefined;
    const target = workspaces.get(key);
    if (!target) return undefined;
    const current = activeClientsByWorkspaceKey.get(key);
    if (current && current.client !== client) return undefined;
    const workspace = current?.workspace ?? target;
    if (sessionId) rememberClientTarget(client, workspace, sessionId);
    return workspace;
  }

  function cancelWaitingWorkspaceStartup(workspaceKey: string): void {
    const waiting = waitingWorkspaceStartups.get(workspaceKey);
    if (waiting) {
      waiting.cancelled = true;
      waitingWorkspaceStartups.delete(workspaceKey);
    }
  }
  function cancelAllWaitingWorkspaceStartups(): void {
    for (const waiting of waitingWorkspaceStartups.values()) {
      waiting.cancelled = true;
    }
    waitingWorkspaceStartups.clear();
  }

  function invalidateWorkspaceClient(workspaceKey: string, client: ZCodeProtocolClient): void {
    for (const [key, pending] of pendingPermissions) {
      if (pending.client === client) {
        pendingPermissions.delete(key);
      }
    }
    for (const [key, pending] of pendingUserInputs) {
      if (pending.client === client) {
        pendingUserInputs.delete(key);
      }
    }
    for (const [key, pending] of pendingProviderRuntimeHeaders) {
      if (pending.client === client) {
        cancelProviderRuntimeHeaders(key, pending);
      }
    }
    for (const [key, pending] of pendingSessionRuntimePreferences) {
      if (pending.client === client) {
        clearTimeout(pending.timeout);
        pendingSessionRuntimePreferences.delete(key);
      }
    }
    for (const disposable of clientDisposables.get(client) ?? []) {
      disposable.dispose();
    }
    clientDisposables.delete(client);

    const active = activeClientsByWorkspaceKey.get(workspaceKey);
    if (active?.client !== client) {
      // Runtime lifecycle 事件可能与下一代启动交错；旧 client 的迟到清理只能释放
      // 自身绑定，绝不能删除同 workspace 已登记的新 client 与新 runtime 状态。
      return;
    }
    activeClientsByWorkspaceKey.delete(workspaceKey);
    // Interaction preference 是 CLI 进程内存态；runtime 换代后即使 app revision
    // 未变化也必须重新同步，不能沿用旧 client 的完成 Promise。
  }

  function takePendingSessionRuntimePreferences(
    requestId: string,
  ): PendingSessionRuntimePreferencesRequest | undefined {
    const pending = pendingSessionRuntimePreferences.get(requestId);
    if (!pending) {
      return undefined;
    }
    pendingSessionRuntimePreferences.delete(requestId);
    clearTimeout(pending.timeout);
    return pending;
  }

  function expireSessionRuntimePreferencesRequest(requestId: string): void {
    const pending = takePendingSessionRuntimePreferences(requestId);
    if (!pending) {
      return;
    }
    // 远端 Host transport 仍存活但设置 responder 不返回时，旧 pending
    // 没有终止条件，会阻塞 Session 生命周期。超时只结束本次请求，不重试或降级。
    logger.warn(undefined, "运行时偏好请求等待 Host 响应超时", {
      event: "zcode_agent.runtime_preferences.host_response_timeout",
      module: "services.zcode_agent",
      requestId,
      scope: pending.request.scope,
      sessionId: pending.request.sessionId,
      timeoutMs: ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
      workspaceKey: pending.workspaceKey,
    });
    void pending.client
      .respondError(pending.protocolRequestId, {
        code: -32022,
        message: "Session runtime preferences request timed out",
        data: {
          timeoutMs: ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
        },
      })
      .catch((error: unknown) => {
        logger.debug(undefined, "运行时偏好超时响应发送失败", {
          error: error instanceof Error ? error.message : String(error),
          requestId,
          scope: pending.request.scope,
          sessionId: pending.request.sessionId,
        });
      });
  }

  function getSessionEmitter(params: ZCodeAgentSessionTarget) {
    const key = sessionEventKey(params);
    const existing = sessionEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<ZCodeAgentServiceEvent>();
    sessionEmitters.set(key, created);
    return created;
  }

  function getPluginOperationProgressEmitter(operationId: string) {
    const existing = pluginOperationProgressEmitters.get(operationId);
    if (existing) return existing;
    let created: Emitter<ZCodePluginOperationProgressNotification>;
    created = new Emitter({
      onDidRemoveLastListener: () => {
        if (pluginOperationProgressEmitters.get(operationId) !== created) return;
        pluginOperationProgressEmitters.delete(operationId);
        created.dispose();
      },
    });
    pluginOperationProgressEmitters.set(operationId, created);
    return created;
  }

  function getConversationFrameEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = conversationFrameEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<ConversationTopicWireCandidate>();
    conversationFrameEmitters.set(key, created);
    return created;
  }

  function getProviderRuntimeHeadersWorkspaceEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = providerRuntimeHeadersWorkspaceEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<ZCodeAgentProviderRuntimeHeadersRequest>();
    providerRuntimeHeadersWorkspaceEmitters.set(key, created);
    return created;
  }

  function getConversationTelemetryFactEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = conversationTelemetryFactEmitters.get(key);
    if (existing) return existing;
    const created = new Emitter<ConversationTelemetryInput>();
    conversationTelemetryFactEmitters.set(key, created);
    return created;
  }

  function getOffPeakLifecycleEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    let emitter = offPeakLifecycleEmitters.get(key);
    if (!emitter) {
      emitter = new Emitter<OffPeakLifecycleNotification>();
      offPeakLifecycleEmitters.set(key, emitter);
    }
    return emitter;
  }

  function getSessionsIndexFrameEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = sessionsIndexFrameEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<SessionsIndexTopicWireCandidate>();
    sessionsIndexFrameEmitters.set(key, created);
    return created;
  }

  function getWorkspaceConfigFrameEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = workspaceConfigFrameEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<WorkspaceConfigTopicWireCandidate>();
    workspaceConfigFrameEmitters.set(key, created);
    return created;
  }

  /** v4 订阅 connectionId：同 host 进程内多个独立消费者（renderer/syncer）用 scope 后缀区分。 */

  function emitSessionEvent(
    workspace: ZCodeAgentWorkspaceTarget,
    sessionId: string,
    event: ZCodeAgentServiceEvent,
  ): void {
    sessionEmitters.get(sessionEventKey({ ...workspace, sessionId }))?.fire(event);
  }

  function emitWorkspaceEvent(
    workspace: ZCodeAgentWorkspaceTarget,
    event: ZCodeAgentServiceEvent,
  ): void {
    const workspaceKey = resolveWorkspaceKey(workspace);
    for (const [key, emitter] of sessionEmitters) {
      if (key.startsWith(`${workspaceKey}\u0000`)) {
        emitter.fire(event);
      }
    }
  }

  function getSessionEventSequenceState(
    workspace: ZCodeAgentWorkspaceTarget,
    sessionId: string,
  ): SessionEventSequenceState {
    const key = sessionEventKey({ ...workspace, sessionId });
    const existing = sessionEventSequenceStates.get(key);
    if (existing) {
      return existing;
    }
    const created: SessionEventSequenceState = {
      assignedSeqByEventId: new Map<string, number>(),
      assignedSeqEventIds: [],
      liveEventIds: new Set<string>(),
      liveEventIdOrder: [],
      lastAssignedSeq: 0,
    };
    sessionEventSequenceStates.set(key, created);
    return created;
  }

  function normalizeSessionEventSeq(
    workspace: ZCodeAgentWorkspaceTarget,
    event: ZCodeSessionEvent,
  ): ZCodeSessionEvent {
    const state = getSessionEventSequenceState(workspace, event.sessionId);
    if (event.seq > 0) {
      state.lastAssignedSeq = Math.max(state.lastAssignedSeq, event.seq);
      return event;
    }

    const assignedSeq = state.assignedSeqByEventId.get(event.eventId);
    if (assignedSeq !== undefined) {
      return { ...event, seq: assignedSeq };
    }

    const nextSeq = state.lastAssignedSeq + 1;
    state.lastAssignedSeq = nextSeq;
    state.assignedSeqByEventId.set(event.eventId, nextSeq);
    state.assignedSeqEventIds.push(event.eventId);
    while (state.assignedSeqEventIds.length > MAX_TRACKED_SESSION_EVENT_IDS) {
      const removed = state.assignedSeqEventIds.shift();
      if (removed) {
        state.assignedSeqByEventId.delete(removed);
      }
    }
    // 旧 agent live sink 会把 createSessionEvent 默认 seq=0 直接发给 app，
    // 而 replay/read 走 event store 后才补号。这里只做旧版本兼容；新 runtime 的顺序事实源仍是 event store。
    return { ...event, seq: nextSeq };
  }

  function shouldDeliverLiveSessionEvent(
    workspace: ZCodeAgentWorkspaceTarget,
    event: ZCodeSessionEvent,
  ): boolean {
    const state = getSessionEventSequenceState(workspace, event.sessionId);
    return rememberBoundedEventId(state.liveEventIds, state.liveEventIdOrder, event.eventId);
  }

  function handleSessionEvent(
    workspace: ZCodeAgentWorkspaceTarget,
    event: ZCodeSessionEvent,
  ): void {
    const normalizedEvent = normalizeSessionEventSeq(workspace, event);
    if (!shouldDeliverLiveSessionEvent(workspace, normalizedEvent)) {
      return;
    }
    emitSessionEvent(workspace, normalizedEvent.sessionId, {
      type: "session.event",
      event: normalizedEvent,
    });
  }

  function handleStateUpdated(
    workspace: ZCodeAgentWorkspaceTarget,
    notification: ZCodeStateUpdatedNotification,
  ): void {
    if (notification.sessionId) {
      emitSessionEvent(workspace, notification.sessionId, {
        type: "state.updated",
        notification,
      });
      return;
    }
    emitWorkspaceEvent(workspace, { type: "state.updated", notification });
  }

  function rememberSessionTrace(
    target: ZCodeAgentSessionTarget,
    snapshot: ZCodeSessionStateSnapshot,
  ): TraceId | undefined {
    const traceId = snapshot.session.traceId as TraceId | undefined;
    if (traceId) {
      sessionTraceIdBySessionKey.set(sessionEventKey(target), traceId);
    }
    return traceId;
  }

  function getSessionTraceId(target: ZCodeAgentSessionTarget): TraceId | undefined {
    return sessionTraceIdBySessionKey.get(sessionEventKey(target));
  }

  function disposeLocalState(): void {
    state.accountProviderConfigUnsubscribe?.();
    state.accountProviderConfigUnsubscribe = undefined;
    state.modelSelectionSubscription?.dispose();
    state.modelSelectionSubscription = undefined;
    state.memoryDiagnostics?.dispose();
    for (const emitter of sessionEmitters.values()) {
      emitter.dispose();
    }
    sessionEmitters.clear();
    for (const emitter of providerRuntimeHeadersWorkspaceEmitters.values()) {
      emitter.dispose();
    }
    providerRuntimeHeadersWorkspaceEmitters.clear();
    for (const emitter of providerRuntimeHeadersCancelledEmitters.values()) emitter.dispose();
    providerRuntimeHeadersCancelledEmitters.clear();
    sessionRuntimePreferencesRequestEmitter.dispose();
    processResourceSampleEmitter.dispose();
    mcpTelemetryEmitter.dispose();
    toolExecResourceEmitter.dispose();
    mcpResourceSamplesEmitter.dispose();
    pluginStartupDegradedEmitter.dispose();
    for (const emitter of pluginOperationProgressEmitters.values()) {
      emitter.dispose();
    }
    pluginOperationProgressEmitters.clear();
    for (const emitter of conversationFrameEmitters.values()) {
      emitter.dispose();
    }
    conversationFrameEmitters.clear();
    sessionLifecycleEmitter.dispose();
    for (const emitter of conversationTelemetryFactEmitters.values()) {
      emitter.dispose();
    }
    conversationTelemetryFactEmitters.clear();
    contextComposition.dispose();
    for (const collector of remoteConversationTelemetry.values()) collector.dispose();
    remoteConversationTelemetry.clear();
    remoteConversationTelemetryEmitter.dispose();
    for (const emitter of offPeakLifecycleEmitters.values()) emitter.dispose();
    offPeakLifecycleEmitters.clear();
    localTtftFactsEmitter.dispose();
    cuaPermissionObservationEmitter.dispose();
    pluginUiToolResultEmitter.dispose();
    for (const emitter of workspaceConfigFrameEmitters.values()) {
      emitter.dispose();
    }
    workspaceConfigFrameEmitters.clear();
    for (const emitter of sessionsIndexFrameEmitters.values()) {
      emitter.dispose();
    }
    sessionsIndexFrameEmitters.clear();
    sessionEventSequenceStates.clear();
    pendingPermissions.clear();
    pendingUserInputs.clear();
    pendingProviderRuntimeHeaders.clear();
    for (const pending of pendingSessionRuntimePreferences.values()) {
      clearTimeout(pending.timeout);
    }
    pendingSessionRuntimePreferences.clear();
    activeClientsByWorkspaceKey.clear();
    cancelAllWaitingWorkspaceStartups();
    cuaOperationTurnTracker?.clearAll();
    clearV4SubscriptionRoutes();
    state.v4RouteRuntimeRestartDisposable?.dispose();
    state.runtimeLifecycleDisposable?.dispose();
  }

  return {
    cancelProviderRuntimeHeaders,
    collectRemoteConversationFact,
    rememberClientTarget,
    routeClientMessage,
    cancelWaitingWorkspaceStartup,
    cancelAllWaitingWorkspaceStartups,
    invalidateWorkspaceClient,
    takePendingSessionRuntimePreferences,
    expireSessionRuntimePreferencesRequest,
    getSessionEmitter,
    getPluginOperationProgressEmitter,
    getConversationFrameEmitter,
    getProviderRuntimeHeadersWorkspaceEmitter,
    getConversationTelemetryFactEmitter,
    getOffPeakLifecycleEmitter,
    getSessionsIndexFrameEmitter,
    getWorkspaceConfigFrameEmitter,
    emitSessionEvent,
    emitWorkspaceEvent,
    getSessionEventSequenceState,
    normalizeSessionEventSeq,
    shouldDeliverLiveSessionEvent,
    handleSessionEvent,
    handleStateUpdated,
    rememberSessionTrace,
    getSessionTraceId,
    disposeLocalState,
  };
}

export type EventRouting = ReturnType<typeof createEventRouting>;
