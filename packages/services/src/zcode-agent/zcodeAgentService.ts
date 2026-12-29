import { randomUUID } from "node:crypto";
import { Emitter } from "@zcode/rpc";
import { resolveWorkspaceKey } from "@zcode/shared";
import { createOfficialMcpIssuanceAudit } from "#src/official-mcp/officialMcpIssuanceAudit.js";
import { ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE, type IZCodeAgentService } from "./zcodeAgent.js";
import { createContextCompositionClient } from "#src/zcode-agent/contextCompositionClient.js";
import { createPluginHostQueriesClient, type PluginUserOptionsReader } from "#src/zcode-agent/pluginHostQueriesClient.js";
import { AutomationService } from "#src/session/automationService.js";
import { AutomationRepo } from "#src/session/automationRepo.js";
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import { ZCodeAgentProcessManager } from "./zcodeAgentProcessManager.js";
import { createCuaOperationTurnTracker } from "./cuaOperationTurnTracker.js";
import { registerMemoryDiagnosticsProvider } from "#src/memoryDiagnostics.js";
import { logger, cuaOperationLogger, MCP_STATUS_LANE_IDLE_TIMEOUT_MS } from "./agent-service/constants.js";
import type { CreateZCodeAgentServiceOptions, ZCodeAgentServiceState, ZCodeAgentServiceContext } from "./agent-service/types.js";
import { createProviderReadinessSnapshotFromSelectionView, sessionTargetOf } from "./agent-service/helpers.js";
import { createV4SubscriptionRoutes } from "./agent-service/v4SubscriptionRoutes.js";
import { createEventRouting, type EventRouting } from "./agent-service/eventRouting.js";
import { createAuthAndPreferences } from "./agent-service/authAndPreferences.js";
import { createClientWirer } from "./agent-service/wireClient.js";
import { createClientLifecycle, type ClientLifecycle } from "./agent-service/clientLifecycle.js";
import { createSessionLifecycleMethods } from "./agent-service/sessionLifecycleMethods.js";
import { createMcpUiMethods } from "./agent-service/mcpUiMethods.js";
import { createPluginWorkflowAutomationMethods } from "./agent-service/pluginWorkflowAutomationMethods.js";
import { createSessionCommandMethods } from "./agent-service/sessionCommandMethods.js";
import { createSessionEventStreams } from "./agent-service/sessionEventStreams.js";
import { createV4ConversationMethods } from "./agent-service/v4ConversationMethods.js";
import { createV4QueryMethods } from "./agent-service/v4QueryMethods.js";
import { createV4SubscriptionAndLifecycleMethods } from "./agent-service/v4SubscriptionAndLifecycleMethods.js";

export {
  OFF_PEAK_INTERNAL_ERROR_CODE,
  OFF_PEAK_INTERNAL_ERROR_MESSAGE,
} from "./agent-service/constants.js";
export {
  supportsLegacyRemoteTaskAllowlist,
  toProtocolOffPeakTaskSnapshot,
  resolveOffPeakAllowedModels,
  resolveOffPeakCreateModel,
  resolveOffPeakToolSelection,
} from "./agent-service/helpers.js";

