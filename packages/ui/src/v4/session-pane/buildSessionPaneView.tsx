import { useState } from "react";
import { createPortal } from "react-dom";
import { Square } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useSessionOutputSpeed } from "@/chat-input-toolbar/sessionOutputSpeed.js";
import {
  V4ComposerModeSwitch,
  V4ComposerModelControls,
  type V4ComposerToolbarProps,
} from "@/v4/composer/V4ComposerToolbar.js";
import {
  resolveV4ComposerConfigPickerState,
  type V4ComposerConfigPicker,
} from "@/v4/composer/configPickerState.js";
import type { SessionPaneProps } from "@/v4/SessionPane.js";
import type { MutableRefObject, ReactNode } from "react";
import type { ModelSelectionView } from "@zcode/services";
import type { ZCodeProvider } from "@zcode/shared";
import type { ConversationRowTarget, ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type { useCodingPlanBillingDiscountFromService } from "@/CodingPlanBillingDiscount.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import type {
  OpenBackgroundBashSideTabRequest,
  OpenScopedSubagentDirectorySideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
} from "@/lib/workspaceSidePane.js";
import type { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { useOptionalCodingPlanUpgradeDialog } from "@/settings/CodingPlanUpgradeDialogProvider.js";
import type { resolveComposerScope } from "@/v4/composer/composerDraftStore.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import type {
  ConversationDropTargetController,
  RegisterConversationDropTarget,
} from "@/v4/composer/conversationDropTarget.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import type { ConversationComposer } from "@/v4/ConversationComposer.js";
import type { PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import type {
  ChatSearchResultHighlightRequest,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import { projectPendingGuideQueue } from "@/v4/pendingGuideProjection.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import type { useConversationProjection } from "@/v4/useConversationProjection.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import type { createAgentPresentationCapabilities, SessionPaneIntl } from "./helpers.js";
import type { useComposerEditRouting } from "./useComposerEditRouting.js";
import type { useComposerErrorBanner } from "./useComposerErrorBanner.js";
import type { useConversationShareActions } from "./useConversationShareActions.js";
import type { useConversationSharePreflight } from "./useConversationSharePreflight.js";
import type { useDirectWorkerSteer } from "./useDirectWorkerSteer.js";
import type { useImportedConversationShare } from "./useImportedConversationShare.js";
import type { usePendingSubagentStops } from "./usePendingSubagentStops.js";
import type { useSelectionSideAndSlash } from "./useSelectionSideAndSlash.js";
import type { useSessionHighspeed } from "./useSessionHighspeed.js";
import type { useSessionModelAndConfig } from "./useSessionModelAndConfig.js";
import type { useSessionPendingRecovery } from "./useSessionPendingRecovery.js";
import type { useSessionPresentationState } from "./useSessionPresentationState.js";
import type { useSessionRuntimeControls } from "./useSessionRuntimeControls.js";
import type { useSessionSendFlow } from "./useSessionSendFlow.js";
import type { useSessionTurnActions } from "./useSessionTurnActions.js";
import type { useWorkflowPanelAndOpeners } from "./useWorkflowPanelAndOpeners.js";
import { buildSessionBottomDock } from "./buildSessionBottomDock.js";
import { buildSessionComposer } from "./buildSessionComposer.js";
import { buildSessionPaneContent } from "./buildSessionPaneContent.js";
import { buildSessionStatusPanel } from "./buildSessionStatusPanel.js";
import { buildSharePopoverContent } from "./buildSharePopoverContent.js";
import { SubagentSidePaneFooter } from "./SubagentSidePaneFooter.js";

export interface BuildSessionPaneViewArgs {
  externalComposer?: SessionPaneProps["externalComposer"];
  paneId: string;
  paneRef: MutableRefObject<HTMLDivElement | null>;
  sessionId: string | null;
  effectiveSessionId: string | null;
  rootSessionId?: string;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  remoteSessionId?: string | null;
  isDesktop: boolean;
  compactForRemoteControl: boolean;
  provider?: ZCodeProvider;
  focused: boolean;
  readOnly: boolean;
  readOnlyReason?: string;
  subagentSidePane: boolean;
  selectionSideChat: boolean;
  telemetryVisible: boolean;
  conversationTelemetryForegroundEnabled: boolean;
  isDraft: boolean;
  isOfficeMode: boolean;
  proactiveSuggestionsEnabled: boolean;
  connecting: boolean;
  errored: boolean;
  runtimeReady: boolean;
  runtimeOffline: boolean;
  remoteAvailable: boolean;
  draftRuntimeRebuilding: boolean;
  draftProjectReady: boolean;
  composerSubmissionReady: boolean;
  recoveringDraft: unknown;
  sessionCwd: string;
  sessionWorktreeRoot: string | null | undefined;
  latestFileChangesAssistantText: string | undefined;
  initialDraftConfigForDiagnostics: { provider?: string; model?: string } | undefined;
  subagents: NonNullable<ConversationSnapshot["subagents"]>;
  panelPendingSubagentStops: Set<string>;
  snapshot: ConversationSnapshot | null;
  timelineSnapshot: ConversationSnapshot | null;
  timelineRows: ConversationSnapshot["rows"] | null;
  timelineScrollMemoryKey: string | null;
  timelineScrollToBottomRef: MutableRefObject<(() => void) | null>;
  timelineScrollToQueryRef: MutableRefObject<
    ((target: { unitIndex: number; rowId: number }) => void) | null
  >;
  conversationLayoutContainerRef: MutableRefObject<HTMLDivElement | null>;
  state: ReturnType<typeof useConversationProjection>;
  lease: SessionLease | null;
  rowContext: ConversationRowRenderContext;
  forkActionsEnabled: boolean;
  retryActionsEnabled: boolean;
  editActionsEnabled: boolean;
  forkDestinationValue: {
    forkToWorktree: ((target: ConversationRowTarget) => void) | null;
    available: boolean;
    inWorktree: boolean;
  };
  selectionCommentSupported: boolean;
  selectionSideActionBlocked: boolean;
  pluginReferenceIconsEnabled: boolean;
  pluginUiRuntimeReady: boolean;
  pluginUiUploadAttachment: Parameters<
    typeof buildSessionPaneContent
  >[0]["pluginUiUploadAttachment"];
  agentPresentationCapabilities: ReturnType<typeof createAgentPresentationCapabilities>;
  effectiveDropTargetController: ConversationDropTargetController | null;
  handleDropTargetControllerChange: RegisterConversationDropTarget;
  onClosePane?: () => void;
  workspaceBadge?: PaneWorkspaceBadge;
  draftComposerHeader?: ReactNode;
  runtimeExitBanner: ReactNode;
  composerTextInsertRequest: { requestId: number; text: string } | null;
  handleExternalTextInsertApplied: (requestId: number) => void;
  handleComposerDraftStateChange: (state: { hasContent: boolean; busy: boolean }) => void;
  handleComposerTextChange: (text: string) => void;
  handleCancelBackgroundWork: (workId: string) => void;
  composerEditScopeId: string | undefined;
  composerEditSubmitRequest: number;
  newTaskComposerScope: ReturnType<typeof resolveComposerScope>;
  draftConfigControl: ReturnType<typeof useDraftConfigControl>;
  modelSelectionDisplayView: ModelSelectionView | null | undefined;
  createSubmissionFromComposer: () => ComposerSubmissionConfig | null;
  modelGuide: Parameters<typeof ConversationComposer>[0]["modelGuide"];
  readPlanIdentitySnapshot: Parameters<typeof ConversationComposer>[0]["readPlanIdentitySnapshot"];
  attachmentPut: ReturnType<typeof useV4Conversation>["attachmentPut"];
  onRuntimeRestart: ReturnType<typeof useV4Conversation>["onRuntimeRestart"];
  onRuntimeLifecycle: ReturnType<typeof useV4Conversation>["onRuntimeLifecycle"];
  resolveRecentScope: Parameters<typeof buildSessionBottomDock>[0]["resolveRecentScope"];
  billingDiscount: ReturnType<typeof useCodingPlanBillingDiscountFromService>;
  codingPlanUpgradeDialog: ReturnType<typeof useOptionalCodingPlanUpgradeDialog>;
  theme: ConversationRowRenderContext["theme"];
  codePreviewSettings: typeof DEFAULT_CODE_PREVIEW_SETTINGS;
  locale: ReturnType<typeof useZCodeIntl>["locale"];
  intl: SessionPaneIntl;
  isMobileTextInputViewport: boolean;
  conversationFindQuery: string;
  conversationFindActiveIndex: number;
  conversationFindNavigationRequestId: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenAutomationsMain?: OpenAutomationsMain;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  onOpenSubagentSession?: (request: OpenScopedSubagentSideTabRequest) => void;
  onOpenSubagentDirectory?: (request: OpenScopedSubagentDirectorySideTabRequest) => void;
  onOpenWorkflowRun?: unknown;
  onOpenWorkflowRunDirectory?: (request: OpenScopedWorkflowRunDirectorySideTabRequest) => void;
  onOpenAttachmentPreview?: unknown;
  sharePreflightContent: ReactNode;
  presentation: ReturnType<typeof useSessionPresentationState>;
  share: ReturnType<typeof useConversationSharePreflight>;
  shareActions: ReturnType<typeof useConversationShareActions>;
  highspeed: ReturnType<typeof useSessionHighspeed>;
  workflowPanel: ReturnType<typeof useWorkflowPanelAndOpeners>;
  selectionSideAndSlash: ReturnType<typeof useSelectionSideAndSlash>;
  subagentStops: ReturnType<typeof usePendingSubagentStops>;
  directSteer: ReturnType<typeof useDirectWorkerSteer>;
  sendFlow: ReturnType<typeof useSessionSendFlow>;
  turnActions: ReturnType<typeof useSessionTurnActions>;
  composerEditRouting: ReturnType<typeof useComposerEditRouting>;
  modelAndConfig: ReturnType<typeof useSessionModelAndConfig>;
  runtimeControls: ReturnType<typeof useSessionRuntimeControls>;
  importedShareState: ReturnType<typeof useImportedConversationShare>;
  errorBanner: ReturnType<typeof useComposerErrorBanner>;
  pendingRecovery: ReturnType<typeof useSessionPendingRecovery>;
}

export function buildSessionPaneView(args: BuildSessionPaneViewArgs): ReactNode {
  const {
    presentation,
    share,
    shareActions,
    highspeed,
    workflowPanel,
    selectionSideAndSlash,
    subagentStops,
    directSteer,
    sendFlow,
    turnActions,
    composerEditRouting,
    modelAndConfig,
    runtimeControls,
    importedShareState,
    errorBanner,
    pendingRecovery,
  } = args;

  const showQuotaBanner =
    errorBanner.quotaBanner.state.visible &&
    !errorBanner.quotaBanner.dismissed &&
    (!errorBanner.projectedComposerError ||
      errorBanner.quotaBanner.takesOverError ||
      errorBanner.quotaBanner.state.blocksSubmit);

  const statusCapsules = buildSessionStatusPanel({
    isDraft: args.isDraft,
    snapshot: args.snapshot,
    latestFileChangesAssistantText: args.latestFileChangesAssistantText,
    rowContext: args.rowContext,
    sessionWorktreeRoot: args.sessionWorktreeRoot,
    workspacePath: args.workspacePath,
    workspaceIdentity: args.workspaceIdentity,
    remoteSessionId: args.remoteSessionId,
    selectionSideChat: args.selectionSideChat,
    subagents: args.subagents,
    rootSessionId: args.rootSessionId,
    sessionId: args.sessionId,
    readOnly: args.readOnly,
    runtimeOffline: args.runtimeOffline,
    remoteAvailable: args.remoteAvailable,
    compactForRemoteControl: args.compactForRemoteControl,
    handlePauseGoal: runtimeControls.handlePauseGoal,
    handleResumeGoal: runtimeControls.handleResumeGoal,
    onOpenBackgroundBash: args.onOpenBackgroundBash,
    handleCancelBackgroundWork: args.handleCancelBackgroundWork,
    handleStopSubagent: subagentStops.handleStopSubagent,
    directSteerTarget: directSteer.directSteerTarget,
    handleSelectSubagentSteer: directSteer.handleSelectSubagentSteer,
    getSubagentSteerState: directSteer.getSubagentSteerState,
    handleQueryDirectSteer: directSteer.handleQueryDirectSteer,
    panelPendingSubagentStops: args.panelPendingSubagentStops,
    onOpenSubagentSession: args.onOpenSubagentSession,
    handleOpenSubagentSession: workflowPanel.handleOpenSubagentSession,
    onOpenSubagentDirectory: args.onOpenSubagentDirectory,
    handleOpenSubagentDirectory: workflowPanel.handleOpenSubagentDirectory,
    onOpenWorkflowRun: args.onOpenWorkflowRun,
    handleOpenWorkflowRunFromPanel: workflowPanel.handleOpenWorkflowRunFromPanel,
    endedWorkflowRunCount: workflowPanel.endedWorkflowRunCount,
    onOpenWorkflowRunDirectory: args.onOpenWorkflowRunDirectory,
    handleOpenWorkflowRunDirectoryFromPanel: workflowPanel.handleOpenWorkflowRunDirectoryFromPanel,
  });

  const pendingGuideProjection = args.snapshot
    ? projectPendingGuideQueue(args.snapshot.queue)
    : null;
  const visibleQueue = pendingGuideProjection?.visibleQueue ?? args.snapshot?.queue;

  const { queueNode, composerNode } = buildSessionComposer({
    sessionId: args.sessionId,
    effectiveSessionId: args.effectiveSessionId,
    isDraft: args.isDraft,
    readOnly: args.readOnly,
    showQuotaBanner,
    isFloatingPresentation: presentation.isFloatingPresentation,
    statusCapsules,
    blockingInteractionId: presentation.blockingInteractionId,
    blockingInteractionCollapsed: presentation.blockingInteractionCollapsed,
    visibleQueue,
    handleDeleteQueueItem: turnActions.handleDeleteQueueItem,
    composerEdit: composerEditRouting.composerEdit,
    handleSendQueuedNow: turnActions.handleSendQueuedNow,
    handleReorderQueueItem: turnActions.handleReorderQueueItem,
    handleResumeQueue: turnActions.handleResumeQueue,
    directSteerBanner: directSteer.directSteerBanner,
    snapshot: args.snapshot,
    state: args.state,
    selectionCommentSupported: args.selectionCommentSupported,
    draftConfigControl: args.draftConfigControl,
    newTaskComposerScope: args.newTaskComposerScope,
    modelSelectionPending: modelAndConfig.modelSelectionPending,
    draftProjectReady: args.draftProjectReady,
    composerSubmissionReady: args.composerSubmissionReady,
    runtimeReady: args.runtimeReady,
    recoveringDraft: args.recoveringDraft,
    createSubmissionFromComposer: args.createSubmissionFromComposer,
    draftComposerHeader: args.draftComposerHeader,
    floatingTurnRunning: presentation.floatingTurnRunning,
    floatingLatestTurnSummary: presentation.floatingLatestTurnSummary,
    focused: args.focused,
    composerTextInsertRequest: args.composerTextInsertRequest,
    handleExternalTextInsertApplied: args.handleExternalTextInsertApplied,
    ownsComposerKeyboardShortcut: runtimeControls.ownsComposerKeyboardShortcut,
    connecting: args.connecting,
    draftRuntimeRebuilding: args.draftRuntimeRebuilding,
    quotaBlocksSubmit: errorBanner.quotaBanner.state.blocksSubmit,
    compactForRemoteControl: args.compactForRemoteControl,
    workspacePath: args.workspacePath,
    workspaceIdentity: args.workspaceIdentity,
    workspaceKey: args.workspaceKey,
    sessionWorktreeRoot: args.sessionWorktreeRoot,
    sessionCwd: args.sessionCwd,
    remoteSessionId: args.remoteSessionId,
    modelSelectionDisplayView: args.modelSelectionDisplayView,
    attachmentPut: args.attachmentPut,
    onRuntimeRestart: args.onRuntimeRestart,
    onRuntimeLifecycle: args.onRuntimeLifecycle,
    provider: args.provider,
    telemetryVisible: args.telemetryVisible,
    conversationTelemetryForegroundEnabled: args.conversationTelemetryForegroundEnabled,
    readPlanIdentitySnapshot: args.readPlanIdentitySnapshot,
    handleSendText: composerEditRouting.handleSendText,
    activeHighspeedCard: highspeed.activeHighspeedCard,
    highspeedActivationCardId: highspeed.highspeedActivationCardId,
    handleHighspeedActivationApplied: highspeed.handleHighspeedActivationApplied,
    handleComposerDraftStateChange: args.handleComposerDraftStateChange,
    handleComposerTextChange: args.handleComposerTextChange,
    handleComposerSubmissionSettled: composerEditRouting.handleComposerSubmissionSettled,
    composerEditScopeId: args.composerEditScopeId,
    composerEditSubmitRequest: args.composerEditSubmitRequest,
    handleStopFromButton: runtimeControls.handleStopFromButton,
    handleSelectModel: modelAndConfig.handleSelectModel,
    handleSelectThought: modelAndConfig.handleSelectThought,
    handleSwitchMode: modelAndConfig.handleSwitchMode,
    handleRecoverCustomModelSelection: modelAndConfig.handleRecoverCustomModelSelection,
    handleSendCompressionCommand: runtimeControls.handleSendCompressionCommand,
    modelGuide: args.modelGuide,
    composerError: errorBanner.composerError,
    handleDismissComposerError: errorBanner.handleDismissComposerError,
    handleRetrySubscribe: runtimeControls.handleRetrySubscribe,
    retryConfigReadEnabled: errorBanner.retryConfigReadEnabled,
    handleRetryConfigRead: errorBanner.handleRetryConfigRead,
    handleOpenModelSettings: errorBanner.handleOpenModelSettings,
    handleOpenModelUpgrade: errorBanner.handleOpenModelUpgrade,
    modelConfigTarget: errorBanner.modelConfigTarget,
    onOpenCodeViewer: args.onOpenCodeViewer,
    onOpenAttachmentPreview: args.onOpenAttachmentPreview,
    handleOpenAttachmentPreview: workflowPanel.handleOpenAttachmentPreview,
    selectionSideChat: args.selectionSideChat,
    appSlashCommands: selectionSideAndSlash.appSlashCommands,
    handleDropTargetControllerChange: args.handleDropTargetControllerChange,
    queueStandalone: Boolean(args.externalComposer),
  });

  const sharePopoverContent = buildSharePopoverContent({
    readOnly: args.readOnly,
    sessionId: args.sessionId,
    publishedShareUrl: share.publishedShareUrl,
    shareTitle: share.shareTitle,
    shareWarnings: share.shareWarnings,
    handleOpenPublishedShare: shareActions.handleOpenPublishedShare,
    handleCopyPublishedShare: shareActions.handleCopyPublishedShare,
    handleShareCancel: shareActions.handleShareCancel,
    sharePreflight: share.sharePreflight,
    preflightShareProductTurnIds: share.preflightShareProductTurnIds,
    shareSelectionPanelVisible: share.shareSelectionPanelVisible,
    sharePreflightContent: args.sharePreflightContent,
    selectedShareProductTurnIds: share.selectedShareProductTurnIds,
    eligibleShareProductTurnIds: share.eligibleShareProductTurnIds,
    accessMode: share.shareDraft?.accessMode,
    ttlOptions: share.sharePreflightMetaRef.current.ttlOptions,
    ttlMs: share.shareDraft?.ttlMs,
    handleShareTtlChange: shareActions.handleShareTtlChange,
    shareProgress: share.shareProgress,
    shareCompletedArtifacts: share.shareCompletedArtifacts,
    shareTotalArtifacts: share.shareTotalArtifacts,
    sharePublishing: share.sharePublishing,
    shareError: share.shareError,
    handleDismissShareError: shareActions.handleDismissShareError,
    handleCopyShareRequestId: shareActions.handleCopyShareRequestId,
    handleDeselectShareTurn: shareActions.handleDeselectShareTurn,
    handleShareTitleChange: shareActions.handleShareTitleChange,
    handleShareAccessModeChange: shareActions.handleShareAccessModeChange,
    shareDisclosureAccepted: share.shareDisclosureAccepted,
    handleShareDisclosureAcceptedChange: shareActions.handleShareDisclosureAcceptedChange,
    handleEditShareSelection: shareActions.handleEditShareSelection,
    handleShareConfirm: shareActions.handleShareConfirm,
    intl: args.intl,
  });

  const observedChild = args.snapshot?.sessionId === args.sessionId ? args.snapshot : null;
  const conversationBottomDock = buildSessionBottomDock({
    readOnly: args.readOnly,
    isFloatingPresentation: presentation.isFloatingPresentation,
    sessionId: args.sessionId,
    statusCapsules,
    readOnlyReason: args.readOnlyReason,
    subagentFooter:
      args.subagentSidePane && args.sessionId ? (
        <SubagentSidePaneFooter
          key={args.sessionId}
          childSessionId={args.sessionId}
          rootSessionId={args.rootSessionId}
          workspaceKey={args.workspaceKey}
          remoteSessionId={args.remoteSessionId}
          controlsAvailable={args.remoteAvailable && !args.readOnlyReason}
          config={observedChild?.config}
          contextWindow={observedChild?.usage.contextWindow}
          snapshot={observedChild}
          modelSelectionDisplayView={args.modelSelectionDisplayView}
        />
      ) : null,
    showQuotaBanner,
    quotaBanner: errorBanner.quotaBanner,
    billingDiscount: args.billingDiscount,
    codingPlanUpgradeDialog: args.codingPlanUpgradeDialog,
    handleOpenQuotaUpgrade: errorBanner.handleOpenQuotaUpgrade,
    runtimeExitBanner: args.runtimeExitBanner,
    recoverableCommand: pendingRecovery.recoverableCommand,
    handleResendPendingCommand: pendingRecovery.handleResendPendingCommand,
    handleDismissPendingRecovery: pendingRecovery.handleDismissPendingRecovery,
    effectiveSessionId: args.effectiveSessionId,
    snapshot: args.snapshot,
    resolveRecentScope: args.resolveRecentScope,
    workspacePath: args.workspacePath,
    workspaceIdentity: args.workspaceIdentity,
    remoteSessionId: args.remoteSessionId,
    compactForRemoteControl: args.compactForRemoteControl,
    provider: args.provider,
    ownsComposerKeyboardShortcut: runtimeControls.ownsComposerKeyboardShortcut,
    onOpenCodeViewer: args.onOpenCodeViewer,
    blockingInteractionId: presentation.blockingInteractionId,
    queueNode,
    composerNode: args.externalComposer ? null : composerNode,
    hasExternalComposer: Boolean(args.externalComposer),
    composerEdit: composerEditRouting.composerEdit,
    handleComposerEditConflictOpenChange: composerEditRouting.handleComposerEditConflictOpenChange,
    handleComposerEditConflictConversationOnly:
      composerEditRouting.handleComposerEditConflictConversationOnly,
    isDraft: args.isDraft,
    isOfficeMode: args.isOfficeMode,
    proactiveSuggestionsEnabled: args.proactiveSuggestionsEnabled,
    onOpenAutomationsMain: args.onOpenAutomationsMain,
    isDesktop: args.isDesktop,
  });

  const content = buildSessionPaneContent({
    paneId: args.paneId,
    paneRef: args.paneRef,
    agentPresentationCapabilities: args.agentPresentationCapabilities,
    pluginUiRuntimeReady: args.pluginUiRuntimeReady,
    effectiveSessionId: args.effectiveSessionId,
    dispatchSendText: sendFlow.dispatchSendText,
    pluginUiUploadAttachment: args.pluginUiUploadAttachment,
    lease: args.lease,
    state: args.state,
    initialDraftConfigForDiagnostics: args.initialDraftConfigForDiagnostics,
    subagents: args.subagents,
    effectiveDropTargetController: args.effectiveDropTargetController,
    onClosePane: args.onClosePane,
    workspaceBadge: args.workspaceBadge,
    sharePublishing: share.sharePublishing,
    sharePopoverContent,
    shareItems: share.shareItems,
    pendingShareRowIds: share.pendingShareRowIds,
    pendingShareTurnCount: share.pendingShareTurnCount,
    sharePreflight: share.sharePreflight,
    handleShareCancel: shareActions.handleShareCancel,
    dismissShareSelectionPanel: share.dismissShareSelectionPanel,
    handleSelectAllShareRows: share.handleSelectAllShareRows,
    handleShareSelectionToggle: shareActions.handleShareSelectionToggle,
    handleShareSelectionInspect: shareActions.handleShareSelectionInspect,
    handleConfirmShareSelection: shareActions.handleConfirmShareSelection,
    controlLastError: errorBanner.controlLastError,
    errored: args.errored,
    handleRetrySubscribe: runtimeControls.handleRetrySubscribe,
    runtimeExitBanner: args.runtimeExitBanner,
    intl: args.intl,
    pluginReferenceIconsEnabled: args.pluginReferenceIconsEnabled,
    remoteSessionId: args.remoteSessionId,
    sessionId: args.sessionId,
    workspaceIdentity: args.workspaceIdentity,
    workspacePath: args.workspacePath,
    workspaceKey: args.workspaceKey,
    forkDestinationValue: args.forkDestinationValue,
    compactForRemoteControl: args.compactForRemoteControl,
    timelineScrollToBottomRef: args.timelineScrollToBottomRef,
    timelineScrollToQueryRef: args.timelineScrollToQueryRef,
    conversationLayoutContainerRef: args.conversationLayoutContainerRef,
    timelineRows: args.timelineRows,
    timelineSnapshot: args.timelineSnapshot,
    pendingGuideProjection,
    timelineScrollMemoryKey: args.timelineScrollMemoryKey,
    rowContext: args.rowContext,
    forkActionsEnabled: args.forkActionsEnabled,
    handleFork: turnActions.handleFork,
    retryActionsEnabled: args.retryActionsEnabled,
    handleRetry: turnActions.handleRetry,
    readOnly: args.readOnly,
    selectionSideChat: args.selectionSideChat,
    handleAssistantFeedback: turnActions.handleAssistantFeedback,
    editActionsEnabled: args.editActionsEnabled,
    onEdit: composerEditRouting.composerEdit.beginUserQueryEdit,
    onRecall: composerEditRouting.composerEdit.refillUserQueryToComposer,
    handleLoadOlder: runtimeControls.handleLoadOlder,
    handleLoadAllOlder: runtimeControls.handleLoadAllOlder,
    conversationBottomDock,
    shareSelectionPanelVisible: share.shareSelectionPanelVisible,
    importedShare: importedShareState.importedShare,
    importedShareArtifactNames: importedShareState.importedShareArtifactNames,
    importedShareArtifactWorkspaceRelativePaths:
      importedShareState.importedShareArtifactWorkspaceRelativePaths,
    locale: args.locale,
    theme: args.theme,
    codePreviewSettings: args.codePreviewSettings,
    onOpenBrowserUrl: args.onOpenBrowserUrl,
    handleOpenImportedShareUrl: importedShareState.handleOpenImportedShareUrl,
    onOpenFileLink: args.onOpenFileLink,
    onOpenCodeViewer: args.onOpenCodeViewer,
    remoteAvailable: args.remoteAvailable,
    isDraft: args.isDraft,
    isFloatingPresentation: presentation.isFloatingPresentation,
    focused: args.focused,
    reportComposerDockHeight: presentation.panePresentation.reportComposerDockHeight,
    handleFloatingLatestTurnSummaryChange: presentation.handleFloatingLatestTurnSummaryChange,
    conversationFindQuery: args.conversationFindQuery,
    conversationFindActiveIndex: args.conversationFindActiveIndex,
    conversationFindNavigationRequestId: args.conversationFindNavigationRequestId,
    onConversationFindMatchStateChange: args.onConversationFindMatchStateChange,
    searchResultHighlightRequest: args.searchResultHighlightRequest,
    onSearchResultHighlightDone: args.onSearchResultHighlightDone,
    snapshot: args.snapshot,
    isMobileTextInputViewport: args.isMobileTextInputViewport,
    expandedBlockingInteractionId: presentation.expandedBlockingInteractionId,
    shareActive: share.shareActive,
    selectionCommentSupported: args.selectionCommentSupported,
    handleAddSelectionToCurrentTask: selectionSideAndSlash.handleAddSelectionToCurrentTask,
    selectionSideActionBlocked: args.selectionSideActionBlocked,
    handleOpenSelectionSideConversation: selectionSideAndSlash.handleOpenSelectionSideConversation,
  });
  return args.externalComposer ? (
    <>
      {content}
      <ExternalComposerControls args={args} slots={args.externalComposer} />
    </>
  ) : (
    content
  );
}

function ExternalComposerControls({
  args,
  slots,
}: {
  args: BuildSessionPaneViewArgs;
  slots: NonNullable<BuildSessionPaneViewArgs["externalComposer"]>;
}) {
  const [picker, setPicker] = useState<V4ComposerConfigPicker | null>(null);
  const speed = useSessionOutputSpeed(args.snapshot);
  const { draftConfigControl, modelAndConfig } = args;
  const toolbar: V4ComposerToolbarProps = {
    workspacePath: args.workspacePath,
    workspaceIdentity: args.workspaceIdentity,
    draftMode: args.isDraft,
    draftConfig: draftConfigControl.draftConfig,
    sessionId: args.sessionId,
    phase: args.snapshot?.control.phase ?? null,
    usage: args.snapshot?.usage ?? null,
    sessionSpeed: speed,
    modelSelectionView: args.modelSelectionDisplayView,
    modelSelectionState: draftConfigControl.modelSelectionRead.state,
    modelSelectionReload: draftConfigControl.modelSelectionRead.reload,
    modelSelectionRefresh: draftConfigControl.modelSelectionRead.refresh,
    disabled: args.readOnly || args.connecting || args.draftRuntimeRebuilding,
    modelSelectionPending: modelAndConfig.modelSelectionPending,
    activeConfigPicker: picker,
    onConfigPickerOpenChange: (next, open) =>
      setPicker((previous) => resolveV4ComposerConfigPickerState(previous, next, open)),
    onSelectModel: modelAndConfig.handleSelectModel,
    onSelectThought: modelAndConfig.handleSelectThought,
    onSwitchMode: modelAndConfig.handleSwitchMode,
    compactSurface: true,
  };
  const stopLabel = args.intl.formatMessage({ id: "chat.stop" });
  return (
    <>
      {slots.mode && createPortal(<V4ComposerModeSwitch {...toolbar} />, slots.mode)}
      {slots.model && createPortal(<V4ComposerModelControls {...toolbar} />, slots.model)}
      {slots.stop &&
        args.snapshot?.control.canStop &&
        createPortal(
          <Button
            size="icon-lg"
            className="size-8 shrink-0 rounded-lg"
            data-testid="screen-ink-stop"
            aria-label={stopLabel}
            title={stopLabel}
            onClick={args.runtimeControls.handleStopFromButton}
          >
            <Square className="size-3 fill-current" aria-hidden="true" />
          </Button>,
          slots.stop,
        )}
    </>
  );
}
