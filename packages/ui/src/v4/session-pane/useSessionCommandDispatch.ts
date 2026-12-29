import { useCallback } from "react";
import type {
  HighspeedCardSnapshot,
  SessionCreateSource,
  ZCodeProvider,
} from "@zcode/shared";
import type {
  CommandAck,
  CommandEnvelope,
  CommandType,
} from "@zcode/shared/zcode-protocol-v4";
import { recordHighspeedTurn } from "@/highspeed/highspeedTurnStore.js";
import type { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { prepareComposerRecentReceipt } from "@/lib/composerRecent.js";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import { createRemoteWorkspaceDisconnectedError } from "@/lib/remoteWorkspaceServiceError.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { recordV4CommandAck } from "@/v4/commandAckObservability.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import {
  readPendingTaskDraft,
  type resolveComposerScope,
} from "@/v4/composer/composerDraftStore.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import { requiresAcceptedInputProjection } from "@/v4/conversationProjectionStore.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { shouldResyncForStaleAuthority } from "@/v4/staleAuthorityRecovery.js";
import {
  resolveSendAckSettlement,
  type ConversationPromptTelemetrySeed,
} from "@/v4/telemetry/conversationTelemetrySupervisor.js";
import type { useScopedConversationTelemetrySupervisor } from "@/v4/telemetry/ConversationTelemetryAttachment.js";
import { getLocalTtftObserver } from "@/v4/telemetry/local-ttft/contract.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { submissionConfigFromCommand } from "./helpers.js";

export interface UseSessionCommandDispatchOptions {
  sessionId: string | null;
  rootSessionId?: string;
  selectionSideChat: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
  provider?: ZCodeProvider;
  remoteAvailable: boolean;
  newTaskComposerScope: ReturnType<typeof resolveComposerScope>;
  baseWorkspaceServices: ReturnType<typeof useBaseWorkspaceServices>;
  captureAcceptedModelSelection: ReturnType<
    typeof useDraftConfigControl
  >["captureAcceptedModelSelection"];
  conversationTelemetry: ReturnType<typeof useScopedConversationTelemetrySupervisor>;
  layer: ReturnType<typeof useV4Conversation>["layer"];
  sendCommand: ReturnType<typeof useV4Conversation>["sendCommand"];
}

export function useSessionCommandDispatch({
  sessionId,
  rootSessionId,
  selectionSideChat,
  workspacePath,
  workspaceIdentity,
  provider,
  remoteAvailable,
  newTaskComposerScope,
  baseWorkspaceServices,
  captureAcceptedModelSelection,
  conversationTelemetry,
  layer,
  sendCommand,
}: UseSessionCommandDispatchOptions) {
  const resolveRecentScope = useCallback(
    async (targetSessionId: string) => {
      if (!sessionId) return newTaskComposerScope;
      const projectService = baseWorkspaceServices.projectService;
      if (!projectService) throw new Error("project.service-unavailable");
      // 辅助会话不在主任务索引内；普通会话和 fork 始终使用自身归属。
      const taskId =
        selectionSideChat && targetSessionId === sessionId && rootSessionId
          ? rootSessionId
          : targetSessionId;
      const { projectId } = await projectService.resolveSessionDirectories(
        { workspacePath, workspaceIdentity, taskId },
        newTaskComposerScope.hostId,
      );
      return { ...newTaskComposerScope, projectId };
    },
    [
      sessionId,
      newTaskComposerScope,
      baseWorkspaceServices.projectService,
      selectionSideChat,
      rootSessionId,
      workspacePath,
      workspaceIdentity,
    ],
  );

  const dispatchCommand = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      targetSessionId: string | null,
      baseRevision?: number,
      baseLogEpoch?: string,
      telemetrySeed?: ConversationPromptTelemetrySeed,
      highspeedCard?: HighspeedCardSnapshot,
      onEnvelopeCreated?: (envelope: CommandEnvelope) => void,
      creationProjectId?: string | null,
      sessionCreateSource?: SessionCreateSource,
      recentSubmissionOverride?: ComposerSubmissionConfig | null,
      creationTaskGroupId?: string | null,
      submittedDraftText?: string,
    ): Promise<CommandAck> => {
      // 离线点击/快捷键不得进入 accepted 命令恢复账本，更不能在重连后自动发送。
      if (!remoteAvailable) throw createRemoteWorkspaceDisconnectedError();
      const submission = submissionConfigFromCommand(type, payload);
      // 加速轮 payload 的 modelSelection 会被执行材料覆盖为隐藏加速 Provider；Recent 记录的是
      // 用户在 Composer 的原始选择（新任务草稿的模型种子），加速轮必须由调用方传入发送前
      // 冻结的 submission（spec §5.1）。接纳写入另有加速身份兜底拦截。
      const recentSubmission = recentSubmissionOverride ?? submission;
      // 发送时固定组织归属；同 cwd 可属于多个项目，切页和迟到 ACK 不得改写目标。
      let recentScope =
        creationProjectId === undefined
          ? newTaskComposerScope
          : { ...newTaskComposerScope, projectId: creationProjectId };
      // 在异步查询归属前冻结选择与发起顺序，避免慢查询把早发命令排成最新。
      const recentReceipt = recentSubmission
        ? prepareComposerRecentReceipt(recentScope, recentSubmission)
        : undefined;
      if (recentSubmission && sessionId && targetSessionId) {
        recentScope = await resolveRecentScope(targetSessionId);
      }
      if (recentReceipt) recentReceipt.scope = recentScope;
      const pendingDraft =
        sessionId === null && recentScope.projectId === null
          ? readPendingTaskDraft(recentScope)
          : null;
      const acceptSelection =
        submission && (sessionId === null || targetSessionId === sessionId)
          ? captureAcceptedModelSelection(submission.modelSelection)
          : undefined;
      const envelope = createCommandEnvelope({
        type,
        sessionId: targetSessionId,
        payload: payload as never,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        ...(baseLogEpoch ? { baseLogEpoch } : {}),
      });
      onEnvelopeCreated?.(envelope);
      const projectId =
        type === "createSession"
          ? creationProjectId !== undefined
            ? creationProjectId
            : useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
                .draftProjectId
          : undefined;
      // 必须早于第一次上行：transport error/renderer refresh 后仍有可查询线索。
      pendingCommandRegistry.record(
        envelope,
        type === "createSession"
          ? {
              workspace: {
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
              },
              ...(projectId !== undefined ? { projectId } : {}),
              ...(recentReceipt
                ? {
                    composer: {
                      ...recentReceipt,
                      submittedText: submittedDraftText,
                      ...(pendingDraft?.workspacePath === workspacePath
                        ? { draftId: pendingDraft.draftId }
                        : {}),
                    },
                  }
                : {}),
              taskGroupId:
                creationTaskGroupId !== undefined
                  ? creationTaskGroupId
                  : useZCodeSessionStore
                      .getState()
                      .getWorkspaceState(workspacePath, workspaceIdentity).draftTaskGroupId,
              sessionCreateSource:
                sessionCreateSource ??
                useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
                  .draftCreateSource,
            }
          : recentReceipt
            ? {
                workspace: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                ...(sessionId === null
                  ? {
                      projectId: recentScope.projectId,
                      taskGroupId:
                        creationTaskGroupId ??
                        useZCodeSessionStore
                          .getState()
                          .getWorkspaceState(workspacePath, workspaceIdentity).draftTaskGroupId,
                      sessionCreateSource:
                        sessionCreateSource ??
                        useZCodeSessionStore
                          .getState()
                          .getWorkspaceState(workspacePath, workspaceIdentity).draftCreateSource,
                    }
                  : {}),
                composer: {
                  ...recentReceipt,
                  submittedText: submittedDraftText,
                  ...(pendingDraft?.workspacePath === workspacePath
                    ? { draftId: pendingDraft.draftId }
                    : {}),
                },
              }
            : undefined,
      );
      // 首发等待预热时，闭包里的页面 lease 可能仍为空；按命令目标取得同一个投影 owner，
      // 避免漏记待投影输入造成 placeholder 闪回，也避免切页后把命令状态写进另一会话。
      const commandLease =
        targetSessionId && type !== "createSession" ? layer.acquire(targetSessionId) : null;
      try {
        if (commandLease) {
          commandLease.store.markCommandPending({
            commandId: envelope.commandId,
            type: envelope.type,
            issuedAt: envelope.issuedAt,
          });
        }
        let ack: CommandAck;
        try {
          if (telemetrySeed?.localTtft && !workspaceIdentity?.trim()) {
            envelope.ttft = getLocalTtftObserver()?.dispatch(
              telemetrySeed.localTtft,
              workspacePath,
              envelope.commandId,
              targetSessionId,
            );
          }
          ack =
            projectId !== undefined
              ? await sendCommand(envelope, { projectId })
              : await sendCommand(envelope);
          if (telemetrySeed?.localTtft && ack.reasonCode === "guard.heldQueueConfirmationStale")
            getLocalTtftObserver()?.confirmationRetry(telemetrySeed.localTtft);
          else if (telemetrySeed?.localTtft)
            getLocalTtftObserver()?.ack(telemetrySeed.localTtft, ack.status, ack.ttftExcluded);
        } catch (error) {
          if (telemetrySeed?.localTtft)
            getLocalTtftObserver()?.exclude(telemetrySeed.localTtft, "failed");
          if (commandLease) {
            commandLease.store.settleCommand(envelope.commandId);
          }
          if (isProviderNotReadyError(error)) {
            // provider_not_ready 在 Host getClient 前确定性拒绝，CLI 不可能已经
            // admission。unknown 查询只保留待确认状态，因此必须在此明确清除被拒绝的记录。
            pendingCommandRegistry.rejectCommand(envelope.sessionId, envelope.commandId);
          }
          recordV4CommandAck({
            type,
            status: "transport-error",
            reasonCode: String(error),
            at: Date.now(),
          });
          // 发送漏斗落定：telemetrySeed 只有真实用户发送才携带，两步式 createSession
          // 与后台任务无 seed，天然不会伪造 send_result。
          if (telemetrySeed) {
            conversationTelemetry?.settleSendResult({
              seed: telemetrySeed,
              sessionId: targetSessionId,
              commandId: envelope.commandId,
              status: "fail",
              reasonCode: isProviderNotReadyError(error) ? "provider_not_ready" : "transport_error",
            });
          }
          throw error;
        }
        pendingCommandRegistry.applyAck(envelope, ack);
        const editBlocked =
          ack.result?.type === "editUserQuery" && ack.result.disposition === "blocked";
        const editControlAccepted =
          type === "editUserQuery" &&
          (ack.result?.type === "createSelectionSideSession" ||
            (ack.result?.type === "editUserQuery" && ack.result.replacementKind === "resumeGoal"));
        if (ack.status === "accepted") {
          acceptSelection?.();
        }
        if (
          commandLease &&
          !editBlocked &&
          !editControlAccepted &&
          requiresAcceptedInputProjection(type) &&
          (ack.status === "accepted" || ack.status === "duplicate")
        ) {
          // Bug 根因：editUserQuery 会先发布 branch cut；若 replacement user row 的 topic
          // 投影静默，UI 只剩截断结果。ACK 后必须和 sendText 一样等待权威输入投影；
          // watchdog 只重订阅，不伪造消息、不恢复旧分支，也不重放命令。
          commandLease.store.expectAcceptedInputProjection(envelope.commandId);
        }
        // 文件冲突的编辑没有发出新一轮：不建 seed，否则会报出没有 completion 的 send_btn。
        if (ack.status === "accepted" && telemetrySeed && !editBlocked) {
          const acceptedSessionId =
            ack.result?.type === "createSelectionSideSession"
              ? ack.result.sessionId
              : (targetSessionId ??
                (ack.result?.type === "createSession" ? ack.result.sessionId : null));
          if (acceptedSessionId) {
            conversationTelemetry?.acceptPromptSeed({
              ...telemetrySeed,
              sessionId: acceptedSessionId,
              sourceCommandId: envelope.commandId,
              memoryEnabled: ack.memoryEnabled,
            });
          }
        }
        if (ack.status === "accepted" && highspeedCard && targetSessionId) {
          recordHighspeedTurn({
            sessionId: targetSessionId,
            sourceCommandId: envelope.commandId,
            card: highspeedCard,
            createdAt: Date.now(),
          });
        }
        if (telemetrySeed) {
          // 队列二次确认的 ACK 返回 null（非终态），落定会让 first-wins 吃掉真实结果。
          const outcome = resolveSendAckSettlement(ack);
          if (outcome) {
            const settledSessionId =
              ack.result?.type === "createSelectionSideSession"
                ? ack.result.sessionId
                : (targetSessionId ??
                  (ack.result?.type === "createSession" ? ack.result.sessionId : null));
            if (outcome.kind === "awaitRender") {
              // ACK 只代表 Host 收下了命令，用户气泡此刻还没画出来；
              // 等投影回流出 userInput row（或 30s 超时）再落定端到端耗时。
              conversationTelemetry?.awaitSendRender({
                seed: telemetrySeed,
                sessionId: settledSessionId,
                commandId: envelope.commandId,
                ackStatus: outcome.ackStatus,
              });
            } else {
              conversationTelemetry?.settleSendResult({
                seed: telemetrySeed,
                sessionId: settledSessionId,
                commandId: envelope.commandId,
                status: outcome.status,
                ackStatus: outcome.ackStatus,
                reasonCode: outcome.reasonCode,
              });
            }
          }
        }
        // 生产构建 renderer 日志关闭，ack 摘要写入有界调试缓冲供 e2e/现场 probe。
        recordV4CommandAck({
          type,
          status: ack.status,
          ...(ack.reasonCode ? { reasonCode: ack.reasonCode } : {}),
          revisionAtDecision: ack.revisionAtDecision,
          at: Date.now(),
          ...(ack.result?.type === "steerWorker"
            ? {
                result: {
                  type: "steerWorker",
                  status: ack.result.status,
                  ...(ack.result.delivery === undefined
                    ? {}
                    : { delivery: ack.result.delivery }),
                  ...(ack.result.targetKind === undefined
                    ? {}
                    : { targetKind: ack.result.targetKind }),
                  ...(ack.result.cuaTaskId === undefined
                    ? {}
                    : { cuaTaskId: ack.result.cuaTaskId }),
                  ...(ack.result.agentId === undefined ? {} : { agentId: ack.result.agentId }),
                  ...(ack.result.executionId === undefined
                    ? {}
                    : { executionId: ack.result.executionId }),
                  ...(ack.result.cancellation === undefined
                    ? {}
                    : {
                        cancellation: {
                          toolCallId: ack.result.cancellation.toolCallId,
                          status: ack.result.cancellation.status,
                          ...(ack.result.cancellation.toolName === undefined
                            ? {}
                            : { toolName: ack.result.cancellation.toolName }),
                        },
                      }),
                },
              }
            : {}),
        });
        if (shouldResyncForStaleAuthority(ack)) {
          // epoch/entity authority 已变化时只清 optimistic overlay 仍会继续拿旧
          // target 发命令；统一 same-sub recovery 后才能基于同代 rowId/entityId 再裁决。
          commandLease?.store?.recoverFromStaleAuthority();
        }
        // rejected/stale/failed 时若不 settle，optimistic overlay 会永久残留。
        if (
          commandLease &&
          (editBlocked ||
            editControlAccepted ||
            (ack.status !== "accepted" && ack.status !== "duplicate"))
        ) {
          commandLease.store.settleCommand(envelope.commandId);
        }
        if (commandLease && type === "editUserQuery") {
          // ACK 早于 replacement 时仍保留行内编辑器，避免其先收起导致额外高度变化。
          await commandLease.store.waitForEditPresentation(envelope.commandId);
        }
        return ack;
      } finally {
        commandLease?.release();
      }
    },
    [
      captureAcceptedModelSelection,
      newTaskComposerScope,
      resolveRecentScope,
      conversationTelemetry,
      layer,
      provider,
      sendCommand,
      remoteAvailable,
      sessionId,
      workspaceIdentity,
      workspacePath,
    ],
  );

  return { resolveRecentScope, dispatchCommand };
}
