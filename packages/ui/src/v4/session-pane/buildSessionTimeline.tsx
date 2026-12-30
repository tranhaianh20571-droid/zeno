import type { MutableRefObject, ReactNode } from "react";
import type { ImportedConversationShare } from "@zcode/services";
import type { ConversationRowTarget, ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { TID_CHAT_EMPTY } from "@zcode/shared/test-ids";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { ConversationSelectionReference } from "@/lib/conversationSelectionReference.js";
import { ForkDestinationContext } from "@/managed-worktrees/index.js";
import { BotGroupDeliveryProvider } from "@/v4/BotGroupDeliveryAction.js";
import { ConversationDraftEmptyState } from "@/v4/ConversationDraftEmptyState.js";
import { hasOlderRows } from "@/v4/conversationProjectionStore.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { ConversationShareImportNotice } from "@/v4/ConversationShareImportNotice.js";
import { resolveConversationSelectionTooltipEnabled } from "@/v4/conversationShareModePolicy.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";
import type { ConversationLatestTurnSummary } from "@/v4/conversationTimelineLiveTail.js";
import type {
  ChatSearchResultHighlightRequest,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import type { projectPendingGuideQueue } from "@/v4/pendingGuideProjection.js";
import { SessionPluginReferenceIconBoundary } from "@/v4/SessionPluginReferenceIconProvider.js";
import type { useConversationProjection } from "@/v4/useConversationProjection.js";
import type { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { SessionPaneIntl } from "./helpers.js";

export interface BuildSessionTimelineArgs {
  pluginReferenceIconsEnabled: boolean;
  remoteSessionId?: string | null;
  sessionId: string | null;
  workspaceIdentity?: string;
  workspacePath: string;
  workspaceKey: string;
  forkDestinationValue: Parameters<typeof ForkDestinationContext.Provider>[0]["value"];
  compactForRemoteControl: boolean;
  timelineScrollToBottomRef: MutableRefObject<(() => void) | null>;
  timelineScrollToQueryRef: MutableRefObject<
    ((target: { unitIndex: number; rowId: number }) => void) | null
  >;
  conversationLayoutContainerRef: MutableRefObject<HTMLDivElement | null>;
  timelineRows: ConversationSnapshot["rows"] | null;
  timelineSnapshot: ConversationSnapshot | null;
  pendingGuideProjection: ReturnType<typeof projectPendingGuideQueue> | null;
  timelineScrollMemoryKey: string | null;
  rowContext: ConversationRowRenderContext;
  forkActionsEnabled: boolean;
  handleFork: (target: ConversationRowTarget) => void;
  retryActionsEnabled: boolean;
  handleRetry: (target: ConversationRowTarget) => void;
  readOnly: boolean;
  selectionSideChat: boolean;
  handleAssistantFeedback: (
    target: ConversationRowTarget,
    feedback: "like" | "dislike" | null,
  ) => Promise<boolean>;
  editActionsEnabled: boolean;
  onEdit: Parameters<typeof ConversationTimeline>[0]["onEdit"];
  onRecall: Parameters<typeof ConversationTimeline>[0]["onRecall"];
  state: ReturnType<typeof useConversationProjection>;
  handleLoadOlder: Parameters<typeof ConversationTimeline>[0]["onLoadOlder"];
  handleLoadAllOlder: Parameters<typeof ConversationTimeline>[0]["onLoadAllOlder"];
  conversationBottomDock: ReactNode;
  shareSelectionPanelVisible: boolean;
  importedShare: ImportedConversationShare | null;
  importedShareArtifactNames: Map<string, string>;
  importedShareArtifactWorkspaceRelativePaths: Map<string, string>;
  locale: ReturnType<typeof useZCodeIntl>["locale"];
  theme: ConversationRowRenderContext["theme"];
  codePreviewSettings: typeof DEFAULT_CODE_PREVIEW_SETTINGS;
  onOpenBrowserUrl?: (url: string) => void;
  handleOpenImportedShareUrl: () => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  remoteAvailable: boolean;
  isDraft: boolean;
  intl: SessionPaneIntl;
  isFloatingPresentation: boolean;
  focused: boolean;
  reportComposerDockHeight: (height: number) => void;
  handleFloatingLatestTurnSummaryChange: (summary: ConversationLatestTurnSummary) => void;
  conversationFindQuery: string;
  conversationFindActiveIndex: number;
  conversationFindNavigationRequestId: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
  snapshot: ConversationSnapshot | null;
  isMobileTextInputViewport: boolean;
  expandedBlockingInteractionId: string | null;
  shareActive: boolean;
  selectionCommentSupported: boolean;
  handleAddSelectionToCurrentTask: (
    reference: ConversationSelectionReference,
  ) => ReturnType<NonNullable<Parameters<typeof ConversationTimeline>[0]["selectionActions"]>["onAddToCurrentTask"]>;
  selectionSideActionBlocked: boolean;
  handleOpenSelectionSideConversation: (
    reference?: ConversationSelectionReference,
    forceNew?: boolean,
  ) => Promise<void>;
}

export function buildSessionTimeline(args: BuildSessionTimelineArgs): ReactNode {
  const {
    pluginReferenceIconsEnabled,
    remoteSessionId,
    sessionId,
    workspaceIdentity,
    workspacePath,
    workspaceKey,
    forkDestinationValue,
    compactForRemoteControl,
    timelineScrollToBottomRef,
    timelineScrollToQueryRef,
    conversationLayoutContainerRef,
    timelineRows,
    timelineSnapshot,
    pendingGuideProjection,
    timelineScrollMemoryKey,
    rowContext,
    forkActionsEnabled,
    handleFork,
    retryActionsEnabled,
    handleRetry,
    readOnly,
    selectionSideChat,
    handleAssistantFeedback,
    editActionsEnabled,
    onEdit,
    state,
    handleLoadOlder,
    handleLoadAllOlder,
    conversationBottomDock,
    shareSelectionPanelVisible,
    importedShare,
    importedShareArtifactNames,
    importedShareArtifactWorkspaceRelativePaths,
    locale,
    theme,
    codePreviewSettings,
    onOpenBrowserUrl,
    handleOpenImportedShareUrl,
    onOpenFileLink,
    onOpenCodeViewer,
    remoteAvailable,
    isDraft,
    intl,
    isFloatingPresentation,
    focused,
    reportComposerDockHeight,
    handleFloatingLatestTurnSummaryChange,
    conversationFindQuery,
    conversationFindActiveIndex,
    conversationFindNavigationRequestId,
    onConversationFindMatchStateChange,
    searchResultHighlightRequest,
    onSearchResultHighlightDone,
    snapshot,
    isMobileTextInputViewport,
    expandedBlockingInteractionId,
    shareActive,
    selectionCommentSupported,
    handleAddSelectionToCurrentTask,
    selectionSideActionBlocked,
    handleOpenSelectionSideConversation,
  } = args;

  return (
    <SessionPluginReferenceIconBoundary
      enabled={pluginReferenceIconsEnabled}
      remoteSessionId={remoteSessionId}
      sessionId={sessionId}
      workspaceIdentity={workspaceIdentity}
      workspacePath={workspacePath}
    >
      <BotGroupDeliveryProvider
        taskId={sessionId}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
      >
        <ForkDestinationContext.Provider value={forkDestinationValue}>
          <ConversationTimeline
            compactForRemoteControl={compactForRemoteControl}
            scrollToBottomActionRef={timelineScrollToBottomRef}
            scrollToQueryActionRef={timelineScrollToQueryRef}
            selectionPanelLayoutContainerRef={conversationLayoutContainerRef}
            rows={timelineRows?.window ?? []}
            pendingGuides={timelineSnapshot ? pendingGuideProjection?.pendingGuides : []}
            apiRetry={timelineSnapshot?.control.apiRetry ?? null}
            totalCount={timelineRows?.totalCount ?? 0}
            sessionKey={sessionId ?? "draft"}
            scrollMemoryKey={timelineScrollMemoryKey}
            rowContext={rowContext}
            onFork={forkActionsEnabled ? handleFork : undefined}
            onRetry={retryActionsEnabled ? handleRetry : undefined}
            onFeedbackChange={
              !readOnly && !selectionSideChat && sessionId ? handleAssistantFeedback : undefined
            }
            onEdit={editActionsEnabled ? onEdit : undefined}
            onRecall={editActionsEnabled ? args.onRecall : undefined}
            canLoadOlder={
              !state.editPresentation && timelineSnapshot ? hasOlderRows(timelineSnapshot) : false
            }
            loadingOlder={timelineSnapshot ? state.loadingOlder : false}
            onLoadOlder={handleLoadOlder}
            onLoadAllOlder={state.editPresentation ? undefined : handleLoadAllOlder}
            turnNavigatorDirectoryRevision={state.turnNavigatorDirectoryRevision}
            bottomDock={conversationBottomDock}
            hideTurnNavigator={shareSelectionPanelVisible && !compactForRemoteControl}
            backgroundScrollLocked={false}
            headerSlot={
              // unsupportedRowCount 也要开这个门：整份副本的行都被本 build 跳过时
              // rows 为空，但只读块必须留下来显示「需要更新 ZCode」，不能整块消失。
              importedShare &&
              (importedShare.rows.length > 0 || importedShare.unsupportedRowCount > 0) ? (
                <ConversationShareImportNotice
                  rows={importedShare.rows}
                  contentBlocks={importedShare.contentBlocks}
                  unsupportedRowCount={importedShare.unsupportedRowCount}
                  artifactNames={importedShareArtifactNames}
                  artifactWorkspaceRelativePaths={importedShareArtifactWorkspaceRelativePaths}
                  workspacePath={workspacePath}
                  {...(workspaceIdentity ? { workspaceIdentity } : {})}
                  {...(remoteSessionId ? { workspaceRemoteSessionId: remoteSessionId } : {})}
                  locale={locale}
                  theme={theme}
                  codePreviewSettings={codePreviewSettings}
                  onOpenShareUrl={onOpenBrowserUrl ? handleOpenImportedShareUrl : undefined}
                  onOpenFileLink={onOpenFileLink}
                  onOpenCodeViewer={onOpenCodeViewer}
                />
              ) : null
            }
            emptyState={
              !remoteAvailable ? (
                <div className="p-6 text-center text-ui-base text-foreground-subtle">
                  {intl.formatMessage({ id: "remote.conversation.placeholder" })}
                </div>
              ) : isDraft ? (
                <div data-testid={TID_CHAT_EMPTY} className="w-full">
                  <ConversationDraftEmptyState
                    compactForRemoteControl={compactForRemoteControl}
                  />
                </div>
              ) : null
            }
            // 浮窗形态只露出底部输入区，空会话也必须贴底，不能居中。
            centerEmptyStateWithDock={isDraft && !isFloatingPresentation}
            floatingComposerDock={isFloatingPresentation}
            onComposerDockHeightChange={
              isFloatingPresentation && focused ? reportComposerDockHeight : undefined
            }
            onLatestTurnSummaryChange={
              isFloatingPresentation && focused ? handleFloatingLatestTurnSummaryChange : undefined
            }
            compactEmptyStateWithDock={compactForRemoteControl}
            conversationFindQuery={!isDraft && focused ? conversationFindQuery : ""}
            conversationFindActiveIndex={!isDraft && focused ? conversationFindActiveIndex : -1}
            conversationFindNavigationRequestId={
              !isDraft && focused ? conversationFindNavigationRequestId : 0
            }
            onConversationFindMatchStateChange={
              !isDraft && focused ? onConversationFindMatchStateChange : undefined
            }
            searchResultHighlightRequest={isDraft ? null : searchResultHighlightRequest}
            onSearchResultHighlightDone={onSearchResultHighlightDone}
            sessionPhase={isDraft ? undefined : snapshot?.control.phase}
            selectionActions={
              // 辅助对话（selection side chat）复用主对话同一套选区注释：
              // handleAddSelectionToCurrentTask 按本 pane 的 sessionId（即子会话）写入，
              // 注释自然进辅助对话自己的 composer。辅助对话里不提供“再开辅助对话”。
              // enabled 由 focused（侧栏可见且为激活 tab）与阻塞态决定，收起侧栏、切 tab、
              // 出现阻塞都走同一条 enabled 变 false 路径，关闭浮层并丢弃未保存输入。
              !isDraft && sessionId && !readOnly && !isMobileTextInputViewport
                ? {
                    enabled: resolveConversationSelectionTooltipEnabled({
                      selectionActionsEnabled: focused && !expandedBlockingInteractionId,
                      partialShareActive: shareActive,
                    }),
                    commentEnabled: selectionCommentSupported,
                    annotationWorkspaceKey: workspaceKey,
                    onAddToCurrentTask: handleAddSelectionToCurrentTask,
                    ...(selectionSideChat
                      ? {}
                      : {
                          sideActionDisabled: selectionSideActionBlocked,
                          onAskInSideChat: handleOpenSelectionSideConversation,
                        }),
                  }
                : undefined
            }
          />
        </ForkDestinationContext.Provider>
      </BotGroupDeliveryProvider>
    </SessionPluginReferenceIconBoundary>
  );
}
