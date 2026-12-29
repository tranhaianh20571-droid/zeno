/**
 * 小浮窗 `zcode-artifact://` 附件分块读取适配器（无 React 依赖）。
 * 协议与 `packages/ui/src/v4/agentConversationTransport.ts` 的 `attachmentRead` 逐字对齐，
 * 受 AbortSignal 取消保护，防止卸载后继续拉取字节。
 */
import type { IServiceAccessor, IZCodeAgentService } from "@zcode/services";
import type {
  ModelSelection,
  ScreenInkOverlayEvent,
  ScreenInkStagedDraftSnapshot,
  ZCodeStreamEvent,
} from "@zcode/shared";
import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import type {
  MiniWindowAttachmentReader,
  MiniWindowMessageItem,
  MiniWindowMoveSessionResult,
  MiniWindowProjectOption,
  MiniWindowSessionOption,
  MiniWindowTaskGroupOption,
} from "../../../../ui/src/mini-window/types.js";
import { taskGroupTitleMessageId } from "../../../../ui/src/project-sidebar/grouped-view.js";
import {
  deliverScreenInkToCurrentChat,
  deliverStagedScreenInkToCurrentChat,
} from "../../../../ui/src/screen-ink/delivery.js";
import { createV4ScreenInkDeliveryDeps } from "../../../../ui/src/screen-ink/ScreenInkResultBridge.js";
import {
  applyMiniWindowStreamEvent,
  mergeMiniWindowSnapshotWithLiveTail,
  projectTaskSnapshotToMessages,
  projectTreeToMiniData,
  sessionOptionToSessionRef,
  taskListItemToMiniSession,
} from "./miniProjection.js";

/** 读取小浮窗项目、分组与会话列表（优先 projectService.readTree + taskGroupService.read，缺省回退 listTaskList）。 */
export async function loadMiniWindowProjectsAndSessions(input: {
  readonly projectService?: IServiceAccessor["projectService"];
  readonly taskGroupService?: IServiceAccessor["taskGroupService"];
  readonly zcodeTaskService: IServiceAccessor["zcodeTaskService"];
  readonly formatMessage?: (descriptor: { id: string }) => string;
  readonly onWarn?: (message: string, error: unknown) => void;
}): Promise<{
  projects: MiniWindowProjectOption[];
  taskGroups: MiniWindowTaskGroupOption[];
  sessions: MiniWindowSessionOption[];
}> {
  if (input.projectService) {
    const [treeResult, groupResult] = await Promise.allSettled([
      input.projectService.readTree({
        includeDeleted: false,
        includeDeletedTasks: false,
      }),
      input.taskGroupService ? input.taskGroupService.read() : Promise.resolve(null),
    ]);
    if (treeResult.status !== "fulfilled") throw treeResult.reason;
    const groupStructure = groupResult.status === "fulfilled" ? groupResult.value : null;
    if (groupResult.status === "rejected") {
      input.onWarn?.("[mini-window] failed to read task groups", groupResult.reason);
    }
    const projected = projectTreeToMiniData(treeResult.value, groupStructure);
    const localizedGroups = projected.taskGroups.map((group) => {
      const messageId = taskGroupTitleMessageId(group);
      const localizedTitle =
        messageId && input.formatMessage ? input.formatMessage({ id: messageId }) : group.title;
      return {
        ...group,
        title: localizedTitle && localizedTitle !== messageId ? localizedTitle : group.title,
      };
    });
    return {
      projects: projected.projects,
      taskGroups: localizedGroups,
      sessions: projected.sessions,
    };
  }
  const result = await input.zcodeTaskService.listTaskList({
    kind: "timeline",
    workspaceScopes: "host",
    sortBy: "updated",
    limit: 50,
  });
  return {
    projects: [],
    taskGroups: [],
    sessions: result.items.map(taskListItemToMiniSession),
  };
}