export function createZCodeAgentService(
  options?: CreateZCodeAgentServiceOptions,
): IZCodeAgentService & { disposeAllAndWait(): Promise<void> } {
  const processManager = new ZCodeAgentProcessManager(options);
  // Windows indicator 与 macOS producer lifecycle client 共用已校验、去重的 sideband facts。
  const cuaOperationTurnTracker =
    options?.cuaOperationStateReporter || options?.onCuaPipSessionLifecycle
      ? createCuaOperationTurnTracker({
          ...(options?.cuaOperationStateReporter
            ? { reporter: options.cuaOperationStateReporter }
            : {}),
          ...(options?.onCuaPipSessionLifecycle
            ? { onPipSessionLifecycle: options.onCuaPipSessionLifecycle }
            : {}),
          logger: {
            debug: (message) => cuaOperationLogger.debug(undefined, message),
            info: (message) => cuaOperationLogger.info(undefined, message),
            warn: (message) => cuaOperationLogger.warn(undefined, message),
          },
        })
      : undefined;
  // 旧 cuaBrainService 已移除，保留 turn tracker 处理 runtime sideband。
  // AutomationRepo 也持有 tasks-index.sqlite 连接，disposeAll 需一并收口（见下方 disposeAll 注释）
  const automationRepo = new AutomationRepo();
  const automationService = new AutomationService(automationRepo, options?.prepareProjectExecution);
  const automationTaskIndexRepo = new TaskIndexRepo();
  const pluginProcessManager = new ZCodeAgentProcessManager({
    commandResolver: options?.commandResolver,
    presentationSurface: options?.presentationSurface,
    requestTimeoutMs: options?.requestTimeoutMs,
    resolveSpawnEnv: options?.resolveSpawnEnv,
    waitForSpawnAdmission: options?.waitForSpawnAdmission,
  });
  // 合并时误删了独立进程：mcp/list 的慢握手会堵住串行 stdio 队列，连带卡住插件卸载。
  // 恢复专用控制面进程及空闲回收；共享 workspace 路径，不共享请求队列或 watchdog。
  const mcpStatusProcessManager = new ZCodeAgentProcessManager({
    commandResolver: options?.commandResolver,
    presentationSurface: options?.presentationSurface,
    processLifecycleReporter: options?.processLifecycleReporter,
    requestTimeoutMs: options?.requestTimeoutMs,
    resolveSpawnEnv: options?.resolveSpawnEnv,
    waitForSpawnAdmission: options?.waitForSpawnAdmission,
    lane: "mcp-status",
    idleTimeoutMs: options?.mcpStatusIdleTimeoutMs ?? MCP_STATUS_LANE_IDLE_TIMEOUT_MS,
  });
  const officialMcpIssuanceAudit = createOfficialMcpIssuanceAudit();

  // 所有可变状态在 createZCodeAgentService 内单点分配，子模块只持有对同一 state 的引用。
  const state: ZCodeAgentServiceState = {
    sessionEmitters: new Map(),
    providerRuntimeHeadersWorkspaceEmitters: new Map(),
    providerRuntimeHeadersCancelledEmitters: new Map(),
    sessionRuntimePreferencesRequestEmitter: new Emitter(),
    processResourceSampleEmitter: new Emitter(),
    pluginStartupDegradedEmitter: new Emitter(),
    toolExecResourceEmitter: new Emitter(),
    mcpResourceSamplesEmitter: new Emitter(),
    mcpTelemetryEmitter: new Emitter(),
    pluginOperationProgressEmitters: new Map(),
    sessionLifecycleEmitter: new Emitter(),
    conversationFrameEmitters: new Map(),
    localTtftFactsEmitter: new Emitter(),
    conversationTelemetryFactEmitters: new Map(),
    remoteConversationTelemetryEmitter: new Emitter(),
    remoteConversationTelemetry: new Map(),
    offPeakLifecycleEmitters: new Map(),
    pluginUiToolResultEmitter: new Emitter(),
    cuaPermissionObservationEmitter: new Emitter(),
    sessionsIndexFrameEmitters: new Map(),
    workspaceConfigFrameEmitters: new Map(),
    // v4 订阅替换按 (connectionId, topic) 判定；每个 host process 服务一个
    // renderer 窗口，一个稳定 connectionId 即可让重订阅天然替换旧订阅。
    v4ConnectionId: `host-${randomUUID()}`,
    v4SubscriptionRoutes: new Map(),
    v4RouteKeyByOwnership: new Map(),
    sessionEventSequenceStates: new Map(),
    wiredClients: new WeakSet(),
    clientWorkspaces: new WeakMap(),
    clientSessions: new WeakMap(),
    clientDisposables: new WeakMap(),
    pendingPermissions: new Map(),
    pendingUserInputs: new Map(),
    // 进行中的图片生成（按 requestId）：interaction/imageGenerateCancel 可中止在途 HTTP 请求。
    activeImageGenerations: new Map(),
    pendingProviderRuntimeHeaders: new Map(),
    pendingSessionRuntimePreferences: new Map(),
    activeClientsByWorkspaceKey: new Map(),
    interactionPreferenceSyncByClient: new WeakMap(),
    latestAppRuntimePreferences: undefined,
    /** 服务端「提供」的进程内单次读取；见 resolveDynamicWorkflowGate 的注释。 */
    dynamicWorkflowOffer: undefined,
    /** desktop 推来的用户选择；只在没有本机设置权威（未注入 resolveDynamicWorkflowUserMode）时使用。 */
    pushedDynamicWorkflowUserMode: undefined,
    /** 每个物理 CLI 的策略同步链：后入队的步骤在前一步落地后才读取生效模式并发送。 */
    dynamicWorkflowPolicySyncByClient: new WeakMap(),
    waitingWorkspaceStartups: new Map(),
    /** 在 runtime/capabilities 中声明 worktreeCwd 的 CLI 连接（docs/git/worktree.md §9.3）。 */
    worktreeCwdClients: new WeakSet(),
    /**
     * 在 runtime/capabilities 中声明 extensionInputSource 的 CLI 连接
     * （apps/zcode-cli/docs/design/v2/conversation-input-source.md §7）。
     */
    extensionInputSourceClients: new WeakSet(),
    /** 在 runtime/capabilities 中声明 conversationQuoteComment 的 CLI 连接（选区批注）。 */
    conversationQuoteCommentClients: new WeakSet(),
    accountConfigSyncByClient: new WeakMap(),
    // 此缓存只去重已交付的账号快照，不表示 Worker 的 Registry 已应用该版本。
    accountConfigReceivedRevisionByClient: new WeakMap(),
    sessionTraceIdBySessionKey: new Map(),
    memoryDiagnostics: undefined,
    v4RouteRuntimeRestartDisposable: undefined,
    runtimeLifecycleDisposable: undefined,
    modelSelectionSubscription: undefined,
    accountProviderConfigUnsubscribe: undefined,
  };

  // 内存诊断计数器：只读各 per-session 镜像表的 size。
  state.memoryDiagnostics = registerMemoryDiagnosticsProvider("agent", () => ({
    sessionEmitters: state.sessionEmitters.size,
    seqStates: state.sessionEventSequenceStates.size,
    pendingPermissions: state.pendingPermissions.size,
    pendingUserInputs: state.pendingUserInputs.size,
  }));

  let eventRouting!: EventRouting;
  let clientLifecycle!: ClientLifecycle;
  const contextComposition = createContextCompositionClient({
    onModelRequestMetrics: (workspace, fact) => {
      if (!eventRouting.collectRemoteConversationFact(workspace, fact))
        eventRouting.getConversationTelemetryFactEmitter(workspace).fire(fact);
    },
    getExistingClient: (target) => clientLifecycle.getReadOnlyClient(target, "existing-only"),
    isRuntimeUnavailableError: (error) =>
      error instanceof Error &&
      "code" in error &&
      error.code === ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE,
    resolveWorkspaceKey,
    logger,
  });
  // 插件宿主查询：user 层设置走插件管理面进程；`@` 候选项走持有会话的工作区 CLI（existing-only）。
  const pluginHostQueries = createPluginHostQueriesClient({
    getPluginManagementClient: () => clientLifecycle.getPluginManagementClient(),
    getExistingClient: (target) => clientLifecycle.getReadOnlyClient(target, "existing-only"),
  });

  const ctx: ZCodeAgentServiceContext = {
    options,
    processManager,
    cuaOperationTurnTracker,
    automationRepo,
    automationService,
    automationTaskIndexRepo,
    pluginProcessManager,
    mcpStatusProcessManager,
    officialMcpIssuanceAudit,
    contextComposition,
    pluginHostQueries,
    accountRequestAuthService: options?.accountRequestAuthService,
    accountProviderConfigSource: options?.accountProviderConfigSource,
    modelSelectionReadinessSource: options?.modelSelectionReadinessSource,
    sessionRuntimePreferencesAuthority: options?.sessionRuntimePreferencesAuthority ?? "local",
    resolveSessionRuntimePreferences: options?.resolveSessionRuntimePreferences,
    state,
  };

  const v4Routes = createV4SubscriptionRoutes(ctx);
  state.v4RouteRuntimeRestartDisposable = processManager.onRuntimeRestarted(({ workspaceKey }) => {
    v4Routes.clearV4SubscriptionRoutes(workspaceKey);
    cuaOperationTurnTracker?.clearWorkspaceKey(workspaceKey);
  });

  eventRouting = createEventRouting(ctx, v4Routes);
  state.runtimeLifecycleDisposable = processManager.onRuntimeLifecycle((event) => {
    if (event.state !== "unavailable") return;
    // 协议关闭、进程崩溃或请求超时时，runtime 可能不会再发送 turn-failed/
    // session-closed，也不一定能成功启动下一代 runtime。必须在 unavailable 这个权威
    // 生命周期边界清掉 CUA tracker，否则 Windows 顶部提示和 Helper 恢复门控会永久残留。
    cuaOperationTurnTracker?.clearWorkspaceKey(event.workspaceKey);
    const active = state.activeClientsByWorkspaceKey.get(event.workspaceKey);
    if (!active) return;
    // Process manager 只会为当前 available runtime 发布 unavailable；这里再绑定当前
    // active client 做第二层 identity guard，避免旧 runtime 的迟到回收误伤换代结果。
    eventRouting.invalidateWorkspaceClient(event.workspaceKey, active.client);
  });

  const authAndPrefs = createAuthAndPreferences(ctx, eventRouting);
  const wireClient = createClientWirer(ctx, eventRouting, authAndPrefs);
  clientLifecycle = createClientLifecycle(ctx, eventRouting, v4Routes, authAndPrefs, wireClient);

  state.modelSelectionSubscription = ctx.modelSelectionReadinessSource?.onDidChange?.((view) => {
    void clientLifecycle
      .handleProviderReadinessChanged({
        reason: "model_selection_changed",
        snapshot: createProviderReadinessSnapshotFromSelectionView(view),
      })
      .catch((error) => {
        logger.warn(undefined, "model selection readiness 热同步失败", {
          message: error instanceof Error ? error.message : String(error),
        });
      });
  });
  state.accountProviderConfigUnsubscribe = ctx.accountProviderConfigSource?.onDidChange((reason) => {
    void authAndPrefs.handleAccountProviderConfigChanged(reason).catch((error) => {
      logger.warn(undefined, "account provider config 热同步失败", {
        message: error instanceof Error ? error.message : String(error),
        reason,
      });
    });
  });

  const service = {
    ...createSessionLifecycleMethods(ctx, eventRouting, authAndPrefs, clientLifecycle, wireClient),
    ...createMcpUiMethods(ctx, eventRouting, clientLifecycle),
    ...createPluginWorkflowAutomationMethods(ctx, eventRouting, clientLifecycle),
    ...createSessionCommandMethods(ctx, eventRouting, authAndPrefs, clientLifecycle),
    ...createSessionEventStreams(ctx, eventRouting, authAndPrefs, clientLifecycle),
    ...createV4ConversationMethods(ctx, eventRouting, v4Routes, authAndPrefs, clientLifecycle),
    ...createV4QueryMethods(ctx, clientLifecycle),
    ...createV4SubscriptionAndLifecycleMethods(ctx, eventRouting, v4Routes, clientLifecycle),
  } as IZCodeAgentService & { disposeAllAndWait(): Promise<void> };

  // 删除 worktree 期间拒绝其中会话的新命令与冷订阅，避免在正被删除的目录里启动 turn 或恢复会话（§8.3）。
  const runSessionOperation = options?.runSessionOperation;
  if (runSessionOperation) {
    const send = service.sendConversationCommandV4.bind(service);
    service.sendConversationCommandV4 = (params) => {
      const sessionId = params.envelope.sessionId;
      return sessionId
        ? runSessionOperation(sessionTargetOf(params, sessionId), () => send(params))
        : send(params);
    };
    const subscribe = service.subscribeConversationV4.bind(service);
    service.subscribeConversationV4 = (params) =>
      runSessionOperation(sessionTargetOf(params, params.sessionId), () => subscribe(params));
  }
  // 敏感设置读取不挂在 service 对象上：service 会整体登记进 ServiceCollection 并经 RPC 暴露，
  // ProxyChannel 按属性名分派，所以只放进侧表，由 Window Host 进程内取用。
  inProcessPluginUserOptionsReaders.set(service, {
    readPluginUserOptions: (params) => pluginHostQueries.readPluginUserOptions(params),
  });
  return service;
}

/**
 * Window Host 进程内的插件 user 层设置读取（含敏感值），键是 createZCodeAgentService 返回的对象。
 * WeakMap 条目不是任何对象的属性，RPC 的 ProxyChannel 无法按名字触达。
 */
const inProcessPluginUserOptionsReaders = new WeakMap<
  IZCodeAgentService,
  PluginUserOptionsReader
>();

/** 只由 node.ts 的 Local Host 装配调用；远端或测试替身的 agent 服务没有条目，返回 undefined。 */
export function getInProcessPluginUserOptionsReader(
  service: IZCodeAgentService,
): PluginUserOptionsReader | undefined {
  return inProcessPluginUserOptionsReaders.get(service);
}
