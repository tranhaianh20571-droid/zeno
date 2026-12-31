import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { IServiceAccessor, IZCodeAgentService } from "@zcode/services";
import type {
  IPlatformService,
  ScreenInkStagedDraftSnapshot,
  ScreenInkTargetSession,
} from "@zcode/shared";
import type { MiniWindowSessionOption } from "../../../../ui/src/mini-window/types.js";
import { logger } from "../../../../ui/src/logger.js";
import {
  loadMiniWindowInitialState,
  resolveMiniWindowTarget,
  sendMiniWindowDirectScreenInk,
  sendMiniWindowStagedScreenInk,
  settleMiniWindowInkDraft,
  type MiniWindowTarget,
} from "./miniAttachmentReader.js";

export function useMiniWindowTarget({
  initialSessionId,
  initialWorkspacePath,
  initialWorkspaceIdentity,
  platform,
  settingService,
  setPinned,
  setGovernanceMode,
}: {
  initialSessionId?: string;
  initialWorkspacePath?: string;
  initialWorkspaceIdentity?: string;
  platform: IPlatformService;
  settingService: IServiceAccessor["settingService"];
  setPinned: (pinned: boolean) => void;
  setGovernanceMode: (mode: "native" | "intent") => void;
}) {
  const [selection, setSelection] = useState<MiniWindowTarget | null | undefined>(() => {
    if (!initialSessionId) return undefined;
    return {
      kind: "session",
      session: {
        id: initialSessionId,
        title: initialSessionId,
        ...(initialWorkspacePath ? { workspacePath: initialWorkspacePath } : {}),
        ...(initialWorkspaceIdentity ? { workspaceIdentity: initialWorkspaceIdentity } : {}),
      },
    };
  });
  // 先订阅重开事件，再读取冷启动目标；较旧的初始回包不能覆盖已经收到的新一轮显示目标。
  const targetSyncEpochRef = useRef(0);
  useEffect(() => {
    let cancelled = false;
    const epoch = targetSyncEpochRef.current;
    const off = platform.onMiniWindowTargetSync?.((target) => {
      targetSyncEpochRef.current += 1;
      setSelection(resolveMiniWindowTarget(target));
    });
    const loaded = loadMiniWindowInitialState({
      settingService,
      getInitialTarget: initialSessionId
        ? undefined
        : () => platform.getMiniWindowInitialTarget?.() ?? Promise.resolve(null),
    });
    void loaded.target
      .catch(() => null)
      .then((target) => {
        if (cancelled || epoch !== targetSyncEpochRef.current) return;
        setSelection((current) => (current === undefined ? target : current));
      });
    void loaded.settings
      .then((settings) => {
        if (!settings || cancelled) return;
        setPinned(settings.cuaMiniWindowGeometry?.pinned ?? true);
        if (
          settings.defaultGovernanceMode === "intent" ||
          settings.defaultGovernanceMode === "native"
        ) {
          setGovernanceMode(settings.defaultGovernanceMode);
        }
      })
      .catch((error: unknown) =>
        logger.warn("[mini-window] failed to read initial settings", error),
      );
    return () => {
      cancelled = true;
      off?.();
    };
  }, [initialSessionId, platform, setGovernanceMode, setPinned, settingService]);

  return { selection, setSelection };
}

export function isSameMiniSessionOption(
  left: MiniWindowSessionOption,
  right: MiniWindowSessionOption,
): boolean {
  return (
    left.id === right.id &&
    left.title === right.title &&
    (left.projectId ?? null) === (right.projectId ?? null) &&
    (left.groupId ?? null) === (right.groupId ?? null) &&
    left.unreadAt === right.unreadAt &&
    left.workspacePath === right.workspacePath &&
    left.workspaceIdentity === right.workspaceIdentity &&
    left.updatedAt === right.updatedAt
  );
}

