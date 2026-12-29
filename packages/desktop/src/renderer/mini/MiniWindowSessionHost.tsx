/**
 * 小浮窗会话宿主组件（连接同一 Host 投影，通过 hooks 访问服务，不新建第二套会话 Store）。
 *
 * 事件顺序与状态所有者：
 * - 会话列表/快照/流式事件真相源：主窗口 Host 的 `services.zcodeTaskService`（经 `useServices()` 获取）；
 * - 组件本地仅持有「当前选中的 taskId / workspacePath」「快照+流式拼接的展示投影」
 *   与「输入草稿」，命令发出后不本地伪造 accepted queue；
 * - 订阅生命周期：切换会话时先取消旧 task 的流式订阅、再拉取快照并订阅新 task；
 *   通过 generation 令牌丢弃迟到响应，避免快速切会话时旧快照覆盖新会话。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ExpandMiniWindowToMainOptions,
  MiniWindowSelectSessionPayload,
  ModelSelection,
} from "@zcode/shared";
import { mergeComposerTextWithScreenInkSegment, type ScreenInkStagedDraftSnapshot } from "@zcode/shared";
import { useServices } from "../../../../ui/src/hooks/useServices.js";
import { usePlatform } from "../../../../ui/src/hooks/usePlatform.js";
import { useModelSelectionServiceView } from "../../../../ui/src/hooks/useModelSelectionView.js";
import type { MiniWindowPlatformExtension } from "../../../../ui/src/mini-window/miniPlatformTypes.js";
import { useOptionalZCodeIntl } from "../../../../ui/src/i18n/IntlProvider.js";
import { logger } from "../../../../ui/src/logger.js";
import { buildMiniWindowModelGroups } from "../../../../ui/src/mini-window/modelHelpers.js";
import {
  ScreenInkStagedDraftStrip,
  resolveAppendedScreenInkEntrySection,
  useScreenInkStagedDraft,
} from "../../../../ui/src/screen-ink/index.js";
import type {
  MiniWindowAttachmentReader,
  MiniWindowMessageItem,
  MiniWindowMoveSessionResult,
  MiniWindowProjectOption,
  MiniWindowSessionOption,
  MiniWindowSessionViewMode,
  MiniWindowTaskGroupOption,
} from "../../../../ui/src/mini-window/types.js";
import { ZCodeMiniWindowView } from "../../../../ui/src/mini-window/ZCodeMiniWindowView.js";
import { useMiniWindowVoiceInput } from "../../../../ui/src/mini-window/useMiniWindowVoiceInput.js";
import {
  applyMiniWindowGovernanceMode,
  applyMiniWindowModelSelection,
  createMiniWindowAttachmentReader,
  createMiniWindowSession,
  loadMiniWindowInitialState,
  loadMiniWindowProjectsAndSessions,
  moveMiniWindowSessionToProject,
  sendMiniWindowDirectScreenInk,
  sendMiniWindowStagedScreenInk,
  subscribeMiniWindowSession,
} from "./miniAttachmentReader.js";
import { sessionOptionToSessionRef } from "./miniProjection.js";

export interface MiniWindowSessionHostProps {
  readonly initialSessionId?: string;
  readonly initialWorkspacePath?: string;
  readonly initialWorkspaceIdentity?: string;
  readonly theme?: "light" | "dark" | "zai-light" | "zai-dark" | "system";
}

interface PendingLocalUser {
  readonly id: string;
  readonly content: string;
}

function isSameMiniSessionOption(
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

export function MiniWindowSessionHost({
  initialSessionId,
  initialWorkspacePath,
  initialWorkspaceIdentity,
  theme = "system",
}: MiniWindowSessionHostProps) {
  const services = useServices();
  const platform = usePlatform();
  const { locale, intl } = useOptionalZCodeIntl();

  const [projects, setProjects] = useState<MiniWindowProjectOption[]>([]);
  const [taskGroups, setTaskGroups] = useState<MiniWindowTaskGroupOption[]>([]);
  const [sessionViewMode, setSessionViewMode] = useState<MiniWindowSessionViewMode>("project");
  const [sessions, setSessions] = useState<MiniWindowSessionOption[]>([]);
  const [activeSession, setActiveSession] = useState<MiniWindowSessionOption | null>(() => {
    if (!initialSessionId) return null;
    return {
      id: initialSessionId,
      title: initialSessionId,
      ...(initialWorkspacePath ? { workspacePath: initialWorkspacePath } : {}),
      ...(initialWorkspaceIdentity ? { workspaceIdentity: initialWorkspaceIdentity } : {}),
    };
  });
  const [messages, setMessages] = useState<MiniWindowMessageItem[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [workingStartedAt, setWorkingStartedAt] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const {
    snapshot: stagedInkSnapshot,
    removeItem: removeStagedInkItem,
    clearAll: clearStagedInkDraft,
  } = useScreenInkStagedDraft();
  const stagedInkRef = useRef(stagedInkSnapshot);
  const lastSyncedInkSnapshotRef = useRef<ScreenInkStagedDraftSnapshot>(stagedInkSnapshot);
  const lastSyncedInkSegmentRef = useRef("");
  stagedInkRef.current = stagedInkSnapshot;
  const [pinned, setPinned] = useState(true);
  const [governanceMode, setGovernanceMode] = useState<"native" | "intent">("native");
  const [governanceModeSwitching, setGovernanceModeSwitching] = useState(false);
  const initialMainTargetLoadedRef = useRef(Boolean(initialSessionId));
  // 区分「刚在小浮窗创建、尚未被权威列表索引的新会话」与「已删除/失效的会话」；
  // 后者在 readTree 返回中缺席时必须立即切走，防止小浮窗顶部标题与对话内容残留。
  const pendingCreatedSessionIdsRef = useRef<Set<string>>(new Set());
  const listLoadedOnceRef = useRef(false);
  const listRefreshEpochRef = useRef(0);
  const [sessionModelSelection, setSessionModelSelection] = useState<ModelSelection | null>(null);
  const [draftModelSelection, setDraftModelSelection] = useState<ModelSelection | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);

  const modelSelectionRead = useModelSelectionServiceView(
    services.modelSelectionService,
    true,
    "missing-target",
  );
  const modelGroups = useMemo(() => {
    const providers =
      modelSelectionRead.state.status === "ready"
        ? modelSelectionRead.state.view.providers
        : modelSelectionRead.state.status === "loading" && modelSelectionRead.state.catalog
          ? modelSelectionRead.state.catalog.providers
          : [];
    return buildMiniWindowModelGroups(providers);
  }, [modelSelectionRead.state]);
  const preferredModelSelection =
    modelSelectionRead.state.status === "ready"
      ? (modelSelectionRead.state.view.preferredSelection ?? null)
      : null;
  const displayedModelSelection = activeSession
    ? (sessionModelSelection ?? preferredModelSelection)
    : (draftModelSelection ?? preferredModelSelection);

  const voice = useMiniWindowVoiceInput({
    sessionId: activeSession?.id ?? null,
    enabled: true,
    draft,
    onDraftChange: setDraft,
  });

  // 单调递增的选择代际：每次切会话 +1，旧订阅/旧快照回调带过期代际时直接丢弃
  const selectionEpochRef = useRef(0);

  // 把 Main 广播的画笔暂存分段文本同步进小浮屏输入框（保留用户额外补充/修改）。
  useEffect(() => {
    const prevSnapshot = lastSyncedInkSnapshotRef.current;
    const prevSegment = lastSyncedInkSegmentRef.current;
    const nextSegment = stagedInkSnapshot.formattedText;
    if (prevSegment === nextSegment && prevSnapshot.revision === stagedInkSnapshot.revision) {
      return;
    }
    const appendedEntrySection = resolveAppendedScreenInkEntrySection(
      prevSnapshot,
      stagedInkSnapshot,
    );
    lastSyncedInkSnapshotRef.current = stagedInkSnapshot;
    lastSyncedInkSegmentRef.current = nextSegment;
    setDraft((current) =>
      mergeComposerTextWithScreenInkSegment({
        currentText: current,
        previousSegment: prevSegment,
        nextSegment,
        appendedEntrySection,
      }),
    );
  }, [stagedInkSnapshot]);

  // 读取初始置顶状态、默认治理模式以及主窗最小化前最后显示的会话（只初始化一次，不随主窗后续点击变化）。
  useEffect(() => {
    let cancelled = false;
    const shouldFetchInitialTarget = !initialMainTargetLoadedRef.current;
    initialMainTargetLoadedRef.current = true;
    const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
    void loadMiniWindowInitialState({
      settingService: services.settingService,
      getInitialTarget: shouldFetchInitialTarget
        ? () => miniExtension.getMiniWindowInitialTarget?.() ?? Promise.resolve(null)
        : undefined,
    })
      .then((loaded) => {
        if (cancelled) return;
        if (loaded.pinned !== undefined) setPinned(loaded.pinned);
        if (loaded.governanceMode) setGovernanceMode(loaded.governanceMode);
        const option = loaded.initialSession;
        if (option && !listLoadedOnceRef.current) {
          setSessions((prev) =>
            prev.some((item) => item.id === option.id) ? prev : [option, ...prev],
          );
          setActiveSession((current) => current ?? option);
        }
      })
      .catch((error: unknown) => {
        logger.warn("[mini-window] failed to read initial settings", error);
      });
    return () => {
      cancelled = true;
    };
  }, [platform, services.settingService]);

  // 项目、分组与会话列表：优先走权威 projectService.readTree + taskGroupService.read，缺省回退 listTaskList
  const refreshProjectsAndSessions = useCallback(async () => {
    const epoch = ++listRefreshEpochRef.current;
    try {
      const loaded = await loadMiniWindowProjectsAndSessions({
        projectService: services.projectService,
        taskGroupService: services.taskGroupService,
        zcodeTaskService: services.zcodeTaskService,
        formatMessage: intl ? (descriptor) => intl.formatMessage(descriptor) : undefined,
        onWarn: (msg, err) => logger.warn(msg, err),
      });
      if (epoch !== listRefreshEpochRef.current) return;
      listLoadedOnceRef.current = true;
      const loadedIds = new Set(loaded.sessions.map((item) => item.id));
      for (const pendingId of pendingCreatedSessionIdsRef.current) {
        if (loadedIds.has(pendingId)) pendingCreatedSessionIdsRef.current.delete(pendingId);
      }
      setProjects(loaded.projects);
      setTaskGroups(loaded.taskGroups);
      setSessions((prev) => {
        const pendingItems = prev.filter(
          (item) => pendingCreatedSessionIdsRef.current.has(item.id) && !loadedIds.has(item.id),
        );
        return pendingItems.length > 0 ? [...pendingItems, ...loaded.sessions] : loaded.sessions;
      });
      setActiveSession((current) => {
        if (current) {
          const refreshed = loaded.sessions.find((item) => item.id === current.id);
          if (refreshed) {
            // 原因（2026-12-28）：每 5s 刷新列表会生成新对象引用，字段未变时必须复用旧引用，
            // 否则 React 会误判切换会话并重拉快照/清空草稿。
            return isSameMiniSessionOption(current, refreshed) ? current : refreshed;
          }
          // 刚在小浮窗创建且尚未进索引的会话保留；其余不在权威列表里的视为已删除，立即切到下一可用会话或空态。
          if (pendingCreatedSessionIdsRef.current.has(current.id)) return current;
          return loaded.sessions[0] ?? null;
        }
        return loaded.sessions[0] ?? null;
      });
    } catch (error) {
      logger.warn("[mini-window] failed to load project/session list", error);
    }
  }, [intl, services.projectService, services.taskGroupService, services.zcodeTaskService]);

  useEffect(() => {
    void refreshProjectsAndSessions();
    const timer = setInterval(() => void refreshProjectsAndSessions(), 5000);
    return () => {
      clearInterval(timer);
    };
  }, [refreshProjectsAndSessions]);

  // 当前会话投影：快照 + 流式订阅 + 迟到保护（仅在会话身份字段变更时重建，避免标题/项目/列表刷新清空草稿）
  const activeSessionId = activeSession?.id ?? null;
  const activeWorkspacePath = activeSession?.workspacePath ?? null;
  const activeWorkspaceIdentity = activeSession?.workspaceIdentity;
  const activeSessionTitle = activeSession?.title;

  // 独立向 Main 上报小浮屏当前显示会话（与主窗完全分开计算，互不覆盖）。
  useEffect(() => {
    const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
    miniExtension.reportDisplayedSession?.({
      surface: "mini",
      target:
        activeSessionId && activeWorkspacePath
          ? {
              sessionId: activeSessionId,
              workspacePath: activeWorkspacePath,
              ...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {}),
              ...(activeSessionTitle ? { title: activeSessionTitle } : {}),
            }
          : null,
    });
  }, [activeSessionId, activeSessionTitle, activeWorkspaceIdentity, activeWorkspacePath, platform]);

  const readAttachment = useMemo<MiniWindowAttachmentReader | undefined>(() => {
    const agentService = services.zcodeAgentService;
    if (!agentService || !activeWorkspacePath) return undefined;
    return createMiniWindowAttachmentReader({
      agentService,
      workspacePath: activeWorkspacePath,
      workspaceIdentity: activeWorkspaceIdentity,
    });
  }, [activeWorkspaceIdentity, activeWorkspacePath, services.zcodeAgentService]);

  const syncSnapshotRef = useRef<{
    epoch: number;
    sessionId: string | null;
    sync: (options?: { keepStreamingTail?: boolean }) => void;
  } | null>(null);

  useEffect(() => {
    const epoch = ++selectionEpochRef.current;
    // 切换会话时保留共享的画笔暂存分段草稿，方便用户在小浮屏先选目标会话再发送。
    const stagedText = stagedInkRef.current.formattedText;
    lastSyncedInkSnapshotRef.current = stagedInkRef.current;
    lastSyncedInkSegmentRef.current = stagedText;
    setDraft(stagedText);
    setIsStreaming(false);
    setWorkingStartedAt(null);
    setSessionModelSelection(null);
    setModelSwitching(false);
    setModelError(null);
    if (!activeSessionId || !activeWorkspacePath) {
      setMessages([]);
      syncSnapshotRef.current = null;
      return;
    }
    const ref = {
      taskId: activeSessionId,
      workspacePath: activeWorkspacePath,
      ...(activeWorkspaceIdentity ? { workspaceIdentity: activeWorkspaceIdentity } : {}),
    };

    let disposed = false;
    const isStale = () => disposed || selectionEpochRef.current !== epoch;

    // 乐观用户输入的轻量覆盖：仅覆盖「已提交、Host 快照/事件尚未回显」的未提交视觉差，
    // 真相源仍是 Host 的 session 投影（对齐 runtime-boundaries 的 pending optimistic overlay 定义）。
    const pendingLocalUser: PendingLocalUser[] = [];
    const sessionBinding = subscribeMiniWindowSession({
      zcodeTaskService: services.zcodeTaskService,
      taskRef: ref,
      pendingLocalUsers: pendingLocalUser,
      isStale,
      resolveLocalImageUrl: (localPath) =>
        typeof platform.createLocalMediaPreviewUrl === "function"
          ? platform.createLocalMediaPreviewUrl(localPath)
          : undefined,
      onWarn: (message, error) => logger.warn(message, error),
      onGovernanceMode: setGovernanceMode,
      onStreamingChange: (running, startedAt) => {
        if (running) {
          setIsStreaming(true);
          setWorkingStartedAt((current) => current ?? startedAt ?? Date.now());
        } else {
          setIsStreaming(false);
          setWorkingStartedAt(null);
        }
      },
      onMessagesUpdate: setMessages,
      onModelSelectionLoaded: setSessionModelSelection,
    });

    syncSnapshotRef.current = {
      epoch,
      sessionId: activeSessionId,
      sync: sessionBinding.syncSnapshot,
    };
    sessionBinding.syncSnapshot({ keepStreamingTail: false });

    // 保存 pending 引用供 onSend 使用
    pendingLocalMessagesRef.current = {
      epoch,
      list: pendingLocalUser,
    };

    return () => {
      disposed = true;
      if (syncSnapshotRef.current?.epoch === epoch) {
        syncSnapshotRef.current = null;
      }
      sessionBinding.dispose();
    };
  }, [
    activeSessionId,
    activeWorkspaceIdentity,
    activeWorkspacePath,
    platform,
    services.zcodeTaskService,
  ]);

  const pendingLocalMessagesRef = useRef<{
    epoch: number;
    list: PendingLocalUser[];
  } | null>(null);

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      const next = sessions.find((item) => item.id === sessionId);
      if (next) setActiveSession(next);
    },
    [sessions],
  );

  const createSessionInProject = useCallback(
    async (targetProjectId?: string | null, initialTitle?: string): Promise<MiniWindowSessionOption | null> => {
      const option = await createMiniWindowSession({
        projectService: services.projectService,
        zcodeTaskService: services.zcodeTaskService,
        targetProjectId,
        initialTitle,
        modelSelection: draftModelSelection ?? preferredModelSelection ?? undefined,
        fallbackWorkspacePath: initialWorkspacePath || sessions[0]?.workspacePath,
        fallbackWorkspaceIdentity: initialWorkspaceIdentity,
      });
      if (!option) return null;
      pendingCreatedSessionIdsRef.current.add(option.id);
      setSessions((prev) => [option, ...prev.filter((item) => item.id !== option.id)]);
      setActiveSession(option);
      if (services.projectService) void refreshProjectsAndSessions();
      return option;
    },
    [
      draftModelSelection,
      initialWorkspaceIdentity,
      initialWorkspacePath,
      preferredModelSelection,
      refreshProjectsAndSessions,
      services.projectService,
      services.zcodeTaskService,
      sessions,
    ],
  );

  const handleNewSession = useCallback(
    async (targetProjectId?: string | null) => {
      try {
        await createSessionInProject(targetProjectId);
      } catch (error) {
        logger.warn("[mini-window] failed to create session", error);
      }
    },
    [createSessionInProject],
  );

  const handleAddProjectDirectory = useCallback(async () => {
    if (!services.projectService || typeof platform.selectDirectory !== "function") return;
    try {
      const selectedPath = await platform.selectDirectory();
      if (!selectedPath) return;
      await services.projectService.saveProject({
        roots: [selectedPath],
        hostId: "local",
        reuseExistingRoot: true,
      });
      setSessionViewMode("project");
      await refreshProjectsAndSessions();
    } catch (error) {
      logger.warn("[mini-window] failed to add project directory", error);
    }
  }, [platform, refreshProjectsAndSessions, services.projectService]);

  const handleMoveSessionToProject = useCallback(
    async (input: {
      sessionId: string;
      projectId: string;
      addMissingRoot?: boolean;
    }): Promise<MiniWindowMoveSessionResult> => {
      const result = await moveMiniWindowSessionToProject({
        projectService: services.projectService,
        sessions,
        sessionId: input.sessionId,
        projectId: input.projectId,
        addMissingRoot: input.addMissingRoot,
        onWarn: (msg, err) => logger.warn(msg, err),
      });
      if (result.ok) await refreshProjectsAndSessions();
      return result;
    },
    [refreshProjectsAndSessions, services.projectService, sessions],
  );

  const handleSelectModel = useCallback(
    async (nextSelection: ModelSelection) => {
      setModelError(null);
      if (!activeSession) {
        setDraftModelSelection(nextSelection);
        return;
      }
      const epoch = selectionEpochRef.current;
      const previous = sessionModelSelection;
      setSessionModelSelection(nextSelection);
      setModelSwitching(true);
      try {
        const authoritative = await applyMiniWindowModelSelection({
          zcodeTaskService: services.zcodeTaskService,
          taskId: activeSession.id,
          nextSelection,
        });
        if (selectionEpochRef.current === epoch) {
          setSessionModelSelection(authoritative);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[mini-window] setModel failed", error);
        if (selectionEpochRef.current === epoch) {
          setSessionModelSelection(previous);
          setModelError(message);
        }
      } finally {
        if (selectionEpochRef.current === epoch) {
          setModelSwitching(false);
        }
      }
    },
    [activeSession, services.zcodeTaskService, sessionModelSelection],
  );

  const handleDragWindow = useCallback(
    (payload: { phase: "start" | "move" | "end"; dx?: number; dy?: number }) => {
      const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
      void miniExtension.dragMiniWindow?.(payload);
    },
    [platform],
  );

  const handlePinnedChange = useCallback(
    async (nextPinned: boolean) => {
      setPinned(nextPinned);
      // 走 IPlatformService 扩展接口（Track H 绑定 Main controller.setPinned；设置持久化也由 Main 控制器统一负责）
      const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
      if (miniExtension.setMiniWindowPinned) {
        await miniExtension.setMiniWindowPinned(nextPinned);
      }
    },
    [platform],
  );

  const handleExpandToMain = useCallback(
    async (input?: ExpandMiniWindowToMainOptions) => {
      const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
      if (miniExtension.expandMiniWindowToMain) {
        await miniExtension.expandMiniWindowToMain(input);
      }
    },
    [platform],
  );

  // Main 后台画笔回复/定位请求：切换到指定会话；若命中当前会话，主动补拉快照同步第 2+ 条画笔用户气泡。
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  useEffect(() => {
    const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
    if (!miniExtension.onMiniWindowSelectSession) return;
    return miniExtension.onMiniWindowSelectSession(
      (payload: MiniWindowSelectSessionPayload) => {
        const existing = sessionsRef.current.find((item) => item.id === payload.sessionId);
        const next: MiniWindowSessionOption = existing ?? {
          id: payload.sessionId,
          title: payload.sessionId,
          ...(payload.workspacePath ? { workspacePath: payload.workspacePath } : {}),
          ...(payload.workspaceIdentity
            ? { workspaceIdentity: payload.workspaceIdentity }
            : {}),
        };
        setSessions((prev) =>
          prev.some((item) => item.id === next.id) ? prev : [next, ...prev],
        );
        if (syncSnapshotRef.current?.sessionId === payload.sessionId) {
          syncSnapshotRef.current.sync({ keepStreamingTail: true });
        }
        setActiveSession((current) =>
          current && isSameMiniSessionOption(current, next) ? current : next,
        );
      },
    );
  }, [platform]);

  const handleDismiss = useCallback(async () => {
    // 工单 05 契约：收回走 `toggleMiniWindow` IPC（Main controller.hide()，小浮窗当前可见 → 收回）
    const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
    if (miniExtension.toggleMiniWindow) await miniExtension.toggleMiniWindow();
  }, [platform]);

  const activeSessionRef = useRef(activeSession);
  activeSessionRef.current = activeSession;
  const sessionsRefForSend = useRef(sessions);
  sessionsRefForSend.current = sessions;
  const stagedSendingRef = useRef(false);

  const sendStagedForCurrentSession = useCallback(
    async (
      snapshot: ScreenInkStagedDraftSnapshot,
      rawText: string,
      entrySource: "alt-d" | "correction-bar",
      explicitSessionId?: string,
    ): Promise<boolean> => {
      if (stagedSendingRef.current || snapshot.entries.length === 0) return false;
      const agent = services.zcodeAgentService;
      if (!agent) return false;
      stagedSendingRef.current = true;
      try {
        let target =
          activeSessionRef.current &&
          (!explicitSessionId || activeSessionRef.current.id === explicitSessionId)
            ? activeSessionRef.current
            : (sessionsRefForSend.current.find((item) => item.id === explicitSessionId) ?? null);
        if (!target) {
          target = await createSessionInProject(null, rawText || snapshot.formattedText);
          if (!target) return false;
        }
        if (target.id !== activeSessionRef.current?.id) setActiveSession(target);
        const result = await sendMiniWindowStagedScreenInk({
          agent,
          snapshot,
          rawText,
          entrySource,
          target,
          planEnabled: governanceMode === "intent",
        });
        if (!result.ok) {
          logger.warn("[mini-window] staged screen-ink send failed", { error: result.error });
          return false;
        }
        if (result.sentStageIds && result.sentStageIds.length > 0) {
          await clearStagedInkDraft(result.sentStageIds);
        }
        setDraft("");
        lastSyncedInkSegmentRef.current = "";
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
    [clearStagedInkDraft, createSessionInProject, governanceMode, services.zcodeAgentService],
  );

  // Main 在后台直接发送画笔时将 ScreenInkOverlayResult 路由到此，直接发送而不写入输入框。
  useEffect(() => {
    const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
    if (!miniExtension.onScreenInkResult) return;
    return miniExtension.onScreenInkResult((event) => {
      if (event.kind !== "send" || event.target !== "current-chat") return;
      const agent = services.zcodeAgentService;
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
            const existing = sessionsRefForSend.current.find((item) => item.id === result.sessionId);
            const nextSession: MiniWindowSessionOption = existing ?? {
              id: result.sessionId,
              title: explicitTarget?.title?.trim() || event.instruction?.slice(0, 40) || result.sessionId,
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
            };
            setSessions((prev) =>
              prev.some((item) => item.id === nextSession.id) ? prev : [nextSession, ...prev],
            );
            setActiveSession(nextSession);
          }
          setIsStreaming(true);
          setWorkingStartedAt((current) => current ?? Date.now());
          syncSnapshotRef.current?.sync({ keepStreamingTail: true });
        })
        .catch((error) => {
          logger.warn("[mini-window] direct screen-ink send threw", error);
        });
    });
  }, [platform, services.zcodeAgentService]);

  // Main 在小浮屏可见时把画笔连按两次 Enter 的 send-staged 路由到此，尊重显式目标会话。
  useEffect(() => {
    const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
    if (!miniExtension.onScreenInkSendStagedDraft) return;
    return miniExtension.onScreenInkSendStagedDraft((event) => {
      const targetId = event.targetSession?.sessionId ?? undefined;
      void sendStagedForCurrentSession(
        event.snapshot,
        draftRef.current,
        event.entrySource,
        targetId,
      );
    });
  }, [platform, sendStagedForCurrentSession]);

  const handleToggleGovernanceMode = useCallback(async () => {
    const next: "native" | "intent" = governanceMode === "intent" ? "native" : "intent";
    const previous = governanceMode;
    setGovernanceMode(next);
    if (!activeSession) return;
    setGovernanceModeSwitching(true);
    try {
      await applyMiniWindowGovernanceMode({
        zcodeTaskService: services.zcodeTaskService,
        taskId: activeSession.id,
        mode: next,
      });
    } catch (error) {
      logger.warn("[mini-window] setMode failed", error);
      setGovernanceMode(previous);
    } finally {
      setGovernanceModeSwitching(false);
    }
  }, [activeSession, governanceMode, services.zcodeTaskService]);

  const handleSend = useCallback(
    async (payload: { text: string; sessionId?: string }) => {
      if (stagedInkRef.current.entries.length > 0) {
        await sendStagedForCurrentSession(
          stagedInkRef.current,
          payload.text,
          "alt-d",
          payload.sessionId,
        );
        return;
      }
      const text = payload.text.trim();
      if (!text) return;
      let target = activeSession && (!payload.sessionId || activeSession.id === payload.sessionId)
        ? activeSession
        : sessions.find((item) => item.id === payload.sessionId) ?? null;

      if (!target) {
        target = await createSessionInProject(null, text);
        if (!target) return;
      }

      const ref = sessionOptionToSessionRef(target);
      if (!ref) return;
      if (target.id !== activeSession?.id) setActiveSession(target);

      const optimisticId = `local-user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const optimisticMessage: MiniWindowMessageItem = {
        id: optimisticId,
        role: "user",
        content: text,
      };
      const pendingList = pendingLocalMessagesRef.current?.list;
      if (pendingList && (!pendingLocalMessagesRef.current || pendingLocalMessagesRef.current.epoch === selectionEpochRef.current)) {
        pendingList.push({ id: optimisticId, content: text });
      }
      setMessages((prev) => [...prev, optimisticMessage]);
      setIsStreaming(true);
      setWorkingStartedAt((current) => current ?? Date.now());

      try {
        await services.zcodeTaskService.sendPrompt({
          taskId: ref.taskId,
          traceId: optimisticId,
          content: text,
          clientMode: "desktop-continuous",
        });
      } catch (error) {
        setIsStreaming(false);
        setWorkingStartedAt(null);
        const currentList = pendingLocalMessagesRef.current?.list;
        if (currentList) {
          const idx = currentList.findIndex((item) => item.id === optimisticId);
          if (idx >= 0) currentList.splice(idx, 1);
        }
        setMessages((prev) => prev.filter((item) => item.id !== optimisticId));
        logger.warn("[mini-window] sendPrompt failed", error);
      }
    },
    [activeSession, createSessionInProject, sendStagedForCurrentSession, services.zcodeTaskService, sessions],
  );

  const handleStopGeneration = useCallback(async () => {
    if (!activeSession) return;
    const ref = sessionOptionToSessionRef(activeSession);
    if (!ref) return;
    await services.zcodeTaskService.stopGeneration({
      taskId: ref.taskId,
      workspacePath: ref.workspacePath,
      ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
    });
    setIsStreaming(false);
    setWorkingStartedAt(null);
  }, [activeSession, services.zcodeTaskService]);

  const handleOpenInk = useCallback(async () => {
    // IPlatformService.openScreenInkOverlay：source="alt-d" 默认预选当前对话
    const miniExtension = platform as typeof platform & MiniWindowPlatformExtension;
    if (miniExtension.openScreenInkOverlay) {
      await miniExtension.openScreenInkOverlay({ source: "alt-d" });
    }
  }, [platform]);

  return (
    <ZCodeMiniWindowView
      locale={locale}
      theme={theme}
      sessions={sessions}
      activeSessionId={activeSession?.id ?? null}
      onSelectSession={handleSelectSession}
      projects={services.projectService ? projects : undefined}
      taskGroups={services.taskGroupService ? taskGroups : undefined}
      sessionViewMode={sessionViewMode}
      onSessionViewModeChange={services.projectService ? setSessionViewMode : undefined}
      onNewSession={handleNewSession}
      onAddProjectDirectory={
        services.projectService && typeof platform.selectDirectory === "function"
          ? handleAddProjectDirectory
          : undefined
      }
      onMoveSessionToProject={services.projectService ? handleMoveSessionToProject : undefined}
      pinned={pinned}
      onDragWindow={handleDragWindow}
      onPinnedChange={(next) => void handlePinnedChange(next)}
      onExpandToMain={handleExpandToMain}
      onDismiss={handleDismiss}
      messages={messages}
      isStreaming={isStreaming}
      workingStartedAt={workingStartedAt}
      isConnected
      draft={draft}
      onDraftChange={setDraft}
      hasStagedInk={stagedInkSnapshot.entries.length > 0}
      stagedInkSlot={
        stagedInkSnapshot.entries.length > 0 ? (
          <ScreenInkStagedDraftStrip
            snapshot={stagedInkSnapshot}
            onRemove={removeStagedInkItem}
            onClear={() => void clearStagedInkDraft()}
            isZh={locale.toLowerCase().startsWith("zh")}
          />
        ) : undefined
      }
      modelGroups={modelGroups}
      selectedModel={displayedModelSelection}
      modelSwitching={modelSwitching}
      modelError={modelError}
      onSelectModel={handleSelectModel}
      governanceMode={governanceMode}
      governanceModeSwitching={governanceModeSwitching}
      onToggleGovernanceMode={handleToggleGovernanceMode}
      onSend={handleSend}
      onStopGeneration={handleStopGeneration}
      onOpenInk={handleOpenInk}
      voiceState={voice.state}
      voiceEnabled={voice.available}
      onToggleVoice={voice.available ? () => void voice.toggle() : undefined}
      onOpenExternalUrl={(url) => platform.openExternal(url)}
      workspacePath={activeSession?.workspacePath}
      workspaceIdentity={activeSession?.workspaceIdentity}
      sessionIdForLinks={activeSession?.id}
      readAttachment={readAttachment}
    />
  );
}
