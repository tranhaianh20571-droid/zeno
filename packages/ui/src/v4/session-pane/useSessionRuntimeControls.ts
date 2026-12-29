import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import { ZCODE_AGENT_PROVIDER, type ZCodeProvider } from "@zcode/shared";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import type { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import type { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import { shouldIgnoreEscapeForStopGeneration } from "@/v4/composer/escapeStop.js";
import {
  hasOlderRows,
  shouldAutoLoadIncompleteLeadingTurn,
} from "@/v4/conversationProjectionStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import {
  parseV4VisibleSlashCommand,
  type V4VisibleSlashCommand,
} from "@/v4/slashCommands.js";
import type { useScopedConversationTelemetrySupervisor } from "@/v4/telemetry/ConversationTelemetryAttachment.js";
import {
  isKeyboardEventForPane,
  type SessionPaneCommandDispatch,
  type SessionPaneIntl,
} from "./helpers.js";

export interface UseSessionRuntimeControlsOptions {
  paneRef: MutableRefObject<HTMLDivElement | null>;
  sessionId: string | null;
  snapshot: ConversationSnapshot | null;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  lease: SessionLease | null;
  lifecycleState: string | undefined;
  loadingOlder: boolean;
  subscriptionId: string | null;
  focused: boolean;
  readOnly: boolean;
  allowEscapeStopOutsidePane: boolean;
  blockingInteractionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  provider?: ZCodeProvider;
  shareActive: boolean;
  shareHydratedSessionRef: MutableRefObject<string | null>;
  conversationTelemetry: ReturnType<typeof useScopedConversationTelemetrySupervisor>;
  createSubmissionFromComposer: () => ComposerSubmissionConfig | null;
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
  confirmLifecycleRecovery: ReturnType<typeof useConfirmDialog>;
  zcodeTaskService: ReturnType<typeof useServices>["zcodeTaskService"];
  intl: SessionPaneIntl;
}

export function useSessionRuntimeControls({
  paneRef,
  sessionId,
  snapshot,
  snapshotRef,
  lease,
  lifecycleState,
  loadingOlder,
  subscriptionId,
  focused,
  readOnly,
  allowEscapeStopOutsidePane,
  blockingInteractionId,
  workspacePath,
  workspaceIdentity,
  provider,
  shareActive,
  shareHydratedSessionRef,
  conversationTelemetry,
  createSubmissionFromComposer,
  dispatchCommand,
  dispatchSlashCommand,
  confirmLifecycleRecovery,
  zcodeTaskService,
  intl,
}: UseSessionRuntimeControlsOptions) {
  // context usage 面板的压缩入口（命令文本 = "/compact"，复用 slash 解析路径）。
  const handleSendCompressionCommand = useCallback(
    (command: string) => {
      if (!sessionId) return;
      const parsed = parseV4VisibleSlashCommand(command);
      if (!parsed) return;
      const submission = createSubmissionFromComposer();
      if (!submission) return;
      const current = snapshotRef.current;
      void dispatchSlashCommand(
        parsed,
        sessionId,
        current?.revision,
        undefined,
        undefined,
        submission,
      );
    },
    [createSubmissionFromComposer, dispatchSlashCommand, sessionId, snapshotRef],
  );

  // 误停排障需要区分按钮与 Esc；普通 info 在生产禁用，必须走生命周期日志。
  const handleStop = useCallback(
    (source: "button" | "escape") => {
      const current = snapshotRef.current;
      if (!sessionId || !current?.control.canStop) {
        logger.lifecycle.info("[v4-pane] stop 命令被跳过（无可停执行）", {
          source,
          sessionId: sessionId ?? "",
        });
        return;
      }
      const foregroundExecutionId = current.control.activeWorks.find(
        (work) => work.foregroundExecutionId,
      )?.foregroundExecutionId;
      logger.lifecycle.info("[v4-pane] stop 命令发出", {
        source,
        sessionId,
        foregroundExecutionId: foregroundExecutionId ?? "",
      });
      // 中断来源埋点（2026-12-04）：埋点只看得到「这一轮被用户打断」，分不清停止和插入；
      // 发命令前把意图记到正在运行的轮上，completion 结算时写成 interrupt_source。
      // 被拒（例如前台执行已换）或 noop 时撤销，避免把来源留在之后由别的入口停止的轮上。
      const revokeIntent = conversationTelemetry?.noteInterruptIntent({
        sessionId,
        source: source === "button" ? "stop_button" : "stop_escape",
      });
      void dispatchCommand(
        "stop",
        foregroundExecutionId ? { expectedForegroundExecutionId: foregroundExecutionId } : {},
        sessionId,
      ).then(
        (ack) => {
          if (ack.status !== "accepted" && ack.status !== "duplicate") revokeIntent?.();
        },
        (error) => {
          logger.lifecycle.warn(`[v4-pane] stop 失败: ${String(error)}`);
        },
      );
    },
    [conversationTelemetry, dispatchCommand, sessionId, snapshotRef],
  );

  const handlePauseGoal = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || !current?.availability.pauseGoal.allowed) return;
    void dispatchCommand("pauseGoal", {}, sessionId, current.revision).then((ack) => {
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(`[v4-pane] pauseGoal 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
    });
  }, [dispatchCommand, sessionId, snapshotRef]);

  const handleResumeGoal = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || !current?.availability.resumeGoal.allowed) return;
    void dispatchCommand("resumeGoal", {}, sessionId, current.revision).then((ack) => {
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(`[v4-pane] resumeGoal 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
    });
  }, [dispatchCommand, sessionId, snapshotRef]);

  // 主、辅对话可同时 focused（各自布局的可见态），不能据此争抢窗口 Esc。
  // 面板打开时按 DOM 归属隔离；关闭时由 Shell 授权主区接收对话外 Esc，避免焦点离开输入框后无法停止。
  // 保留窗口冒泡阶段，让 mention/slash 的 preventDefault 和 dialog 优先处理。
  // 语音输入快捷键沿用同一归属判定：区域内按事件目标归属，区域外只归焦点主区（isKeyboardEventForPane）。
  const ownsComposerKeyboardShortcut = useCallback(
    (event: KeyboardEvent) =>
      isKeyboardEventForPane(event, paneRef.current, focused && allowEscapeStopOutsidePane),
    [allowEscapeStopOutsidePane, focused, paneRef],
  );
  useEffect(() => {
    if (!focused || readOnly) return;
    // 存在阻塞交互时 Escape 不再停止本轮：展开态由 V4InteractionDialogs 消费为「收起」；
    // 收起态由 Composer 消费为「清空输入」。停止会连带取消挂起审批，必须显式点停止按钮。
    if (blockingInteractionId) return;
    if (!sessionId || !snapshot?.control.canStop) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!paneRef.current) return;
      if (!allowEscapeStopOutsidePane && !event.composedPath().includes(paneRef.current)) return;
      if (shouldIgnoreEscapeForStopGeneration(event)) return;
      event.preventDefault();
      handleStop("escape");
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    allowEscapeStopOutsidePane,
    blockingInteractionId,
    focused,
    handleStop,
    paneRef,
    readOnly,
    sessionId,
    snapshot?.control.canStop,
  ]);

  // handleStop 带 source 参数（button / escape 两个调用点），但 ConversationComposer 是 memo：
  // 直接写 onStop={() => handleStop("button")} 每次 render 都换引用，memo 白做，而 composer
  // 恰好是每次输入都可能重渲染的组件。这里固定 button 版的引用，不动 handleStop 的双入口设计。
  const handleStopFromButton = useCallback(() => handleStop("button"), [handleStop]);

  const handleRetrySubscribe = useCallback(() => {
    if (lifecycleState !== "faulted") {
      void lease?.store.retry();
      return;
    }
    // faulted 不能通过重复单任务 close 恢复；扩大到工作区必须由用户明确选择。
    void (async () => {
      if (
        !(await confirmLifecycleRecovery({
          title: intl.formatMessage({ id: "taskList.recoverWorkspace" }),
          description: intl.formatMessage({ id: "taskList.recoverWorkspaceDescription" }),
          confirmLabel: intl.formatMessage({ id: "taskList.recoverWorkspace" }),
        }))
      )
        return;
      try {
        await zcodeTaskService.restartWorkspaceProcess({
          workspacePath,
          workspaceIdentity,
          provider: provider ?? ZCODE_AGENT_PROVIDER,
          bumpRuntimeEpoch: true,
        });
        await lease?.store.retry();
      } catch (error) {
        logger.warn("[session-lifecycle] 工作区恢复失败", { workspacePath, error });
        toast(intl.formatMessage({ id: "taskList.restartFailed" }));
      }
    })();
  }, [
    lease,
    lifecycleState,
    confirmLifecycleRecovery,
    intl,
    zcodeTaskService,
    workspacePath,
    workspaceIdentity,
    provider,
  ]);

  // loadOlder 触发（接近顶部自动预取）。store 内部单飞防重入。
  const handleLoadOlder = useCallback(() => {
    return lease?.store.loadOlder();
  }, [lease]);

  const handleLoadAllOlder = useCallback(() => {
    return lease
      ? lease.store.loadAllOlder()
      : Promise.resolve({
          status: "stale" as const,
          logEpoch: snapshot?.logEpoch ?? "unknown",
        });
  }, [lease, snapshot?.logEpoch]);

  useEffect(() => {
    if (!shareActive || !sessionId || !hasOlderRows(snapshot)) return;
    const key = `${sessionId}:${snapshot?.logEpoch ?? "unknown"}`;
    if (shareHydratedSessionRef.current === key) return;
    shareHydratedSessionRef.current = key;
    void handleLoadAllOlder().catch((error) => {
      shareHydratedSessionRef.current = null;
      logger.warn("[conversation-share] 补齐分享目录失败", { error });
    });
  }, [handleLoadAllOlder, sessionId, shareActive, shareHydratedSessionRef, snapshot]);

  const autoLoadIncompleteTurnCursorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionId || !lease?.store || !shouldAutoLoadIncompleteLeadingTurn(snapshot, loadingOlder)) {
      return;
    }
    const firstRowId = snapshot?.rows.window[0]?.rowId;
    if (firstRowId === undefined) return;
    const cursorKey = `${sessionId}:${subscriptionId ?? "connecting"}:${firstRowId}`;
    if (autoLoadIncompleteTurnCursorRef.current === cursorKey) return;
    autoLoadIncompleteTurnCursorRef.current = cursorKey;

    // snapshotTailWindowRows 按 row 截尾，可能把一个长 turn 的 header/user
    // 留在窗口外。旧 UI 只在 scroll 事件到达顶边时 loadOlder；内容不足一屏或 scrollTop
    // 已经为 0 时不会再产生事件，于是只渲染 assistant，必须先下滚再上滚。检测到首 turn
    // 缺 header 后立即逐窗补齐；cursor 去重避免空 range 或失败时 effect 自旋。
    logger.debug("[v4-pane] 冷快照首 turn 不完整，自动补拉更早行", {
      firstRowId,
      sessionId,
      turnId: snapshot?.rows.window[0]?.turnId,
    });
    void lease.store.loadOlder();
  }, [lease, sessionId, snapshot, loadingOlder, subscriptionId]);

  return {
    handleSendCompressionCommand,
    handlePauseGoal,
    handleResumeGoal,
    ownsComposerKeyboardShortcut,
    handleStopFromButton,
    handleRetrySubscribe,
    handleLoadOlder,
    handleLoadAllOlder,
  };
}
