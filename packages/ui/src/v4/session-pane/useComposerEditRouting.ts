import { useCallback, useMemo, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { ConversationSelectionText } from "@zcode/shared";
import type {
  AttachmentRef,
  CommandAck,
  ConversationRowTarget,
  ConversationSnapshot,
} from "@zcode/shared/zcode-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import {
  composerEditSessionKey,
  getComposerEditSession,
  useComposerEditMode,
  useComposerEditStore,
  useQueueConfigApplyPrompt,
  type ComposerEditSession,
} from "@/composer-edit-mode/index.js";
import type { OpenSelectionSideChatRequest } from "@/lib/workspaceSidePane.js";
import { logger } from "@/logger.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import type {
  ConversationComposerSendOptions,
  ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import type { DirectWorkerSteerTarget } from "@/v4/directWorkerSteerLedger.js";
import { parseSelectionSideSlashCommand } from "@/v4/slashCommands.js";
import type { ConversationPromptTelemetrySeed } from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import {
  composerEditQueueKindMismatch,
  createDraftConfigReader,
  type SessionPaneCommandDispatch,
  type SessionPaneIntl,
} from "./helpers.js";

export interface UseComposerEditRoutingOptions {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  remoteSessionId?: string | null;
  snapshot: ConversationSnapshot | null;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  composerDraftStateRef: MutableRefObject<{ hasContent: boolean; busy: boolean }>;
  composerTextRef: MutableRefObject<string>;
  draftConfigRef: ReturnType<typeof useDraftConfigControl>["draftConfigRef"];
  keepEditConfigOnExit: ReturnType<typeof useDraftConfigControl>["keepEditConfigOnExit"];
  restoreRecalledComposerDraft: ReturnType<
    typeof useDraftConfigControl
  >["restoreRecalledComposerDraft"];
  runtimeReady: boolean;
  attachmentRead: ReturnType<typeof useV4Conversation>["attachmentRead"];
  dispatchCommand: SessionPaneCommandDispatch;
  createSubmissionFromComposer: () => ComposerSubmissionConfig | null;
  focusTimelineToLatest: () => void;
  handleEdit: (
    target: ConversationRowTarget,
    newText: string,
    attachments?: readonly AttachmentRef[],
    workspaceMode?: "preserve" | "rewind",
    conversationQuotes?: ConversationSelectionText[],
    submission?: ComposerSubmissionConfig | null,
    telemetrySeed?: ConversationPromptTelemetrySeed,
    options?: ConversationComposerSendOptions,
  ) => Promise<false | "blocked" | CommandAck>;
  onOpenSelectionSideChat?: (request: OpenSelectionSideChatRequest) => void;
  blockingInteractionIdRef: MutableRefObject<string | null>;
  handleOpenSelectionSideConversationWithPrompt: (
    text: string,
    telemetrySeed?: ConversationPromptTelemetrySeed,
  ) => Promise<boolean>;
  sendComposerText: (
    text: string,
    options?: ConversationComposerSendOptions,
  ) => Promise<ConversationComposerSendResult>;
  directSteerTarget: DirectWorkerSteerTarget | null;
  handleSendDirectWorkerSteer: (
    target: DirectWorkerSteerTarget,
    text: string,
    options?: ConversationComposerSendOptions,
  ) => Promise<ConversationComposerSendResult>;
  setComposerEditSubmitRequest: Dispatch<SetStateAction<number>>;
  intl: SessionPaneIntl;
  /** 外部 composer（悬浮胶囊）时，把回退回填正文同步送进外部输入框。 */
  onExternalRefillText?: (text: string) => void;
}

