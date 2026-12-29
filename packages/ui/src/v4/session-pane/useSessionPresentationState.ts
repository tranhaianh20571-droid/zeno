import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { useConversationPanePresentation } from "@/side-pane-full-view/index.js";
import {
  getTaskUiState,
  getWorkspaceState,
  useZCodeSessionStore,
} from "@/store/zcodeSessionStore.js";
import type { ConversationLatestTurnSummary } from "@/v4/conversationTimelineLiveTail.js";
import { EMPTY_COLLAPSED_INTERACTION_IDS } from "./helpers.js";

export interface UseSessionPresentationStateOptions {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  focused: boolean;
  snapshot: ConversationSnapshot | null;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
}

export function useSessionPresentationState({
  sessionId,
  workspacePath,
  workspaceIdentity,
  focused,
  snapshot,
  snapshotRef,
}: UseSessionPresentationStateOptions) {
  // 软审核不是阻塞交互，不能隐藏 Composer 或禁用选区引用。
  const blockingInteraction =
    snapshot?.pendingInteractions.find(
      (interaction) => interaction.payload.kind !== "workspaceHookReview",
    ) ?? null;
  const blockingInteractionId = blockingInteraction?.interactionId ?? null;
  const collapsedInteractionIds = useZCodeSessionStore((store) =>
    sessionId
      ? (getTaskUiState(getWorkspaceState(store, workspacePath, workspaceIdentity), sessionId)
          .collapsedInteractionIds ?? EMPTY_COLLAPSED_INTERACTION_IDS)
      : EMPTY_COLLAPSED_INTERACTION_IDS,
  );
  const blockingInteractionCollapsed = Boolean(
    blockingInteractionId && collapsedInteractionIds[blockingInteractionId],
  );
  // 保留供时间线选区浮层等判断展开态使用；主输入框不再随弹窗展开而隐藏。
  const expandedBlockingInteractionId = blockingInteractionCollapsed
    ? null
    : blockingInteractionId;
  // 子 pane 自身的选区阻塞态；主 pane 的辅助对话入口不再被父会话挂起弹窗阻断（旁路会话为只读）。
  const sideChatBlockedByInteraction = Boolean(blockingInteractionId);
  // 修复原因（2026-12-23）：旧核对规则把主输入框普通消息截胡到 askSideQuestion，展开态还隐藏输入框，
  // 导致用户在授权弹窗期间无法正常下达新指令。现在用 ref 供回调读取最新挂起 id，按输入内容单点分流。
  const blockingInteractionIdRef = useRef<string | null>(blockingInteractionId);
  blockingInteractionIdRef.current = blockingInteractionId;
  const readOnlyVerifySideChatRef = useRef(false);
  // 只要存在挂起阻塞交互，新创建的侧边栏辅助对话一律 readOnlyVerify:true，保证不打断也不代批挂起项。
  readOnlyVerifySideChatRef.current = Boolean(blockingInteractionId);
  const pendingInteractionIdsKey = (snapshot?.pendingInteractions ?? [])
    .map((interaction) => interaction.interactionId)
    .join("\u0000");
  useEffect(() => {
    // 折叠态仅是 renderer-local 视图：以权威 snapshot.pendingInteractions 收敛，
    // 任一端完成交互后本端胶囊与核对结论自动消失。依赖稳定字符串键，不随流式快照回环。
    if (!sessionId) return;
    const current = snapshotRef.current;
    if (!current || current.sessionId !== sessionId) return;
    const activeInteractionIds = current.pendingInteractions.map(
      (interaction) => interaction.interactionId,
    );
    const activeSet = new Set(activeInteractionIds);
    const taskUiState = getTaskUiState(
      getWorkspaceState(useZCodeSessionStore.getState(), workspacePath, workspaceIdentity),
      sessionId,
    );
    const hasStaleCollapsed = Object.keys(taskUiState.collapsedInteractionIds ?? {}).some(
      (interactionId) => !activeSet.has(interactionId),
    );
    const hasStaleConclusion = Object.keys(
      taskUiState.lastVerifyConclusionByInteractionId ?? {},
    ).some((interactionId) => !activeSet.has(interactionId));
    if (!hasStaleCollapsed && !hasStaleConclusion) return;
    useZCodeSessionStore
      .getState()
      .clearStaleCollapsedInteractions(
        workspacePath,
        sessionId,
        activeInteractionIds,
        workspaceIdentity,
      );
  }, [pendingInteractionIdsKey, sessionId, snapshotRef, workspaceIdentity, workspacePath]);
  const panePresentation = useConversationPanePresentation();
  const isFloatingPresentation = panePresentation.presentation === "floating";
  const isRunning = Boolean(snapshot?.control.canStop);
  const { reportFloatingStatus } = panePresentation;
  const floatingOwnerKey = sessionId ?? "__draft__";
  // 浮窗形态下由时间线上报最后一个回合（同一个 render unit 的运行状态、时长与最终回答）；
  // 记录带上 owner，切换会话后旧会话的摘要不会混进新会话。
  const [floatingLatestTurn, setFloatingLatestTurn] = useState<{
    ownerKey: string;
    summary: ConversationLatestTurnSummary;
  } | null>(null);
  const handleFloatingLatestTurnSummaryChange = useCallback(
    (summary: ConversationLatestTurnSummary) =>
      setFloatingLatestTurn({ ownerKey: floatingOwnerKey, summary }),
    [floatingOwnerKey],
  );
  const floatingLatestTurnSummary =
    isFloatingPresentation && floatingLatestTurn?.ownerKey === floatingOwnerKey
      ? floatingLatestTurn.summary
      : null;
  const floatingTurnKey = floatingLatestTurnSummary?.turnKey ?? null;
  const floatingTurnRunning = floatingLatestTurnSummary?.running ?? false;
  const floatingTurnAnswer = floatingLatestTurnSummary?.answer ?? null;
  const hasFloatingLatestTurn = floatingLatestTurnSummary !== null;
  useEffect(() => {
    // 完整视图浮窗只展示焦点 pane 的状态；docked 时 reportFloatingStatus 为 noop。
    if (!focused) return;
    reportFloatingStatus({
      running: isRunning,
      blockingInteractionId,
      ownerKey: floatingOwnerKey,
      latestTurn: hasFloatingLatestTurn
        ? { turnKey: floatingTurnKey, running: floatingTurnRunning, answer: floatingTurnAnswer }
        : null,
    });
  }, [
    blockingInteractionId,
    floatingOwnerKey,
    floatingTurnAnswer,
    floatingTurnKey,
    floatingTurnRunning,
    focused,
    hasFloatingLatestTurn,
    isRunning,
    reportFloatingStatus,
  ]);

  return {
    blockingInteractionId,
    blockingInteractionCollapsed,
    expandedBlockingInteractionId,
    sideChatBlockedByInteraction,
    blockingInteractionIdRef,
    readOnlyVerifySideChatRef,
    panePresentation,
    isFloatingPresentation,
    isRunning,
    floatingLatestTurnSummary,
    floatingTurnRunning,
    handleFloatingLatestTurnSummaryChange,
  };
}