/** 将会话移动到指定项目（缺根目录时返回 needsRootConfirmation）。 */
export async function moveMiniWindowSessionToProject(input: {
  readonly projectService?: IServiceAccessor["projectService"];
  readonly sessions: readonly MiniWindowSessionOption[];
  readonly sessionId: string;
  readonly projectId: string;
  readonly addMissingRoot?: boolean;
  readonly onWarn?: (message: string, error: unknown) => void;
}): Promise<MiniWindowMoveSessionResult> {
  if (!input.projectService) return { ok: false, error: "project service unavailable" };
  const session = input.sessions.find((item) => item.id === input.sessionId);
  const ref = session ? sessionOptionToSessionRef(session) : null;
  if (!ref) return { ok: false, error: "session workspace unavailable" };
  try {
    await input.projectService.moveTask({
      task: {
        taskId: ref.taskId,
        workspacePath: ref.workspacePath,
        ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
      },
      projectId: input.projectId,
      hostId: "local",
      ...(input.addMissingRoot ? { addMissingRoot: true } : {}),
    });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!input.addMissingRoot && message.includes("project.root-confirmation-required")) {
      return { ok: false, needsRootConfirmation: true, workspacePath: ref.workspacePath };
    }
    input.onWarn?.("[mini-window] failed to move session to project", error);
    return { ok: false, error: message };
  }
}

/** 小浮窗创建新会话（优先走 projectService.prepareSession，缺省退回工作区路径）。 */
export async function createMiniWindowSession(input: {
  readonly projectService?: IServiceAccessor["projectService"];
  readonly zcodeTaskService: IServiceAccessor["zcodeTaskService"];
  readonly targetProjectId?: string | null;
  readonly initialTitle?: string;
  readonly modelSelection?: ModelSelection;
  readonly fallbackWorkspacePath?: string;
  readonly fallbackWorkspaceIdentity?: string;
}): Promise<MiniWindowSessionOption | null> {
  const normalizedProjectId =
    input.targetProjectId && input.targetProjectId !== "all" && input.targetProjectId !== "ungrouped"
      ? input.targetProjectId
      : null;
  if (input.projectService) {
    const directories = await input.projectService.prepareSession(
      normalizedProjectId ? { projectId: normalizedProjectId } : {},
    );
    const created = await input.zcodeTaskService.createTask({
      projectId: directories.projectId,
      workspacePath: directories.workspacePath,
      ...(directories.workspaceIdentity
        ? { workspaceIdentity: directories.workspaceIdentity }
        : {}),
      ...(directories.additionalDirectories.length > 0
        ? { additionalDirectories: directories.additionalDirectories }
        : {}),
      ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
    });
    return {
      id: created.taskId,
      title: input.initialTitle?.slice(0, 40) || created.taskId,
      projectId: directories.projectId,
      workspacePath: directories.workspacePath,
      ...(directories.workspaceIdentity
        ? { workspaceIdentity: directories.workspaceIdentity }
        : {}),
    };
  }
  const workspacePath = input.fallbackWorkspacePath || "";
  if (!workspacePath) return null;
  const created = await input.zcodeTaskService.createTask({
    workspacePath,
    ...(input.fallbackWorkspaceIdentity ? { workspaceIdentity: input.fallbackWorkspaceIdentity } : {}),
    ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
  });
  return {
    id: created.taskId,
    title: input.initialTitle?.slice(0, 40) || created.taskId,
    workspacePath,
    ...(input.fallbackWorkspaceIdentity ? { workspaceIdentity: input.fallbackWorkspaceIdentity } : {}),
  };
}

