import { createGroupResultDelivery } from "#src/bots/groupResultDelivery.js";
import type {
  BotAuthorizedCommand,
  BotModelOption,
  BotModelProviderOption,
  BotRemoteWorkspaceReconnectResult,
  BotsProviders,
  BotsServiceDeps,
  BotsServiceState,
  BotTaskSelectionEntry,
  BotWorkspaceSelectionEntry,
  PreparedBotMessageContent,
  PreparedTopicMessage,
} from "./botsServiceTypes.js";
import type { BotsRepo } from "./repo.js";
import type {
  BotActor,
  BotCommand,
  BotConfig,
  BotContextState,
  BotDraftOptions,
  BotGroupInputStatus,
  BotInboundAttachment,
  BotInboundMessage,
  BotOutboundMessage,
  BotPendingElicitation,
  BotProvider,
  BotProviderCallbackResult,
  BotRuntimeInfo,
  BotsConfigFile,
  BotStructuredElicitationResponse,
  BotTaskBroadcastPayload,
  BotWorkspaceRef,
  Locale,
  ModelSelection,
  SelectionPrompt,
  ZCodeAutomationBotDeliveryTarget,
  ZCodeConfigOption,
  ZCodePromptAttachment,
  ZCodeProvider,
  ZCodeStreamEvent,
  ZCodeTaskMeta,
} from "@zcode/shared";
import type {
  BotAutomationRunWatchParams,
  BotListWorkspaceRefsParams,
  BotUserConfigOptionsParams,
  IBotsService,
} from "./bots.js";
import type { IModelSelectionService, ModelSelectionView } from "../model-provider/providerFacadeServices.js";
import type { IZCodeTaskService } from "../session/zcodeTaskService.js";
import type { ProjectCatalogSnapshot } from "#src/project-catalog/index.js";

