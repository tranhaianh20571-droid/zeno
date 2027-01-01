import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react";
import { isRemoteWorkspaceIdentity, ZCODE_AGENT_PROVIDER } from "@zcode/shared";
import type { GitChangeSourceId, GitRepositorySummary, ZCodeProvider, ZCodeTaskChangeSummary } from "@zcode/shared";
import type { AttachmentRef, ConversationSnapshot, V4ConversationFileChangesResult } from "@zcode/shared/zcode-protocol-v4";
import { useSessionRuntimeRestart } from "@/app-shell/useWorkspaceSessionReload.js";
import { useCodingPlanBillingDiscountFromService } from "@/CodingPlanBillingDiscount.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { composerEditSessionKey, getComposerEditSession, useComposerEditStore } from "@/composer-edit-mode/index.js";
import { ConversationSharePreflightStatus } from "@/conversation-share-interaction/ConversationSharePreflightStatus.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useDynamicWorkflowAvailability } from "@/hooks/useDynamicWorkflowAvailability.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { usePlanIdentitySnapshot } from "@/hooks/usePlanIdentitySnapshot.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useComposerClientNamespace, useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useSlashCommands } from "@/hooks/useSlashCommands.js";
import { useStartPlanRecommendation } from "@/hooks/useStartPlanRecommendation.js";
import { useSubagents } from "@/hooks/useSubagents.js";
import { useWorkspaceHomePath } from "@/hooks/useWorkspaceHomePath.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import { buildChatSessionScrollMemoryKey } from "@/lib/chatSessionScrollMemory.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { useIsMobileTextInputViewport } from "@/lib/mobileTextInput.js";
import { buildSelectionSideChatKey, isSelectionSideChatBlocked, setSelectionSideChatBlocked, subscribeSelectionSideChatRuntime } from "@/lib/selectionSideChatRuntime.js";
import type { SessionOpenTrigger } from "@/lib/sessionOpenArmsTelemetry.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import type { OpenBackgroundBashSideTabRequest, OpenScopedAttachmentPreviewSideTabRequest, OpenScopedPlanDetailSideTabRequest, OpenScopedSubagentDirectorySideTabRequest, OpenScopedSubagentSideTabRequest, OpenScopedWorkflowActorSessionSideTabRequest, OpenScopedWorkflowArtifactSideTabRequest, OpenScopedWorkflowRunDirectorySideTabRequest, OpenScopedWorkflowRunSideTabRequest, OpenScopedWorkflowWorkspaceSideTabRequest, OpenSelectionSideChatRequest, SyncSubagentSessionTabsRequest } from "@/lib/workspaceSidePane.js";
import type { ZCodeUiError } from "@/lib/zcodeUiError.js";
import { logger } from "@/logger.js";
import { useTaskWorktreePlacement, useWorktreeSupport } from "@/managed-worktrees/index.js";
import { useSelectionCommentSupport } from "@/selection-comment/index.js";
import { useOptionalCodingPlanUpgradeDialog } from "@/settings/CodingPlanUpgradeDialogProvider.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import { antigravityQuotaSessionKey, useAntigravityQuotaStore } from "@/store/antigravityQuotaStore.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { AgentRuntimeExitBanner, useAgentRuntimeExitNotice } from "@/v4/AgentRuntimeExitBanner.js";
import { hasChatLoadingBlockingActiveWork, hasChatLoadingBlockingInteraction } from "@/v4/chatLoadingVisibility.js";
import { readPendingTaskDraft, resolveComposerScope } from "@/v4/composer/composerDraftStore.js";
import { createComposerSubmissionConfig, resolveSessionModelUnavailable } from "@/v4/composer/composerSubmissionConfig.js";
import { useConversationDropTarget, type ConversationDropTargetController, type RegisterConversationDropTarget } from "@/v4/composer/conversationDropTarget.js";
import { resolveDraftModelMigrationNoticeText } from "@/v4/composer/draftModelMigration.js";
import { resolveAppFollowupMode } from "@/v4/composer/followupModeSettings.js";
import { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import { useDraftModelReadinessGate } from "@/v4/composer/useDraftModelReadinessGate.js";
import { useDraftRuntimeRebuildGate } from "@/v4/composer/useDraftRuntimeRebuildGate.js";
import { useDraftSessionPrewarm } from "@/v4/composer/useDraftSessionPrewarm.js";
import { createConfigCommandBarrier } from "@/v4/configCommandBarrier.js";
import type { PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import { getConversationRowsPartition } from "@/v4/conversationProjectionStore.js";
import type { ChatSearchResultHighlightRequest, ConversationFindMatchState } from "@/v4/legacyChatViewTypes.js";
import { resolveAwaitingConfirmationReasoningRowIds } from "@/v4/pendingApprovalReasoning.js";
import { hasPluginReferenceRowsInPartition, isSessionPluginCatalogReady } from "@/v4/pluginReferenceIconProjection.js";
import { useRemoteConversationAvailable } from "@/v4/RemoteConversationAvailability.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useScopedConversationTelemetryForegroundEnabled, useScopedConversationTelemetrySupervisor } from "@/v4/telemetry/ConversationTelemetryAttachment.js";
import { useSessionOpenArmsTelemetry } from "@/v4/telemetry/useSessionOpenArmsTelemetry.js";
import { useSessionSubscriptionErrorTelemetry } from "@/v4/telemetry/useSessionSubscriptionErrorTelemetry.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { usePendingCommandRecovery } from "@/v4/usePendingCommandRecovery.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { buildSessionPaneView } from "@/v4/session-pane/buildSessionPaneView.js";
import { EMPTY_AWAITING_CONFIRMATION_REASONING_ROW_IDS, EMPTY_SUBAGENT_PROJECTION, createAgentPresentationCapabilities, createSubmissionConfigReader, isConversationFileDrag } from "@/v4/session-pane/helpers.js";
import { useComposerEditRouting } from "@/v4/session-pane/useComposerEditRouting.js";
import { useComposerErrorBanner } from "@/v4/session-pane/useComposerErrorBanner.js";
import { useConversationRowContext } from "@/v4/session-pane/useConversationRowContext.js";
import { useConversationShareActions } from "@/v4/session-pane/useConversationShareActions.js";
import { useConversationSharePreflight } from "@/v4/session-pane/useConversationSharePreflight.js";
import { useDirectWorkerSteer } from "@/v4/session-pane/useDirectWorkerSteer.js";
import { useDraftRecoveryEffect, useDraftSessionCreation } from "@/v4/session-pane/useDraftSessionCreation.js";
import { useFileChangesAndRewind } from "@/v4/session-pane/useFileChangesAndRewind.js";
import { useHighspeedFallbackInvalidation, useHighspeedTurnPreparer } from "@/v4/session-pane/useHighspeedTurnPreparer.js";
import { useImportedConversationShare } from "@/v4/session-pane/useImportedConversationShare.js";
import { usePendingSubagentStops, useSubagentStopReconcile } from "@/v4/session-pane/usePendingSubagentStops.js";
import { useSelectionSideAndSlash } from "@/v4/session-pane/useSelectionSideAndSlash.js";
import { useSessionAssistantPreview } from "@/v4/session-pane/useSessionAssistantPreview.js";
import { useSessionCommandDispatch } from "@/v4/session-pane/useSessionCommandDispatch.js";
import { useSessionFeedbackModel } from "@/v4/session-pane/useSessionFeedbackModel.js";
import { useSessionHighspeed, type SessionPaneDispatchCommandRef } from "@/v4/session-pane/useSessionHighspeed.js";
import { useModelChangeNotice, useSessionModelAndConfig } from "@/v4/session-pane/useSessionModelAndConfig.js";
import { useSessionPendingRecovery } from "@/v4/session-pane/useSessionPendingRecovery.js";
import { useSessionPluginUi } from "@/v4/session-pane/useSessionPluginUi.js";
import { useSessionPresentationState } from "@/v4/session-pane/useSessionPresentationState.js";
import { useSessionGitRefreshEffect, useSessionLeaseLifecycleEffects, useSessionProjectionEffects } from "@/v4/session-pane/useSessionProjectionEffects.js";
import { useSessionRuntimeControls } from "@/v4/session-pane/useSessionRuntimeControls.js";
import { useSessionSendFlow } from "@/v4/session-pane/useSessionSendFlow.js";
import { useSessionTurnActions } from "@/v4/session-pane/useSessionTurnActions.js";
import { useSlashCommandDispatch } from "@/v4/session-pane/useSlashCommandDispatch.js";
import { useWorkflowPanelAndOpeners } from "@/v4/session-pane/useWorkflowPanelAndOpeners.js";

export { composerEditQueueKindMismatch } from "@/v4/session-pane/helpers.js";

export interface SessionPaneExternalEditState {
  kind: "queueItem" | "userQuery";
  /** 载入编辑态时的原文（已剥离上下文块）。 */
  text: string;
  /** 原文附件；外部胶囊保存时原样带回避免丢附件。 */
  attachments: readonly AttachmentRef[];
  invalidReason: string | null;
  scopeId: string;
  focusRequest: number;
}

export interface SessionPaneExternalRefillRequest {
  text: string;
  source: "recall" | "insert";
}

export interface SessionPaneExternalComposer {
  prepareSession(): Promise<string | null>;
  submit: ReturnType<typeof useComposerEditRouting>["handleSendText"];
  /** 取消当前编辑态并释放队列编辑锁（恢复外部 composer 原草稿由宿主负责）。 */
  cancelEdit?: () => void;
}

export interface SessionPaneProps {
  paneId: string;
  externalComposer?: {
    commands: Ref<SessionPaneExternalComposer>;
    mode: HTMLElement | null;
    model: HTMLElement | null;
    stop: HTMLElement | null;
    onConfigError(message: string): void;
    /** 外部 composer 编辑态变化（排队消息/历史消息编辑）通知宿主渲染状态条并回填输入框。 */
    onEditStateChange?: (state: SessionPaneExternalEditState | null) => void;
    /** 历史消息回退或草稿推荐卡片插字时，把正文同步回填外部输入框。 */
    onRefillText?: (request: SessionPaneExternalRefillRequest) => void;
  };
  sessionId: string | null;
  /** 低基数打开入口，由 pane 宿主提供；缺省仅用于兼容旧调用。 */
  openTrigger?: SessionOpenTrigger;
  rootSessionId?: string;
  /** subagent 右侧详情等观察视图：不显示 composer/input，也不发送行内编辑类命令。 */
  readOnly?: boolean;
  /** 子代理详情只观察子会话；底栏命令仅投递至父会话。 */
  subagentSidePane?: boolean;
  /** 工作区只读原因；普通 subagent 观察视图不传，避免误报目录失效。 */
  readOnlyReason?: string;
  /** 观察视图的显式例外：允许文件摘要恢复 workspace，但不开放会话编辑能力。 */
  allowWorkspaceFileRewind?: boolean;
  /** 框选副屏：保留普通 composer/tools，但隐藏并禁止 edit/retry/fork/goal。 */
  selectionSideChat?: boolean;
  /** 主会话划词动作只投递到 Side Pane 当前激活的辅助 child。 */
  activeSelectionSideChatSessionId?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  /** Prompt 模板埋点当前仅覆盖 Desktop；Web / 手机远控保留 UI 行为但不触发该事件。 */
  isDesktop?: boolean;
  compactForRemoteControl?: boolean;
  provider?: ZCodeProvider;
  onSessionCreated?: (sessionId: string, origin?: "draft-promotion") => void;
  /** deleteSession：删除当前会话后回到 draft（shell 起新草稿）。 */
  onSessionDeleted?: () => void;
  /** 隐藏副屏的 child 已不存在时，由宿主移除对应 tab。 */
  onSelectionSideChatUnavailable?: () => void;
  /** Focus 层：全局快捷键（Esc stop）与 add-to-chat 事件只路由到 focused pane。 */
  focused?: boolean;
  /** 右侧面板关闭时，主区 focused pane 可接收对话外的 Esc。 */
  allowEscapeStopOutsidePane?: boolean;
  /** 主区会话窗格：没有指明会话的反馈单取它的模型（见 feedbackSubmitModelContext.ts）。 */
  feedbackModelSource?: boolean;
  /** pane 是否真实可见；只影响 foreground UI telemetry。 */
  telemetryVisible?: boolean;
  /** 关闭本窗格（仅非 primary pane 下发；关 pane ≠ 停 session）。 */
  onClosePane?: () => void;
  /** 跨 workspace pane 的归属徽标（pane workspace ≠ shell 当前 workspace 时下发）。 */
  workspaceBadge?: PaneWorkspaceBadge;
  /** 草稿态 composer 上方的 contextHeader（workspace 切换菜单 + Git 分支）。 */
  draftComposerHeader?: ReactNode;
  /** 主草稿把 drop controller 提给 app shell 的标题栏；其他 pane 只在自身 surface 消费。 */
  onDropTargetControllerChange?: RegisterConversationDropTarget;
  gitSummary?: GitRepositorySummary | null;
  gitDirtyFileCount?: number;
  gitWorktreeReviewSourceId?: GitChangeSourceId | null;
  gitWorktreeChangeSummary?: { added: number; removed: number } | null;
  activeTaskChangeSummary?: ZCodeTaskChangeSummary | null;
  onRefreshGit?: () => void;
  onOpenGitReview?: (sourceId?: GitChangeSourceId) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenAutomationsMain?: OpenAutomationsMain;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onAutoOpenAssistantPptx?: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  onOpenSubagentSession?: (request: OpenScopedSubagentSideTabRequest) => void;
  onOpenSubagentDirectory?: (request: OpenScopedSubagentDirectorySideTabRequest) => void;
  onSyncSubagentSessionTabs?: (request: SyncSubagentSessionTabsRequest) => void;
  onOpenSelectionSideChat?: (request: OpenSelectionSideChatRequest) => void;
  onOpenPlanDetail?: (request: OpenScopedPlanDetailSideTabRequest) => void;
  onOpenWorkflowRun?: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  /** 通知行的产物 chip → 全尺寸查看 tab。 */
  onOpenWorkflowArtifact?: (request: OpenScopedWorkflowArtifactSideTabRequest) => void;
  /** 附件预览 tab；只在有右侧面板的布局下发（docs/ui/chat-file-attachments.md）。 */
  onOpenAttachmentPreview?: (request: OpenScopedAttachmentPreviewSideTabRequest) => void;
  onOpenWorkflowRunDirectory?: (request: OpenScopedWorkflowRunDirectorySideTabRequest) => void;
  /** 工具卡上的子代理药丸 → transcript tab；与详情页子代理行同一个宿主处理器。 */
  onOpenWorkflowActorSession?: (request: OpenScopedWorkflowActorSessionSideTabRequest) => void;
  /** 工具卡上的脚本药丸 → 脚本 transcript tab；与详情页脚本行同一个宿主处理器。 */
  onOpenWorkflowWorkspace?: (request: OpenScopedWorkflowWorkspaceSideTabRequest) => void;
  conversationFindQuery?: string;
  conversationFindActiveIndex?: number;
  conversationFindNavigationRequestId?: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
}

interface SessionPaneLeaseBinding {
  sessionId: string | null;
  layer: object;
  lease: SessionLease | null;
}

// 原始 binding 留在独立 hook 作用域，不能让 SessionPane 的事件闭包捕获失效 owner。
export function useSessionPaneLease(sessionId: string | null, layer: object) {
  const [binding, setBinding] = useState<SessionPaneLeaseBinding>({ sessionId, layer, lease: null });
  if (binding.sessionId !== sessionId || binding.layer !== layer) {
    // Bug 根因：新 session 的首帧若读取旧 lease，稳定回调会捕获旧 snapshot/store，
    // 不同代的共享 render 闭包便会串成保留链。先收紧 owner，再让 acquire effect 接管。
    // 草稿晋升仍复用同一预热 lease；不重挂 Composer，也不提前释放原 effect 的资源。
    const promoted = binding.layer === layer && binding.sessionId === null && binding.lease?.sessionId === sessionId;
    const lease = promoted ? binding.lease : null;
    setBinding({ sessionId, layer, lease });
    return [lease, setBinding] as const;
  }
  return [binding.lease, setBinding] as const;
}

/**
 * 单 pane 竖切：订阅 → 渲染 rows → composer 发送 / stop（06-ui §SessionPane）。
 * 领域编排拆分至 `@/v4/session-pane/*`，保持 ref 读取最新 snapshot/config 的闭包纪律。
 */
export function SessionPane(props: SessionPaneProps) {
  const {
    paneId, externalComposer, sessionId, openTrigger, rootSessionId, readOnly: workspaceReadOnly = false,
    readOnlyReason: workspaceReadOnlyReason, subagentSidePane = false, allowWorkspaceFileRewind = false,
    selectionSideChat = false, activeSelectionSideChatSessionId = null, workspacePath,
    workspaceIdentity, remoteSessionId, isDesktop = false, compactForRemoteControl = false,
    provider, onSessionCreated, onSelectionSideChatUnavailable, focused = true,
    allowEscapeStopOutsidePane = false, feedbackModelSource = false, telemetryVisible = true,
    onClosePane, workspaceBadge, draftComposerHeader, onDropTargetControllerChange, onRefreshGit,
    onOpenBrowserUrl, onOpenAutomationsMain, onOpenCodeViewer, onAutoOpenAssistantPptx,
    onOpenFileLink, onOpenSubagentSession, onOpenBackgroundBash, onOpenSubagentDirectory,
    onSyncSubagentSessionTabs, onOpenSelectionSideChat, onOpenPlanDetail, onOpenWorkflowRun,
    onOpenWorkflowArtifact, onOpenAttachmentPreview, onOpenWorkflowRunDirectory,
    onOpenWorkflowActorSession, onOpenWorkflowWorkspace, conversationFindQuery = "",
    conversationFindActiveIndex = -1, conversationFindNavigationRequestId = 0,
    onConversationFindMatchStateChange, searchResultHighlightRequest, onSearchResultHighlightDone,
  } = props;
  const paneRef = useRef<HTMLDivElement>(null);
  const remoteAvailable = useRemoteConversationAvailable();
  const { layer, sendCommand, attachmentPut, attachmentRead, attachmentReadRange, onRuntimeRestart, onRuntimeLifecycle, fileChanges, fileRewindPreview } = useV4Conversation();
  const platform = useOptionalPlatform();
  const { conversationShareService, highspeedCardService, oauthService, modelSelectionService, usageStatsService, zcodeSessionService, zcodeTaskService } = useServices();
  const { intl, locale, localeResolved } = useZCodeIntl();
  const slashCommands = useSlashCommands(workspacePath, workspaceIdentity);
  const baseWorkspaceServices = useBaseWorkspaceServices();
  const composerClientNamespace = useComposerClientNamespace();
  const composerProjectId = useZCodeSessionStore((store) => store.getWorkspaceState(workspacePath, workspaceIdentity).draftProjectId);
  const draftWorktreeEnabled = useZCodeSessionStore((store) => Boolean(store.getWorkspaceState(workspacePath, workspaceIdentity).draftWorktree));
  const viewWorktreeCreation = useZCodeSessionStore((state) => state.viewWorktreeCreation);
  const { cwd: sessionCwd, worktreeRoot: sessionWorktreeRoot, worktreeAvailable } = useTaskWorktreePlacement({ workspacePath, workspaceIdentity, remoteSessionId, sessionId });
  const readOnly = subagentSidePane || workspaceReadOnly || !worktreeAvailable;
  const readOnlyReason = workspaceReadOnlyReason ?? (worktreeAvailable ? undefined : intl.formatMessage({ id: "workspaceSidebar.unavailableLocalDirectory" }));
  const newTaskComposerScope = useMemo(() => resolveComposerScope(composerProjectId, workspaceIdentity, composerClientNamespace), [composerProjectId, workspaceIdentity, composerClientNamespace]);
  const composerDraftGeneration = useZCodeSessionStore((store) => store.getWorkspaceState(workspacePath, workspaceIdentity).draftFocusVersion);
  const pendingAtEntry = useMemo(() => {
    if (sessionId !== null || newTaskComposerScope.projectId !== null) return null;
    const pending = readPendingTaskDraft(newTaskComposerScope);
    return pending?.workspacePath === workspacePath && pending.commandId ? pending : null;
  }, [sessionId, workspacePath, newTaskComposerScope, composerDraftGeneration]);
  const [resolvedDraftCommand, setResolvedDraftCommand] = useState<string | null>(null);
  const recoveringDraft = pendingAtEntry?.commandId !== resolvedDraftCommand ? pendingAtEntry : null;
  const workspaceHomePath = useWorkspaceHomePath({ workspacePath, workspaceIdentity, remoteSessionId });
  const telemetryScope = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...(remoteSessionId ? { remoteSessionId } : {}) };
  const conversationTelemetry = useScopedConversationTelemetrySupervisor(telemetryScope);
  const conversationTelemetryForegroundEnabled = useScopedConversationTelemetryForegroundEnabled(telemetryScope);
  const conversationTelemetryForegroundOwnerRef = useRef<object>({});
  useEffect(() => {
    if (!conversationTelemetry || !conversationTelemetryForegroundEnabled || !telemetryVisible || !sessionId) return undefined;
    return conversationTelemetry.attachForeground(conversationTelemetryForegroundOwnerRef.current, sessionId);
  }, [conversationTelemetry, conversationTelemetryForegroundEnabled, sessionId, telemetryVisible]);
  const [lease, setLease] = useSessionPaneLease(sessionId, layer);
  const state = useConversationProjection(lease);
  const snapshot = state.snapshot;
  const quotaConfig = snapshot?.sessionId === sessionId ? snapshot?.config : undefined;
  const quotaProviderId = quotaConfig?.provider;
  const quotaModelId = quotaConfig?.model ?? "";
  const quotaRunning = snapshot?.control.phase === "running";
  useEffect(() => {
    if (
      !focused ||
      selectionSideChat ||
      subagentSidePane ||
      !sessionId ||
      quotaProviderId === undefined
    )
      return;
    const key = antigravityQuotaSessionKey(
      workspaceIdentity?.trim() || workspacePath,
      sessionId,
      remoteSessionId,
    );
    return useAntigravityQuotaStore.getState().setSession(key, {
      providerId: quotaProviderId,
      modelId: quotaModelId,
      running: quotaRunning,
    });
  }, [
    focused,
    quotaModelId,
    quotaProviderId,
    quotaRunning,
    remoteSessionId,
    selectionSideChat,
    sessionId,
    subagentSidePane,
    workspaceIdentity,
    workspacePath,
  ]);
  useSessionGitRefreshEffect({ lease, sessionId, readOnly, selectionSideChat, onRefreshGit, workspacePath });
  const rowsPartition = snapshot ? getConversationRowsPartition(snapshot.rows.window) : null;
  const latestFileChangesAssistantText = useMemo(() => {
    const turnId = snapshot?.latestFileChanges?.turnId;
    const rows = snapshot?.rows.window;
    if (!turnId || !rows) return undefined;
    const texts: string[] = [];
    for (const row of rows) if (row.kind === "assistantText" && row.turnId === turnId) texts.push(row.text);
    return texts.length > 0 ? texts.join("\n\n") : undefined;
  }, [snapshot?.latestFileChanges?.turnId, snapshot?.rows.window]);
  const confirmLifecycleRecovery = useConfirmDialog();
  const taskRestart = useSessionRuntimeRestart(workspacePath, sessionId, remoteSessionId, workspaceIdentity);
  const runtimeReady = sessionId === null || (state.status === "live" && state.projectionReady !== false && (!state.lifecycle || state.lifecycle.state === "ready") && snapshot?.sessionId === sessionId && (!snapshot.runtimeInitialization || snapshot.runtimeInitialization.status === "ready"));
  const newlyCreatedSessionIdRef = useRef<string | null>(null);
  const share = useConversationSharePreflight({ sessionId, snapshot, workspacePath, workspaceIdentity, remoteSessionId, compactForRemoteControl, conversationShareService, intl });
  const sessionLeaseReady = lease?.sessionId === sessionId;
  useSessionOpenArmsTelemetry({ sessionId, snapshot, openTiming: sessionLeaseReady ? state.openTiming : undefined, rendererTiming: sessionLeaseReady ? state.rendererTiming : undefined, openKind: sessionLeaseReady ? lease?.openKind : undefined, openTrigger, startedAt: sessionLeaseReady ? lease?.startedAt : undefined, status: state.status, lastError: state.lastError, enabled: sessionLeaseReady && newlyCreatedSessionIdRef.current !== sessionId, readOnly, reporter: platform });
  const pluginReferenceIconsEnabled = isSessionPluginCatalogReady(state.status, sessionId, snapshot?.sessionId) && rowsPartition !== null && hasPluginReferenceRowsInPartition(rowsPartition);
  useSessionProjectionEffects({ sessionId, snapshot, newlyCreatedSessionIdRef, conversationTelemetry, workspacePath, workspaceIdentity });
  const fileChangesRequestCache = useMemo(() => new Map<string, Promise<V4ConversationFileChangesResult>>(), [fileChanges, sessionId, snapshot?.logEpoch]);
  const [dismissedErrorKeys, setDismissedErrorKeys] = useState<readonly string[]>([]);
  const [sendSubmissionError, setSendSubmissionError] = useState<ZCodeUiError | null>(null);
  const [dropTargetController, handleDropTargetControllerChange] = useConversationDropTarget(onDropTargetControllerChange);
  const readOnlyDropTargetController = useMemo<ConversationDropTargetController>(() => ({
    active: false, kind: null, onDragLeave: () => {},
    onDragOver: (event) => { if (!isConversationFileDrag(event.dataTransfer)) return; event.preventDefault(); event.dataTransfer.dropEffect = "none"; },
    onDrop: (event) => { if (!isConversationFileDrag(event.dataTransfer)) return; event.preventDefault(); event.stopPropagation(); },
  }), []);
  const effectiveDropTargetController = readOnly ? readOnlyDropTargetController : dropTargetController;
  const isMobileTextInputViewport = useIsMobileTextInputViewport();
  const snapshotRef = useRef<ConversationSnapshot | null>(snapshot);
  const sessionIdRef = useRef(sessionId);
  const dispatchCommandRef: SessionPaneDispatchCommandRef = useRef(null);
  const highspeed = useSessionHighspeed({ sessionId, snapshot, highspeedCardService, oauthService, dispatchCommandRef });
  const { assistantPreviewPptxAutoOpenTarget, handleAutoOpenAssistantPptx } = useSessionAssistantPreview({ sessionId, workspaceKey: workspaceIdentity?.trim() || workspacePath, focused, snapshot, onAutoOpenAssistantPptx });
  snapshotRef.current = snapshot;
  sessionIdRef.current = sessionId;
  const composerDraftStateRef = useRef({ hasContent: false, busy: false });
  const composerTextRef = useRef("");
  const [composerEditSubmitRequest, setComposerEditSubmitRequest] = useState(0);
  const timelineScrollToBottomRef = useRef<(() => void) | null>(null);
  const timelineScrollToQueryRef = useRef<((target: { unitIndex: number; rowId: number }) => void) | null>(null);
  const conversationLayoutContainerRef = useRef<HTMLDivElement>(null);
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const paneBindingKey = `${workspaceKey}\u0000${sessionId ?? ""}`;
  const paneBindingRef = useRef({ key: paneBindingKey, generation: 0 });
  if (paneBindingRef.current.key !== paneBindingKey) paneBindingRef.current = { key: paneBindingKey, generation: paneBindingRef.current.generation + 1 };
  const composerTextInsertRequest = useZCodeSessionStore((store) => store.getWorkspaceState(workspacePath, workspaceIdentity).composerTextInsertRequest);
  const timelineBottomRequest = useZCodeSessionStore((store) => store.getWorkspaceState(workspacePath, workspaceIdentity).timelineBottomRequest);
  const draftRuntimeInvalidationVersion = useZCodeSessionStore((store) => store.getWorkspaceState(workspacePath, workspaceIdentity).draftRuntimeInvalidationVersion);
  const handleExternalTextInsertApplied = useCallback((requestId: number) => {
    useZCodeSessionStore.getState().clearComposerTextInsertRequest(workspacePath, requestId, workspaceIdentity);
  }, [workspaceIdentity, workspacePath]);
  const externalOnRefillText = externalComposer?.onRefillText;
  const handleExternalRefillText = useCallback((text: string) => {
    externalOnRefillText?.({ text, source: "recall" });
  }, [externalOnRefillText]);
  // 外部 composer（悬浮胶囊）没有内部 ConversationComposer 消费插字请求，
  // 草稿推荐卡片插字需同步回填胶囊输入框并清除请求，避免点击后无反应。
  useEffect(() => {
    if (!externalOnRefillText || !composerTextInsertRequest) return;
    externalOnRefillText({ text: composerTextInsertRequest.text, source: "insert" });
    handleExternalTextInsertApplied(composerTextInsertRequest.requestId);
  }, [composerTextInsertRequest, externalOnRefillText, handleExternalTextInsertApplied]);
  const configCommandBarrier = useMemo(() => createConfigCommandBarrier(), [workspaceKey, sessionId]);
  const presentation = useSessionPresentationState({ sessionId, workspacePath, workspaceIdentity, focused, snapshot, snapshotRef });
  const selectionSideChatKey = sessionId ? buildSelectionSideChatKey(workspaceKey, sessionId) : null;
  const selectionSideActionBlocked = useSyncExternalStore(subscribeSelectionSideChatRuntime, () => (activeSelectionSideChatSessionId ? isSelectionSideChatBlocked(activeSelectionSideChatSessionId) : false), () => false);
  const timelineScrollMemoryKey = buildChatSessionScrollMemoryKey({ workspacePath, workspaceIdentity, paneId, sessionId, taskId: null });
  const readiness = useDraftModelReadinessGate({ workspacePath, workspaceIdentity, provider, sessionId, modelSelectionService });
  const draftProjectReady = sessionId !== null || !isRemoteWorkspaceIdentity(workspaceIdentity ?? "") || Boolean(composerProjectId);
  const draftAgentStartupAllowed = readiness.agentStartupAllowed && remoteAvailable && draftProjectReady;
  const composerEditScopeId = useComposerEditStore((store) => (sessionId ? store.sessions[composerEditSessionKey(workspaceKey, sessionId)]?.scopeId : undefined));
  const draftConfigControl = useDraftConfigControl({ workspacePath, workspaceIdentity, provider, sessionId, sessionConfig: runtimeReady && snapshot?.sessionId === sessionId ? snapshot.config : null, agentStartupAllowed: draftAgentStartupAllowed, modelSelectionService, editScopeId: composerEditScopeId ?? null });
  const { composerDraft, modelSelectionRead, draftConfig, draftConfigRef, resolveInitialDraftConfig, handleDraftSelectModel, handleDraftSelectThought, handleDraftSwitchMode, observeDraftPermissionGrant, promoteComposerDraft, captureAcceptedModelSelection, keepEditConfigOnExit, restoreRecalledComposerDraft, modelMigrationNotice, markModelMigrationNoticeShown, dismissModelMigrationNotice } = draftConfigControl;
  const modelGuideMessage = modelMigrationNotice && localeResolved ? resolveDraftModelMigrationNoticeText(modelMigrationNotice, locale) : null;
  const modelGuide = useMemo(() => (modelGuideMessage ? { message: modelGuideMessage, dismissLabel: intl.formatMessage({ id: "common.close" }), onShown: markModelMigrationNoticeShown, onDismiss: dismissModelMigrationNotice } : null), [dismissModelMigrationNotice, intl, markModelMigrationNoticeShown, modelGuideMessage]);
  useHighspeedFallbackInvalidation({ sessionId, snapshot, activeHighspeedCard: highspeed.activeHighspeedCard, invalidateActiveHighspeedCard: highspeed.invalidateActiveHighspeedCard, compactForRemoteControl, focused, intl });
  const modelSelectionView = modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  const modelSelectionDisplayView = modelSelectionView ?? (modelSelectionRead.state.status === "loading" ? modelSelectionRead.state.catalog : null);
  useSessionFeedbackModel({ sessionId, snapshot, draftConfig, draftConfigRef, modelSelectionDisplayView, modelSelectionView, feedbackModelSource, focused, workspacePath, workspaceIdentity });
  const recommendStartPlan = useStartPlanRecommendation(modelSelectionView);
  const createSubmissionFromComposer = useMemo(() => createSubmissionConfigReader(draftConfigRef, modelSelectionView), [draftConfigRef, modelSelectionView]);
  const composerSubmissionReady = useMemo(() => createComposerSubmissionConfig(draftConfig, modelSelectionView) !== null, [draftConfig, modelSelectionView]);
  const [dismissedModelUnavailableKey, setDismissedModelUnavailableKey] = useState<string | null>(null);
  const sessionModelUnavailable = useMemo(() => resolveSessionModelUnavailable({ sessionId, modelSelection: composerDraft.modelSelection, modelSelectionState: modelSelectionRead.state }), [composerDraft.modelSelection, modelSelectionRead.state, sessionId]);
  const codingPlanUpgradeDialog = useOptionalCodingPlanUpgradeDialog();
  const openSettingsTab = useOptionalTabStore((s) => s.openSettingsTab);
  const billingDiscount = useCodingPlanBillingDiscountFromService(baseWorkspaceServices.codingPlanSubscriptionService);
  const { reportDraftCreated, handleDraftSessionCreated } = useDraftSessionCreation({ workspaceKey, workspacePath, workspaceIdentity, remoteSessionId, sessionId, isDesktop, compactForRemoteControl, platform, baseWorkspaceServices, intl, promoteComposerDraft, newlyCreatedSessionIdRef, onSessionCreated });
  const { settings: sharedSettings } = useSettings();
  const readPlanIdentitySnapshot = usePlanIdentitySnapshot(sharedSettings?.providerFamilyDomain, sharedSettings?.providerFamilyDomain ? sharedSettings.providerFamilyConnectionSelections?.[sharedSettings.providerFamilyDomain] : undefined, baseWorkspaceServices.usageStatsService);
  const appFollowupMode = resolveAppFollowupMode(sharedSettings);
  const messageStreamShowReasoning = sharedSettings?.messageStreamShowReasoning ?? true;
  const messageStreamShowTodos = sharedSettings?.messageStreamShowTodos ?? false;
  const snapshotSessionId = snapshot?.sessionId ?? null;
  const snapshotFollowupMode = snapshot?.config.followupMode ?? null;
  const snapshotRevision = snapshot?.revision ?? null;
  const theme = useZCodeStoreWithDefault((s) => s.theme, "system");
  const codePreviewSettings = useZCodeStoreWithDefault((s) => s.codePreviewSettings, DEFAULT_CODE_PREVIEW_SETTINGS);
  const handleNavigateToRow = useCallback((targetSessionId: string, _rowId: number) => { if (!targetSessionId || targetSessionId === sessionId) return; onSessionCreated?.(targetSessionId); }, [onSessionCreated, sessionId]);
  const { resolveRecentScope, dispatchCommand } = useSessionCommandDispatch({ sessionId, rootSessionId, selectionSideChat, workspacePath, workspaceIdentity, provider, remoteAvailable, newTaskComposerScope, baseWorkspaceServices, captureAcceptedModelSelection, conversationTelemetry, layer, sendCommand });
  dispatchCommandRef.current = dispatchCommand;
  const { handleFetchFileChanges, handlePreviewFileRewind, handleApplyFileRewind } = useFileChangesAndRewind({ sessionId, snapshotRef, lease, fileChanges, fileRewindPreview, fileChangesRequestCache, dispatchCommand, platform });
  const workflowPanel = useWorkflowPanelAndOpeners({ sessionId, rootSessionId, workspacePath, workspaceIdentity, remoteSessionId, compactForRemoteControl, readOnly, runtimeReady, statusLive: state.status === "live", snapshot, rowsPartition, onOpenSubagentSession, onOpenSubagentDirectory, onOpenPlanDetail, onOpenWorkflowRun, onOpenWorkflowArtifact, onOpenAttachmentPreview, onOpenWorkflowRunDirectory, onOpenWorkflowActorSession, onOpenWorkflowWorkspace });
  const selectionSideAndSlash = useSelectionSideAndSlash({ sessionId, workspaceKey, workspacePath, workspaceIdentity, remoteSessionId, readOnly, selectionSideChat, focused, isMobileTextInputViewport, activeSelectionSideChatSessionId, selectionSideChatKey, selectionSideActionBlocked, readOnlyVerifySideChatRef: presentation.readOnlyVerifySideChatRef, snapshotRef, modelSelectionView, recommendStartPlan, zcodeSessionService, dispatchCommand, onOpenSelectionSideChat, slashCommands, taskRestart: taskRestart.restart, handleDraftSwitchMode, intl });
  const chatLoadingBlockedByInteraction = hasChatLoadingBlockingInteraction(snapshot?.pendingInteractions ?? []);
  const awaitingConfirmationReasoningKey = useMemo(() => [...resolveAwaitingConfirmationReasoningRowIds(snapshot?.rows.window ?? [], snapshot?.pendingInteractions ?? [])].sort((left, right) => left - right).join(","), [snapshot?.pendingInteractions, snapshot?.rows.window]);
  const awaitingConfirmationReasoningRowIds = useMemo<ReadonlySet<number>>(() => (awaitingConfirmationReasoningKey.length === 0 ? EMPTY_AWAITING_CONFIRMATION_REASONING_ROW_IDS : new Set(awaitingConfirmationReasoningKey.split(",").map(Number))), [awaitingConfirmationReasoningKey]);
  const chatLoadingBlockedByActiveWork = hasChatLoadingBlockingActiveWork(snapshot?.control.activeWorks ?? []);
  const fileRewindLocked = snapshot?.availability.rewindFiles?.allowed === false;
  const fileRewindAllowedByPane = !readOnly || allowWorkspaceFileRewind;
  const workspaceFileRewindEnabled = fileRewindAllowedByPane && !fileRewindLocked;
  const fileRewindLockedHint = runtimeReady && fileRewindAllowedByPane && fileRewindLocked;
  const handleCancelBackgroundWork = useCallback((workId: string) => {
    if (!sessionId) return;
    void dispatchCommand("cancelBackgroundWork", { workId }, sessionId).then((ack) => {
      if (ack.status !== "accepted" && ack.status !== "noop") logger.warn(`[v4-pane] cancelBackgroundWork 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
    });
  }, [dispatchCommand, sessionId]);
  const subagentStops = usePendingSubagentStops({ sessionId, readOnly, snapshotRef, sessionIdRef, dispatchCommand, intl });
  const directSteer = useDirectWorkerSteer({ sessionId, workspaceKey, remoteSessionId, readOnly, remoteAvailable, projectionStatus: state.status, subscriptionId: state.subscriptionId, snapshot, snapshotRef, layer, dispatchCommand, intl, pendingSubagentStops: subagentStops.pendingSubagentStops, handleStopSubagent: subagentStops.handleStopSubagent });
  const { enabled: dynamicWorkflowEnabled } = useDynamicWorkflowAvailability();
  const sendTextRef = useRef<typeof composerEditRouting.handleSendText | null>(null);
  const rowContext = useConversationRowContext({ workspacePath, workspaceHomePath, workspaceIdentity, remoteSessionId, modelSelectionDisplayView, snapshot, theme, codePreviewSettings, sessionId, rootSessionId, compactForRemoteControl, chatLoadingBlockedByActiveWork, chatLoadingBlockedByInteraction, awaitingConfirmationReasoningRowIds, messageStreamShowReasoning, messageStreamShowTodos, handleNavigateToRow, onOpenBrowserUrl, onOpenAutomationsMain, onOpenCodeViewer, handleAutoOpenAssistantPptx, assistantPreviewPptxAutoOpenTarget, onOpenFileLink, onOpenSubagentSession, handleOpenSubagentSession: workflowPanel.handleOpenSubagentSession, onOpenPlanDetail, handleOpenPlanDetail: workflowPanel.handleOpenPlanDetail, onOpenWorkflowRun, handleOpenWorkflowRun: workflowPanel.handleOpenWorkflowRun, onOpenWorkflowActorSession, handleOpenWorkflowActorSession: workflowPanel.handleOpenWorkflowActorSession, onOpenWorkflowWorkspace, handleOpenWorkflowWorkspace: workflowPanel.handleOpenWorkflowWorkspace, onOpenWorkflowArtifact, handleOpenWorkflowArtifact: workflowPanel.handleOpenWorkflowArtifact, onOpenAttachmentPreview, handleOpenAttachmentPreview: workflowPanel.handleOpenAttachmentPreview, readOnly, runtimeReady, handleCancelBackgroundWork, dynamicWorkflowEnabled, dispatchCommand, sendTextRef, workflowSaveCandidatesByRunId: workflowPanel.workflowSaveCandidatesByRunId, workflowRunByToolCallId: workflowPanel.workflowRunByToolCallId, workflowRunByRunId: workflowPanel.workflowRunByRunId, workflowRunPendingQuestionsByRunId: workflowPanel.workflowRunPendingQuestionsByRunId, workflowGraphByToolCallId: workflowPanel.workflowGraphByToolCallId, workflowFillGraphByRunId: workflowPanel.workflowFillGraphByRunId, workflowDraftByToolCallId: workflowPanel.workflowDraftByToolCallId, workspaceFileRewindEnabled, fileRewindLockedHint, handleFetchFileChanges, handlePreviewFileRewind, handleApplyFileRewind, attachmentRead, attachmentReadRange });
  const { binding: prewarmBinding, waitForSession: waitForDraftSession } = useDraftSessionPrewarm({ enabled: sessionId === null && draftAgentStartupAllowed && !recoveringDraft && !draftWorktreeEnabled, workspaceKey, paneId, invalidationVersion: draftRuntimeInvalidationVersion, transportIdentity: layer, dispatchCommand, resolveInitialConfig: resolveInitialDraftConfig });
  const prewarmBindingRef = useRef(prewarmBinding);
  prewarmBindingRef.current = prewarmBinding;
  const prewarmSessionId = prewarmBinding?.sessionId ?? null;
  const { rebuilding: draftRuntimeRebuilding } = useDraftRuntimeRebuildGate({ enabled: sessionId === null, onRuntimeRestart, onRuntimeLifecycle, prewarmSessionId, workspaceIdentity, workspacePath });
  const ensureDraftPrewarmConfigBeforeSendRef = useRef<(targetSessionId: string) => Promise<void>>(async () => undefined);
  const effectiveSessionId = sessionId ?? recoveringDraft?.sessionId ?? prewarmSessionId;
  const { pluginUiRuntimeReady, pluginUiUploadAttachment } = useSessionPluginUi({ paneId, sessionId, effectiveSessionId, rootSessionId, workspacePath, workspaceIdentity, remoteSessionId, readOnly, selectionSideChat, focused, lease, snapshot, prewarmBinding, draftConfig, draftRuntimeInvalidationVersion, observeDraftPermissionGrant, attachmentPut });
  useDraftRecoveryEffect({ recoveringDraft, remoteAvailable, layer, handleDraftSessionCreated, newTaskComposerScope, workspacePath, workspaceIdentity, setResolvedDraftCommand });
  const { showModelChangeNotice, onlineModelTransitionHandlerRef } = useModelChangeNotice({ sessionId, effectiveSessionId, focused, provider, workspacePath, workspaceIdentity, workspaceKey, modelSelectionView, intl });
  const recoverableCommands = usePendingCommandRecovery({ layer, sessionId: effectiveSessionId, snapshot, status: state.status, subscriptionId: state.subscriptionId, workspacePath, workspaceIdentity });
  useSessionLeaseLifecycleEffects({ layer, sessionId, effectiveSessionId, lease, setLease, snapshot, planDirectoryRevision: state.planDirectoryRevision, prewarmBinding, status: state.status, lastError: state.lastError, selectionSideChat, onSelectionSideChatUnavailable, onlineModelTransitionHandlerRef });
  const { settleCurrentQueueInputs, dispatchSlashCommand } = useSlashCommandDispatch({ snapshotRef, dispatchCommand, intl });
  const { captureHighspeedPaneOrigin, prepareHighspeedTurnFrom } = useHighspeedTurnPreparer({ workspacePath, workspaceIdentity, sessionIdRef, snapshotRef, paneBindingRef, draftConfigRef, resolveInitialDraftConfig, highspeedCardService, usageStatsService, presentedHighspeedCardIdRef: highspeed.presentedHighspeedCardIdRef, setHighspeedActivationCardId: highspeed.setHighspeedActivationCardId, setActiveHighspeedCard: highspeed.setActiveHighspeedCard });
  const sendFlow = useSessionSendFlow({ sessionId, workspaceKey, workspacePath, workspaceIdentity, snapshotRef, blockingInteractionIdRef: presentation.blockingInteractionIdRef, prewarmBindingRef, ensureDraftPrewarmConfigBeforeSendRef, timelineScrollToBottomRef, configCommandBarrier, conversationTelemetry, baseWorkspaceServices, dispatchCommand, dispatchSlashCommand, settleCurrentQueueInputs, recommendStartPlan, captureAcceptedModelSelection, resolveInitialDraftConfig, createSubmissionFromComposer, draftProjectReady, ensureDraftModelReadyForSend: readiness.ensureReadyForSend, markDraftProviderNotReady: readiness.markProviderNotReady, waitForDraftSession, availableSelectionSideSlashCommandNames: selectionSideAndSlash.availableSelectionSideSlashCommandNames, appSlashCommands: selectionSideAndSlash.appSlashCommands, handleDraftSessionCreated, reportDraftCreated, handleOpenSelectionSideConversationWithPrompt: selectionSideAndSlash.handleOpenSelectionSideConversationWithPrompt, invalidateActiveHighspeedCard: highspeed.invalidateActiveHighspeedCard, captureHighspeedPaneOrigin, prepareHighspeedTurnFrom, viewWorktreeCreation, setSendSubmissionError, intl });
  const handleComposerDraftStateChange = useCallback((draftState: { hasContent: boolean; busy: boolean }) => { composerDraftStateRef.current = draftState; }, []);
  const handleComposerTextChange = useCallback((text: string) => { composerTextRef.current = text; }, []);
  const turnActions = useSessionTurnActions({ sessionId, workspacePath, workspaceIdentity, snapshotRef, appSlashCommands: selectionSideAndSlash.appSlashCommands, availableSelectionSideSlashCommandNames: selectionSideAndSlash.availableSelectionSideSlashCommandNames, baseWorkspaceServices, captureHighspeedPaneOrigin, conversationTelemetry, dispatchCommand, focusTimelineToLatest: sendFlow.focusTimelineToLatest, intl, modelSelectionView, onOpenSelectionSideChat, onSessionCreated, platform, prepareHighspeedTurnFrom, recommendStartPlan, selectionSideChatKey, viewWorktreeCreation });
  const composerEditRouting = useComposerEditRouting({ sessionId, workspacePath, workspaceIdentity, workspaceKey, remoteSessionId, snapshot, snapshotRef, composerDraftStateRef, composerTextRef, draftConfigRef, keepEditConfigOnExit, restoreRecalledComposerDraft, runtimeReady, attachmentRead, dispatchCommand, createSubmissionFromComposer, focusTimelineToLatest: sendFlow.focusTimelineToLatest, handleEdit: turnActions.handleEdit, onOpenSelectionSideChat, blockingInteractionIdRef: presentation.blockingInteractionIdRef, handleOpenSelectionSideConversationWithPrompt: selectionSideAndSlash.handleOpenSelectionSideConversationWithPrompt, sendComposerText: sendFlow.sendComposerText, directSteerTarget: directSteer.directSteerTarget, handleSendDirectWorkerSteer: directSteer.handleSendDirectWorkerSteer, setComposerEditSubmitRequest, intl, onExternalRefillText: handleExternalRefillText });
  sendTextRef.current = composerEditRouting.handleSendText;
  const modelAndConfig = useSessionModelAndConfig({ sessionId, prewarmSessionId, workspaceKey, workspacePath, workspaceIdentity, provider, appFollowupMode, snapshotSessionId, snapshotFollowupMode, snapshotRevision, snapshotRef, prewarmBindingRef, configCommandBarrier, dispatchCommand, draftConfigRef, activeHighspeedCard: highspeed.activeHighspeedCard, handleDraftSelectModel, handleDraftSelectThought, handleDraftSwitchMode, modelSelectionDisplayView, modelSelectionView, showModelChangeNotice, zcodeSessionService, zcodeTaskService, intl, onConfigError: externalComposer?.onConfigError, waitForDraftSession });
  ensureDraftPrewarmConfigBeforeSendRef.current = modelAndConfig.ensureDraftPrewarmConfigBeforeSend;
  const runtimeControls = useSessionRuntimeControls({ paneRef, sessionId, snapshot, snapshotRef, lease, lifecycleState: state.lifecycle?.state, loadingOlder: state.loadingOlder, subscriptionId: state.subscriptionId, focused, readOnly, allowEscapeStopOutsidePane, blockingInteractionId: presentation.blockingInteractionId, workspacePath, workspaceIdentity, provider, shareActive: share.shareActive, shareHydratedSessionRef: share.shareHydratedSessionRef, conversationTelemetry, createSubmissionFromComposer, dispatchCommand, dispatchSlashCommand, confirmLifecycleRecovery, zcodeTaskService, intl });
  const connecting = sessionId !== null && (snapshot === null || (state.status === "connecting" && !snapshot.runtimeInitialization));
  const errored = sessionId !== null && state.status === "error";
  const runtimeOffline = sessionId !== null && snapshot !== null && state.status !== "live";
  const runtimeExitNotice = useAgentRuntimeExitNotice({ workspacePath, workspaceIdentity });
  const runtimeExitBanner = runtimeExitNotice.exit ? <AgentRuntimeExitBanner exit={runtimeExitNotice.exit} onDismiss={runtimeExitNotice.dismiss} /> : null;
  useSessionSubscriptionErrorTelemetry({ supervisor: conversationTelemetry, sessionId, lastError: state.lastError, visible: errored && telemetryVisible && conversationTelemetryForegroundEnabled });
  const retryActionsEnabled = runtimeReady && !readOnly && !selectionSideChat && Boolean(sessionId);
  const forkActionsEnabled = runtimeReady && !readOnly && !selectionSideChat && Boolean(sessionId) && snapshot?.availability.fork.allowed !== false;
  const forkToWorktreeSupport = useWorktreeSupport(workspacePath, workspaceIdentity, forkActionsEnabled && !compactForRemoteControl);
  const selectionCommentSupported = useSelectionCommentSupport(workspacePath, workspaceIdentity, Boolean(sessionId) && !readOnly && !isMobileTextInputViewport);
  const forkDestinationValue = useMemo(() => ({ forkToWorktree: forkToWorktreeSupport.visible ? turnActions.handleForkToWorktree : null, available: forkToWorktreeSupport.available, inWorktree: Boolean(sessionWorktreeRoot) }), [forkToWorktreeSupport.available, forkToWorktreeSupport.visible, turnActions.handleForkToWorktree, sessionWorktreeRoot]);
  const editActionsEnabled = runtimeReady && !readOnly && !selectionSideChat && Boolean(sessionId);
  const isDraft = sessionId === null;
  const timelineSnapshot = !isDraft && (lease === null || sessionLeaseReady) && snapshot?.sessionId === sessionId ? snapshot : null;
  const timelineRows = timelineSnapshot ? (state.editPresentation?.rows ?? timelineSnapshot.rows) : null;
  const finishWorktreeHandoff = useZCodeSessionStore((store) => store.finishWorktreeHandoff);
  const timelineHasRows = (timelineRows?.totalCount ?? 0) > 0;
  useEffect(() => { if (sessionId && (timelineHasRows || errored)) finishWorktreeHandoff(workspacePath, sessionId, workspaceIdentity); }, [errored, finishWorktreeHandoff, sessionId, timelineHasRows, workspaceIdentity, workspacePath]);
  const importedShareState = useImportedConversationShare({ sessionId, snapshot, workspacePath, workspaceIdentity, compactForRemoteControl, conversationShareService, locale, onOpenBrowserUrl, timelineBottomRequest, timelineScrollToBottomRef });
  const initialDraftConfigForDiagnostics = isDraft ? resolveInitialDraftConfig() : undefined;
  const subagents = snapshot?.subagents ?? EMPTY_SUBAGENT_PROJECTION;
  const panelPendingSubagentStops = useSubagentStopReconcile({ sessionId, rootSessionId, subagents, pendingSubagentStopsRef: subagentStops.pendingSubagentStopsRef, pendingSubagentStops: subagentStops.pendingSubagentStops, setPendingSubagentStops: subagentStops.setPendingSubagentStops, onSyncSubagentSessionTabs });
  useEffect(() => { if (!selectionSideChat || !sessionId) return; setSelectionSideChatBlocked(sessionId, presentation.sideChatBlockedByInteraction); return () => setSelectionSideChatBlocked(sessionId, false); }, [selectionSideChat, sessionId, presentation.sideChatBlockedByInteraction]);
  const isOfficeMode = useIsOfficeMode();
  const errorBanner = useComposerErrorBanner({ sessionId, isDraft, isRunning: presentation.isRunning, retryActionsEnabled, snapshot, snapshotRef, rowsPartition, draftModelProviderId: draftConfig.modelSelection?.providerId ?? null, draftModelId: draftConfig.modelSelection?.modelId ?? null, workspaceIdentity, usageStatsService: baseWorkspaceServices.usageStatsService, dismissedErrorKeys, setDismissedErrorKeys, draftModelReadinessError: readiness.error, dismissDraftModelReadinessError: readiness.dismissError, sendSubmissionError, setSendSubmissionError, sessionModelUnavailable, dismissedModelUnavailableKey, setDismissedModelUnavailableKey, handleEdit: turnActions.handleEdit, openSettingsTab, codingPlanUpgradeDialog, providerFamilyDomain: sharedSettings?.providerFamilyDomain, intl });
  const shareActions = useConversationShareActions({ sessionId, snapshot, workspacePath, workspaceIdentity, remoteSessionId, conversationShareService, intl, locale, onOpenBrowserUrl, shareDraft: share.shareDraft, shareTitle: share.shareTitle, shareDisclosureAccepted: share.shareDisclosureAccepted, sharePublishing: share.sharePublishing, publishedShareUrl: share.publishedShareUrl, shareError: share.shareError, shareSelectionPanelVisible: share.shareSelectionPanelVisible, sharePreflight: share.sharePreflight, sharePreflightMetaRef: share.sharePreflightMetaRef, closeShare: share.closeShare, updateShareDockState: share.updateShareDockState, confirmShareSelection: share.confirmShareSelection, beginShareSelection: share.beginShareSelection, toggleShareRow: share.toggleShareRow, deselectShareProductTurn: share.deselectShareProductTurn, setShareAccessMode: share.setShareAccessMode, setShareTtlMs: share.setShareTtlMs, timelineScrollToQueryRef });
  const pendingRecovery = useSessionPendingRecovery({ recoverableCommands, dispatchCommand, handleDraftSessionCreated, workspaceKey });
  const sharePreflightContent = useMemo(() => <ConversationSharePreflightStatus preflight={share.sharePreflight} onDeselectTurn={shareActions.handleDeselectShareTurn} onRetryPreflight={share.retrySharePreflight} />, [share.sharePreflight, shareActions.handleDeselectShareTurn, share.retrySharePreflight]);
  const { agents: presentationAgents } = useSubagents(workspacePath, ZCODE_AGENT_PROVIDER, workspaceIdentity);
  const agentPresentationCapabilities = useMemo(() => createAgentPresentationCapabilities(presentationAgents), [presentationAgents]);

  const submitExternalBase = composerEditRouting.handleSendText;
  const settleExternalEdit = composerEditRouting.handleComposerSubmissionSettled;
  const submitExternal = useCallback<
    ReturnType<typeof useComposerEditRouting>["handleSendText"]
  >(
    async (text, options) => {
      const editSession = sessionId
        ? getComposerEditSession(composerEditSessionKey(workspaceKey, sessionId))
        : undefined;
      const result = await submitExternalBase(text, options);
      // 外部 composer 没有内部 ConversationComposer 订阅提交结算，需在此显式结束编辑态并退出 edit scope。
      if (result === "sent" && editSession) {
        settleExternalEdit(editSession.scopeId);
      }
      return result;
    },
    [sessionId, settleExternalEdit, submitExternalBase, workspaceKey],
  );
  const cancelExternalEdit = composerEditRouting.composerEdit.cancelEdit;
  useImperativeHandle(
    externalComposer?.commands,
    () => ({
      prepareSession: async () => sessionId ?? (await waitForDraftSession())?.sessionId ?? null,
      submit: submitExternal,
      cancelEdit: cancelExternalEdit,
    }),
    [cancelExternalEdit, sessionId, submitExternal, waitForDraftSession],
  );
  const externalOnEditStateChange = externalComposer?.onEditStateChange;
  const externalEditSession = composerEditRouting.composerEdit.editSession;
  const externalEditInvalidReason = composerEditRouting.composerEdit.invalidReason;
  useEffect(() => {
    if (!externalOnEditStateChange) return;
    if (!externalEditSession) {
      externalOnEditStateChange(null);
      return;
    }
    externalOnEditStateChange({
      kind: externalEditSession.target.kind,
      text: externalEditSession.loadedText,
      attachments: externalEditSession.loadedAttachments ?? [],
      invalidReason: externalEditInvalidReason,
      scopeId: externalEditSession.scopeId,
      focusRequest: externalEditSession.focusRequest,
    });
  }, [externalEditInvalidReason, externalEditSession, externalOnEditStateChange]);

  return buildSessionPaneView({
    externalComposer,
    paneId, paneRef, sessionId, effectiveSessionId, rootSessionId, workspacePath, workspaceIdentity,
    workspaceKey, remoteSessionId, isDesktop, compactForRemoteControl, provider, focused, readOnly,
    readOnlyReason, subagentSidePane, selectionSideChat, telemetryVisible, conversationTelemetryForegroundEnabled,
    isDraft, isOfficeMode, proactiveSuggestionsEnabled: sharedSettings?.proactiveSuggestionsEnabled === true,
    connecting, errored, runtimeReady, runtimeOffline, remoteAvailable, draftRuntimeRebuilding,
    draftProjectReady, composerSubmissionReady, recoveringDraft, sessionCwd, sessionWorktreeRoot,
    latestFileChangesAssistantText, initialDraftConfigForDiagnostics, subagents, panelPendingSubagentStops,
    snapshot, timelineSnapshot, timelineRows, timelineScrollMemoryKey, timelineScrollToBottomRef,
    timelineScrollToQueryRef, conversationLayoutContainerRef, state, lease, rowContext, forkActionsEnabled,
    retryActionsEnabled, editActionsEnabled, forkDestinationValue, selectionCommentSupported,
    selectionSideActionBlocked, pluginReferenceIconsEnabled, pluginUiRuntimeReady, pluginUiUploadAttachment,
    agentPresentationCapabilities, effectiveDropTargetController, handleDropTargetControllerChange,
    onClosePane, workspaceBadge, draftComposerHeader, runtimeExitBanner, composerTextInsertRequest,
    handleExternalTextInsertApplied, handleComposerDraftStateChange, handleComposerTextChange,
    handleCancelBackgroundWork, composerEditScopeId, composerEditSubmitRequest, newTaskComposerScope,
    draftConfigControl, modelSelectionDisplayView, createSubmissionFromComposer, modelGuide,
    readPlanIdentitySnapshot, attachmentPut, onRuntimeRestart, onRuntimeLifecycle, resolveRecentScope,
    billingDiscount, codingPlanUpgradeDialog, theme, codePreviewSettings, locale, intl,
    isMobileTextInputViewport, conversationFindQuery, conversationFindActiveIndex,
    conversationFindNavigationRequestId, onConversationFindMatchStateChange, searchResultHighlightRequest,
    onSearchResultHighlightDone, onOpenBrowserUrl, onOpenAutomationsMain, onOpenCodeViewer, onOpenFileLink,
    onOpenBackgroundBash, onOpenSubagentSession, onOpenSubagentDirectory, onOpenWorkflowRun,
    onOpenWorkflowRunDirectory, onOpenAttachmentPreview, sharePreflightContent, presentation, share,
    shareActions, highspeed, workflowPanel, selectionSideAndSlash, subagentStops, directSteer, sendFlow,
    turnActions, composerEditRouting, modelAndConfig, runtimeControls, importedShareState, errorBanner,
    pendingRecovery,
  });
}