/** 小浮窗直接发送单张画笔标注截图（不写入输入框草稿栏，尊重显式目标会话）。 */
export async function sendMiniWindowDirectScreenInk(input: {
  readonly agent: IZCodeAgentService;
  readonly event: Extract<ScreenInkOverlayEvent, { kind: "send" }>;
  readonly target: {
    readonly workspacePath: string;
    readonly workspaceIdentity?: string;
    readonly activeSessionId: string | null;
  };
}): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
  const deps = createV4ScreenInkDeliveryDeps(
    input.agent as unknown as Parameters<typeof createV4ScreenInkDeliveryDeps>[0],
  );
  const result = await deliverScreenInkToCurrentChat(input.event, input.target, deps);
  return {
    ok: result.ok,
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

/** 小浮窗发送全部暂存画笔截图 + 分段文本（复用共享 V4 投递依赖工厂）。 */
export async function sendMiniWindowStagedScreenInk(input: {
  readonly agent: IZCodeAgentService;
  readonly snapshot: ScreenInkStagedDraftSnapshot;
  readonly rawText: string;
  readonly entrySource: "alt-d" | "correction-bar";
  readonly target: MiniWindowSessionOption;
  readonly planEnabled?: boolean;
}): Promise<{ ok: boolean; sentStageIds?: string[]; error?: string }> {
  const ref = sessionOptionToSessionRef(input.target);
  if (!ref) return { ok: false, error: "session_workspace_unavailable" };
  const deps = createV4ScreenInkDeliveryDeps(
    input.agent as unknown as Parameters<typeof createV4ScreenInkDeliveryDeps>[0],
  );
  const result = await deliverStagedScreenInkToCurrentChat(
    {
      snapshot: input.snapshot,
      text: input.rawText.trim() ? input.rawText : input.snapshot.formattedText,
      entrySource: input.entrySource,
      ...(input.planEnabled !== undefined ? { planEnabled: input.planEnabled } : {}),
    },
    {
      workspacePath: ref.workspacePath,
      ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
      activeSessionId: ref.taskId,
    },
    deps,
  );
  return {
    ok: result.ok,
    ...(result.sentStageIds ? { sentStageIds: result.sentStageIds } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

/** 将小浮屏模型切换下发给 Host 并回读权威模型选择。 */
export async function applyMiniWindowModelSelection(input: {
  readonly zcodeTaskService: IServiceAccessor["zcodeTaskService"];
  readonly taskId: string;
  readonly nextSelection: ModelSelection;
}): Promise<ModelSelection> {
  await input.zcodeTaskService.setModel({
    taskId: input.taskId,
    traceId: `mini-model-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    modelSelection: input.nextSelection,
  });
  const authoritative = await input.zcodeTaskService.getTaskModelSelection({
    taskId: input.taskId,
  });
  return authoritative ?? input.nextSelection;
}

/** 切换小浮屏会话的 Native / Intent 治理模式。 */
export async function applyMiniWindowGovernanceMode(input: {
  readonly zcodeTaskService: IServiceAccessor["zcodeTaskService"];
  readonly taskId: string;
  readonly mode: "native" | "intent";
}): Promise<void> {
  await input.zcodeTaskService.setMode({
    taskId: input.taskId,
    mode: input.mode === "intent" ? "plan" : "build",
  });
}

/** 读取小浮屏初始设置与主窗最小化前最后显示的会话。 */
export async function loadMiniWindowInitialState(input: {
  readonly settingService: IServiceAccessor["settingService"];
  readonly getInitialTarget?: () => Promise<{
    sessionId: string | null;
    workspacePath: string;
    workspaceIdentity?: string;
    title?: string;
  } | null>;
}): Promise<{
  pinned?: boolean;
  governanceMode?: "native" | "intent";
  initialSession?: MiniWindowSessionOption;
}> {
  const result: {
    pinned?: boolean;
    governanceMode?: "native" | "intent";
    initialSession?: MiniWindowSessionOption;
  } = {};
  const settings = await input.settingService.get().catch(() => null);
  if (settings) {
    result.pinned = settings.cuaMiniWindowGeometry?.pinned ?? true;
    if (settings.defaultGovernanceMode === "intent" || settings.defaultGovernanceMode === "native") {
      result.governanceMode = settings.defaultGovernanceMode;
    }
  }
  const target = await input.getInitialTarget?.().catch(() => null);
  if (target?.sessionId) {
    result.initialSession = {
      id: target.sessionId,
      title: target.title?.trim() || target.sessionId,
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    };
  }
  return result;
}

function decodeBase64Chunk(dataBase64: string): Uint8Array {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function createMiniWindowAttachmentReader(input: {
  readonly agentService: Pick<IZCodeAgentService, "attachmentReadV4">;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}): MiniWindowAttachmentReader {
  const { agentService, workspacePath, workspaceIdentity } = input;
  return async ({ sessionId, ref, signal }) => {
    signal?.throwIfAborted();
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let totalBytes: number | null = null;
    let mediaType: string | null = null;
    for (let chunkIndex = 0; ; chunkIndex += 1) {
      signal?.throwIfAborted();
      if (chunkIndex >= PROTOCOL_V4_LIMITS.attachmentPreviewMaxChunks) {
        throw new Error("fault.attachment.previewTooManyChunks");
      }
      const chunkResult = await agentService.attachmentReadV4({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        sessionId,
        ref,
        offset,
        limit: PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
      });
      signal?.throwIfAborted();
      totalBytes ??= chunkResult.totalBytes;
      mediaType ??= chunkResult.mediaType;
      if (chunkResult.totalBytes !== totalBytes || chunkResult.mediaType !== mediaType) {
        throw new Error("fault.attachment.previewChangedDuringRead");
      }
      const bytesChunk = decodeBase64Chunk(chunkResult.dataBase64);
      const nextOffset = offset + bytesChunk.byteLength;
      if (nextOffset > totalBytes) {
        throw new Error("fault.attachment.previewSizeMismatch");
      }
      if (chunkResult.nextOffset !== null && chunkResult.nextOffset !== nextOffset) {
        throw new Error("fault.attachment.previewOffsetMismatch");
      }
      chunks.push(bytesChunk);
      if (chunkResult.nextOffset === null) {
        if (nextOffset !== totalBytes) {
          throw new Error("fault.attachment.previewTruncated");
        }
        const bytes = new Uint8Array(totalBytes);
        let writeOffset = 0;
        for (const part of chunks) {
          bytes.set(part, writeOffset);
          writeOffset += part.byteLength;
        }
        return { bytes, mediaType };
      }
      if (bytesChunk.byteLength === 0) {
        throw new Error("fault.attachment.previewEmptyChunk");
      }
      offset = chunkResult.nextOffset;
    }
  };
}

function isMiniSessionRunning(status: string | undefined): boolean {
  return status === "running" || status === "in_progress" || status === "streaming";
}

/** 绑定小浮屏当前会话的权威快照同步与流式订阅（受 isStale 迟到保护）。 */
export function subscribeMiniWindowSession(input: {
  readonly zcodeTaskService: IServiceAccessor["zcodeTaskService"];
  readonly taskRef: { taskId: string; workspacePath: string; workspaceIdentity?: string };
  readonly pendingLocalUsers: Array<{ readonly id: string; readonly content: string }>;
  readonly isStale: () => boolean;
  readonly resolveLocalImageUrl: (localPath: string) => string | undefined;
  readonly onWarn: (message: string, error: unknown) => void;
  readonly onGovernanceMode: (mode: "native" | "intent") => void;
  readonly onStreamingChange: (running: boolean, startedAt?: number) => void;
  readonly onMessagesUpdate: (
    updater: (prev: MiniWindowMessageItem[]) => MiniWindowMessageItem[],
  ) => void;
  readonly onModelSelectionLoaded: (selection: ModelSelection | null) => void;
}): {
  syncSnapshot: (options?: { keepStreamingTail?: boolean }) => void;
  dispose: () => void;
} {
  let unsubscribe: (() => void) | null = null;
  let modelSelectionLoaded = false;
  let syncInFlight = false;
  let pendingSyncKeepTail: boolean | null = null;

  const syncSnapshot = (options?: { keepStreamingTail?: boolean }) => {
    const keepTail = options?.keepStreamingTail ?? true;
    if (syncInFlight) {
      pendingSyncKeepTail =
        pendingSyncKeepTail === null ? keepTail : pendingSyncKeepTail && keepTail;
      return;
    }
    syncInFlight = true;
    void (async () => {
      try {
        const snapshot = await input.zcodeTaskService.getTaskSnapshot({
          taskId: input.taskRef.taskId,
          workspacePath: input.taskRef.workspacePath,
          ...(input.taskRef.workspaceIdentity
            ? { workspaceIdentity: input.taskRef.workspaceIdentity }
            : {}),
          clientMode: "desktop-continuous",
          messageLimit: 120,
        });
        if (input.isStale()) return;
        const snapMode = (snapshot?.meta as { mode?: string } | undefined)?.mode;
        if (!keepTail && snapMode) {
          input.onGovernanceMode(snapMode === "plan" ? "intent" : "native");
        }
        const running = isMiniSessionRunning(
          (snapshot?.meta as { status?: string } | undefined)?.status,
        );
        if (running) {
          input.onStreamingChange(true);
        } else if (!keepTail) {
          input.onStreamingChange(false);
        }
        const projected = projectTaskSnapshotToMessages(snapshot, {
          resolveLocalImageUrl: input.resolveLocalImageUrl,
        });
        input.onMessagesUpdate((prev) =>
          mergeMiniWindowSnapshotWithLiveTail({
            prev,
            snapshotMessages: projected,
            pendingLocalUsers: input.pendingLocalUsers,
            keepStreamingTail: keepTail,
          }),
        );
        if (!modelSelectionLoaded) {
          modelSelectionLoaded = true;
          try {
            const currentModel = await input.zcodeTaskService.getTaskModelSelection({
              taskId: input.taskRef.taskId,
            });
            if (!input.isStale()) input.onModelSelectionLoaded(currentModel);
          } catch (modelErr) {
            if (!input.isStale()) {
              input.onWarn("[mini-window] failed to read task model selection", modelErr);
            }
          }
        }
      } catch (error) {
        if (!input.isStale()) input.onWarn("[mini-window] failed to load task snapshot", error);
      } finally {
        syncInFlight = false;
        if (!input.isStale() && pendingSyncKeepTail !== null) {
          const nextKeepTail = pendingSyncKeepTail;
          pendingSyncKeepTail = null;
          syncSnapshot({ keepStreamingTail: nextKeepTail });
        }
      }
    })();
  };

  const onStreamEvent = (event: ZCodeStreamEvent) => {
    if (input.isStale()) return;
    input.onMessagesUpdate((prev) => {
      const merged = applyMiniWindowStreamEvent(prev, event);
      const withoutOptimistic = merged.filter(
        (item) => !input.pendingLocalUsers.some((p) => p.id === item.id),
      );
      return mergeMiniWindowSnapshotWithLiveTail({
        prev: withoutOptimistic,
        snapshotMessages: withoutOptimistic,
        pendingLocalUsers: input.pendingLocalUsers,
        keepStreamingTail: false,
      });
    });
    if (event.type === "task_run_started") {
      input.onStreamingChange(true, event.startedAt);
      // 跨窗口/画笔发来的消息没有 user_message 流事件，仅靠 run_started 触发权威快照补齐用户气泡。
      syncSnapshot({ keepStreamingTail: true });
    } else if (
      event.type === "agent_thought_chunk" ||
      event.type === "agent_message_chunk" ||
      event.type === "tool_call" ||
      (event.type === "tool_call_update" &&
        (event.status === "pending" || event.status === "in_progress"))
    ) {
      input.onStreamingChange(true);
    } else if (event.type === "task_snapshot_updated") {
      syncSnapshot({ keepStreamingTail: true });
    } else if (event.type === "task_complete") {
      input.onStreamingChange(false);
      syncSnapshot({ keepStreamingTail: false });
    } else if (event.type === "task_error") {
      input.onStreamingChange(false);
    }
  };

  try {
    const subscription = input.zcodeTaskService.onDynamicTaskEvent({
      workspacePath: input.taskRef.workspacePath,
      ...(input.taskRef.workspaceIdentity
        ? { workspaceIdentity: input.taskRef.workspaceIdentity }
        : {}),
      taskId: input.taskRef.taskId,
      deliveryKind: "continuous",
    })(onStreamEvent);
    unsubscribe = () => subscription.dispose();
  } catch (error) {
    input.onWarn("[mini-window] onDynamicTaskEvent subscription failed, fallback to dynamic stream", error);
    try {
      const subscription = input.zcodeTaskService.onDynamicStreamEvent(input.taskRef.taskId)(onStreamEvent);
      unsubscribe = () => subscription.dispose();
    } catch (fallbackError) {
      input.onWarn("[mini-window] fallback stream subscription also failed", fallbackError);
    }
  }

  return {
    syncSnapshot,
    dispose: () => {
      try {
        unsubscribe?.();
      } catch (error) {
        input.onWarn("[mini-window] failed to dispose stream subscription", error);
      }
    },
  };
}