export function reconcileMiniWindowSelection(
  current: MiniWindowTarget | null | undefined,
  loaded: readonly MiniWindowSessionOption[],
  previouslyListed: readonly MiniWindowSessionOption[],
  pendingCreatedIds: ReadonlySet<string>,
): MiniWindowTarget | null | undefined {
  // undefined = 首次同步未完成；草稿与尚未进入索引的显式目标不能被列表首项抢占。
  if (current?.kind !== "session") return current;
  const { session } = current;
  const refreshed = loaded.find((item) => item.id === session.id);
  if (refreshed)
    return isSameMiniSessionOption(session, refreshed)
      ? current
      : { kind: "session", session: refreshed };
  if (pendingCreatedIds.has(session.id) || !previouslyListed.some((item) => item.id === session.id))
    return current;
  // 已被索引过的会话从权威列表移除才走删除回退，不能对同步来的新目标做同样推断。
  return loaded[0] ? { kind: "session", session: loaded[0] } : null;
}

/** 画笔由平台送达；目标选择、草稿与会话投影仍由小浮窗宿主所有。 */
export function useMiniWindowScreenInkTarget({
  activeSessionRef,
  agent,
  clearStagedInkDraft,
  createSessionInProject,
  draftRef,
  governanceMode,
  lastSyncedInkSegmentRef,
  lastSyncedInkSnapshotRef,
  platform,
  selectSession,
  sessionsRef,
  setDraft,
  setIsStreaming,
  setSessions,
  setWorkingStartedAt,
  syncSnapshotRef,
}: {
  activeSessionRef: RefObject<MiniWindowSessionOption | null>;
  agent?: IZCodeAgentService;
  clearStagedInkDraft: (stageIds: string[]) => Promise<ScreenInkStagedDraftSnapshot | undefined>;
  createSessionInProject: (
    projectId?: string | null,
    text?: string,
    target?: ScreenInkTargetSession,
  ) => Promise<MiniWindowSessionOption | null>;
  draftRef: RefObject<string>;
  governanceMode: "native" | "intent";
  lastSyncedInkSegmentRef: RefObject<string>;
  lastSyncedInkSnapshotRef: RefObject<ScreenInkStagedDraftSnapshot>;
  platform: IPlatformService;
  selectSession: (session: MiniWindowSessionOption) => void;
  sessionsRef: RefObject<MiniWindowSessionOption[]>;
  setDraft: Dispatch<SetStateAction<string>>;
  setIsStreaming: (streaming: boolean) => void;
  setSessions: Dispatch<SetStateAction<MiniWindowSessionOption[]>>;
  setWorkingStartedAt: Dispatch<SetStateAction<number | null>>;
  syncSnapshotRef: RefObject<{ sync: (options: { keepStreamingTail: boolean }) => void } | null>;
}) {
  const stagedSendingRef = useRef(false);

  const sendStagedForCurrentSession = useCallback(
    async (
      snapshot: ScreenInkStagedDraftSnapshot,
      rawText: string,
      entrySource: "alt-d" | "correction-bar",
      explicitTarget?: ScreenInkTargetSession | null,
    ): Promise<boolean> => {
      if (stagedSendingRef.current || snapshot.entries.length === 0) return false;
      if (!agent) return false;
      stagedSendingRef.current = true;
      const submittedDraft = draftRef.current;
      const submittedInkSegment = lastSyncedInkSegmentRef.current;
      try {
        const explicitSessionId = explicitTarget?.sessionId;
        let target =
          activeSessionRef.current &&
          (!explicitTarget || activeSessionRef.current.id === explicitSessionId)
            ? activeSessionRef.current
            : (sessionsRef.current.find((item) => item.id === explicitSessionId) ?? null);
        if (!target && explicitTarget?.sessionId) {
          target = {
            id: explicitTarget.sessionId,
            title: explicitTarget.title ?? explicitTarget.sessionId,
            workspacePath: explicitTarget.workspacePath,
            workspaceIdentity: explicitTarget.workspaceIdentity,
          };
        }
        if (!target) {
          target = await createSessionInProject(
            null,
            rawText || snapshot.formattedText,
            explicitTarget?.sessionId === null ? explicitTarget : undefined,
          );
          if (!target) return false;
        }
        if (target.id !== activeSessionRef.current?.id) selectSession(target);
        const result = await sendMiniWindowStagedScreenInk({
          agent,
          snapshot,
          rawText,
          previousSegment: submittedInkSegment,
          entrySource,
          target,
          planEnabled: governanceMode === "intent",
        });
        if (!result.ok) {
          logger.warn("[mini-window] staged screen-ink send failed", { error: result.error });
          return false;
        }
        if (result.sentStageIds?.length) {
          const next = await clearStagedInkDraft(result.sentStageIds);
          if (next && next.revision >= lastSyncedInkSnapshotRef.current.revision) {
            const previousSegment = lastSyncedInkSegmentRef.current;
            lastSyncedInkSnapshotRef.current = next;
            lastSyncedInkSegmentRef.current = next.formattedText;
            // 就地替换已同步片段，不能抹掉发送等待期间键入的新正文。
            setDraft((current) =>
              settleMiniWindowInkDraft(
                current,
                submittedDraft,
                previousSegment,
                next.formattedText,
              ),
            );
          }
        }
        setIsStreaming(true);
        setWorkingStartedAt((current) => current ?? Date.now());
        syncSnapshotRef.current?.sync({ keepStreamingTail: true });
        return true;
      } catch (error) {
        logger.warn("[mini-window] staged screen-ink send threw", error);
        return false;
      } finally {
        stagedSendingRef.current = false;
      }
    },
    [
      activeSessionRef,
      clearStagedInkDraft,
      createSessionInProject,
      governanceMode,
      selectSession,
      agent,
      draftRef,
      lastSyncedInkSegmentRef,
      lastSyncedInkSnapshotRef,
      sessionsRef,
      setDraft,
      setIsStreaming,
      setWorkingStartedAt,
      syncSnapshotRef,
    ],
  );

  // Main 在后台直接发送画笔时将 ScreenInkOverlayResult 路由到此，直接发送而不写入输入框。
  useEffect(() => {
    if (!platform.onScreenInkResult) return;
    return platform.onScreenInkResult((event) => {
      if (event.kind !== "send" || event.target !== "current-chat") return;
      if (!agent) return;
      const explicitTarget = event.targetSession;
      const fallback = activeSessionRef.current;
      const workspacePath = explicitTarget?.workspacePath ?? fallback?.workspacePath;
      if (!workspacePath) return;
      const workspaceIdentity = explicitTarget?.workspaceIdentity ?? fallback?.workspaceIdentity;
      const activeSessionId = explicitTarget ? explicitTarget.sessionId : (fallback?.id ?? null);
      void sendMiniWindowDirectScreenInk({
        agent,
        event,
        target: {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          activeSessionId,
        },
      })
        .then((result) => {
          if (!result.ok) {
            logger.warn("[mini-window] direct screen-ink send failed", { error: result.error });
            return;
          }
          if (result.sessionId && result.sessionId !== activeSessionRef.current?.id) {
            const existing = sessionsRef.current.find((item) => item.id === result.sessionId);
            const nextSession: MiniWindowSessionOption = existing ?? {
              id: result.sessionId,
              title:
                explicitTarget?.title?.trim() ||
                event.instruction?.slice(0, 40) ||
                result.sessionId,
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
            };
            setSessions((prev) =>
              prev.some((item) => item.id === nextSession.id) ? prev : [nextSession, ...prev],
            );
            selectSession(nextSession);
          }
          setIsStreaming(true);
          setWorkingStartedAt((current) => current ?? Date.now());
          syncSnapshotRef.current?.sync({ keepStreamingTail: true });
        })
        .catch((error) => {
          logger.warn("[mini-window] direct screen-ink send threw", error);
        });
    });
  }, [
    activeSessionRef,
    agent,
    platform,
    selectSession,
    sessionsRef,
    setSessions,
    setIsStreaming,
    setWorkingStartedAt,
    syncSnapshotRef,
  ]);

  // Main 在小浮屏可见时把画笔连按两次 Enter 的 send-staged 路由到此，尊重显式目标会话。
  useEffect(() => {
    if (!platform.onScreenInkSendStagedDraft) return;
    return platform.onScreenInkSendStagedDraft((event) => {
      void sendStagedForCurrentSession(
        event.snapshot,
        draftRef.current,
        event.entrySource,
        event.targetSession,
      );
    });
  }, [draftRef, platform, sendStagedForCurrentSession]);

  return sendStagedForCurrentSession;
}
