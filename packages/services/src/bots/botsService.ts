import { createGroupAdminAttention } from "#src/bots/groupAdminAttention.js";
import { createTopicPreparationState } from "#src/bots/topicPreparationState.js";
import { createGroupDeliveryThrottle } from "#src/bots/groupDeliveryThrottle.js";
import { createGroupQueueCardSync } from "#src/bots/groupQueueCard.js";
import { createBotTaskStreamHub } from "#src/bots/taskStreamHub.js";
import { registerMemoryDiagnosticsProvider } from "#src/memoryDiagnostics.js";
import { createTelegramChannelRuntime } from "./telegramChannelRuntime.js";
import { createWeixinChannelRuntime } from "./weixinChannelRuntime.js";
import { createFeishuChannelRuntime } from "./feishuChannelRuntime.js";
import { createTelegramBotProvider } from "./providers/telegramProvider.js";
import { createWebhookBotProvider } from "./providers/webhookProvider.js";
import { createWeixinBotProvider } from "./providers/weixinProvider.js";
import { createFeishuBotProvider } from "./providers/feishuProvider.js";
import { BotsRepo } from "./repo.js";
import type { BotConfig, BotGroupInputStatus, BotProvider, BotRuntimeInfo, ZCodeStreamEvent, TaskStreamMirrorableEvent } from "@zcode/shared";
import {
  botsLogger,
  type BotsProviders,
  type BotsServiceDeps,
  type BotsServiceInstance,
  type BotsServiceState,
} from "./botsServiceTypes.js";
import type { BotsServiceRuntime } from "./botsServiceRuntime.js";
import { summarizeCallbackPayload } from "./botsServiceHelpers.js";
import { createBotsServiceStateStore } from "./botsServiceStateStore.js";
import { createBotsServiceSync } from "./botsServiceSync.js";
import { createBotsServiceAttachments } from "./botsServiceAttachments.js";
import { createBotsServiceConfigOptions } from "./botsServiceConfigOptions.js";
import { createBotsServiceWorkspaces } from "./botsServiceWorkspaces.js";
import { createBotsServiceSelections } from "./botsServiceSelections.js";
import { createBotsServiceOutbound } from "./botsServiceOutbound.js";
import { createBotsServiceCallbacks } from "./botsServiceCallbacks.js";
import { createBotsServiceElicitation } from "./botsServiceElicitation.js";
import { createBotsServiceTaskStream } from "./botsServiceTaskStream.js";
import { createBotsServiceAuthCommands } from "./botsServiceAuthCommands.js";
import { createBotsServiceStatusHelp } from "./botsServiceStatusHelp.js";
import { createBotsServiceGroupTopics } from "./botsServiceGroupTopics.js";
import { createBotsServiceInbound } from "./botsServiceInbound.js";
import { createBotsServiceMessageRouter } from "./botsServiceMessageRouter.js";
import { createBotsServiceTopicAdmin } from "./botsServiceTopicAdmin.js";
import { createBotsServiceAdmin } from "./botsServiceAdmin.js";

