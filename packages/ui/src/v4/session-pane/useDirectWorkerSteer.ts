import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
} from "react";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { trackUnsettledDirectWorkerSteerSubmission } from "@/v4/composer/composerSubmissionSettlement.js";
import type {
  ConversationComposerSendOptions,
  ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import {
  directWorkerSteerLedger,
  directWorkerSteerScopeKey,
  isDirectWorkerSteerBlocking,
  resolveDirectWorkerSteerReconcile,
  type DirectWorkerSteerEntry,
  type DirectWorkerSteerScope,
  type DirectWorkerSteerTarget,
} from "@/v4/directWorkerSteerLedger.js";
import type {
  DirectWorkerSteerBannerState,
  DirectWorkerSteerRowState,
} from "@/v4/directWorkerSteerView.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import type { SessionPaneCommandDispatch, SessionPaneIntl } from "./helpers.js";
import type { PendingSubagentStopEntry } from "./usePendingSubagentStops.js";

export interface UseDirectWorkerSteerOptions {
  sessionId: string | null;
  workspaceKey: string;
  remoteSessionId?: string | null;
  readOnly: boolean;
  remoteAvailable: boolean;
  projectionStatus: string;
  subscriptionId: string | null;
  snapshot: ConversationSnapshot | null;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  layer: ReturnType<typeof useV4Conversation>["layer"];
  dispatchCommand: SessionPaneCommandDispatch;
  intl: SessionPaneIntl;
  pendingSubagentStops: ReadonlyMap<string, PendingSubagentStopEntry>;
  handleStopSubagent: (control: { taskId: string; executionId: string }) => void;
}

export function useDirectWorkerSteer({
  sessionId,
  workspaceKey,
  remoteSessionId,
  readOnly,
  remoteAvailable,
  projectionStatus,
  subscriptionId,
  snapshot,
  snapshotRef,
  layer,
  dispatchCommand,
  intl,
  pendingSubagentStops,
  handleStopSubagent,
}: UseDirectWorkerSteerOptions) {
  // Ticket 05 Pass 5B-2：运行中 Worker 直达纠偏（选中目标只绑定当前权威投影的一次执行代次）。
  const [directSteerTarget, setDirectSteerTarget] = useState<DirectWorkerSteerTarget | null>(null);
  // 对账账本作用域：workspaceIdentity?.trim() || workspacePath + remoteSessionId + sessionId。
  // 同一路径不同工作区/远端会话的命令互不读写、查询或阻塞；选中目标也随作用域切换释放。
  const directSteerScope = useMemo<DirectWorkerSteerScope>(
    () => ({
      workspaceKey,
      remoteSessionId: remoteSessionId ?? "",
      sessionId: sessionId ?? "",
    }),
    [remoteSessionId, sessionId, workspaceKey],
  );
  const directSteerScopeKey = useMemo(
    () => directWorkerSteerScopeKey(directSteerScope),
    [directSteerScope],
  );
  const directWorkerSteerRevision = useSyncExternalStore(
    (listener) => directWorkerSteerLedger.subscribe(listener),
    () => directWorkerSteerLedger.getVersion(),
    () => directWorkerSteerLedger.getVersion(),
  );
  useEffect(() => {
    setDirectSteerTarget(null);
  }, [directSteerScopeKey]);
  useEffect(() => {
    if (readOnly) setDirectSteerTarget(null);
  }, [readOnly]);

  const describeDirectSteerEntry = useCallback(
    (entry: DirectWorkerSteerEntry, stopWholePending: boolean): DirectWorkerSteerRowState => {
      const cancellationStatus = entry.cancellation?.status;
      const cancellationToolName = entry.cancellation?.toolName;
      switch (entry.status) {
        case "pending":
          return {
            kind: "sending",
            label: intl.formatMessage({ id: "chat.directWorkerSteer.sending" }),
            detail: intl.formatMessage({ id: "chat.directWorkerSteer.sendingDetail" }),
            commandId: entry.commandId,
            querying: entry.querying,
          };
        case "accepted": {
          const delivery = entry.delivery ?? "steered";
          const confirmedCancellation =
            cancellationStatus === "cancelled" ||
            cancellationStatus === "completed" ||
            cancellationStatus === "failed";
          return {
            kind: "accepted",
            delivery,
            label: intl.formatMessage({
              id:
                delivery === "queued"
                  ? "chat.directWorkerSteer.acceptedQueued"
                  : "chat.directWorkerSteer.acceptedSteered",
            }),
            ...(confirmedCancellation
              ? {
                  detail: intl.formatMessage(
                    { id: "chat.directWorkerSteer.cancelledConfirmed" },
                    {
                      tool:
                        cancellationToolName ??
                        intl.formatMessage({ id: "chat.directWorkerSteer.toolFallback" }),
                    },
                  ),
                }
              : {}),
            ...(entry.cancellation ? { cancellation: entry.cancellation } : {}),
            ...(cancellationStatus ? { cancellationStatus } : {}),
            commandId: entry.commandId,
            replayed: entry.replayed,
          };
        }
        case "staleGeneration":
          return {
            kind: "staleGeneration",
            label: intl.formatMessage({ id: "chat.directWorkerSteer.staleGeneration" }),
            commandId: entry.commandId,
          };
        case "staleTask":
          return {
            kind: "staleTask",
            label: intl.formatMessage({ id: "chat.directWorkerSteer.staleTask" }),
            commandId: entry.commandId,
          };
        case "noReceiver":
          return {
            kind: "noReceiver",
            label: intl.formatMessage({ id: "chat.directWorkerSteer.noReceiver" }),
            commandId: entry.commandId,
          };
        case "completed":
          return {
            kind: "completed",
            label: intl.formatMessage({ id: "chat.directWorkerSteer.completed" }),
            commandId: entry.commandId,
          };
        case "cancellationUnconfirmed": {
          const cancellation = entry.cancellation;
          const detail = cancellation
            ? intl.formatMessage(
                { id: "chat.directWorkerSteer.cancellationUnconfirmedToolDetail" },
                {
                  tool:
                    cancellationToolName ??
                    intl.formatMessage({ id: "chat.directWorkerSteer.toolFallback" }),
                  toolCallId: cancellation.toolCallId,
                },
              )
            : intl.formatMessage({ id: "chat.directWorkerSteer.cancellationUnconfirmedDetail" });
          return {
            kind: "cancellationUnconfirmed",
            label: intl.formatMessage({ id: "chat.directWorkerSteer.cancellationUnconfirmed" }),
            detail,
            ...(entry.cancellation ? { cancellation: entry.cancellation } : {}),
            ...(cancellationStatus ? { cancellationStatus } : {}),
            commandId: entry.commandId,
            canStopWhole: true,
            stopWholePending,
          };
        }
        case "unknown":
          return {
            kind: "unknown",
            label: intl.formatMessage({ id: "chat.directWorkerSteer.resultUnknown" }),
            detail: intl.formatMessage({ id: "chat.directWorkerSteer.resultUnknownDetail" }),
            commandId: entry.commandId,
            querying: entry.querying,
          };
        case "rejected":
          return {
            kind: "rejected",
            label: intl.formatMessage({ id: "chat.directWorkerSteer.rejected" }),
            ...(entry.reasonCode ? { detail: entry.reasonCode } : {}),
            commandId: entry.commandId,
          };
      }
    },
    [intl],
  );

  const handleSelectSubagentSteer = useCallback(
    (request: {
      taskId: string;
      executionId: string;
      agentId: string;
      childSessionId: string;
      title: string;
    }) => {
      const current = snapshotRef.current;
      if (
        !sessionId ||
        readOnly ||
        !remoteAvailable ||
        projectionStatus !== "live" ||
        current?.sessionId !== sessionId ||
        (current.pendingInteractions?.length ?? 0) > 0
      ) {
        toast(intl.formatMessage({ id: "chat.directWorkerSteer.targetUnavailable" }));
        return;
      }
      setDirectSteerTarget({
        sessionId,
        taskId: request.taskId,
        agentId: request.agentId,
        executionId: request.executionId,
        childSessionId: request.childSessionId,
        title: request.title,
      });
    },
    [intl, readOnly, remoteAvailable, sessionId, snapshotRef, projectionStatus],
  );

  const handleClearDirectSteerTarget = useCallback(() => {
    setDirectSteerTarget(null);
  }, []);

  const queryDirectSteerCommand = useCallback(
    async (commandId: string) => {
      if (!sessionId) return;
      const entry = directWorkerSteerLedger.get(directSteerScope, commandId);
      if (!entry || entry.querying) return;
      directWorkerSteerLedger.markQuerying(directSteerScope, commandId, true);
      try {
        // 断线重试先按原 {sessionId, commandId} 查询 CLI 权威结果；绝不生成新 commandId 盲重发。
        const result = await layer.queryCommands({
          commands: [{ sessionId, commandId }],
        });
        const item = result.results.find(
          (candidate) =>
            candidate.key.sessionId === sessionId && candidate.key.commandId === commandId,
        );
        directWorkerSteerLedger.applyQueryResult(
          directSteerScope,
          commandId,
          item?.result ?? "unknown",
        );
      } catch (error) {
        logger.warn("[v4-pane] 直达纠偏原命令结果查询失败", {
          commandId,
          error,
          sessionId,
        });
        directWorkerSteerLedger.applyQueryResult(directSteerScope, commandId, "unknown");
      }
    },
    [directSteerScope, layer, sessionId],
  );

  const handleQueryDirectSteer = useCallback(
    (commandId: string) => {
      void queryDirectSteerCommand(commandId);
    },
    [queryDirectSteerCommand],
  );

  const handleSendDirectWorkerSteer = useCallback(
    async (
      target: DirectWorkerSteerTarget,
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      const current = snapshotRef.current;
      if (!sessionId || target.sessionId !== sessionId || current?.sessionId !== sessionId) {
        toast(intl.formatMessage({ id: "chat.directWorkerSteer.targetUnavailable" }));
        return "blocked";
      }
      if (
        readOnly ||
        !remoteAvailable ||
        projectionStatus !== "live" ||
        (current.pendingInteractions?.length ?? 0) > 0
      ) {
        toast(intl.formatMessage({ id: "chat.directWorkerSteer.targetUnavailable" }));
        return "blocked";
      }
      const hasNonTextInput = Boolean(
        options?.attachments?.length ||
          options?.contextAttachmentCount ||
          options?.conversationQuotes?.length ||
          options?.sharedContextRefs?.length,
      );
      if (hasNonTextInput) {
        toast(intl.formatMessage({ id: "chat.directWorkerSteer.textOnly" }));
        return "blocked";
      }
      const message = text.trim();
      if (!message) return "blocked";
      const latest = directWorkerSteerLedger.latestForTarget(directSteerScope, {
        agentId: target.agentId,
        executionId: target.executionId,
        ...(target.cuaTaskId ? { cuaTaskId: target.cuaTaskId } : {}),
      });
      if (isDirectWorkerSteerBlocking(latest)) {
        toast(
          intl.formatMessage({
            id:
              latest?.status === "cancellationUnconfirmed"
                ? "chat.directWorkerSteer.unconfirmedLocked"
                : "chat.directWorkerSteer.blockedPending",
          }),
        );
        return "blocked";
      }
      let commandId: string | null = null;
      try {
        const ack = await dispatchCommand(
          "steerWorker",
          target.cuaTaskId || target.targetKind === "cuaTask"
            ? {
                sessionId,
                cuaTaskId: target.cuaTaskId ?? target.taskId,
                message,
              }
            : {
                sessionId,
                agentId: target.agentId,
                executionId: target.executionId,
                ...(target.toolCallId === undefined ? {} : { toolCallId: target.toolCallId }),
                message,
              },
          sessionId,
          undefined,
          undefined,
          undefined,
          undefined,
          (envelope) => {
            commandId = envelope.commandId;
            directWorkerSteerLedger.recordPending(directSteerScope, envelope.commandId, target);
          },
        );
        if (!commandId) {
          toast(intl.formatMessage({ id: "chat.directWorkerSteer.notSent" }));
          return "blocked";
        }
        directWorkerSteerLedger.applyAck(directSteerScope, commandId, ack);
        const entry = directWorkerSteerLedger.get(directSteerScope, commandId);
        if (entry?.status === "accepted") return "sent";
        if (entry?.status === "unknown") {
          // 无结果 ACK 作为弱信号进入 unknown：同样先登记三元组作用域+commandId 绑定的草稿结算，
          // 再按原命令查询；查询恢复 accepted 时只清仍是提交原文的草稿，用户改写的新草稿保持不动。
          trackUnsettledDirectWorkerSteerSubmission(directSteerScope, {
            commandId,
            text: options?.submittedDraftText ?? message,
          });
          void queryDirectSteerCommand(commandId);
        }
        return "blocked";
      } catch (error) {
        logger.warn("[v4-pane] 直达纠偏 steerWorker 失败", {
          agentId: target.agentId,
          error,
          executionId: target.executionId,
          sessionId,
        });
        if (commandId) {
          // 传输异常不能证明 CLI 未执行：登记未知并只查询原命令，保留草稿，绝不盲重发。
          directWorkerSteerLedger.markTransportUnknown(directSteerScope, commandId);
          // 正文已由 Composer 恢复回草稿；按原命令查询恢复 accepted 时只清仍是原文的草稿，
          // 用户随后改写的新草稿保持不动（复用 composerSubmissionSettlement 的冻结原文）。
          // 查询/重连结果若已先到 accepted，track 读取账本当前状态立即结算一次，不依赖新事件。
          trackUnsettledDirectWorkerSteerSubmission(directSteerScope, {
            commandId,
            text: options?.submittedDraftText ?? message,
          });
          void queryDirectSteerCommand(commandId);
        } else {
          toast(intl.formatMessage({ id: "chat.directWorkerSteer.notSent" }));
        }
        return "blocked";
      }
    },
    [
      directSteerScope,
      dispatchCommand,
      intl,
      queryDirectSteerCommand,
      readOnly,
      remoteAvailable,
      sessionId,
      snapshotRef,
      projectionStatus,
    ],
  );

  const getSubagentSteerState = useCallback(
    (subagent: {
      childSessionId: string;
      agentId?: string;
      stopControl?: { taskId: string; executionId: string };
    }) => {
      if (!sessionId) return undefined;
      const control = subagent.stopControl;
      const agentId = subagent.agentId ?? control?.taskId;
      if (!control || !agentId) return undefined;
      const entry = directWorkerSteerLedger.latestForTarget(directSteerScope, {
        agentId,
        executionId: control.executionId,
      });
      if (!entry) return undefined;
      const stopWholePending = pendingSubagentStops.has(
        JSON.stringify([sessionId, subagent.childSessionId, control.taskId, control.executionId]),
      );
      return describeDirectSteerEntry(entry, stopWholePending);
    },
    [describeDirectSteerEntry, directSteerScope, pendingSubagentStops, sessionId],
  );

  // 连接恢复/订阅代次切换时只查询未确认的直达纠偏原命令，绝不重放命令。
  const directSteerReconciledSubscriptionRef = useRef<string | null>(null);
  useEffect(() => {
    // Bug 根因：原实现离线/非 live 时直接 return，未清除已对账标记；同一 subscriptionId 重新
    // live 或 remoteAvailable 恢复后会因 key 相同跳过查询，未决命令永远不再对账。
    // 统一经 resolveDirectWorkerSteerReconcile：不可用返回 null 清除资格，恢复后同一订阅
    // 按原 commandId 对 pending/unknown 再查一次；持续 live 同订阅不重复查询，绝不自动重发。
    const target =
      sessionId && remoteAvailable && projectionStatus === "live" && subscriptionId !== null
        ? { scopeKey: directSteerScopeKey, subscriptionId }
        : null;
    const decision = resolveDirectWorkerSteerReconcile(
      directSteerReconciledSubscriptionRef.current,
      target,
    );
    directSteerReconciledSubscriptionRef.current = decision.key;
    if (!decision.shouldQuery) return;
    for (const entry of directWorkerSteerLedger.list(directSteerScope)) {
      if (entry.status === "pending" || entry.status === "unknown") {
        void queryDirectSteerCommand(entry.commandId);
      }
    }
  }, [
    directSteerScope,
    directSteerScopeKey,
    queryDirectSteerCommand,
    remoteAvailable,
    sessionId,
    projectionStatus,
    subscriptionId,
  ]);

  const directSteerBanner = useMemo<DirectWorkerSteerBannerState | null>(() => {
    void directWorkerSteerRevision;
    if (!directSteerTarget || directSteerTarget.sessionId !== sessionId) return null;
    const running = snapshot?.subagents?.running ?? [];
    const targetRow = running.find(
      (row) =>
        row.stopControl?.executionId === directSteerTarget.executionId &&
        (row.agentId ?? row.stopControl?.taskId) === directSteerTarget.agentId,
    );
    const targetStale = !targetRow;
    const stopWholePending = Boolean(
      targetRow?.stopControl &&
        sessionId &&
        pendingSubagentStops.has(
          JSON.stringify([
            sessionId,
            targetRow.childSessionId,
            directSteerTarget.taskId,
            directSteerTarget.executionId,
          ]),
        ),
    );
    const entry = directWorkerSteerLedger.latestForTarget(directSteerScope, {
      agentId: directSteerTarget.agentId,
      executionId: directSteerTarget.executionId,
    });
    const steerState = entry ? describeDirectSteerEntry(entry, stopWholePending) : undefined;
    // Worker 已结束不在运行列表时，状态面板行消失；Composer 横幅仍提供按原 commandId 的手动查询入口。
    const queryableCommandId =
      steerState?.commandId && (entry?.status === "unknown" || entry?.status === "pending")
        ? steerState.commandId
        : undefined;
    const canStopWhole =
      steerState?.canStopWhole === true &&
      !targetStale &&
      !readOnly &&
      remoteAvailable &&
      projectionStatus === "live";
    return {
      targetTitle: directSteerTarget.title,
      targetAgentId: directSteerTarget.agentId,
      targetExecutionId: directSteerTarget.executionId,
      targetStale,
      label: intl.formatMessage({ id: "chat.directWorkerSteer.bannerLabel" }),
      statusLabel: steerState?.label,
      statusDetail: steerState?.detail,
      stateKind: steerState?.kind ?? "selected",
      cancellationStatus: steerState?.cancellationStatus,
      canClear: true,
      commandId: steerState?.commandId,
      querying: steerState?.querying,
      ...(queryableCommandId
        ? { onQuery: () => handleQueryDirectSteer(queryableCommandId) }
        : {}),
      canStopWhole,
      stopWholePending,
      ...(canStopWhole
        ? {
            onStopWhole: () =>
              handleStopSubagent({
                taskId: directSteerTarget.taskId,
                executionId: directSteerTarget.executionId,
              }),
          }
        : {}),
      onClear: handleClearDirectSteerTarget,
    };
  }, [
    describeDirectSteerEntry,
    directSteerScope,
    directSteerTarget,
    directWorkerSteerRevision,
    handleClearDirectSteerTarget,
    handleQueryDirectSteer,
    handleStopSubagent,
    intl,
    pendingSubagentStops,
    readOnly,
    remoteAvailable,
    sessionId,
    snapshot,
    projectionStatus,
  ]);

  return {
    directSteerTarget,
    handleSelectSubagentSteer,
    handleQueryDirectSteer,
    handleSendDirectWorkerSteer,
    getSubagentSteerState,
    directSteerBanner,
  };
}