export interface BotsServiceRuntime {
  deps: BotsServiceDeps;
  repo: BotsRepo;
  state: BotsServiceState;
  providers: BotsProviders;
  onDeliveryResult(bot: BotConfig, deliveryError: string | undefined): void;
  setRuntimeStatus(status: BotRuntimeInfo): void;
  publishTopicPreparation(): Promise<void> | void | undefined;
  readTelegramOffset(botId: string): Promise<number | undefined>;
  writeTelegramOffset(botId: string, offset: number): Promise<void>;
  readWeixinGetUpdatesBuf(botId: string): Promise<string | undefined>;
  writeWeixinGetUpdatesBuf(botId: string, buf: string): Promise<void>;
  updateProviderCursor(botId: string, patch: Pick<BotContextState, "telegramOffset" | "weixinGetUpdatesBuf">): Promise<void>;
  readContext(actor: BotActor, bot: BotConfig): Promise<BotContextState | null>;
  readQueueCardScope(key: string): Promise<{ state: import("@zcode/shared").BotsStateFile; context: BotContextState; bot: BotConfig; input: NonNullable<NonNullable<BotContextState["group"]>["inputs"]>[string]; } | undefined>;
  serializeStateWrite(operation: () => Promise<void>): Promise<void>;
  writeBotConfig(next: BotsConfigFile): Promise<BotsConfigFile>;
  writeContext(context: BotContextState, updateAuthorization?: boolean, expectedTaskId?: string | null): Promise<void>;
  readMessageLocale(): Promise<Locale | undefined>;
  ensureBotStorageMigrated(): Promise<void>;
  reconcilePrivateSynchronization(botId: string): Promise<void>;
  restorePrivateSynchronization(botId: string): Promise<void>;
  capturePrivateContextToken(message: BotInboundMessage): Promise<void>;
  stopGroupSynchronization(context: BotContextState): void;
  restoreGroupSynchronization(context: BotContextState): Promise<void>;
  handleGroupActivation(message: BotInboundMessage, enabled: boolean): Promise<BotOutboundMessage[]>;
  handleGroupHistory(message: BotInboundMessage, enabled?: boolean): Promise<BotOutboundMessage[]>;
  writeDraftContext(context: BotContextState, draftOptions?: BotDraftOptions): Promise<BotContextState>;
  handleWeixinFirstActivation(message: BotInboundMessage, command: BotCommand): Promise<BotOutboundMessage[] | null>;
  administratorReply(actor: BotActor, bot: Pick<BotConfig, "providerUserId">, reason: string, reply: BotOutboundMessage): BotOutboundMessage;
  administratorErrorReply(actor: BotActor, bot: BotConfig | null | undefined, error: unknown, reply: BotOutboundMessage): BotOutboundMessage;
  fetchAttachmentDownloadUrl(attachment: BotInboundAttachment): Promise<Uint8Array | null>;
  resolveAttachmentBytes(bot: BotConfig, attachment: BotInboundAttachment, actor: BotActor): Promise<{ attachment: BotInboundAttachment; data: Uint8Array } | null>;
  cacheResolvedAttachment(params: {
    bot: BotConfig;
    message: BotInboundMessage;
    attachment: BotInboundAttachment;
    data: Uint8Array;
  }): Promise<BotInboundAttachment>;
  prepareBotMessageContent(bot: BotConfig, message: BotInboundMessage, locale: Locale | undefined): Promise<PreparedBotMessageContent>;
  listUserConfigOptions(_params: BotUserConfigOptionsParams): Promise<ZCodeConfigOption[]>;
  listActiveTaskConfigOptions(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">, taskId: string): Promise<ZCodeConfigOption[]>;
  readModelSelectionView(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">, selection?: ModelSelection): Promise<ModelSelectionView | null>;
  listModelSelectionProviderOptions(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">): Promise<BotModelProviderOption[]>;
  listModelProviderOptionsForActiveTask(task: Pick<ZCodeTaskMeta, "model" | "workspacePath" | "workspaceIdentity">, _activeProvider: ZCodeProvider): Promise<BotModelProviderOption[]>;
  listModelOptionsForProviderFromActiveTask(task: Pick<ZCodeTaskMeta, "model" | "workspacePath" | "workspaceIdentity">, activeProvider: ZCodeProvider, providerId: string): Promise<BotModelOption[]>;
  listAllModelOptionsForActiveTask(task: Pick<ZCodeTaskMeta, "model" | "workspacePath" | "workspaceIdentity">, activeProvider: ZCodeProvider): Promise<BotModelOption[]>;
  formatStatusModelLabel(model: string | undefined, context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">): Promise<string>;
  readCurrentModelProviderId(task: Pick<ZCodeTaskMeta, "model" | "workspacePath" | "workspaceIdentity">, options: readonly ZCodeConfigOption[], activeProvider: ZCodeProvider): Promise<string | undefined>;
  listProviderConfigOptionsForActiveTask(task: Pick<ZCodeTaskMeta, "workspacePath" | "workspaceIdentity">, activeProvider: ZCodeProvider): Promise<ZCodeConfigOption[]>;
  buildInitializedDraftOptions(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">, provider?: ZCodeProvider): Promise<BotDraftOptions>;
  buildActiveTaskDraftOptions(context: BotContextState): Promise<BotDraftOptions>;
  ensureDraftOptions(context: BotContextState): Promise<BotDraftOptions>;
  writeDraftOptions(context: BotContextState, draftOptions: BotDraftOptions): Promise<BotContextState>;
  resolveDraftOptionsForDisplay(context: BotContextState): Promise<BotDraftOptions>;
  listDraftConfigOptions(context: BotContextState, draftOptions: BotDraftOptions, resolvedView?: ModelSelectionView | null): Promise<ZCodeConfigOption[]>;
  applyDraftConfigOptions(context: BotContextState, taskId: string, traceId: string): Promise<void>;
  isRemoteWorkspaceConnected(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">): Promise<boolean>;
  reconnectRemoteWorkspaceForBot(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">): Promise<BotRemoteWorkspaceReconnectResult>;
  resolveZCodeTaskServiceForContext(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">): Promise<IZCodeTaskService>;
  resolveModelSelectionServiceForContext(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">): Promise<Pick<IModelSelectionService, "getView">>;
  blockDisconnectedRemoteWorkspace(params: {
    message: BotInboundMessage;
    context: BotContextState;
    locale: Locale | undefined;
    requestedCommand: BotAuthorizedCommand;
  }): Promise<BotOutboundMessage[] | null>;
  normalizeWorkspaceRef(workspace: BotWorkspaceRef): Promise<BotWorkspaceRef>;
  normalizeBotWorkspaceIdentities(bot: BotConfig): Promise<BotConfig>;
  listWorkspaceRefs(_params?: BotListWorkspaceRefsParams): Promise<BotWorkspaceRef[]>;
  bindProject(workspace: BotWorkspaceRef): Promise<
    Pick<
      BotContextState,
      | "projectId"
      | "hostId"
      | "workspacePath"
      | "workspaceIdentity"
      | "workspaceId"
      | "additionalDirectories"
    >
  >;
  upgradeLegacyContext(context: BotContextState, catalog: ProjectCatalogSnapshot): BotContextState;
  normalizeBotWorkspaceConfig(config: BotsConfigFile, bot: BotConfig, currentWorkspace?: BotWorkspaceRef): Promise<{
    config: BotsConfigFile;
    bot: BotConfig;
    user: BotConfig;
    workspaces: BotWorkspaceRef[];
  }>;
  readTaskMeta(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">, taskId: string): Promise<ZCodeTaskMeta | null>;
  listContextTaskSelectionEntries(context: BotContextState, user: BotConfig): Promise<BotTaskSelectionEntry[]>;
  resolvePendingTaskSelectionEntry(actor: BotActor, value: string): BotTaskSelectionEntry | null;
  resolvePendingWorkspaceSelectionEntry(actor: BotActor, value: string): BotWorkspaceSelectionEntry | null;
  readContextActiveTaskMeta(context: BotContextState): Promise<ZCodeTaskMeta | null>;
  requireActiveTask(message: BotInboundMessage, auth: {
      context: BotContextState;
      locale: Locale | undefined;
    }): Promise<
    | {
        ok: true;
        taskId: string;
        task: ZCodeTaskMeta;
        configOptions: ZCodeConfigOption[];
      }
    | { ok: false; reply: BotOutboundMessage[] }
  >;
  broadcastTaskConfigSync(params: {
    context: BotContextState;
    taskId: string;
    task?: ZCodeTaskMeta | null;
    provider?: ZCodeProvider;
    configOptions?: ZCodeConfigOption[];
  }): Promise<void>;
  readTerminalTaskMeta(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">, taskId: string, eventType: "task_complete" | "task_error"): Promise<ZCodeTaskMeta | null>;
  clearPrivatePendingSelectionsForBot(botId: string): void;
  resolvePendingSelectionOption(actor: BotActor, action: SelectionPrompt["action"], value: string): SelectionPrompt["options"][number] | null;
  clearPendingSelection(actor: BotActor): void;
  resolvePendingSelectionCommand(actor: BotActor, value: string): BotCommand | null;
  shouldUseTransientInteractionCard(bot: BotConfig, user: BotConfig): boolean;
  upsertTransientInteractionCard(bot: BotConfig, actor: BotActor, taskId: string, message: BotOutboundMessage): Promise<void>;
  finalizeTransientInteractionCard(actor: BotActor, fallback: BotOutboundMessage): Promise<boolean>;
  createSelectionReply(actor: BotActor, selection: SelectionPrompt, locale?: Locale, extras?: Pick<BotOutboundMessage, "elicitation" | "locale">): Promise<BotOutboundMessage[]>;
  handleSelectionCancel(message: BotInboundMessage): Promise<BotOutboundMessage[]>;
  getGroupDeliverySender(bot: BotConfig, chatId: string, threadId?: string): ReturnType<typeof createGroupResultDelivery>;
  sendOutbound(bot: BotConfig, message: BotOutboundMessage, authorize?: () => Promise<boolean>): Promise<void>;
  releaseInboundDelivery(message: BotInboundMessage): void;
  enqueueInboundProcessing<T>(actor: BotActor, task: () => Promise<T>, control?: boolean): Promise<T>;
  pruneRecentInboundDeliveryDedupe(now: number): void;
  markInboundDelivery(message: BotInboundMessage): boolean;
  sendTyping(bot: BotConfig, actor: BotActor): Promise<void>;
  stopInboundTyping(bot: BotConfig, actor: BotActor): Promise<void>;
  startTyping(bot: BotConfig, actor: BotActor, taskId: string): void;
  stopTyping(taskId: string): void;
  updateLiveStatusProgress(event: ZCodeStreamEvent): void;
  broadcastTaskListChange(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">, taskId: string, event: BotTaskBroadcastPayload["event"], extras?: Partial<
      Pick<
        BotTaskBroadcastPayload,
        | "task"
        | "provider"
        | "configOptions"
        | "prompt"
        | "permissionRequest"
        | "elicitationRequest"
        | "requestId"
        | "error"
      >
    >): Promise<void>;
  broadcastTaskStreamEvent(context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">, event: ZCodeStreamEvent): Promise<void>;
  processProviderCallback(provider: BotProvider, payload: unknown): Promise<BotProviderCallbackResult>;
  clearPendingElicitationSelection(pending: BotPendingElicitation): void;
  broadcastPendingElicitationProgress(context: BotContextState, pending: BotPendingElicitation): Promise<void>;
  createElicitationReply(actor: BotActor, pending: BotPendingElicitation, locale: Locale | undefined, status?: NonNullable<BotOutboundMessage["elicitation"]>["status"]): Promise<BotOutboundMessage[]>;
  clearPendingElicitationForRequest(context: BotContextState, requestId: string): Promise<void>;
  submitPendingElicitation(auth: {
      bot: BotConfig;
      context: BotContextState;
      locale: Locale | undefined;
    }, actor: BotActor, pending: BotPendingElicitation, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>): Promise<BotOutboundMessage[]>;
  advancePendingElicitation(auth: {
      bot: BotConfig;
      context: BotContextState;
      locale: Locale | undefined;
    }, actor: BotActor, pending: BotPendingElicitation, answers: BotPendingElicitation["answers"]): Promise<BotOutboundMessage[]>;
  handlePendingElicitationValue(auth: {
      bot: BotConfig;
      context: BotContextState;
      locale: Locale | undefined;
    }, actor: BotActor, value: string): Promise<BotOutboundMessage[]>;
  handlePendingElicitationText(auth: {
      bot: BotConfig;
      context: BotContextState;
      locale: Locale | undefined;
    }, actor: BotActor, text: string): Promise<BotOutboundMessage[] | null>;
  handleStructuredElicitationResponse(message: BotInboundMessage, response: BotStructuredElicitationResponse): Promise<BotOutboundMessage[]>;
  handleElicitationRequest(bot: BotConfig, user: BotConfig, actor: BotActor, context: BotContextState, event: Extract<ZCodeStreamEvent, { type: "elicitation_request" }>, mentionedUserIds?: string[]): Promise<void>;
  pruneRecentRemoteReconnectDeliveryDedupe(now: number): void;
  performRemoteReconnect(message: BotInboundMessage, auth: Extract<Awaited<ReturnType<BotsServiceRuntime["withAuthorizedContext"]>>, { ok: true }>): Promise<BotOutboundMessage[]>;
  handleReconnect(message: BotInboundMessage, options?: {
      onReconnectStart?: (
        auth: Extract<Awaited<ReturnType<BotsServiceRuntime["withAuthorizedContext"]>>, { ok: true }>,
      ) => Promise<void>;
    }): Promise<BotOutboundMessage[]>;
  withAuthorizedContext(message: BotInboundMessage, requestedCommand: BotAuthorizedCommand): Promise<
    | {
        ok: true;
        config: BotsConfigFile;
        bot: BotConfig;
        user: BotConfig;
        context: BotContextState;
        locale: Locale | undefined;
      }
    | { ok: false; reply: BotOutboundMessage[] }
  >;
  handleBind(message: BotInboundMessage, code: string): Promise<BotOutboundMessage[]>;
  handleStatus(message: BotInboundMessage): Promise<BotOutboundMessage[]>;
  createStatusReply(actor: BotActor, context: BotContextState, locale: Locale | undefined): Promise<BotOutboundMessage[]>;
  buildStatusText(context: BotContextState, locale: Locale | undefined): Promise<string>;
  handleHelp(message: BotInboundMessage): Promise<BotOutboundMessage[]>;
  handleTaskList(message: BotInboundMessage): Promise<BotOutboundMessage[]>;
  resolveTaskSelectionEntry(message: BotInboundMessage, context: BotContextState, user: BotConfig, value: string): Promise<BotTaskSelectionEntry | null>;
  getContextTaskBlockReason(context: BotContextState): Promise<
    "taskRunning" | "groupTaskQueued" | "groupTaskInteraction" | "groupTaskDisconnected" | null
  >;
  historyGeneration(context: BotContextState): string;
  prepareGroupTopicHistory(bot: BotConfig, message: BotInboundMessage, context: BotContextState): Promise<{ topicContext?: import("@zcode/shared").BotTopicHistoryBatch; historyError?: unknown; historyDisabled?: boolean; generation?: string; backgroundRevision?: string; }>;
  submitGroupMessage(bot: BotConfig, message: BotInboundMessage, context: BotContextState, prepared: PreparedBotMessageContent, locale: Locale | undefined, history: Awaited<ReturnType<BotsServiceRuntime["prepareGroupTopicHistory"]>>, topicBatch?: PreparedTopicMessage[], isCurrent?: () => boolean): Promise<BotOutboundMessage[]>;
  updateGroupInputReaction(bot: BotConfig, context: BotContextState, messageId: string | undefined, state: BotGroupInputStatus): Promise<void>;
  cancelGroupInput(message: BotInboundMessage, sourceCommandId: string): Promise<BotOutboundMessage[]>;
  sendPromptInBackground(bot: BotConfig, actor: BotActor, context: BotContextState, taskId: string, traceId: string, content: string, attachments: ZCodePromptAttachment[], botDeliveryTarget?: ZCodeAutomationBotDeliveryTarget, modelSelection?: ModelSelection, modelSelectionBasis?: ModelSelection): void;
  settleDuplicatePrivateInput(context: BotContextState, actor: BotActor, taskId: string, traceId: string): Promise<void>;
  stopTopicRun(context: BotContextState, executionId: string, sourceCommandId?: string): Promise<void>;
  cancelGroupTopicInputs(actor: BotActor): Promise<void>;
  cancelTopicInputs(actor: BotActor): Promise<void>;
  admitAutoReplyTurn(message: BotInboundMessage): Promise<boolean>;
  receiveTopicMessage(message: BotInboundMessage): Promise<BotOutboundMessage[]>;
  handleMessage(message: BotInboundMessage, topicBatch?: PreparedTopicMessage[], isCurrent?: () => boolean): Promise<BotOutboundMessage[]>;
  watchTaskStream(bot: BotConfig, actor: BotActor, context: BotContextState, user: BotConfig, automation?: boolean | string): Promise<void>;
  startTaskStream(bot: BotConfig, actor: BotActor, context: BotContextState, user: BotConfig, automation?: boolean | string): Promise<void>;
  warnAutomationDeliveryOnce(params: {
    target: ZCodeAutomationBotDeliveryTarget;
    reason: string;
  }): void;
  watchAutomationRun(params: BotAutomationRunWatchParams): Promise<void>;
  invalidateBotActivity(): string[];
  handleInboundMessage: IBotsService["handleInboundMessage"];
  saveBot: IBotsService["saveBot"];
}
