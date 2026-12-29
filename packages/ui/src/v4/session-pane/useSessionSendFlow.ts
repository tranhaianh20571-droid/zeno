import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { ModelSelection, SessionCreateSource } from "@zcode/shared";
import { selectGenUiModelContext } from "@zcode/shared/gen-ui";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import {
  prepareHighspeedSendContext,
  type HighspeedTurnPreparer,
} from "@/highspeed/highspeedSend.js";
import type { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import { getRemoteConnectionFailureCode } from "@/lib/remoteWorkspaceServiceError.js";
import type { ZCodeUiError } from "@/lib/zcodeUiError.js";
import { logger } from "@/logger.js";
import { formatManagedWorktreeError } from "@/managed-worktrees/index.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import type { useDraftSessionPrewarm } from "@/v4/composer/useDraftSessionPrewarm.js";
import type { createConfigCommandBarrier } from "@/v4/configCommandBarrier.js";
import type {
  ConversationComposerSendOptions,
  ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import { shouldFocusTimelineAfterComposerSend } from "@/v4/promptScrollFocusPolicy.js";
import {
  resolveConversationSubmission,
  type V4VisibleSlashCommand,
} from "@/v4/slashCommands.js";
import type { ConversationPromptTelemetrySeed } from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import type { useScopedConversationTelemetrySupervisor } from "@/v4/telemetry/ConversationTelemetryAttachment.js";
import {
  submissionConfigFromCommand,
  type HighspeedPaneOrigin,
  type SessionPaneCommandDispatch,
  type SessionPaneIntl,
} from "./helpers.js";

export interface UseSessionSendFlowOptions {
  sessionId: string | null;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  blockingInteractionIdRef: MutableRefObject<string | null>;
  prewarmBindingRef: MutableRefObject<ReturnType<typeof useDraftSessionPrewarm>["binding"]>;
  ensureDraftPrewarmConfigBeforeSendRef: MutableRefObject<(targetSessionId: string) => Promise<void>>;
  timelineScrollToBottomRef: MutableRefObject<(() => void) | null>;
  configCommandBarrier: ReturnType<typeof createConfigCommandBarrier>;
  conversationTelemetry: ReturnType<typeof useScopedConversationTelemetrySupervisor>;
  baseWorkspaceServices: ReturnType<typeof useBaseWorkspaceServices>;
  dispatchCommand: SessionPaneCommandDispatch;
  dispatchSlashCommand: (
    command: V4VisibleSlashCommand,
    targetSessionId: string,
    baseRevision: number | undefined,
    heldQueueDisposition: "clearQueueAndSend" | "keepQueueAndSend" | undefined,
    expectedHeldQueueItemIds?: readonly string[],
    submission?: ComposerSubmissionConfig,
    onAccepted?: (messageId: string) => void,
  ) => Promise<boolean | "confirmationRequired">;
  settleCurrentQueueInputs: (targetSessionId: string) => void;
  recommendStartPlan: (selection: ModelSelection) => Promise<ModelSelection | null>;
  captureAcceptedModelSelection: ReturnType<
    typeof useDraftConfigControl
  >["captureAcceptedModelSelection"];
  resolveInitialDraftConfig: ReturnType<typeof useDraftConfigControl>["resolveInitialDraftConfig"];
  createSubmissionFromComposer: () => ComposerSubmissionConfig | null;
  draftProjectReady: boolean;
  ensureDraftModelReadyForSend: () => Promise<boolean>;
  markDraftProviderNotReady: () => void;
  waitForDraftSession: ReturnType<typeof useDraftSessionPrewarm>["waitForSession"];
  availableSelectionSideSlashCommandNames: string[];
  appSlashCommands: AppSlashCommand[] | undefined;
  handleDraftSessionCreated: (
    createdSessionId: string,
    createSource?: SessionCreateSource,
    messageId?: string,
    taskGroupId?: string | null,
  ) => Promise<void>;
  reportDraftCreated: (
    createdSessionId: string,
    source: SessionCreateSource,
    messageId: string,
  ) => void;
  handleOpenSelectionSideConversationWithPrompt: (
    text: string,
    telemetrySeed?: ConversationPromptTelemetrySeed,
  ) => Promise<boolean>;
  invalidateActiveHighspeedCard: (cardId: string, failureKey: string) => void;
  captureHighspeedPaneOrigin: () => HighspeedPaneOrigin;
  prepareHighspeedTurnFrom: (origin: HighspeedPaneOrigin) => HighspeedTurnPreparer;
  viewWorktreeCreation: ReturnType<typeof useZCodeSessionStore.getState>["viewWorktreeCreation"];
  setSendSubmissionError: Dispatch<SetStateAction<ZCodeUiError | null>>;
  intl: SessionPaneIntl;
}

export function useSessionSendFlow({
  sessionId,
  workspaceKey,
  workspacePath,
  workspaceIdentity,
  snapshotRef,
  blockingInteractionIdRef,
  prewarmBindingRef,
  ensureDraftPrewarmConfigBeforeSendRef,
  timelineScrollToBottomRef,
  configCommandBarrier,
  conversationTelemetry,
  baseWorkspaceServices,
  dispatchCommand,
  dispatchSlashCommand,
  settleCurrentQueueInputs,
  recommendStartPlan,
  captureAcceptedModelSelection,
  resolveInitialDraftConfig,
  createSubmissionFromComposer,
  draftProjectReady,
  ensureDraftModelReadyForSend,
  markDraftProviderNotReady,
  waitForDraftSession,
  availableSelectionSideSlashCommandNames,
  appSlashCommands,
  handleDraftSessionCreated,
  reportDraftCreated,
  handleOpenSelectionSideConversationWithPrompt,
  invalidateActiveHighspeedCard,
  captureHighspeedPaneOrigin,
  prepareHighspeedTurnFrom,
  viewWorktreeCreation,
  setSendSubmissionError,
  intl,
}: UseSessionSendFlowOptions) {
  const dispatchSendTextAfterConfig = useCallback(
    async (
      text: string,
      options: ConversationComposerSendOptions | undefined,
      createSourceAtSend: SessionCreateSource,
      highspeedOriginAtSend: HighspeedPaneOrigin,
      taskGroupIdAtSend?: string | null,
    ) => {
      let onAcceptedSelection: (() => void) | undefined;
      const prepareHighspeedTurn = prepareHighspeedTurnFrom(highspeedOriginAtSend);
      const dispatchSubmissionCommand = async (...args: Parameters<typeof dispatchCommand>) => {
        args[9] = createSourceAtSend;
        args[11] = taskGroupIdAtSend;
        args[12] = options?.submittedDraftText ?? text;
        if (args[0] === "sendText") args[1] = { ...args[1], genUiContext: [] };
        if (
          args[0] === "sendText" &&
          args[2] &&
          baseWorkspaceServices.genUiService &&
          typeof args[1]?.text === "string"
        ) {
          try {
            const context = selectGenUiModelContext(
              await baseWorkspaceServices.genUiService.listState({
                workspacePath,
                workspaceIdentity,
                sessionId: args[2],
              }),
            );
            // 页面状态曾混入 text，队列等出口因此泄漏尾块；正文与快照随同一命令分开传递。
            args[1] = { ...args[1], genUiContext: context };
          } catch {
            // 状态是辅助上下文；读取失败不能阻断既有 CommandInbox 输入路径。
            logger.warn("[gen-ui] Widget context unavailable");
          }
        }
        const ack = await dispatchCommand(...args);
        // 在原 accepted 边界写回推荐选择，早于新 Session 的草稿转移；失败不改用户意图。
        if (ack.status === "accepted" && submissionConfigFromCommand(args[0], args[1]))
          onAcceptedSelection?.();
        return ack;
      };
      // 进入 barrier 前已经冻结；等待配置/附件期间不再回读 Composer 或 Session。
      let submission = options?.submission ?? null;
      const heldQueueDisposition = options?.heldQueueDisposition;
      const expectedHeldQueueItemIds = options?.expectedHeldQueueItemIds;
      const readyAttachments = options?.attachments ?? [];
      const sharedContextRefs = options?.sharedContextRefs;
      const contextAttachmentCount = options?.contextAttachmentCount ?? 0;
      const inputIntent = resolveConversationSubmission(text, readyAttachments, {
        contextAttachmentCount,
        enabledCommandNames:
          sessionId &&
          appSlashCommands?.some((command) => command.value === "side" || command.value === "btw")
            ? availableSelectionSideSlashCommandNames
            : [],
      });
      if (inputIntent.kind === "emptyGoal" || inputIntent.kind === "unsupportedGoal") {
        toast(
          intl.formatMessage({
            id:
              inputIntent.kind === "emptyGoal"
                ? "chat.goal.emptyObjective"
                : "chat.goal.unsupportedCommand",
          }),
        );
        return "blocked" as const;
      }
      const slashCommand =
        inputIntent.kind === "sendText" || inputIntent.kind === "createSelectionSideSession"
          ? null
          : inputIntent;

      if (!draftProjectReady || !(await ensureDraftModelReadyForSend())) {
        return "blocked" as const;
      }

      if (sessionId && inputIntent.kind === "createSelectionSideSession") {
        const created = await handleOpenSelectionSideConversationWithPrompt(
          inputIntent.text,
          options?.telemetrySeed,
        );
        return created ? ("sent" as const) : ("blocked" as const);
      }
      if (
        submission?.planEnabled &&
        slashCommand !== null &&
        (slashCommand.kind === "sendGoalCommand" || slashCommand.kind === "resumeGoal")
      ) {
        // Plan 模式不能创建、更新或恢复 goal。必须在 draft promotion / command dispatch
        // 之前拒绝，否则即使 CLI 后续拒绝，composer 也会误以为发送成功并清空用户输入。
        toast(intl.formatMessage({ id: "chat.goal.planModeBlocked" }));
        return "blocked" as const;
      }
      if (!submission) {
        logger.warn("[v4-pane] Submission 缺少完整模型或模式配置");
        return "blocked" as const;
      }
      const currentSnapshot = snapshotRef.current;
      const currentRoutingMode = currentSnapshot?.inputRouting.mode;
      // 挂起弹窗抢占新消息必须直达主会话新轮，不能再弹暂停队列确认框把输入卡进队列确认流程。
      const preemptsPendingInteraction =
        options?.requestedDelivery === "startNow" && Boolean(blockingInteractionIdRef.current);
      if (
        currentRoutingMode === "choice" &&
        !heldQueueDisposition &&
        !preemptsPendingInteraction &&
        (slashCommand === null || slashCommand.kind === "sendGoalCommand")
      ) {
        // UI choice 只对普通输入和 /goal <新目标> 生效；/compact 直接追加暂停队列，
        // resumeGoal 等控制命令也不应被发送消息确认框截获。
        return "confirmationRequired" as const;
      }
      // slash 命令优先：已有 session 直接消费；draft 首发 /goal 复用同一个预热会话。
      if (slashCommand === null || slashCommand.kind === "sendGoalCommand") {
        const original = submission.modelSelection;
        const chosen = await recommendStartPlan(original);
        if (!chosen) return "blocked" as const;
        if (chosen !== original) {
          onAcceptedSelection = captureAcceptedModelSelection(chosen, original);
          submission = { ...submission, modelSelection: chosen };
        }
      }
      // worktree 草稿的首发由 Host 编排：先建 worktree，再在项目 workspace 下创建会话并发送首条消息
      // （docs/git/worktree.md §8.1）。这里只交出命令，进度与结果都来自 Host 的创建记录。
      const draftWorktree =
        sessionId === null
          ? useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
              .draftWorktree
          : null;
      if (draftWorktree) {
        const service = baseWorkspaceServices.managedWorktreeService;
        const projectId = useZCodeSessionStore
          .getState()
          .getWorkspaceState(workspacePath, workspaceIdentity).draftProjectId;
        if (!service || !projectId) return "blocked" as const;
        if (slashCommand !== null) {
          toast(intl.formatMessage({ id: "git.managedWorktree.error.slash-unsupported" }));
          return "blocked" as const;
        }
        const envelope = createCommandEnvelope({
          type: "createSession",
          sessionId: null,
          payload: {
            workspaceId: workspaceKey,
            firstInput: {
              text,
              ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
              modelSelection: submission.modelSelection,
              mode: submission.mode,
              planEnabled: submission.planEnabled,
            },
          } as never,
        });
        const started = await service.startNewTask({
          workspacePath,
          // 远程项目由 router 按 identity 转发到项目所在设备（docs/git/worktree.md §8.4）。
          ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}),
          projectId,
          ref: draftWorktree.ref,
          envelope,
        });
        if (!started.ok) {
          toast(formatManagedWorktreeError(intl, started.error.code));
          return "blocked" as const;
        }
        onAcceptedSelection?.();
        viewWorktreeCreation(workspacePath, started.creationId, workspaceIdentity);
        return "sent" as const;
      }
      const prewarmBinding = prewarmBindingRef.current;
      const prewarmTargetBeforeSend =
        sessionId === null ? prewarmBinding?.sessionId : null;
      if (prewarmTargetBeforeSend) {
        // 屏障只保证已经入队的命令完成；若点击配置时预热 session/snapshot 尚未
        // 就绪，命令可能当时没有目标。首发绑定确定的预热 session 前再同步一次
        // 草稿权威配置，禁止 UI 新值与 runtime 旧值分叉。
        await ensureDraftPrewarmConfigBeforeSendRef.current(prewarmTargetBeforeSend);
      }
      // slash 命令优先：已有 session 直接消费；draft 首发 /goal 先建空会话再发命令。
      // 携带附件或网页元素上下文时不消费为 v4 原生命令（compact/goal 等无附件语义），随 sendText 直发。
      if (sessionId && slashCommand) {
        const consumed = await dispatchSlashCommand(
          slashCommand,
          sessionId,
          snapshotRef.current?.revision,
          heldQueueDisposition,
          expectedHeldQueueItemIds,
          submission,
        );
        if (consumed === "confirmationRequired") return consumed;
        if (consumed) {
          onAcceptedSelection?.();
          return;
        }
      }
      const draftSlashCommand =
        slashCommand?.kind === "sendGoalCommand" || slashCommand?.kind === "resumeGoal"
          ? slashCommand
          : null;
      // Bug 根因：首发曾把 binding=null 当成无预热，绕过 owner 再建一个会话。
      // 文本、附件/context 和 goal 都等待同一创建任务，创建失败或换代直接保留草稿。
      const draftBinding = sessionId === null ? await waitForDraftSession() : null;
      if (draftBinding) {
        await ensureDraftPrewarmConfigBeforeSendRef.current(draftBinding.sessionId);
        if (!draftBinding.beginPromotion()) throw new Error("草稿会话已切换，请重新发送");
      }
      const targetSessionId = sessionId ?? draftBinding!.sessionId;
      if (draftBinding && draftSlashCommand) {
        const consumed = await dispatchSlashCommand(
          draftSlashCommand,
          targetSessionId,
          0,
          heldQueueDisposition,
          expectedHeldQueueItemIds,
          submission,
          (messageId) => reportDraftCreated(targetSessionId, createSourceAtSend, messageId),
        );
        if (consumed === "confirmationRequired") return consumed;
        if (consumed) {
          draftBinding.promote();
          await handleDraftSessionCreated(
            targetSessionId,
            createSourceAtSend,
            undefined,
            taskGroupIdAtSend,
          );
          return;
        }
      }
      // admission 写出后的失败或 transport error 不能证明 CLI 没有执行；保留原 binding
      // 的 pending 生命周期，交给 Composer 保留输入，禁止自动换会话/command 重发。
      // 附件 ref 已在 composer 预传状态机中收口。
      const highspeed = await prepareHighspeedSendContext(
        targetSessionId,
        prepareHighspeedTurn,
        submission.modelSelection,
      );
      // 立即发送由 CLI 原子 stop + start：运行中时会打断当前轮（空闲时没有 active 轮，不记）。
      const revokeSendNowIntent =
        options?.requestedDelivery === "startNow"
          ? conversationTelemetry?.noteInterruptIntent({
              sessionId: targetSessionId,
              source: "send_now",
            })
          : undefined;
      const ack = await dispatchSubmissionCommand(
        "sendText",
        {
          text,
          ...submission,
          ...(options?.requestedDelivery ? { requestedDelivery: options.requestedDelivery } : {}),
          conversationQuotes: options?.conversationQuotes,
          ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
          ...(sessionId && options?.requestedDelivery
            ? {
                // Bug 根因：立即发送曾先投影 QueueItem，再等待二次
                // sendQueuedNow，导致队列中间态外泄且输入框延迟清空。现在由
                // CLI 原子 stop + start，accepted ACK 即是 Composer 清空边界。
                requestedDelivery: options.requestedDelivery,
              }
            : {}),
          ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
          ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          ...(sharedContextRefs?.length ? { context_refs: sharedContextRefs } : {}),
          ...(options?.source ? { source: options.source } : {}),
          ...highspeed.override,
        },
        targetSessionId,
        undefined,
        undefined,
        options?.telemetrySeed,
        highspeed.acceleratedCard,
        options?.onCommandCreated
          ? (envelope) => {
              if (envelope.type === "sendText") options.onCommandCreated?.(envelope.commandId);
            }
          : undefined,
        undefined,
        undefined,
        // Recent 记录加速前的 Composer 原始选择，不用被覆盖的 payload Selection。
        submission,
      );
      // 未被接受的立即发送没有打断这一轮，撤销意图；transport error 不能证明 CLI 没执行，保留。
      if (ack.status !== "accepted" && ack.status !== "duplicate") revokeSendNowIntent?.();
      if (ack.reasonCode === "guard.heldQueueConfirmationStale") {
        return "confirmationRequired" as const;
      }
      if (ack.status !== "accepted") {
        if (
          ack.reasonCode === "modelUnavailable" &&
          highspeed.acceleratedCard &&
          highspeed.override.modelExecution?.selectionFallback
        ) {
          // Bug 根因：Highspeed 与退回模型都不可用时，准入拒绝曾按普通发送异常处理，
          // Composer 虽保留输入，但卡仍锁住模型选择且显示无助于恢复的错误。作废 Service
          // 持有的同一张卡，并返回 blocked，让 Composer 的提交事务恢复正文和附件。
          setSendSubmissionError(null);
          invalidateActiveHighspeedCard(
            highspeed.acceleratedCard.cardId,
            `admission:${ack.commandId}:${highspeed.acceleratedCard.cardId}`,
          );
          return "blocked" as const;
        }
        throw new Error(ack.reasonCode ?? "sendText 被拒绝");
      }
      if (draftBinding) {
        // 合并后普通首发漏传 commandId；只在 accepted 边界统计，避免预热空创建重复计数。
        draftBinding.promote();
        await handleDraftSessionCreated(
          targetSessionId,
          createSourceAtSend,
          ack.commandId,
          taskGroupIdAtSend,
        );
      } else if (heldQueueDisposition === "clearQueueAndSend") {
        settleCurrentQueueInputs(targetSessionId);
      }
    },
    [
      blockingInteractionIdRef,
      conversationTelemetry,
      dispatchCommand,
      ensureDraftPrewarmConfigBeforeSendRef,
      recommendStartPlan,
      baseWorkspaceServices,
      captureAcceptedModelSelection,
      dispatchSlashCommand,
      draftProjectReady,
      ensureDraftModelReadyForSend,
      availableSelectionSideSlashCommandNames,
      appSlashCommands,
      handleDraftSessionCreated,
      reportDraftCreated,
      handleOpenSelectionSideConversationWithPrompt,
      invalidateActiveHighspeedCard,
      intl,
      prepareHighspeedTurnFrom,
      prewarmBindingRef,
      resolveInitialDraftConfig,
      createSubmissionFromComposer,
      sessionId,
      setSendSubmissionError,
      settleCurrentQueueInputs,
      snapshotRef,
      waitForDraftSession,
    ],
  );

  const dispatchSendText = useCallback(
    (text: string, options?: ConversationComposerSendOptions) => {
      // 挂起交互期间的普通主会话消息已由 handleSendText 携带 requestedDelivery: "startNow"，
      // 此处不再按收起态一律 return "blocked"（旧拦截会导致输入恢复草稿但无法发出）。
      const createSource = useZCodeSessionStore
        .getState()
        .getWorkspaceState(workspacePath, workspaceIdentity).draftCreateSource;
      const submissionOptions = {
        ...options,
        submission:
          options?.submission === undefined ? createSubmissionFromComposer() : options.submission,
      };
      // 进入配置屏障前冻结 Highspeed 发送起点；屏障与后续 await 期间用户可能切换 Task。
      const highspeedOrigin = captureHighspeedPaneOrigin();
      const taskGroupId =
        sessionId === null
          ? useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
              .draftTaskGroupId
          : undefined;
      // followupMode 仍通过 Session CAS 同步；模型和模式已封装进 Submission，不再
      // 依赖“配置命令先到、sendText 后到”的跨命令时序。
      return configCommandBarrier.enqueue(async () => {
        try {
          return await dispatchSendTextAfterConfig(
            text,
            submissionOptions,
            createSource,
            highspeedOrigin,
            taskGroupId,
          );
        } catch (error) {
          if (sessionId === null && isProviderNotReadyError(error)) {
            // UI 预检查与 Host getClient 之间 registry 仍可能失效。竞态命中时收敛成
            // 同一个正常等待态，不走异常发送路径，也不清空 composer。
            markDraftProviderNotReady();
            return "blocked" as const;
          }
          throw error;
        }
      });
    },
    [
      captureHighspeedPaneOrigin,
      configCommandBarrier,
      createSubmissionFromComposer,
      dispatchSendTextAfterConfig,
      markDraftProviderNotReady,
      sessionId,
      workspacePath,
      workspaceIdentity,
    ],
  );

  const focusTimelineToLatest = useCallback(() => {
    timelineScrollToBottomRef.current?.();
  }, [timelineScrollToBottomRef]);

  const sendComposerText = useCallback(
    async (
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      // 发送前冻结本次 admission 预期：command ACK 回来时 projection 可能已经切到 running，
      // 不能用更新后的 enqueue mode 反推刚提交的 prompt 是否原本立即发送。
      const currentSnapshot = snapshotRef.current;
      const shouldFocusLatest = shouldFocusTimelineAfterComposerSend({
        draftMode: sessionId === null,
        inputRoutingMode: currentSnapshot?.inputRouting.mode ?? null,
        heldQueueDisposition: options?.heldQueueDisposition,
      });
      try {
        const sendResult = await dispatchSendText(text, options);
        if (sendResult === "blocked" || sendResult === "confirmationRequired") {
          return sendResult;
        }
        setSendSubmissionError(null);
        if (shouldFocusLatest) {
          focusTimelineToLatest();
        }
        return "sent";
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const runtimeModelUnavailable = detail.includes("provider.notInRegistry");
        // 首发前 switchModelConfig 失败只会抛回 Composer；Composer 为了保留草稿
        // 仅写日志，不会生成 snapshot.control.lastError，用户看到的结果就是“点击没反应”。
        // 这里把 admission 前失败收口为 pane-local 错误横幅，不改变 desktop continuous 或
        // Web remote replayable 的发送/恢复语义，草稿仍由 Composer 原路径保留。
        setSendSubmissionError({
          code:
            getRemoteConnectionFailureCode(error) ??
            (runtimeModelUnavailable ? "ZCODE_RUNTIME_MODEL_UNAVAILABLE" : "SEND_FAILED"),
          message: runtimeModelUnavailable
            ? detail
            : intl.formatMessage({ id: "chat.error.sendFailed" }),
          detail,
          ...(sessionId ? { taskId: sessionId } : {}),
        });
        throw error;
      }
    },
    [dispatchSendText, focusTimelineToLatest, intl, sessionId, setSendSubmissionError, snapshotRef],
  );

  return {
    dispatchSendText,
    focusTimelineToLatest,
    sendComposerText,
  };
}
