import { useCallback, useMemo, type MutableRefObject } from "react";
import type { ModelSelectionView } from "@zcode/services";
import type {
  CommandAck,
  ConversationRowTarget,
  ConversationSnapshot,
  V4ConversationFileChangesResult,
} from "@zcode/shared/zcode-protocol-v4";
import type { WorkflowRunSettingsChange } from "@/components/workflow-timeline/workflowRunSettings.js";
import { workflowSessionModelOf } from "@/components/workflow-timeline/workflowRunSettings.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import type {
  OpenAttachmentPreviewSideTabRequest,
  OpenPlanDetailSideTabRequest,
  OpenSubagentSideTabRequest,
  OpenWorkflowActorSessionSideTabRequest,
  OpenWorkflowArtifactSideTabRequest,
  OpenWorkflowRunSideTabRequest,
  OpenWorkflowWorkspaceSideTabRequest,
} from "@/lib/workspaceSidePane.js";
import { logger } from "@/logger.js";
import type { AssistantPreviewPptxAutoOpenTarget } from "@/v4/assistantPreviewPptxAutoOpen.js";
import type {
  ConversationComposerSendOptions,
  ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import type {
  ConversationFileChangesRequestOptions,
  ConversationRowRenderContext,
} from "@/v4/conversationRowContext.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { resolveWorkflowResumeHandler } from "@/v4/workflowResumeGate.js";
import type { SessionPaneCommandDispatch } from "./helpers.js";

export interface UseConversationRowContextOptions {
  workspacePath: string;
  workspaceHomePath?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  modelSelectionDisplayView: ModelSelectionView | null | undefined;
  snapshot: ConversationSnapshot | null;
  theme: ConversationRowRenderContext["theme"];
  codePreviewSettings: typeof DEFAULT_CODE_PREVIEW_SETTINGS;
  sessionId: string | null;
  rootSessionId?: string;
  compactForRemoteControl: boolean;
  chatLoadingBlockedByActiveWork: boolean;
  chatLoadingBlockedByInteraction: boolean;
  awaitingConfirmationReasoningRowIds: ReadonlySet<number>;
  messageStreamShowReasoning: boolean;
  messageStreamShowTodos: boolean;
  handleNavigateToRow: (targetSessionId: string, rowId: number) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenAutomationsMain?: OpenAutomationsMain;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  handleAutoOpenAssistantPptx: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  assistantPreviewPptxAutoOpenTarget: AssistantPreviewPptxAutoOpenTarget | null;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenSubagentSession?: unknown;
  handleOpenSubagentSession: (request: OpenSubagentSideTabRequest) => void;
  onOpenPlanDetail?: unknown;
  handleOpenPlanDetail: (request: OpenPlanDetailSideTabRequest) => void;
  onOpenWorkflowRun?: unknown;
  handleOpenWorkflowRun: (request: OpenWorkflowRunSideTabRequest) => void;
  onOpenWorkflowActorSession?: unknown;
  handleOpenWorkflowActorSession: (request: OpenWorkflowActorSessionSideTabRequest) => void;
  onOpenWorkflowWorkspace?: unknown;
  handleOpenWorkflowWorkspace: (request: OpenWorkflowWorkspaceSideTabRequest) => void;
  onOpenWorkflowArtifact?: unknown;
  handleOpenWorkflowArtifact: (request: OpenWorkflowArtifactSideTabRequest) => void;
  onOpenAttachmentPreview?: unknown;
  handleOpenAttachmentPreview: (request: OpenAttachmentPreviewSideTabRequest) => void;
  readOnly: boolean;
  runtimeReady: boolean;
  handleCancelBackgroundWork: (workId: string) => void;
  dynamicWorkflowEnabled: boolean;
  dispatchCommand: SessionPaneCommandDispatch;
  sendTextRef: MutableRefObject<
    ((text: string, options?: ConversationComposerSendOptions) => Promise<ConversationComposerSendResult>) | null
  >;
  workflowSaveCandidatesByRunId: ConversationRowRenderContext["workflowSaveCandidatesByRunId"];
  workflowRunByToolCallId: ConversationRowRenderContext["workflowRunByToolCallId"];
  workflowRunByRunId: ConversationRowRenderContext["workflowRunByRunId"];
  workflowRunPendingQuestionsByRunId: ConversationRowRenderContext["workflowRunPendingQuestionsByRunId"];
  workflowGraphByToolCallId: ConversationRowRenderContext["workflowGraphByToolCallId"];
  workflowFillGraphByRunId: ConversationRowRenderContext["workflowFillGraphByRunId"];
  workflowDraftByToolCallId: ConversationRowRenderContext["workflowDraftByToolCallId"];
  workspaceFileRewindEnabled: boolean;
  fileRewindLockedHint: boolean;
  handleFetchFileChanges: (
    target: ConversationRowTarget,
    options: ConversationFileChangesRequestOptions,
  ) => Promise<V4ConversationFileChangesResult>;
  handlePreviewFileRewind: NonNullable<ConversationRowRenderContext["previewFileRewind"]>;
  handleApplyFileRewind: NonNullable<ConversationRowRenderContext["applyFileRewind"]>;
  attachmentRead: ReturnType<typeof useV4Conversation>["attachmentRead"];
  attachmentReadRange: ReturnType<typeof useV4Conversation>["attachmentReadRange"];
}

export function useConversationRowContext({
  workspacePath,
  workspaceHomePath,
  workspaceIdentity,
  remoteSessionId,
  modelSelectionDisplayView,
  snapshot,
  theme,
  codePreviewSettings,
  sessionId,
  rootSessionId,
  compactForRemoteControl,
  chatLoadingBlockedByActiveWork,
  chatLoadingBlockedByInteraction,
  awaitingConfirmationReasoningRowIds,
  messageStreamShowReasoning,
  messageStreamShowTodos,
  handleNavigateToRow,
  onOpenBrowserUrl,
  onOpenAutomationsMain,
  onOpenCodeViewer,
  handleAutoOpenAssistantPptx,
  assistantPreviewPptxAutoOpenTarget,
  onOpenFileLink,
  onOpenSubagentSession,
  handleOpenSubagentSession,
  onOpenPlanDetail,
  handleOpenPlanDetail,
  onOpenWorkflowRun,
  handleOpenWorkflowRun,
  onOpenWorkflowActorSession,
  handleOpenWorkflowActorSession,
  onOpenWorkflowWorkspace,
  handleOpenWorkflowWorkspace,
  onOpenWorkflowArtifact,
  handleOpenWorkflowArtifact,
  onOpenAttachmentPreview,
  handleOpenAttachmentPreview,
  readOnly,
  runtimeReady,
  handleCancelBackgroundWork,
  dynamicWorkflowEnabled,
  dispatchCommand,
  sendTextRef,
  workflowSaveCandidatesByRunId,
  workflowRunByToolCallId,
  workflowRunByRunId,
  workflowRunPendingQuestionsByRunId,
  workflowGraphByToolCallId,
  workflowFillGraphByRunId,
  workflowDraftByToolCallId,
  workspaceFileRewindEnabled,
  fileRewindLockedHint,
  handleFetchFileChanges,
  handlePreviewFileRewind,
  handleApplyFileRewind,
  attachmentRead,
  attachmentReadRange,
}: UseConversationRowContextOptions) {
  // resumeWorkflowRun：工具卡页脚的 Resume。与详情页
  // 同一条 v4 命令，不携 baseRevision；`name` 喂恢复后完成通知的主题。
  const handleResumeWorkflowRun = useCallback(
    (workId: string, name?: string) => {
      if (!sessionId) return;
      void dispatchCommand(
        "resumeWorkflowRun",
        { workId, ...(name ? { name } : {}) },
        sessionId,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(`[v4-pane] resumeWorkflowRun 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  // amendWorkflowRunSettings：run 卡的「配置」。回 ACK 给弹层——拒绝理由画在弹层里，不是控制台的一行 warn。门与 Resume 相同。
  const handleAmendWorkflowRunSettings = useCallback(
    (workId: string, change: WorkflowRunSettingsChange): Promise<CommandAck> =>
      dispatchCommand("amendWorkflowRunSettings", { workId, ...change }, sessionId),
    [dispatchCommand, sessionId],
  );
  const workflowSessionModel = useMemo(
    () => workflowSessionModelOf(snapshot?.sessionId === sessionId ? snapshot?.config : undefined),
    [sessionId, snapshot?.config, snapshot?.sessionId],
  );

  /**
   * 「让 ZCode 帮我提炼保存」那条用户消息的发送口（docs/dynamic-workflow/transcript-and-notifications.md
   * 「The message the lead sends」）：与中枢的「提升为全局」同一条先例——GUI 写、自动发、用户不再确认。
   *
   * 经 ref 转一手而不是直接引 `handleSendText`：后者定义在本文件更下面，而 rowContext 的 memo
   * 工厂在**同一次渲染里**就会跑到，直接引会落进 TDZ。ref 在渲染中赋值，点击总在挂载之后。
   */
  const handleSendWorkflowSaveRequest = useCallback(async (text: string) => {
    const send = sendTextRef.current;
    if (send === null) throw new Error("send path not mounted");
    const result = await send(text);
    // 被挡下（会话忙着确认别的、队列暂停待确认）就不是「已交给 ZCode」：抛回弹层，让它留在原处。
    if (result !== "sent") throw new Error(`workflow save request not sent: ${result}`);
  }, [sendTextRef]);

  return useMemo<ConversationRowRenderContext>(
    () => ({
      workspacePath,
      workspaceHomePath,
      workspaceIdentity,
      workspaceRemoteSessionId: remoteSessionId ?? undefined,
      modelSelectionView: modelSelectionDisplayView,
      logEpoch: snapshot?.logEpoch,
      theme,
      codePreviewSettings,
      sessionId,
      rootSessionId: rootSessionId ?? sessionId,
      compactForRemoteControl,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      awaitingConfirmationReasoningRowIds,
      messageStreamShowReasoning,
      messageStreamShowTodos,
      onNavigateToRow: handleNavigateToRow,
      onOpenBrowserUrl,
      onOpenAutomationsMain,
      onOpenCodeViewer,
      onAutoOpenAssistantPptx: runtimeReady ? handleAutoOpenAssistantPptx : undefined,
      assistantPreviewPptxAutoOpenTarget,
      onOpenFileLink,
      onOpenSubagentSession:
        runtimeReady && onOpenSubagentSession ? handleOpenSubagentSession : undefined,
      onOpenPlanDetail: runtimeReady && onOpenPlanDetail ? handleOpenPlanDetail : undefined,
      onOpenWorkflowRun: runtimeReady && onOpenWorkflowRun ? handleOpenWorkflowRun : undefined,
      onOpenWorkflowActor:
        runtimeReady && onOpenWorkflowActorSession ? handleOpenWorkflowActorSession : undefined,
      onOpenWorkflowWorkspace:
        runtimeReady && onOpenWorkflowWorkspace ? handleOpenWorkflowWorkspace : undefined,
      onOpenWorkflowArtifact:
        runtimeReady && onOpenWorkflowArtifact ? handleOpenWorkflowArtifact : undefined,
      onOpenAttachmentPreview:
        runtimeReady && onOpenAttachmentPreview ? handleOpenAttachmentPreview : undefined,
      onCancelBackgroundWork: readOnly || !runtimeReady ? undefined : handleCancelBackgroundWork,
      // Resume 进入会话上下文的唯一供给点；灰度与只读两道门都在 resolveWorkflowResumeHandler 里，
      // 断在这里等于工具卡页脚与摘要卡的按钮一起消失。
      onResumeWorkflowRun: resolveWorkflowResumeHandler({
        readOnly: readOnly || !runtimeReady,
        dynamicWorkflowEnabled,
        handler: handleResumeWorkflowRun,
      }),
      onAmendWorkflowRunSettings:
        runtimeReady && sessionId
          ? resolveWorkflowResumeHandler({
              readOnly,
              dynamicWorkflowEnabled,
              handler: handleAmendWorkflowRunSettings,
            })
          : undefined,
      // 保存与 Resume 同一道门、同一个供给点：写文件与起引擎都属于「Resume 被收走的地方一并收走」
      // （docs/dynamic-workflow/launch.md「Gray release」）。芯片不经这道门，它只是一条事实。
      onSendWorkflowSaveRequest:
        runtimeReady && sessionId
          ? resolveWorkflowResumeHandler({
              readOnly,
              dynamicWorkflowEnabled,
              handler: handleSendWorkflowSaveRequest,
            })
          : undefined,
      workflowSaveCandidatesByRunId,
      ...(workflowSessionModel === undefined ? {} : { workflowSessionModel }),
      workflowRunByToolCallId,
      workflowRunByRunId,
      workflowRunPendingQuestionsByRunId,
      workflowGraphByToolCallId,
      workflowFillGraphByRunId,
      workflowDraftByToolCallId,
      fetchFileChanges: runtimeReady ? handleFetchFileChanges : undefined,
      previewFileRewind:
        runtimeReady && workspaceFileRewindEnabled ? handlePreviewFileRewind : undefined,
      applyFileRewind:
        runtimeReady && workspaceFileRewindEnabled ? handleApplyFileRewind : undefined,
      fileRewindLocked: fileRewindLockedHint,
      readAttachment: runtimeReady ? attachmentRead : undefined,
      readAttachmentRange: runtimeReady ? attachmentReadRange : undefined,
    }),
    [
      workspacePath,
      workspaceHomePath,
      workspaceIdentity,
      remoteSessionId,
      modelSelectionDisplayView,
      snapshot?.logEpoch,
      theme,
      codePreviewSettings,
      sessionId,
      rootSessionId,
      compactForRemoteControl,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      awaitingConfirmationReasoningRowIds,
      messageStreamShowReasoning,
      messageStreamShowTodos,
      handleNavigateToRow,
      onOpenBrowserUrl,
      onOpenAutomationsMain,
      onOpenCodeViewer,
      handleAutoOpenAssistantPptx,
      assistantPreviewPptxAutoOpenTarget,
      onOpenFileLink,
      onOpenSubagentSession,
      handleOpenSubagentSession,
      onOpenPlanDetail,
      handleOpenPlanDetail,
      onOpenWorkflowRun,
      handleOpenWorkflowRun,
      onOpenWorkflowActorSession,
      handleOpenWorkflowActorSession,
      onOpenWorkflowWorkspace,
      handleOpenWorkflowWorkspace,
      onOpenWorkflowArtifact,
      handleOpenWorkflowArtifact,
      onOpenAttachmentPreview,
      handleOpenAttachmentPreview,
      readOnly,
      runtimeReady,
      handleCancelBackgroundWork,
      dynamicWorkflowEnabled,
      handleResumeWorkflowRun,
      handleAmendWorkflowRunSettings,
      handleSendWorkflowSaveRequest,
      workflowSaveCandidatesByRunId,
      workflowSessionModel,
      workflowRunByToolCallId,
      workflowRunByRunId,
      workflowRunPendingQuestionsByRunId,
      workflowGraphByToolCallId,
      workflowFillGraphByRunId,
      workflowDraftByToolCallId,
      workspaceFileRewindEnabled,
      fileRewindLockedHint,
      handleFetchFileChanges,
      handlePreviewFileRewind,
      handleApplyFileRewind,
      attachmentRead,
      attachmentReadRange,
    ],
  );
}
