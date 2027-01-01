import type { ReactNode } from "react";
import type { HighspeedCardSnapshot, ZCodeProvider } from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type { ChatErrorBannerModelConfigTarget } from "@/ChatErrorBanner.js";
import {
  ComposerEditBar,
  composerEditSessionKey,
  useComposerEditStore,
  type useComposerEditMode,
} from "@/composer-edit-mode/index.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { OpenAttachmentPreviewSideTabRequest } from "@/lib/workspaceSidePane.js";
import type { ZCodeUiError } from "@/lib/zcodeUiError.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { composerScopeKey, type resolveComposerScope } from "@/v4/composer/composerDraftStore.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import type { RegisterConversationDropTarget } from "@/v4/composer/conversationDropTarget.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";
import {
  ConversationComposer,
  type ConversationComposerSendOptions,
  type ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import { ConversationQueuePanel } from "@/v4/ConversationQueuePanel.js";
import type { ConversationLatestTurnSummary } from "@/v4/conversationTimelineLiveTail.js";
import type { DirectWorkerSteerBannerState } from "@/v4/directWorkerSteerView.js";
import { requiresAcceptedInputProjection } from "@/v4/conversationProjectionStore.js";
import type { useConversationProjection } from "@/v4/useConversationProjection.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";

export interface BuildSessionComposerArgs {
  sessionId: string | null;
  effectiveSessionId: string | null;
  isDraft: boolean;
  readOnly: boolean;
  showQuotaBanner: boolean;
  isFloatingPresentation: boolean;
  statusCapsules: ReactNode;
  blockingInteractionId: string | null;
  blockingInteractionCollapsed: boolean;
  visibleQueue: ConversationSnapshot["queue"] | undefined;
  handleDeleteQueueItem: (queueItemId: string) => void;
  composerEdit: ReturnType<typeof useComposerEditMode>;
  handleSendQueuedNow: (queueItemId: string) => void;
  handleReorderQueueItem: (queueItemId: string, beforeQueueItemId: string | null) => void;
  handleResumeQueue: () => Promise<void>;
  directSteerBanner: DirectWorkerSteerBannerState | null;
  snapshot: ConversationSnapshot | null;
  state: ReturnType<typeof useConversationProjection>;
  selectionCommentSupported: boolean;
  draftConfigControl: ReturnType<typeof useDraftConfigControl>;
  newTaskComposerScope: ReturnType<typeof resolveComposerScope>;
  modelSelectionPending: boolean;
  draftProjectReady: boolean;
  composerSubmissionReady: boolean;
  runtimeReady: boolean;
  recoveringDraft: unknown;
  createSubmissionFromComposer: () => ComposerSubmissionConfig | null;
  draftComposerHeader: ReactNode;
  floatingTurnRunning: boolean;
  floatingLatestTurnSummary: ConversationLatestTurnSummary | null;
  focused: boolean;
  composerTextInsertRequest: { requestId: number; text: string } | null;
  handleExternalTextInsertApplied: (requestId: number) => void;
  ownsComposerKeyboardShortcut: (event: KeyboardEvent) => boolean;
  connecting: boolean;
  draftRuntimeRebuilding: boolean;
  quotaBlocksSubmit: boolean;
  compactForRemoteControl: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  sessionWorktreeRoot: string | null | undefined;
  sessionCwd: string;
  remoteSessionId?: string | null;
  modelSelectionDisplayView: ModelSelectionView | null | undefined;
  attachmentPut: ReturnType<typeof useV4Conversation>["attachmentPut"];
  onRuntimeRestart: ReturnType<typeof useV4Conversation>["onRuntimeRestart"];
  onRuntimeLifecycle: ReturnType<typeof useV4Conversation>["onRuntimeLifecycle"];
  provider?: ZCodeProvider;
  telemetryVisible: boolean;
  conversationTelemetryForegroundEnabled: boolean;
  readPlanIdentitySnapshot: Parameters<typeof ConversationComposer>[0]["readPlanIdentitySnapshot"];
  handleSendText: (
    text: string,
    options?: ConversationComposerSendOptions,
  ) => Promise<ConversationComposerSendResult>;
  activeHighspeedCard: HighspeedCardSnapshot | null;
  highspeedActivationCardId: string | null;
  handleHighspeedActivationApplied: (cardId: string) => void;
  handleComposerDraftStateChange: (state: { hasContent: boolean; busy: boolean }) => void;
  handleComposerTextChange: (text: string) => void;
  handleComposerSubmissionSettled: (scopeId: string) => void;
  composerEditScopeId: string | undefined;
  composerEditSubmitRequest: number;
  handleStopFromButton: () => void;
  handleSelectModel: (
    modelProvider: string,
    model: string,
    sourceModel: ModelSelectionSource | null,
    reasoningLevel?: string,
  ) => Promise<void>;
  handleSelectThought: (
    thought: string,
    modelContext: { provider: string; model: string },
  ) => Promise<void>;
  handleSwitchMode: (mode: string) => void;
  handleRecoverCustomModelSelection: (
    value: string,
    sourceModel: ModelSelectionSource | null,
  ) => Promise<void>;
  handleSendCompressionCommand: (command: string) => void;
  modelGuide: Parameters<typeof ConversationComposer>[0]["modelGuide"];
  composerError: ZCodeUiError | null;
  handleDismissComposerError: () => void;
  handleRetrySubscribe: () => void;
  retryConfigReadEnabled: boolean;
  handleRetryConfigRead: () => void;
  handleOpenModelSettings: () => void;
  handleOpenModelUpgrade: () => void;
  modelConfigTarget: ChatErrorBannerModelConfigTarget;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenAttachmentPreview?: unknown;
  handleOpenAttachmentPreview: (request: OpenAttachmentPreviewSideTabRequest) => void;
  selectionSideChat: boolean;
  appSlashCommands: AppSlashCommand[] | undefined;
  handleDropTargetControllerChange: RegisterConversationDropTarget;
  /** 外部 composer 模式：队列直接挂在抽屉底部，不带衔接内部 Composer 的负边距。 */
  queueStandalone?: boolean;
}

export function buildSessionComposer(args: BuildSessionComposerArgs): {
  queueNode: ReactNode;
  composerNode: ReactNode;
} {
  const {
    sessionId,
    effectiveSessionId,
    isDraft,
    readOnly,
    showQuotaBanner,
    isFloatingPresentation,
    statusCapsules,
    blockingInteractionId,
    blockingInteractionCollapsed,
    visibleQueue,
    handleDeleteQueueItem,
    composerEdit,
    handleSendQueuedNow,
    handleReorderQueueItem,
    handleResumeQueue,
    directSteerBanner,
    snapshot,
    state,
    selectionCommentSupported,
    draftConfigControl,
    newTaskComposerScope,
    modelSelectionPending,
    draftProjectReady,
    composerSubmissionReady,
    runtimeReady,
    recoveringDraft,
    createSubmissionFromComposer,
    draftComposerHeader,
    floatingTurnRunning,
    floatingLatestTurnSummary,
    focused,
    composerTextInsertRequest,
    handleExternalTextInsertApplied,
    ownsComposerKeyboardShortcut,
    connecting,
    draftRuntimeRebuilding,
    quotaBlocksSubmit,
    compactForRemoteControl,
    workspacePath,
    workspaceIdentity,
    workspaceKey,
    sessionWorktreeRoot,
    sessionCwd,
    remoteSessionId,
    modelSelectionDisplayView,
    attachmentPut,
    onRuntimeRestart,
    onRuntimeLifecycle,
    provider,
    telemetryVisible,
    conversationTelemetryForegroundEnabled,
    readPlanIdentitySnapshot,
    handleSendText,
    activeHighspeedCard,
    highspeedActivationCardId,
    handleHighspeedActivationApplied,
    handleComposerDraftStateChange,
    handleComposerTextChange,
    handleComposerSubmissionSettled,
    composerEditScopeId,
    composerEditSubmitRequest,
    handleStopFromButton,
    handleSelectModel,
    handleSelectThought,
    handleSwitchMode,
    handleRecoverCustomModelSelection,
    handleSendCompressionCommand,
    modelGuide,
    composerError,
    handleDismissComposerError,
    handleRetrySubscribe,
    retryConfigReadEnabled,
    handleRetryConfigRead,
    handleOpenModelSettings,
    handleOpenModelUpgrade,
    modelConfigTarget,
    onOpenCodeViewer,
    onOpenAttachmentPreview,
    handleOpenAttachmentPreview,
    selectionSideChat,
    appSlashCommands,
    handleDropTargetControllerChange,
    queueStandalone,
  } = args;

  const queueNode =
    sessionId && visibleQueue && visibleQueue.items.length > 0 ? (
      <ConversationQueuePanel
        key="conversation-queue"
        queue={visibleQueue}
        standalone={queueStandalone === true}
        onDeleteItem={handleDeleteQueueItem}
        onEditItem={composerEdit.beginQueueItemEdit}
        pendingEditQueueItemId={composerEdit.pendingLockQueueItemId}
        editorId={composerEdit.editorId}
        activeEditQueueItemId={
          composerEdit.editSession?.target.kind === "queueItem"
            ? composerEdit.editSession.target.queueItemId
            : null
        }
        activeEditLockConfirmed={composerEdit.editSession?.lockConfirmed ?? false}
        onReleaseEditLock={composerEdit.releaseQueueItemEditLock}
        onFocusEditInComposer={composerEdit.requestEditFocus}
        onSendNow={handleSendQueuedNow}
        onMoveItem={handleReorderQueueItem}
        onResume={handleResumeQueue}
      />
    ) : null;

  const composerNode = readOnly ? null : (
    <ConversationComposer
      // 浮窗复用同一会话，只隐藏状态栏投影，不清理快照。
      statusContent={showQuotaBanner || isFloatingPresentation ? null : statusCapsules}
      queueContent={blockingInteractionId ? null : queueNode}
      directSteer={readOnly ? null : directSteerBanner}
      key="conversation-composer"
      // Snapshot 仍服务用量、路由与运行态；工具栏的 mode/model 只读下方 Composer Draft。
      snapshot={snapshot}
      inputPending={state.optimisticCommands.some((command) =>
        requiresAcceptedInputProjection(command.type),
      )}
      lifecycle={state.lifecycle}
      sessionId={sessionId}
      selectionCommentEnabled={selectionCommentSupported}
      // 草稿 taskId 仍为 null，但 prewarm 已经拥有独立 AgentRuntime。
      // 只给 Skill catalog 下发 effective id，避免 UI 扫到 prewarm runtime 尚未加载的新 Skill。
      skillCatalogSessionId={effectiveSessionId}
      pluginUiSessionId={effectiveSessionId}
      draftMode={isDraft}
      draftConfig={draftConfigControl.draftConfig}
      composerDraft={draftConfigControl.composerDraft}
      composerDraftScopeToken={draftConfigControl.composerDraftScopeToken}
      rootDraftScopeKey={composerScopeKey(newTaskComposerScope)}
      replaceComposerDraft={draftConfigControl.replaceComposerDraft}
      modelSelectionPending={modelSelectionPending}
      submissionReady={
        draftProjectReady &&
        composerSubmissionReady &&
        runtimeReady &&
        !recoveringDraft &&
        !modelSelectionPending
      }
      stageComposerContent={draftConfigControl.stageComposerContent}
      captureComposerContentLifecycleCommit={
        draftConfigControl.captureComposerContentLifecycleCommit
      }
      captureComposerSubmissionDraftTransaction={
        draftConfigControl.captureComposerSubmissionDraftTransaction
      }
      updateComposerContent={draftConfigControl.updateComposerContent}
      persistComposerContent={draftConfigControl.persistComposerContent}
      createSubmissionFromComposer={createSubmissionFromComposer}
      telemetryDraftConfig={draftConfigControl.draftConfig}
      // 完整视图浮窗默认是一条输入框：草稿项目栏不进入浮窗，切到对话 tab 再选择项目。
      contextHeader={isDraft && !isFloatingPresentation ? draftComposerHeader : undefined}
      centered={isDraft}
      layout={isFloatingPresentation ? "inline" : "stacked"}
      workingDurationMs={
        floatingTurnRunning ? floatingLatestTurnSummary?.workDurationMs : undefined
      }
      // 挂起交互期间主输入框保持可见可用（渲染在弹窗下方）：普通新消息会取消挂起项并立即处理，
      // 不再要求用户先手动收起弹窗才能输入新指令。
      blockingRequestId={null}
      verifyModeActive={blockingInteractionCollapsed}
      pendingInteractionActive={Boolean(blockingInteractionId)}
      listenAddToChatEvents={focused}
      externalTextInsertRequest={focused && sessionId === null ? composerTextInsertRequest : null}
      onExternalTextInsertApplied={handleExternalTextInsertApplied}
      autoFocusEnabled={focused}
      ownsKeyboardShortcut={ownsComposerKeyboardShortcut}
      disabled={
        connecting ||
        draftRuntimeRebuilding ||
        composerEdit.pendingLockQueueItemId !== null ||
        quotaBlocksSubmit
      }
      isWebRemoteControl={compactForRemoteControl}
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      worktreeCwd={sessionWorktreeRoot ? sessionCwd : undefined}
      remoteSessionId={remoteSessionId ?? undefined}
      modelSelectionView={modelSelectionDisplayView}
      modelSelectionState={draftConfigControl.modelSelectionRead.state}
      modelSelectionReload={draftConfigControl.modelSelectionRead.reload}
      modelSelectionRefresh={draftConfigControl.modelSelectionRead.refresh}
      attachmentSessionId={effectiveSessionId}
      attachmentPut={attachmentPut}
      onRuntimeRestart={onRuntimeRestart}
      onRuntimeLifecycle={onRuntimeLifecycle}
      provider={provider}
      telemetryVisible={telemetryVisible && conversationTelemetryForegroundEnabled}
      readPlanIdentitySnapshot={readPlanIdentitySnapshot}
      onSendText={handleSendText}
      highspeedCard={activeHighspeedCard}
      highspeedActivationCardId={highspeedActivationCardId}
      onHighspeedActivationApplied={handleHighspeedActivationApplied}
      onDraftStateChange={handleComposerDraftStateChange}
      onTextChange={handleComposerTextChange}
      onSubmissionSettled={handleComposerSubmissionSettled}
      draftScopeId={composerEditScopeId}
      // 负数用于区分普通草稿回填和编辑态占位点击；两者都是显式聚焦（含手机 Web）。
      editFocusRequest={composerEdit.editSession?.focusRequest ?? -composerEdit.refillFocusRequest}
      editSubmitRequest={composerEditSubmitRequest}
      editBar={
        composerEdit.editSession ? (
          <ComposerEditBar
            target={composerEdit.editSession.target}
            invalidReason={composerEdit.invalidReason}
            workspaceRewind={composerEdit.editSession.workspaceRewind}
            submitting={state.optimisticCommands.some(
              (command) => command.type === "editUserQuery" || command.type === "editQueueItem",
            )}
            rewindSelected={composerEdit.editSession.rewindSelected === true}
            onRewindChange={(rewindSelected) => {
              if (sessionId) {
                useComposerEditStore
                  .getState()
                  .update(composerEditSessionKey(workspaceKey, sessionId), { rewindSelected });
              }
            }}
            onCancel={composerEdit.cancelEdit}
          />
        ) : undefined
      }
      onStop={handleStopFromButton}
      onSelectModel={handleSelectModel}
      onSelectThought={handleSelectThought}
      onSwitchMode={handleSwitchMode}
      onRecoverCustomModelSelection={handleRecoverCustomModelSelection}
      onSendCompressionCommand={handleSendCompressionCommand}
      modelGuide={modelGuide}
      error={composerError}
      onDismissError={handleDismissComposerError}
      onRetryInitialization={handleRetrySubscribe}
      onRetryError={retryConfigReadEnabled ? handleRetryConfigRead : undefined}
      onOpenModelSettings={handleOpenModelSettings}
      onOpenModelUpgrade={handleOpenModelUpgrade}
      modelConfigTarget={modelConfigTarget}
      onOpenCodeViewer={onOpenCodeViewer}
      onOpenAttachmentPreview={onOpenAttachmentPreview ? handleOpenAttachmentPreview : undefined}
      suppressGoalCommands={selectionSideChat}
      appSlashCommands={appSlashCommands}
      onDropTargetControllerChange={handleDropTargetControllerChange}
    />
  );

  return { queueNode, composerNode };
}
