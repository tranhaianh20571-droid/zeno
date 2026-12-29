import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { ConversationSnapshot, SessionModelTransition } from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { projectSessionConfigToTaskConfigOptions } from "@/v4/composer/sessionConfigTaskCache.js";
import type { useDraftSessionPrewarm } from "@/v4/composer/useDraftSessionPrewarm.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import type { useScopedConversationTelemetrySupervisor } from "@/v4/telemetry/ConversationTelemetryAttachment.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";

export function useSessionGitRefreshEffect({
  lease,
  sessionId,
  readOnly,
  selectionSideChat,
  onRefreshGit,
  workspacePath,
}: {
  lease: SessionLease | null;
  sessionId: string | null;
  readOnly: boolean;
  selectionSideChat: boolean;
  onRefreshGit?: () => void;
  workspacePath: string;
}) {
  useEffect(() => {
    if (!lease || lease.sessionId !== sessionId || readOnly || selectionSideChat || !onRefreshGit)
      return;
    let previous = lease.store.getState();
    // 文件监听有 60 秒防抖，整轮成功必须立即刷新；直接订阅权威投影，避免 React
    // 合批漏掉 running 边沿。挂载历史、断连及日志换代只重置基线，不冒充新完成。
    return lease.store.subscribe(() => {
      const next = lease.store.getState();
      const completed =
        previous.status === "live" &&
        next.status === "live" &&
        previous.snapshot?.sessionId === sessionId &&
        next.snapshot?.sessionId === sessionId &&
        previous.snapshot?.logEpoch === next.snapshot?.logEpoch &&
        previous.snapshot?.control.phase === "running" &&
        next.snapshot?.control.phase === "completedSuccess";
      previous = next;
      if (completed) {
        logger.debug("[v4-pane] 整轮成功完成，刷新 Git", { sessionId, workspacePath });
        onRefreshGit();
      }
    });
  }, [lease, onRefreshGit, readOnly, selectionSideChat, sessionId, workspacePath]);
}

export function useSessionProjectionEffects({
  sessionId,
  snapshot,
  newlyCreatedSessionIdRef,
  conversationTelemetry,
  workspacePath,
  workspaceIdentity,
}: {
  sessionId: string | null;
  snapshot: ConversationSnapshot | null;
  newlyCreatedSessionIdRef: MutableRefObject<string | null>;
  conversationTelemetry: ReturnType<typeof useScopedConversationTelemetrySupervisor>;
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  useEffect(() => {
    const newlyCreatedSessionId = newlyCreatedSessionIdRef.current;
    if (newlyCreatedSessionId !== null && newlyCreatedSessionId !== sessionId) {
      newlyCreatedSessionIdRef.current = null;
    }
  }, [newlyCreatedSessionIdRef, sessionId]);
  useEffect(() => {
    const rows = snapshot?.rows.window;
    if (!rows || rows.length === 0 || !conversationTelemetry?.hasPendingSendRenders()) return;
    for (const row of rows) {
      if (row.kind === "userInput" && row.sourceCommandId) {
        conversationTelemetry.notifyUserInputRendered(row.sourceCommandId);
      }
    }
  }, [conversationTelemetry, snapshot]);
  const workspaceConfigOptions = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).configOptions,
  );
  useEffect(() => {
    if (
      !sessionId ||
      snapshot?.sessionId !== sessionId ||
      !snapshot.config.provider.trim() ||
      !snapshot.config.model.trim() ||
      !workspaceConfigOptions?.length
    ) {
      return;
    }
    // Bug 原因：V4 session 配置只存在 ConversationSnapshot，legacy task 配置桶一直为空；
    // 用户从 custom model 会话新建任务时，startDraft 只能继承 workspace 默认模型。
    // 这里仅把权威配置叠到完整目录并按 task 缓存，不改变 session 或 workspace 事实源。
    useZCodeSessionStore
      .getState()
      .setTaskConfigOptions(
        workspacePath,
        sessionId,
        projectSessionConfigToTaskConfigOptions(workspaceConfigOptions, snapshot.config),
        workspaceIdentity,
      );
  }, [
    sessionId,
    snapshot?.config.mode,
    snapshot?.config.model,
    snapshot?.config.provider,
    snapshot?.config.thought,
    snapshot?.sessionId,
    workspaceConfigOptions,
    workspaceIdentity,
    workspacePath,
  ]);
}

export function useSessionLeaseLifecycleEffects({
  layer,
  sessionId,
  effectiveSessionId,
  lease,
  setLease,
  snapshot,
  planDirectoryRevision,
  prewarmBinding,
  status,
  lastError,
  selectionSideChat,
  onSelectionSideChatUnavailable,
  onlineModelTransitionHandlerRef,
}: {
  layer: ReturnType<typeof useV4Conversation>["layer"];
  sessionId: string | null;
  effectiveSessionId: string | null;
  lease: SessionLease | null;
  setLease: Dispatch<
    SetStateAction<{ sessionId: string | null; layer: object; lease: SessionLease | null }>
  >;
  snapshot: ConversationSnapshot | null;
  planDirectoryRevision: number | undefined;
  prewarmBinding: ReturnType<typeof useDraftSessionPrewarm>["binding"];
  status: string;
  lastError: string | null | undefined;
  selectionSideChat: boolean;
  onSelectionSideChatUnavailable?: () => void;
  onlineModelTransitionHandlerRef: MutableRefObject<
    (
      subscribedSessionId: string,
      store: SessionLease["store"],
      transition: SessionModelTransition,
    ) => void
  >;
}) {
  useEffect(() => {
    if (!effectiveSessionId) {
      setLease({ sessionId, layer, lease: null });
      return;
    }
    const nextLease = layer.acquire(effectiveSessionId);
    // Bug 原因：acquire 会立即启动 connect，activation 可能在下一轮 effect 前释放
    // 一次性 online 帧；必须在 acquire 返回后同步监听，不能靠 snapshot 重放补偿。
    const offOnlineModelTransition = nextLease.store.onOnlineModelTransition((transition) => {
      onlineModelTransitionHandlerRef.current(effectiveSessionId, nextLease.store, transition);
    });
    setLease({ sessionId, layer, lease: nextLease });
    return () => {
      offOnlineModelTransition();
      nextLease.release();
    };
  }, [layer, effectiveSessionId, onlineModelTransitionHandlerRef]);
  useEffect(() => {
    if (!sessionId || !lease || snapshot?.sessionId !== sessionId) return;
    void lease.store.refreshPlans();
  }, [lease, sessionId, snapshot?.sessionId, planDirectoryRevision]);
  useEffect(() => {
    if (sessionId === null && prewarmBinding && status === "error") {
      logger.warn("[v4-draft-prewarm] 预热会话订阅失败，丢弃旧 binding", {
        prewarmSessionId: prewarmBinding.sessionId,
        lastError: lastError ?? null,
      });
      prewarmBinding.discard();
    }
  }, [prewarmBinding, sessionId, lastError, status]);
  useEffect(() => {
    if (
      !selectionSideChat ||
      status !== "error" ||
      !lastError?.includes("sessionNotFound")
    ) {
      return;
    }
    // 副屏是临时 UI 绑定；持久 child 丢失后清 tab，下一次框选按父会话重建。
    onSelectionSideChatUnavailable?.();
  }, [onSelectionSideChatUnavailable, selectionSideChat, lastError, status]);
}
