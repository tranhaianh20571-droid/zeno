import { useCallback, type MutableRefObject } from "react";
import type { ConversationSelectionText, ModelSelection } from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import { selectGenUiModelContext } from "@zcode/shared/gen-ui";
import type {
  AttachmentRef,
  CommandAck,
  ConversationRowTarget,
  ConversationSnapshot,
} from "@zcode/shared/zcode-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import {
  prepareHighspeedSendContext,
  type HighspeedSendContext,
  type HighspeedTurnPreparer,
} from "@/highspeed/highspeedSend.js";
import type { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { reportAppTelemetryEvent } from "@/lib/appTelemetry.js";
import { resolveSelectionSideInheritedModel } from "@/lib/selectionSideInheritedModel.js";
import type { OpenSelectionSideChatRequest } from "@/lib/workspaceSidePane.js";
import { logger } from "@/logger.js";
import { formatManagedWorktreeError } from "@/managed-worktrees/index.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import type { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import type { ConversationComposerSendOptions } from "@/v4/ConversationComposer.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { resolveConversationSubmission } from "@/v4/slashCommands.js";
import {
  buildConversationRewindTelemetryEvent,
  resolveConversationRewindTarget,
  type ConversationPromptTelemetrySeed,
} from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import type { useScopedConversationTelemetrySupervisor } from "@/v4/telemetry/ConversationTelemetryAttachment.js";
import type {
  HighspeedPaneOrigin,
  SessionPaneCommandDispatch,
  SessionPaneIntl,
} from "./helpers.js";

export interface UseSessionTurnActionsOptions {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  appSlashCommands: AppSlashCommand[] | undefined;
  availableSelectionSideSlashCommandNames: string[];
  baseWorkspaceServices: ReturnType<typeof useBaseWorkspaceServices>;
  captureHighspeedPaneOrigin: () => HighspeedPaneOrigin;
  conversationTelemetry: ReturnType<typeof useScopedConversationTelemetrySupervisor>;
  dispatchCommand: SessionPaneCommandDispatch;
  focusTimelineToLatest: () => void;
  intl: SessionPaneIntl;
  modelSelectionView: ModelSelectionView | null;
  onOpenSelectionSideChat?: (request: OpenSelectionSideChatRequest) => void;
  onSessionCreated?: (sessionId: string, origin?: "draft-promotion") => void;
  platform: ReturnType<typeof useOptionalPlatform>;
  prepareHighspeedTurnFrom: (origin: HighspeedPaneOrigin) => HighspeedTurnPreparer;
  recommendStartPlan: (selection: ModelSelection) => Promise<ModelSelection | null>;
  selectionSideChatKey: string | null;
  viewWorktreeCreation: ReturnType<typeof useZCodeSessionStore.getState>["viewWorktreeCreation"];
}

export function useSessionTurnActions({
  sessionId,
  workspacePath,
  workspaceIdentity,
  snapshotRef,
  appSlashCommands,
  availableSelectionSideSlashCommandNames,
  baseWorkspaceServices,
  captureHighspeedPaneOrigin,
  conversationTelemetry,
  dispatchCommand,
  focusTimelineToLatest,
  intl,
  modelSelectionView,
  onOpenSelectionSideChat,
  onSessionCreated,
  platform,
  prepareHighspeedTurnFrom,
  recommendStartPlan,
  selectionSideChatKey,
  viewWorktreeCreation,
}: UseSessionTurnActionsOptions) {
  const handleFork = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // forkAssistant 是 CAS 命令：baseRevision 取当前投影 revision。
      void dispatchCommand(
        "forkAssistant",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      ).then(
        (ack) => {
          if (ack.status !== "accepted" && ack.status !== "duplicate") {
            // 失败 ACK 也是正常 RPC 返回；只写开发日志会让生产端看起来点击无反应。
            logger.lifecycle.warn("[v4-pane] fork 被拒绝", {
              sessionId,
              status: ack.status,
              reasonCode: ack.reasonCode,
            });
            toast(intl.formatMessage({ id: "chat.message.fork.failed" }));
            return;
          }
          if (ack.result?.type === "forkAssistant") {
            // 原地切到 child session（与新建会话同一选择路径）。
            onSessionCreated?.(ack.result.sessionId);
          }
        },
        (error: unknown) => {
          logger.lifecycle.warn("[v4-pane] fork 请求失败", { sessionId, error });
          toast(intl.formatMessage({ id: "chat.message.fork.failed" }));
        },
      );
    },
    [dispatchCommand, intl, onSessionCreated, sessionId, snapshotRef],
  );
  const handleForkToWorktree = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      const service = baseWorkspaceServices.managedWorktreeService;
      if (!sessionId || current === null || !service) return;
      // 与原地分叉同一 CAS 语义；Host 建 worktree、预留子任务并注入 targetCwd 后转发给项目 CLI。
      const envelope = createCommandEnvelope({
        type: "forkAssistant",
        sessionId,
        payload: { target } as never,
        baseRevision: current.revision,
        ...(current.logEpoch ? { baseLogEpoch: current.logEpoch } : {}),
      });
      void service
        .forkToWorktree({
          workspacePath,
          // 远程项目由 router 按 identity 转发到项目所在设备（docs/git/worktree.md §8.4）。
          ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}),
          envelope,
        })
        .then(
          (result) => {
            if (!result.ok) {
              toast(formatManagedWorktreeError(intl, result.error.code));
              return;
            }
            // 主区切到创建记录；子任务启动后由 Shell 的 settlement 处理打开（§3.6）。
            viewWorktreeCreation(workspacePath, result.creationId, workspaceIdentity);
          },
          (error: unknown) => {
            logger.warn("[v4-pane] fork 到 worktree 失败", { error });
            toast(formatManagedWorktreeError(intl, error));
          },
        );
    },
    [
      baseWorkspaceServices.managedWorktreeService,
      intl,
      sessionId,
      snapshotRef,
      viewWorktreeCreation,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const handleEdit = useCallback(
    async (
      target: ConversationRowTarget,
      newText: string,
      attachments?: readonly AttachmentRef[],
      workspaceMode: "preserve" | "rewind" = "preserve",
      conversationQuotes?: ConversationSelectionText[],
      submission?: ComposerSubmissionConfig | null,
      // 只有 composer 的真实用户提交携带；配置读取失败后的自动重发不计入编辑埋点。
      telemetrySeed?: ConversationPromptTelemetrySeed,
      options?: ConversationComposerSendOptions,
    ) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return false;
      const editOrigin = captureHighspeedPaneOrigin();
      if (
        !newText.trim() &&
        (!attachments || attachments.length === 0) &&
        !conversationQuotes?.length
      ) {
        logger.warn("[v4-pane] edit 跳过：编辑内容为空且无附件");
        return false;
      }
      const intent = resolveConversationSubmission(newText, attachments, {
        contextAttachmentCount: options?.contextAttachmentCount ?? conversationQuotes?.length ?? 0,
        enabledCommandNames: appSlashCommands?.some(
          (command) => command.value === "side" || command.value === "btw",
        )
          ? availableSelectionSideSlashCommandNames
          : [],
      });
      if (intent.kind === "emptyGoal" || intent.kind === "unsupportedGoal") {
        toast(
          intl.formatMessage({
            id:
              intent.kind === "emptyGoal"
                ? "chat.goal.emptyObjective"
                : "chat.goal.unsupportedCommand",
          }),
        );
        return "blocked" as const;
      }
      if (
        submission?.planEnabled &&
        (intent.kind === "sendGoalCommand" || intent.kind === "resumeGoal")
      ) {
        toast(intl.formatMessage({ id: "chat.goal.planModeBlocked" }));
        return "blocked" as const;
      }
      if (intent.kind === "sendText" || intent.kind === "sendGoalCommand") {
        if (submission) {
          const selection = await recommendStartPlan(submission.modelSelection);
          if (!selection) return false;
          submission = { ...submission, modelSelection: selection };
        }
      }
      if (intent.kind === "createSelectionSideSession") {
        if (!selectionSideChatKey || !onOpenSelectionSideChat) return false;
        const inherited = resolveSelectionSideInheritedModel(current.config, modelSelectionView);
        const chosen = inherited ? await recommendStartPlan(inherited) : undefined;
        if (chosen === null) return false;
        if (submission && chosen) submission = { ...submission, modelSelection: chosen };
      }
      const highspeed =
        intent.kind === "sendText"
          ? await prepareHighspeedSendContext(
              sessionId,
              prepareHighspeedTurnFrom(editOrigin),
              submission?.modelSelection,
            )
          : null;
      const genUiContext =
        intent.kind === "sendText" && baseWorkspaceServices.genUiService
          ? await baseWorkspaceServices.genUiService
              .listState({ workspacePath, workspaceIdentity, sessionId })
              .then(selectGenUiModelContext)
              .catch(() => [])
          : [];
      const latest = snapshotRef.current;
      if (!latest || latest.sessionId !== sessionId) {
        logger.warn("[v4-pane] edit 跳过：Highspeed prepare 后 session 已切换");
        return false;
      }
      // 必须在 dispatch 前取：ACK 时被编辑的轮次已从行窗口截掉。
      const rewindTarget = telemetrySeed
        ? resolveConversationRewindTarget(latest.rows.window, target.rowId)
        : null;
      let editCommandId: string | null = null;
      // 运行中编辑重发会先打断当前轮（空闲时没有 active 轮，不记）。
      const revokeEditIntent = conversationTelemetry?.noteInterruptIntent({
        sessionId,
        source: "edit_resend",
      });
      const ack = await dispatchCommand(
        "editUserQuery",
        {
          target,
          newText,
          replacementKind: intent.kind,
          contextAttachmentCount:
            options?.contextAttachmentCount ?? conversationQuotes?.length ?? 0,
          genUiContext,
          ...(options?.source ? { source: options.source } : {}),
          ...(options?.sharedContextRefs?.length
            ? { context_refs: options.sharedContextRefs }
            : {}),
          workspaceMode,
          conversationQuotes,
          // editUserQuery 的 attachments 缺省表示保留 canonical 原附件；
          // 只有显式透传 []，CLI 才能区分“用户删除全部”与“调用方未修改附件”。
          ...(attachments ? { attachments: [...attachments] } : {}),
          // composer 编辑态复用普通发送的工具栏：本次重跑使用编辑时的模型/模式/Plan。
          ...(submission
            ? {
                modelSelection: submission.modelSelection,
                mode: submission.mode,
                planEnabled: submission.planEnabled,
              }
            : {}),
          ...highspeed?.override,
        },
        sessionId,
        latest.revision,
        latest.logEpoch,
        // Bug 根因：编辑重发曾不带 seed，这一轮没有 send_btn / completion / agent_step。
        // localTtft 维持原口径不纳入编辑轮。
        telemetrySeed && {
          ...telemetrySeed,
          localTtft: undefined,
          extraDetail: { ...telemetrySeed.extraDetail, send_type: "edit" },
        },
        highspeed?.acceleratedCard,
        (envelope) => {
          editCommandId = envelope.commandId;
        },
      );
      if (platform && rewindTarget && editCommandId) {
        void reportAppTelemetryEvent(
          platform,
          buildConversationRewindTelemetryEvent({
            action: "edit_resend",
            sessionId,
            commandId: editCommandId,
            target: rewindTarget,
            workspaceMode,
            ack,
          }),
          "SessionPane",
        );
      }
      if (ack.status !== "accepted" && ack.status !== "duplicate") {
        revokeEditIntent?.();
        logger.warn(`[v4-pane] edit 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        return false;
      }
      // fork ACK 只做旧协议解码兼容；新 edit 永不导航 child。blocked 由行内冲突弹窗处理。
      return ack;
    },
    [
      appSlashCommands,
      availableSelectionSideSlashCommandNames,
      baseWorkspaceServices,
      captureHighspeedPaneOrigin,
      conversationTelemetry,
      dispatchCommand,
      intl,
      modelSelectionView,
      onOpenSelectionSideChat,
      platform,
      prepareHighspeedTurnFrom,
      recommendStartPlan,
      selectionSideChatKey,
      sessionId,
      snapshotRef,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const dispatchRetryTurn = useCallback(
    async (target: ConversationRowTarget): Promise<CommandAck> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) {
        throw new Error("retryTurn 缺少当前 session 投影");
      }
      // retryTurn 是 CAS 命令：baseRevision 取当前投影 revision。
      return dispatchCommand(
        "retryTurn",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      );
    },
    [dispatchCommand, sessionId, snapshotRef],
  );

  const handleRetry = useCallback(
    (target: ConversationRowTarget) => {
      void dispatchRetryTurn(target)
        .then((ack) => {
          if (ack.status !== "accepted") {
            logger.warn(`[v4-pane] retry 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
        })
        .catch((error: unknown) => {
          logger.warn("[v4-pane] retry 提交失败", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [dispatchRetryTurn],
  );

  const handleAssistantFeedback = useCallback(
    async (
      target: ConversationRowTarget,
      feedback: "like" | "dislike" | null,
    ): Promise<boolean> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return false;
      const ack = await dispatchCommand(
        "setAssistantFeedback",
        { target, feedback },
        sessionId,
        current.revision,
        current.logEpoch,
      );
      const accepted = ack.status === "accepted" || ack.status === "duplicate";
      if (!accepted) {
        logger.warn(`[v4-pane] assistant 反馈被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
      return accepted;
    },
    [dispatchCommand, sessionId, snapshotRef],
  );

  const handleDeleteQueueItem = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      const sourceCommandId = current.queue.items.find(
        (item) => item.queueItemId === queueItemId,
      )?.sourceCommandId;
      void dispatchCommand("deleteQueueItem", { queueItemId }, sessionId, current.revision).then(
        (ack) => {
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] deleteQueueItem 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
            return;
          }
          if (sourceCommandId) pendingCommandRegistry.settle(sessionId, sourceCommandId);
        },
      );
    },
    [dispatchCommand, sessionId, snapshotRef],
  );

  const handleSendQueuedNow = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // 用户明确点击“立即发送”时，视觉意图等价于点击“滚动到底部”；command 的
      // reserve/stop/promote 生命周期仍由 CLI 裁决，不把滚动状态混入协议。
      focusTimelineToLatest();
      const highspeedOrigin = captureHighspeedPaneOrigin();
      void (async () => {
        const queueItem = current.queue.items.find((item) => item.queueItemId === queueItemId);
        let highspeedOverride: HighspeedSendContext["override"] = {};
        if (queueItem?.highspeed && queueItem.highspeed.expiresAt > Date.now()) {
          const refreshed = await prepareHighspeedSendContext(
            sessionId,
            prepareHighspeedTurnFrom(highspeedOrigin),
            queueItem.modelSelection,
          );
          // Bug 原因：CLI 暂存 runtime 可能跨异步边界缺失；手动提升时补充同一张卡的
          // 新 runtime。若服务返回了不同卡，不得把原队列意图悄悄改绑到另一张卡。
          if (refreshed.acceleratedCard?.cardId === queueItem.highspeed.cardId) {
            highspeedOverride = refreshed.override;
          }
        }
        const latest = snapshotRef.current;
        const latestQueueItem = latest?.queue.items.find(
          (item) => item.queueItemId === queueItemId,
        );
        if (!latest || latest.sessionId !== sessionId || !latestQueueItem) {
          logger.warn("[v4-pane] sendQueuedNow 跳过：Highspeed prepare 后队列状态已变化", {
            queueItemId,
          });
          return null;
        }
        // 队列项「立即」会先停掉正在运行的轮再执行这一项。
        const revokeIntent = conversationTelemetry?.noteInterruptIntent({
          sessionId,
          source: "queue_send_now",
        });
        const ack = await dispatchCommand(
          "sendQueuedNow",
          { queueItemId, ...highspeedOverride },
          sessionId,
          latest.revision,
        );
        // 被拒或 noop 都没有打断这一轮。
        if (ack.status !== "accepted" && ack.status !== "duplicate") revokeIntent?.();
        return ack;
      })().then((ack) => {
        if (!ack) return;
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(`[v4-pane] sendQueuedNow 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        }
      });
    },
    [
      captureHighspeedPaneOrigin,
      conversationTelemetry,
      dispatchCommand,
      focusTimelineToLatest,
      prepareHighspeedTurnFrom,
      sessionId,
      snapshotRef,
    ],
  );

  const handleReorderQueueItem = useCallback(
    (queueItemId: string, beforeQueueItemId: string | null) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      void dispatchCommand(
        "reorderQueueItem",
        { queueItemId, beforeQueueItemId },
        sessionId,
        current.revision,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(`[v4-pane] reorderQueueItem 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        }
      });
    },
    [dispatchCommand, sessionId, snapshotRef],
  );

  const handleResumeQueue = useCallback(async () => {
    const current = snapshotRef.current;
    if (!sessionId || !current || current.queue.autoDrain || current.queue.items.length === 0) {
      return;
    }
    const ack = await dispatchCommand(
      "setAutoDrain",
      { autoDrain: true },
      sessionId,
      current.revision,
    );
    if (ack.status !== "accepted" && ack.status !== "noop") {
      logger.warn(`[v4-pane] 恢复暂停队列被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
    }
  }, [dispatchCommand, sessionId, snapshotRef]);

  return {
    handleFork,
    handleForkToWorktree,
    handleEdit,
    handleRetry,
    handleAssistantFeedback,
    handleDeleteQueueItem,
    handleSendQueuedNow,
    handleReorderQueueItem,
    handleResumeQueue,
  };
}