export function useComposerEditRouting({
  sessionId,
  workspacePath,
  workspaceIdentity,
  workspaceKey,
  remoteSessionId,
  snapshot,
  snapshotRef,
  composerDraftStateRef,
  composerTextRef,
  draftConfigRef,
  keepEditConfigOnExit,
  restoreRecalledComposerDraft,
  runtimeReady,
  attachmentRead,
  dispatchCommand,
  createSubmissionFromComposer,
  focusTimelineToLatest,
  handleEdit,
  onOpenSelectionSideChat,
  blockingInteractionIdRef,
  handleOpenSelectionSideConversationWithPrompt,
  sendComposerText,
  directSteerTarget,
  handleSendDirectWorkerSteer,
  setComposerEditSubmitRequest,
  intl,
  onExternalRefillText,
}: UseComposerEditRoutingOptions) {
  const readComposerDraftConfig = useMemo(
    () => createDraftConfigReader(draftConfigRef),
    [draftConfigRef],
  );
  const dispatchComposerEditCommand = useCallback(
    (
      type: "lockQueueItemEdit" | "releaseQueueItemEdit" | "recallUserQuery",
      payload: Record<string, unknown>,
      targetSessionId: string,
      options?: { baseRevision?: number; baseLogEpoch?: string },
    ) =>
      dispatchCommand(type, payload, targetSessionId, options?.baseRevision, options?.baseLogEpoch),
    [dispatchCommand],
  );
  const composerEdit = useComposerEditMode({
    sessionId,
    workspacePath,
    workspaceIdentity,
    workspaceKey,
    remoteSessionId: remoteSessionId ?? undefined,
    snapshot,
    snapshotRef,
    composerDraftStateRef,
    composerTextRef,
    readCurrentDraftConfig: readComposerDraftConfig,
    restoreRecalledComposerDraft,
    readAttachment: runtimeReady ? attachmentRead : undefined,
    dispatchCommand: dispatchComposerEditCommand,
    intl,
    onExternalRefill: onExternalRefillText,
  });
  const composerEditInvalidReasonRef = useRef(composerEdit.invalidReason);
  composerEditInvalidReasonRef.current = composerEdit.invalidReason;
  const { finishEdit: finishComposerEdit, editorId: composerEditorId } = composerEdit;
  const readQueueItems = useCallback(() => {
    const current = snapshotRef.current;
    return current?.sessionId === sessionId ? current.queue.items : null;
  }, [sessionId, snapshotRef]);
  const promptApplyEditConfigToQueue = useQueueConfigApplyPrompt({
    sessionId,
    readQueueItems,
    dispatchCommand,
  });

  /**
   * composer 编辑态的发送路由（docs/ui/composer-edit-mode.md）：发送按钮与 Enter 不变，
   * 只把提交改投 editUserQuery / editQueueItem。返回 blocked 让 composer 保留编辑内容。
   */
  const submitComposerEdit = useCallback(
    async (
      editSession: ComposerEditSession,
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return "blocked";
      const submission =
        options?.submission === undefined ? createSubmissionFromComposer() : options.submission;
      // composer 展示的就是完整附件列表：显式提交完整数组，[] 表示用户删除了全部附件。
      const attachments = options?.attachments ?? [];
      const editKey = composerEditSessionKey(workspaceKey, sessionId);
      if (editSession.target.kind === "userQuery") {
        const result = await handleEdit(
          { rowId: editSession.target.rowId, entityId: editSession.target.entityId },
          text,
          attachments,
          editSession.rewindSelected && editSession.workspaceRewind?.enabled
            ? "rewind"
            : "preserve",
          // 引用缺省会让 CLI 回退到原消息的引用；编辑态展示的是完整列表，必须显式提交。
          options?.conversationQuotes ?? [],
          submission,
          options?.telemetrySeed,
          options,
        );
        if (result === "blocked") return "blocked";
        if (result === false) {
          toast(intl.formatMessage({ id: "chat.composerEdit.saveFailed" }));
          return "blocked";
        }
        if (
          result.result?.type === "editUserQuery" &&
          result.result.disposition === "blocked" &&
          result.result.preview
        ) {
          // 文件回退被阻止：保持编辑态，由用户决定是否改为只重置对话。
          useComposerEditStore
            .getState()
            .update(editKey, { conflictPreview: result.result.preview });
          return "blocked";
        }
        // 编辑态在 composer 结算（附件 adopt）后由 onSubmissionSettled 退出。
        focusTimelineToLatest();
        if (result.result?.type === "createSelectionSideSession") {
          onOpenSelectionSideChat?.({
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
            parentSessionId: sessionId,
            childSessionId: result.result.sessionId,
          });
        } else if (
          submission &&
          (result.result?.type !== "editUserQuery" ||
            !result.result.replacementKind ||
            result.result.replacementKind === "sendText" ||
            result.result.replacementKind === "sendGoalCommand")
        ) {
          promptApplyEditConfigToQueue(submission);
        }
        return "sent";
      }
      const kindMismatch = composerEditQueueKindMismatch(editSession.inputKind, text);
      if (kindMismatch) {
        toast(intl.formatMessage({ id: `chat.composerEdit.kindMismatch.${kindMismatch}` }));
        return "blocked";
      }
      const ack = await dispatchCommand(
        "editQueueItem",
        {
          queueItemId: editSession.target.queueItemId,
          newText: text,
          editorId: composerEditorId,
          attachments: [...attachments],
          // composer 展示的是完整引用列表：显式提交，[] 表示用户移除了全部会话引用。
          conversationQuotes: options?.conversationQuotes ?? [],
          ...(submission
            ? {
                modelSelection: submission.modelSelection,
                mode: submission.mode,
                planEnabled: submission.planEnabled,
              }
            : {}),
        },
        // Bug 根因：曾按 CAS 携带 baseRevision；运行中 revision 持续递增，提交被 staleRevision
        // 拒绝后编辑态无法退出（goal 队列 E2E 并发跑时复现）。并发保护改由 CLI 编辑锁承担。
        sessionId,
      );
      if (ack.status === "accepted" || ack.status === "duplicate") {
        if (submission) promptApplyEditConfigToQueue(submission, editSession.target.queueItemId);
        return "sent";
      }
      logger.warn(`[v4-pane] editQueueItem 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      // noop / lockLost 由投影驱动状态条进入失效态；其余失败提示重试，编辑内容都保留。
      if (ack.status !== "noop" && ack.reasonCode !== "guard.queueEditLockLost") {
        toast(intl.formatMessage({ id: "chat.composerEdit.saveFailed" }));
      }
      return "blocked";
    },
    [
      composerEditorId,
      createSubmissionFromComposer,
      dispatchCommand,
      focusTimelineToLatest,
      handleEdit,
      intl,
      promptApplyEditConfigToQueue,
      onOpenSelectionSideChat,
      remoteSessionId,
      sessionId,
      snapshotRef,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );

  const handleSendText = useCallback(
    async (
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      const pendingBlockingId = blockingInteractionIdRef.current;
      if (pendingBlockingId) {
        // 产品规则（2026-12-23，取代 Ticket 02 收起态核对截胡）：只要存在挂起阻塞交互，无论弹窗展开
        // 还是收起、核对开关是否开启，主输入框普通新消息都不再转 askSideQuestion、不被开关阻断，
        // 也不被编辑态或 Worker 直达纠偏截走；只有 /side <问题>、/btw <问题> 走不打断挂起项的只读辅助对话，
        // 其余普通消息统一带 requestedDelivery: "startNow" 交 CLI 原子取消挂起项并立即开主会话新轮。
        const sideCommand = parseSelectionSideSlashCommand(text, options?.attachments ?? [], {
          enabledCommandNames: ["side", "btw"],
          ...(options?.contextAttachmentCount
            ? { contextAttachmentCount: options.contextAttachmentCount }
            : {}),
        });
        if (sideCommand) {
          try {
            const created = await handleOpenSelectionSideConversationWithPrompt(
              sideCommand.text,
              options?.telemetrySeed,
            );
            return created ? "sent" : "blocked";
          } catch (error) {
            logger.warn("[v4-pane] 挂起期间创建只读辅助对话失败", {
              error: error instanceof Error ? error.message : String(error),
              interactionId: pendingBlockingId,
            });
            return "blocked";
          }
        }
        return sendComposerText(text, { ...options, requestedDelivery: "startNow" });
      }
      const editSession = sessionId
        ? getComposerEditSession(composerEditSessionKey(workspaceKey, sessionId))
        : undefined;
      if (editSession && composerEditInvalidReasonRef.current === null) {
        return submitComposerEdit(editSession, text, options);
      }
      // Ticket 05 Pass 5B-2：选中运行中 Worker 后，Composer 纯文本提交直达该 Worker，
      // 不走 sendText / 入口 Decider，也不回落主模型；未选中目标时保持原 entry 路由。
      if (directSteerTarget) {
        return handleSendDirectWorkerSteer(directSteerTarget, text, options);
      }
      // 失效态的发送是普通新消息；结算后同样由 onSubmissionSettled 退出编辑态并恢复原草稿。
      return sendComposerText(text, options);
    },
    [
      blockingInteractionIdRef,
      directSteerTarget,
      handleOpenSelectionSideConversationWithPrompt,
      handleSendDirectWorkerSteer,
      sendComposerText,
      sessionId,
      submitComposerEdit,
      workspaceKey,
    ],
  );
  const handleComposerSubmissionSettled = useCallback(
    (scopeId: string) => {
      if (!sessionId) return;
      const editSession = getComposerEditSession(composerEditSessionKey(workspaceKey, sessionId));
      // 只结束本次提交所属的编辑；提交期间已切换到另一编辑目标时保持新编辑态。
      if (editSession?.scopeId !== scopeId) return;
      // 提交成功：回到原草稿时保留编辑态的模型与 mode（docs/ui/composer-edit-mode.md）。
      keepEditConfigOnExit(scopeId);
      finishComposerEdit();
    },
    [finishComposerEdit, keepEditConfigOnExit, sessionId, workspaceKey],
  );

  const handleComposerEditConflictConversationOnly = useCallback(() => {
    if (sessionId) {
      useComposerEditStore.getState().update(composerEditSessionKey(workspaceKey, sessionId), {
        conflictPreview: undefined,
        rewindSelected: false,
      });
    }
    setComposerEditSubmitRequest((request) => request + 1);
  }, [sessionId, setComposerEditSubmitRequest, workspaceKey]);
  const handleComposerEditConflictOpenChange = useCallback(
    (open: boolean) => {
      if (open || !sessionId) return;
      useComposerEditStore
        .getState()
        .update(composerEditSessionKey(workspaceKey, sessionId), { conflictPreview: undefined });
    },
    [sessionId, workspaceKey],
  );

  return {
    composerEdit,
    handleSendText,
    handleComposerSubmissionSettled,
    handleComposerEditConflictConversationOnly,
    handleComposerEditConflictOpenChange,
  };
}
