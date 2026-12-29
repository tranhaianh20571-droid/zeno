import { useCallback, useEffect, useMemo, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { remoteHostIdFromWorkspaceIdentity, type SessionCreateSource } from "@zcode/shared";
import { toast } from "@/components/ui/toast.js";
import type { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { reportSessionCreate } from "@/lib/sessionCreateTelemetry.js";
import { logger } from "@/logger.js";
import { useOptionalProjectDirectoryActions } from "@/project-sidebar/index.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import type { readPendingTaskDraft, resolveComposerScope } from "@/v4/composer/composerDraftStore.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import type { SessionPaneIntl } from "./helpers.js";

export interface UseDraftSessionCreationOptions {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  sessionId: string | null;
  isDesktop: boolean;
  compactForRemoteControl: boolean;
  platform: ReturnType<typeof useOptionalPlatform>;
  baseWorkspaceServices: ReturnType<typeof useBaseWorkspaceServices>;
  intl: SessionPaneIntl;
  promoteComposerDraft: ReturnType<typeof useDraftConfigControl>["promoteComposerDraft"];
  newlyCreatedSessionIdRef: MutableRefObject<string | null>;
  onSessionCreated?: (sessionId: string, origin?: "draft-promotion") => void;
}

export function useDraftSessionCreation({
  workspaceKey,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  sessionId,
  isDesktop,
  compactForRemoteControl,
  platform,
  baseWorkspaceServices,
  intl,
  promoteComposerDraft,
  newlyCreatedSessionIdRef,
  onSessionCreated,
}: UseDraftSessionCreationOptions) {
  const projectDirectory = useOptionalProjectDirectoryActions();
  const commitCreatedTask = projectDirectory?.commitCreatedTask;
  const refreshTaskGroups = projectDirectory?.refreshTaskGroups;
  const revealTask = projectDirectory?.revealTask;
  const draftNavigation = useMemo(
    () => ({ controller: new AbortController() }),
    [workspaceKey, sessionId],
  );
  useEffect(() => {
    // StrictMode 会重放 effect；旧 scope 的请求仍使用各自的取消信号。
    draftNavigation.controller = new AbortController();
    return () => draftNavigation.controller.abort();
  }, [draftNavigation]);
  // 首发 commandId 在 accepted 时已存在，也是 completion 的 message_id；不必等回复完成。
  const reportDraftCreated = useCallback(
    (createdSessionId: string, source: SessionCreateSource, messageId: string) => {
      void reportSessionCreate(platform, {
        sessionId: createdSessionId,
        messageId,
        workspacePath,
        workspaceIdentity,
        remoteSessionId,
        source,
        clientKind: isDesktop ? "desktop" : compactForRemoteControl ? "mobile" : "web",
      });
    },
    [
      platform,
      workspacePath,
      workspaceIdentity,
      remoteSessionId,
      isDesktop,
      compactForRemoteControl,
    ],
  );
  const handleDraftSessionCreated = useCallback(
    async (
      createdSessionId: string,
      createSource?: SessionCreateSource,
      messageId?: string,
      taskGroupId?: string | null,
    ) => {
      if (messageId) reportDraftCreated(createdSessionId, createSource ?? "session", messageId);
      let cancelGroupReveal: (() => void) | undefined;
      let groupPlacementFailed = false;
      const commit = () => {
        // 旧首发接纳不能抢回已经切走的页面；导航与草稿交接共用 owner 的代际判断。
        if (!promoteComposerDraft(createdSessionId)) return;
        // Bug 根因：Session 打开埋点只衡量已有 Session，但草稿首发过去会把新建/预热提升的
        // sessionId 直接交给同一 hook。预热 lease 还保留草稿期的 startedAt 与空 snapshot timing，
        // 因而把数小时闲置时间误记为 total/react。创建边界先标记本 pane 的首次绑定；离开后
        // 再次显式打开同一 Session 时标记会清除，恢复正常的已有 Session 打开测量。
        newlyCreatedSessionIdRef.current = createdSessionId;
        onSessionCreated?.(createdSessionId, "draft-promotion");
        cancelGroupReveal = revealTask?.(
          { taskId: createdSessionId, workspacePath, workspaceIdentity },
          taskGroupId,
        );
        // 没有目录提交屏障的入口也可能先同步组织失败，再提升草稿。
        if (groupPlacementFailed) cancelGroupReveal?.();
      };
      const organize =
        taskGroupId !== undefined
          ? async () => {
              const task = {
                taskId: createdSessionId,
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
                hostId: remoteHostIdFromWorkspaceIdentity(workspaceIdentity ?? "") ?? "local",
              };
              const attempt = async () => {
                try {
                  if (!baseWorkspaceServices.taskGroupService)
                    throw new Error("task-group.service-unavailable");
                  await baseWorkspaceServices.taskGroupService.admit({
                    tasks: [task],
                    placement: {
                      task,
                      groupId: taskGroupId,
                      creationId: messageId ?? createdSessionId,
                    },
                  });
                  // 分组结构是独立投影；重读迟滞不能延长已接受首发或组织写入的完成时间。
                  void refreshTaskGroups?.();
                } catch (cause) {
                  groupPlacementFailed = true;
                  cancelGroupReveal?.();
                  // 会话已创建；组织失败不能向发送层抛错，否则会诱导用户再发一次。
                  // 重试闭包只持有这次创建的地址和 placement，绝不调用 createSession。
                  logger.error("[task-groups] 新任务归属提交失败", cause);
                  toast(intl.formatMessage({ id: "taskGroup.failed" }), {
                    durationMs: 0,
                    actionLabel: intl.formatMessage({ id: "taskGroup.retryPlacement" }),
                    onAction: () => void attempt(),
                    dedupeKey: `task-group:${createdSessionId}`,
                  });
                }
              };
              await attempt();
            }
          : undefined;
      if (commitCreatedTask) {
        await commitCreatedTask(
          { taskId: createdSessionId, workspacePath, workspaceIdentity },
          commit,
          draftNavigation.controller.signal,
          organize,
        );
      } else {
        void organize?.();
        commit();
      }
    },
    [
      commitCreatedTask,
      baseWorkspaceServices.taskGroupService,
      refreshTaskGroups,
      revealTask,
      intl,
      draftNavigation,
      newlyCreatedSessionIdRef,
      reportDraftCreated,
      onSessionCreated,
      promoteComposerDraft,
      workspaceIdentity,
      workspacePath,
    ],
  );

  return {
    reportDraftCreated,
    handleDraftSessionCreated,
  };
}

export interface UseDraftRecoveryEffectOptions {
  recoveringDraft: ReturnType<typeof readPendingTaskDraft>;
  remoteAvailable: boolean;
  layer: ReturnType<typeof useV4Conversation>["layer"];
  handleDraftSessionCreated: (
    createdSessionId: string,
    createSource?: SessionCreateSource,
    messageId?: string,
    taskGroupId?: string | null,
  ) => Promise<void>;
  newTaskComposerScope: ReturnType<typeof resolveComposerScope>;
  workspacePath: string;
  workspaceIdentity?: string;
  setResolvedDraftCommand: Dispatch<SetStateAction<string | null>>;
}

export function useDraftRecoveryEffect({
  recoveringDraft,
  remoteAvailable,
  layer,
  handleDraftSessionCreated,
  newTaskComposerScope,
  workspacePath,
  workspaceIdentity,
  setResolvedDraftCommand,
}: UseDraftRecoveryEffectOptions) {
  useEffect(() => {
    if (!recoveringDraft?.commandId || !remoteAvailable) return;
    let current = true;
    const commandId = recoveringDraft.commandId;
    const off = pendingCommandRegistry.subscribeResolution(commandId, (resolution) => {
      if (!current) return;
      if (
        resolution === "accepted" ||
        resolution === "duplicate" ||
        resolution === "authoritative"
      ) {
        const entry = pendingCommandRegistry.findCommand(commandId);
        const recoveredSessionId = entry?.sessionId ?? recoveringDraft.sessionId;
        if (recoveredSessionId)
          void handleDraftSessionCreated(
            recoveredSessionId,
            entry?.clientContext?.sessionCreateSource,
            commandId,
            entry?.clientContext?.taskGroupId,
          );
      } else if (resolution === "failed" || resolution === "discarded") {
        setResolvedDraftCommand(commandId);
      }
    });
    void pendingCommandRegistry
      .reconcileSession(
        pendingCommandRegistry.findCommand(commandId)?.sessionId ??
          recoveringDraft.sessionId ??
          null,
        (params) => layer.queryCommands(params),
        workspaceIdentity?.trim() || workspacePath,
      )
      .catch((error) => {
        logger.warn("[v4-composer] 首发结果恢复查询失败，保留草稿身份", error);
      });
    return () => {
      current = false;
      off();
    };
  }, [
    recoveringDraft,
    remoteAvailable,
    layer,
    handleDraftSessionCreated,
    newTaskComposerScope,
    setResolvedDraftCommand,
    workspacePath,
    workspaceIdentity,
  ]);
}