export function createBotsService(deps: BotsServiceDeps): BotsServiceInstance {
  const runStartupBackgroundTasks = deps.runStartupBackgroundTasks !== false;
  const repo = deps.repo ?? new BotsRepo();

  function onDeliveryResult(bot: BotConfig, deliveryError: string | undefined): void {
    // 收消息正常不代表回复已投递，不能把投递错误混成连接错误。
    const current = state.runtimeByBotId.get(bot.id);
    setRuntimeStatus({
      botId: bot.id,
      provider: bot.provider,
      status: current?.status ?? (bot.enabled ? "idle" : "disabled"),
      deliveryError:
        deliveryError ??
        (state.failedPrivateDeliveries.has(bot.id) ? current?.deliveryError : undefined),
    });
  }

  function setRuntimeStatus(status: BotRuntimeInfo): void {
    state.runtimeByBotId.set(status.botId, {
      ...state.runtimeByBotId.get(status.botId),
      ...status,
      lastUpdateAt: Date.now(),
    });
  }

  const providers: BotsProviders = {
    telegram: createTelegramBotProvider({
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    webhook: createWebhookBotProvider({
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    feishu: createFeishuBotProvider({
      onDeliveryResult,
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    lark: createFeishuBotProvider({
      onDeliveryResult,
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    weixin: createWeixinBotProvider({
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    discord: null,
    wecom: null,
  };

  const state: BotsServiceState = {
    bindCodes: new Map(),
    automationDeliveryWarningAtByKey: new Map(),
    streamSubscriptions: new Map(),
    taskStreamHub: createBotTaskStreamHub<ZCodeStreamEvent | TaskStreamMirrorableEvent>(),
    failedPrivateDeliveries: new Map(),
    privateReconciliations: new Map(),
    privateImTraces: new Set(),
    watchStarts: new Map(),
    privateWatches: new Map(),
    forwardedTaskEvents: new WeakSet(),
    privateRecoveryTimer: undefined,
    privateRecoveryPending: false,
    streamingCardRequestControllers: new Set(),
    transientInteractionCards: new Map(),
    typingIntervals: new Map(),
    typingTargets: new Map(),
    runningTasks: new Set(),
    topicContinuations: new Map(),
    topicHistoryReady: new Map(),
    botHistoryEpoch: new Map(),
    groupHistoryEpoch: new Map(),
    topicStops: new Map(),
    topicPreparation: createTopicPreparationState(),
    topicGenerations: new Map(),
    topicReplies: new Map(),
    liveStatusProgressByTaskId: new Map(),
    runtimeByBotId: new Map(),
    pendingSelectionsByContext: new Map(),
    pendingTaskSelectionsByContext: new Map(),
    pendingWorkspaceSelectionsByContext: new Map(),
    pendingRemoteReconnectsByKey: new Map(),
    recentRemoteReconnectAtByKey: new Map(),
    recentRemoteReconnectDeliveryAtByKey: new Map(),
    recentInboundDeliveryAtByKey: new Map(),
    inboundProcessingQueuesByContext: new Map(),
    botStorageMigrationPromise: null,
    cachedLocale: undefined,
    shutdownPromise: null,
    storageRecoveryPromise: null,
    storageGeneration: 0,
    stateWriteTail: Promise.resolve(),
    adminAttention: createGroupAdminAttention(),
    waitForGroupDeliverySlot: createGroupDeliveryThrottle(),
    groupDeliverySenders: new Map(),
    queueCards: createGroupQueueCardSync({
      read: async (key) => (await runtime.readQueueCardScope(key))?.input.progress ?? undefined,
      mutate: async (key, update) => {
        let result: import("@zcode/shared").BotGroupInputProgress | undefined;
        await runtime.serializeStateWrite(async () => {
          const scope = await runtime.readQueueCardScope(key);
          if (!scope) return;
          result = update(scope.input.progress ?? { status: "waiting" });
          scope.input.progress = result;
          await repo.writeState(scope.state);
        });
        return result;
      },
      render: async (key, providerMessageId, status) => {
        const scope = await runtime.readQueueCardScope(key);
        // 话题复用单向状态记录，但不渲染或更新历史遗留排队卡。
        if (!scope || scope.context.group?.threadId) return;
        const english = (await runtime.readMessageLocale()) === "en-US";
        const text: Record<BotGroupInputStatus, string> = english
          ? {
              waiting: "Waiting to run",
              working: "Running",
              done: "Completed",
              failed: "Failed",
              stopped: "Stopped",
              cancelled: "Cancelled",
              discarded: "Not executed",
            }
          : {
              waiting: "等待执行",
              working: "正在执行",
              done: "已完成",
              failed: "执行失败",
              stopped: "已停止",
              cancelled: "已取消",
              discarded: "未执行",
            };
        const adapter = providers[scope.bot.provider];
        if (!adapter?.updateTransientInteractionCard)
          throw new Error("Queue card update unavailable");
        await adapter.updateTransientInteractionCard(
          scope.bot,
          { providerMessageId },
          {
            botId: scope.bot.id,
            provider: scope.bot.provider,
            providerUserId: scope.context.group!.chatId,
            text: text[status],
          },
        );
      },
    }),
  };

  // 只读取任务订阅和运行状态的数量，不暴露消息内容。
  const memoryDiagnostics = registerMemoryDiagnosticsProvider("bots", () => ({
    streamSubs: state.streamSubscriptions.size,
    runningTasks: state.runningTasks.size,
    typingIntervals: state.typingIntervals.size,
    liveStatusProgress: state.liveStatusProgressByTaskId.size,
  }));

  const runtime: BotsServiceRuntime = {
    deps,
    repo,
    state,
    providers,
    onDeliveryResult,
    setRuntimeStatus,
    publishTopicPreparation: () =>
      deps.broadcastService?.send({ channel: "bots:group-state", payload: {} }),
    readTelegramOffset: (...args) => botsServiceStateStore.readTelegramOffset(...args),
    writeTelegramOffset: (...args) => botsServiceStateStore.writeTelegramOffset(...args),
    readWeixinGetUpdatesBuf: (...args) => botsServiceStateStore.readWeixinGetUpdatesBuf(...args),
    writeWeixinGetUpdatesBuf: (...args) => botsServiceStateStore.writeWeixinGetUpdatesBuf(...args),
    updateProviderCursor: (...args) => botsServiceStateStore.updateProviderCursor(...args),
    readContext: (...args) => botsServiceStateStore.readContext(...args),
    readQueueCardScope: (...args) => botsServiceStateStore.readQueueCardScope(...args),
    serializeStateWrite: (...args) => botsServiceStateStore.serializeStateWrite(...args),
    writeBotConfig: (...args) => botsServiceStateStore.writeBotConfig(...args),
    writeContext: (...args) => botsServiceStateStore.writeContext(...args),
    readMessageLocale: (...args) => botsServiceStateStore.readMessageLocale(...args),
    ensureBotStorageMigrated: (...args) => botsServiceStateStore.ensureBotStorageMigrated(...args),
    reconcilePrivateSynchronization: (...args) => botsServiceSync.reconcilePrivateSynchronization(...args),
    restorePrivateSynchronization: (...args) => botsServiceSync.restorePrivateSynchronization(...args),
    capturePrivateContextToken: (...args) => botsServiceSync.capturePrivateContextToken(...args),
    stopGroupSynchronization: (...args) => botsServiceSync.stopGroupSynchronization(...args),
    restoreGroupSynchronization: (...args) => botsServiceSync.restoreGroupSynchronization(...args),
    handleGroupActivation: (...args) => botsServiceSync.handleGroupActivation(...args),
    handleGroupHistory: (...args) => botsServiceSync.handleGroupHistory(...args),
    writeDraftContext: (...args) => botsServiceSync.writeDraftContext(...args),
    handleWeixinFirstActivation: (...args) => botsServiceSync.handleWeixinFirstActivation(...args),
    administratorReply: (...args) => botsServiceSync.administratorReply(...args),
    administratorErrorReply: (...args) => botsServiceSync.administratorErrorReply(...args),
    fetchAttachmentDownloadUrl: (...args) => botsServiceAttachments.fetchAttachmentDownloadUrl(...args),
    resolveAttachmentBytes: (...args) => botsServiceAttachments.resolveAttachmentBytes(...args),
    cacheResolvedAttachment: (...args) => botsServiceAttachments.cacheResolvedAttachment(...args),
    prepareBotMessageContent: (...args) => botsServiceAttachments.prepareBotMessageContent(...args),
    listUserConfigOptions: (...args) => botsServiceConfigOptions.listUserConfigOptions(...args),
    listActiveTaskConfigOptions: (...args) => botsServiceConfigOptions.listActiveTaskConfigOptions(...args),
    readModelSelectionView: (...args) => botsServiceConfigOptions.readModelSelectionView(...args),
    listModelSelectionProviderOptions: (...args) => botsServiceConfigOptions.listModelSelectionProviderOptions(...args),
    listModelProviderOptionsForActiveTask: (...args) => botsServiceConfigOptions.listModelProviderOptionsForActiveTask(...args),
    listModelOptionsForProviderFromActiveTask: (...args) => botsServiceConfigOptions.listModelOptionsForProviderFromActiveTask(...args),
    listAllModelOptionsForActiveTask: (...args) => botsServiceConfigOptions.listAllModelOptionsForActiveTask(...args),
    formatStatusModelLabel: (...args) => botsServiceConfigOptions.formatStatusModelLabel(...args),
    readCurrentModelProviderId: (...args) => botsServiceConfigOptions.readCurrentModelProviderId(...args),
    listProviderConfigOptionsForActiveTask: (...args) => botsServiceConfigOptions.listProviderConfigOptionsForActiveTask(...args),
    buildInitializedDraftOptions: (...args) => botsServiceConfigOptions.buildInitializedDraftOptions(...args),
    buildActiveTaskDraftOptions: (...args) => botsServiceConfigOptions.buildActiveTaskDraftOptions(...args),
    ensureDraftOptions: (...args) => botsServiceConfigOptions.ensureDraftOptions(...args),
    writeDraftOptions: (...args) => botsServiceConfigOptions.writeDraftOptions(...args),
    resolveDraftOptionsForDisplay: (...args) => botsServiceConfigOptions.resolveDraftOptionsForDisplay(...args),
    listDraftConfigOptions: (...args) => botsServiceConfigOptions.listDraftConfigOptions(...args),
    applyDraftConfigOptions: (...args) => botsServiceConfigOptions.applyDraftConfigOptions(...args),
    isRemoteWorkspaceConnected: (...args) => botsServiceWorkspaces.isRemoteWorkspaceConnected(...args),
    reconnectRemoteWorkspaceForBot: (...args) => botsServiceWorkspaces.reconnectRemoteWorkspaceForBot(...args),
    resolveZCodeTaskServiceForContext: (...args) => botsServiceWorkspaces.resolveZCodeTaskServiceForContext(...args),
    resolveModelSelectionServiceForContext: (...args) => botsServiceWorkspaces.resolveModelSelectionServiceForContext(...args),
    blockDisconnectedRemoteWorkspace: (...args) => botsServiceWorkspaces.blockDisconnectedRemoteWorkspace(...args),
    normalizeWorkspaceRef: (...args) => botsServiceWorkspaces.normalizeWorkspaceRef(...args),
    normalizeBotWorkspaceIdentities: (...args) => botsServiceWorkspaces.normalizeBotWorkspaceIdentities(...args),
    listWorkspaceRefs: (...args) => botsServiceWorkspaces.listWorkspaceRefs(...args),
    bindProject: (...args) => botsServiceWorkspaces.bindProject(...args),
    upgradeLegacyContext: (...args) => botsServiceWorkspaces.upgradeLegacyContext(...args),
    normalizeBotWorkspaceConfig: (...args) => botsServiceWorkspaces.normalizeBotWorkspaceConfig(...args),
    readTaskMeta: (...args) => botsServiceWorkspaces.readTaskMeta(...args),
    listContextTaskSelectionEntries: (...args) => botsServiceWorkspaces.listContextTaskSelectionEntries(...args),
    resolvePendingTaskSelectionEntry: (...args) => botsServiceWorkspaces.resolvePendingTaskSelectionEntry(...args),
    resolvePendingWorkspaceSelectionEntry: (...args) => botsServiceWorkspaces.resolvePendingWorkspaceSelectionEntry(...args),
    readContextActiveTaskMeta: (...args) => botsServiceWorkspaces.readContextActiveTaskMeta(...args),
    requireActiveTask: (...args) => botsServiceWorkspaces.requireActiveTask(...args),
    broadcastTaskConfigSync: (...args) => botsServiceWorkspaces.broadcastTaskConfigSync(...args),
    readTerminalTaskMeta: (...args) => botsServiceWorkspaces.readTerminalTaskMeta(...args),
    clearPrivatePendingSelectionsForBot: (...args) => botsServiceSelections.clearPrivatePendingSelectionsForBot(...args),
    resolvePendingSelectionOption: (...args) => botsServiceSelections.resolvePendingSelectionOption(...args),
    clearPendingSelection: (...args) => botsServiceSelections.clearPendingSelection(...args),
    resolvePendingSelectionCommand: (...args) => botsServiceSelections.resolvePendingSelectionCommand(...args),
    shouldUseTransientInteractionCard: (...args) => botsServiceSelections.shouldUseTransientInteractionCard(...args),
    upsertTransientInteractionCard: (...args) => botsServiceSelections.upsertTransientInteractionCard(...args),
    finalizeTransientInteractionCard: (...args) => botsServiceSelections.finalizeTransientInteractionCard(...args),
    createSelectionReply: (...args) => botsServiceSelections.createSelectionReply(...args),
    handleSelectionCancel: (...args) => botsServiceSelections.handleSelectionCancel(...args),
    getGroupDeliverySender: (...args) => botsServiceOutbound.getGroupDeliverySender(...args),
    sendOutbound: (...args) => botsServiceOutbound.sendOutbound(...args),
    releaseInboundDelivery: (...args) => botsServiceOutbound.releaseInboundDelivery(...args),
    enqueueInboundProcessing: (...args) => botsServiceOutbound.enqueueInboundProcessing(...args),
    pruneRecentInboundDeliveryDedupe: (...args) => botsServiceOutbound.pruneRecentInboundDeliveryDedupe(...args),
    markInboundDelivery: (...args) => botsServiceOutbound.markInboundDelivery(...args),
    sendTyping: (...args) => botsServiceOutbound.sendTyping(...args),
    stopInboundTyping: (...args) => botsServiceOutbound.stopInboundTyping(...args),
    startTyping: (...args) => botsServiceOutbound.startTyping(...args),
    stopTyping: (...args) => botsServiceOutbound.stopTyping(...args),
    updateLiveStatusProgress: (...args) => botsServiceOutbound.updateLiveStatusProgress(...args),
    broadcastTaskListChange: (...args) => botsServiceOutbound.broadcastTaskListChange(...args),
    broadcastTaskStreamEvent: (...args) => botsServiceOutbound.broadcastTaskStreamEvent(...args),
    processProviderCallback: (...args) => botsServiceCallbacks.processProviderCallback(...args),
    clearPendingElicitationSelection: (...args) => botsServiceElicitation.clearPendingElicitationSelection(...args),
    broadcastPendingElicitationProgress: (...args) => botsServiceElicitation.broadcastPendingElicitationProgress(...args),
    createElicitationReply: (...args) => botsServiceElicitation.createElicitationReply(...args),
    clearPendingElicitationForRequest: (...args) => botsServiceElicitation.clearPendingElicitationForRequest(...args),
    submitPendingElicitation: (...args) => botsServiceElicitation.submitPendingElicitation(...args),
    advancePendingElicitation: (...args) => botsServiceElicitation.advancePendingElicitation(...args),
    handlePendingElicitationValue: (...args) => botsServiceElicitation.handlePendingElicitationValue(...args),
    handlePendingElicitationText: (...args) => botsServiceElicitation.handlePendingElicitationText(...args),
    handleStructuredElicitationResponse: (...args) => botsServiceElicitation.handleStructuredElicitationResponse(...args),
    handleElicitationRequest: (...args) => botsServiceElicitation.handleElicitationRequest(...args),
    pruneRecentRemoteReconnectDeliveryDedupe: (...args) => botsServiceAuthCommands.pruneRecentRemoteReconnectDeliveryDedupe(...args),
    performRemoteReconnect: (...args) => botsServiceAuthCommands.performRemoteReconnect(...args),
    handleReconnect: (...args) => botsServiceAuthCommands.handleReconnect(...args),
    withAuthorizedContext: (...args) => botsServiceAuthCommands.withAuthorizedContext(...args),
    handleBind: (...args) => botsServiceAuthCommands.handleBind(...args),
    handleStatus: (...args) => botsServiceStatusHelp.handleStatus(...args),
    createStatusReply: (...args) => botsServiceStatusHelp.createStatusReply(...args),
    buildStatusText: (...args) => botsServiceStatusHelp.buildStatusText(...args),
    handleHelp: (...args) => botsServiceStatusHelp.handleHelp(...args),
    handleTaskList: (...args) => botsServiceStatusHelp.handleTaskList(...args),
    resolveTaskSelectionEntry: (...args) => botsServiceStatusHelp.resolveTaskSelectionEntry(...args),
    getContextTaskBlockReason: (...args) => botsServiceStatusHelp.getContextTaskBlockReason(...args),
    historyGeneration: (...args) => botsServiceGroupTopics.historyGeneration(...args),
    prepareGroupTopicHistory: (...args) => botsServiceGroupTopics.prepareGroupTopicHistory(...args),
    submitGroupMessage: (...args) => botsServiceGroupTopics.submitGroupMessage(...args),
    updateGroupInputReaction: (...args) => botsServiceGroupTopics.updateGroupInputReaction(...args),
    cancelGroupInput: (...args) => botsServiceGroupTopics.cancelGroupInput(...args),
    sendPromptInBackground: (...args) => botsServiceGroupTopics.sendPromptInBackground(...args),
    settleDuplicatePrivateInput: (...args) => botsServiceGroupTopics.settleDuplicatePrivateInput(...args),
    stopTopicRun: (...args) => botsServiceGroupTopics.stopTopicRun(...args),
    cancelGroupTopicInputs: (...args) => botsServiceGroupTopics.cancelGroupTopicInputs(...args),
    cancelTopicInputs: (...args) => botsServiceGroupTopics.cancelTopicInputs(...args),
    admitAutoReplyTurn: (...args) => botsServiceGroupTopics.admitAutoReplyTurn(...args),
    receiveTopicMessage: (...args) => botsServiceInbound.receiveTopicMessage(...args),
    handleMessage: (...args) => botsServiceInbound.handleMessage(...args),
    watchTaskStream: (...args) => taskStream.watchTaskStream(...args),
    startTaskStream: (...args) => taskStream.startTaskStream(...args),
    warnAutomationDeliveryOnce: (...args) => taskStream.warnAutomationDeliveryOnce(...args),
    watchAutomationRun: (...args) => taskStream.watchAutomationRun(...args),
    handleInboundMessage: (...args) => messageRouter.handleInboundMessage(...args),
    saveBot: (...args) => admin.saveBot(...args),
    invalidateBotActivity,
  };

  const statusSink = {
    getRuntimeStatus(botId: string) {
      return state.runtimeByBotId.get(botId);
    },
    setRuntimeStatus,
  };

  const telegramRuntime = createTelegramChannelRuntime({
    runBackgroundTasks: runStartupBackgroundTasks,
    credentialService: deps.credentialService,
    telegramProvider: providers.telegram,
    logger: botsLogger,
    statusSink,
    ensureBotStorageMigrated: runtime.ensureBotStorageMigrated,
    readConfig: () => repo.readConfig(),
    readTelegramOffset: runtime.readTelegramOffset,
    writeTelegramOffset: runtime.writeTelegramOffset,
    processProviderCallback: runtime.processProviderCallback,
  });
  const weixinRuntime = createWeixinChannelRuntime({
    runBackgroundTasks: runStartupBackgroundTasks,
    credentialService: deps.credentialService,
    logger: botsLogger,
    statusSink,
    ensureBotStorageMigrated: runtime.ensureBotStorageMigrated,
    readConfig: () => repo.readConfig(),
    readWeixinGetUpdatesBuf: runtime.readWeixinGetUpdatesBuf,
    writeWeixinGetUpdatesBuf: runtime.writeWeixinGetUpdatesBuf,
    processProviderCallback: runtime.processProviderCallback,
  });
  const feishuRuntime = createFeishuChannelRuntime({
    runBackgroundTasks: runStartupBackgroundTasks,
    credentialService: deps.credentialService,
    logger: botsLogger,
    statusSink,
    ensureBotStorageMigrated: runtime.ensureBotStorageMigrated,
    readConfig: () => repo.readConfig(),
    summarizeCallbackPayload,
    onConnectionInvalidated: (botId) =>
      state.botHistoryEpoch.set(botId, (state.botHistoryEpoch.get(botId) ?? 0) + 1),
    processProviderCallback: runtime.processProviderCallback,
  });

  const botsServiceStateStore = createBotsServiceStateStore(runtime);
  const botsServiceSync = createBotsServiceSync(runtime);
  const botsServiceAttachments = createBotsServiceAttachments(runtime);
  const botsServiceConfigOptions = createBotsServiceConfigOptions(runtime);
  const botsServiceWorkspaces = createBotsServiceWorkspaces(runtime);
  const botsServiceSelections = createBotsServiceSelections(runtime);
  const botsServiceOutbound = createBotsServiceOutbound(runtime);
  const botsServiceCallbacks = createBotsServiceCallbacks(runtime);
  const botsServiceElicitation = createBotsServiceElicitation(runtime);
  const taskStream = createBotsServiceTaskStream(runtime);
  const botsServiceAuthCommands = createBotsServiceAuthCommands(runtime);
  const botsServiceStatusHelp = createBotsServiceStatusHelp(runtime);
  const botsServiceGroupTopics = createBotsServiceGroupTopics(runtime);
  const botsServiceInbound = createBotsServiceInbound(runtime);
  const messageRouter = createBotsServiceMessageRouter(runtime);
  const topicAdmin = createBotsServiceTopicAdmin(runtime);
  const admin = createBotsServiceAdmin(runtime, {
    telegramRuntime,
    weixinRuntime,
    feishuRuntime,
  });

  function invalidateBotActivity(): string[] {
    state.storageGeneration += 1;
    state.topicPreparation.clear();
    const pendingTopicKeys = [...state.topicContinuations.keys()];
    for (const key of pendingTopicKeys) {
      state.topicGenerations.set(key, (state.topicGenerations.get(key) ?? 0) + 1);
      state.topicContinuations.get(key)?.cancel();
      for (const resolve of state.topicReplies.get(key)?.values() ?? []) resolve([]);
      state.topicReplies.get(key)?.clear();
    }
    for (const controller of state.streamingCardRequestControllers) {
      controller.abort(new Error("Bot activity invalidated."));
    }
    state.streamingCardRequestControllers.clear();
    for (const subscription of state.streamSubscriptions.values()) subscription.dispose();
    state.streamSubscriptions.clear();
    state.taskStreamHub.dispose();
    state.privateImTraces.clear();
    state.privateWatches.clear();
    state.failedPrivateDeliveries.clear();
    state.transientInteractionCards.clear();
    state.adminAttention.clear();
    for (const intervalId of state.typingIntervals.values()) clearInterval(intervalId);
    state.typingIntervals.clear();
    for (const [taskId] of state.typingTargets) runtime.stopTyping(taskId);
    state.runningTasks.clear();
    state.liveStatusProgressByTaskId.clear();
    state.pendingRemoteReconnectsByKey.clear();
    state.recentRemoteReconnectAtByKey.clear();
    state.recentRemoteReconnectDeliveryAtByKey.clear();
    state.recentInboundDeliveryAtByKey.clear();
    state.automationDeliveryWarningAtByKey.clear();
    return pendingTopicKeys;
  }

  const service: BotsServiceInstance = {
    getConfig: () => repo.readConfig(),
    getStorageIssues: () => repo.getStorageIssues(),
    listWorkspaceRefs: (params) => runtime.listWorkspaceRefs(params),
    getUserConfigOptions: (params) => runtime.listUserConfigOptions(params),
    watchAutomationRun: (params) => runtime.watchAutomationRun(params),
    ...admin,
    ...topicAdmin,
    ...messageRouter,
    async handleProviderCallback(provider: BotProvider, payload: unknown) {
      return (await runtime.processProviderCallback(provider, payload)).replies;
    },
    async handleProviderCallbackResponse(provider: BotProvider, payload: unknown) {
      return runtime.processProviderCallback(provider, payload);
    },
    disposeAll() {
      void service.disposeAllAndWait().catch((error: unknown) => {
        botsLogger.warn(
          undefined,
          `dispose Bot runtimes failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    },
    disposeAllAndWait() {
      if (state.shutdownPromise) {
        return state.shutdownPromise;
      }
      memoryDiagnostics.dispose();
      // 材料下载可能晚于 Host 关闭返回；先同步失效，再回收上传侧的取消代次。
      const pendingTopicKeys = runtime.invalidateBotActivity();
      const cancelUploads = (async () => {
        const states = (await repo.readState()).bots;
        await Promise.all(
          pendingTopicKeys.map(async (key) => {
            const context = states[key];
            if (!context?.activeTaskId) return;
            const taskService = await runtime.resolveZCodeTaskServiceForContext(context);
            await taskService.invalidateBotTopicInputs?.({
              taskId: context.activeTaskId,
              workspacePath: context.workspacePath,
              workspaceIdentity: context.workspaceIdentity,
            });
          }),
        );
      })();
      if (state.privateRecoveryTimer) clearInterval(state.privateRecoveryTimer);
      state.inboundProcessingQueuesByContext.clear();
      // Bugfix：host 的异步资源回收会优先调用 disposeAllAndWait。保留统一 Promise，确保并发关闭
      // 只执行一次，并在返回前等三类 Provider runtime 的请求、WebSocket 和跨进程锁全部收口。
      state.shutdownPromise = Promise.allSettled([
        cancelUploads,
        telegramRuntime.dispose(),
        weixinRuntime.dispose(),
        feishuRuntime.dispose(),
      ]).then(() => undefined);
      return state.shutdownPromise;
    },
  };
  if (runStartupBackgroundTasks) {
    // 远端连接没有 Bot 专属事件源；只检查已存在的连接，不建立额外连接或重放历史。
    state.privateRecoveryTimer = setInterval(() => {
      if (state.shutdownPromise || state.storageRecoveryPromise || state.privateRecoveryPending) return;
      state.privateRecoveryPending = true;
      void repo
        .readState()
        .then(async (state) => {
          for (const context of Object.values(state.bots))
            if (!context.group) await runtime.reconcilePrivateSynchronization(context.botId);
        })
        .catch(() => botsLogger.warn(undefined, "Private Bot recovery state unavailable"))
        .finally(() => {
          state.privateRecoveryPending = false;
        });
    }, 10_000);
    state.privateRecoveryTimer.unref();
    void telegramRuntime.refresh();
    void weixinRuntime.refresh();
    void feishuRuntime.refresh();
    void runtime.ensureBotStorageMigrated()
      .then(async () => {
        for (const context of Object.values((await repo.readState()).bots)) {
          await runtime.restoreGroupSynchronization(context);
          if (!context.group) await runtime.reconcilePrivateSynchronization(context.botId);
        }
      })
      .catch((error: unknown) => {
        // 首次读取失败必须可见，不能产生未处理 rejection；交互入口仍直接收到该错误。
        botsLogger.error(
          undefined,
          `Bot storage initialization failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }
  return service;
}
