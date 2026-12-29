import { existsSync, readFileSync } from "node:fs";
import {
  coalesceConsecutiveZCodeAssistants,
  collectZCodeBackgroundTaskNotificationsByToolUseId,
  createSessionTraceId,
  deriveZCodeTaskStatusFromSessionSnapshot,
  generateTraceId,
  getZCodeGoalIterationByAssistantMessageId,
  getZCodeUserVisibleMessages,
  isAuxiliarySessionKind,
  parseZCodeBackgroundTaskControlItems,
  type ZCodePermissionRequest,
  type ZCodeSessionMode,
  type ZCodeSessionStateSnapshot,
  type ZCodeStreamEvent,
  type ZCodeTaskMeta,
  type ZCodeTaskSnapshot,
  type ZCodeWorkspaceTaskListChanged,
} from "@zcode/shared";
import type { CommandPayloadMap } from "@zcode/shared/zcode-protocol-v4";
import {
  getLegacyDeletedTaskSessionSnapshotPath,
  getLegacyTaskSessionSnapshotPath,
} from "#src/paths.js";
import { repairImportedClaudeSessionSnapshot } from "#src/session/claude-native/importedClaudeHistoryRepair.js";
import { safeParseLegacyTaskSessionFile } from "#src/session/legacyTaskSessionFile.js";
import {
  formatTaskMetaModelSelectionFromSnapshot,
  settingsToConfigOptions,
} from "../zcodeConfigOptions.js";
import { sendHostCasCommandV4 } from "../zcodeV4HostCommand.js";
import {
  pendingPermissionToStreamEvent,
  pendingUserInputBackedPermissionToElicitationEvent,
} from "./interactionEvents.js";
import { mergeLiveToolProjectionIntoSnapshotMessages } from "./liveToolProjection.js";
import {
  addGoalVerificationTimelineSnapshotFallback,
  addSessionForkSnapshotFallback,
  deriveTitleFromSnapshot,
  fromZCodeGoal,
  getSnapshotGoalActiveIterationCount,
  mapMessage,
  normalizeGoalVerificationTimelineMessageOrder,
  sessionGoalStatsToRuntime,
  sessionTodoGroupsToRuntime,
  sessionTodosToPlanSteps,
} from "./snapshotMessageProjection.js";
import {
  rememberIndexedTaskMeta,
  rememberTaskTarget,
  resolveProductMcpServers,
  setTaskBackgroundTaskControlCache,
} from "./stateHelpers.js";
import {
  EMPTY_SLASH_COMMANDS,
  GLM_PROVIDER,
  logger,
  type TaskAdapterContext,
  type TaskTarget,
  type TaskTargetWithMcpServers,
} from "./types.js";
import { contextUsageFromProjection, contextUsageFromRuntime } from "./usageProjection.js";
import {
  fromZCodeMode,
  isSessionMissingError,
  isUserInputBackedPermissionToolName,
  parseModelPickerValue,
  taskKey,
} from "./valueHelpers.js";

export async function resumeSnapshot(
  ctx: TaskAdapterContext,
  params: TaskTargetWithMcpServers,
): Promise<ZCodeSessionStateSnapshot> {
  rememberTaskTarget(ctx, params);
  const thoughtLevel = params.thoughtLevel?.trim();
  const mcpServers = await resolveProductMcpServers(ctx, params.mcpServers);
  return ctx.options.zcodeAgentService.resumeSession({
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity,
    sessionId: params.taskId,
    ...(params.additionalDirectories !== undefined
      ? { additionalDirectories: params.additionalDirectories }
      : {}),
    // Bugfix: replayable 手机端恢复仍经 task adapter，但 stale model guard 在
    // session resume 内执行；这里带上当前 UI 模型，避免只保护 desktop continuous 主链路。
    model: params.model ? parseModelPickerValue(params.model) : undefined,
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(params.toolDenylist ? { toolDenylist: params.toolDenylist } : {}),
  });
}

/**
 * 会话级配置写（模型/思考深度/模式）的 v4 CAS 命令提交。
 * host 无本地 v4 投影，revision 用 stale ACK 的 revisionAtDecision 收敛（sendHostCasCommandV4）。
 * 注意与 compact/goal 标注同一坑位：旧协议 stateRevision 与 v4 conversation revision
 * 是两套计数器，这里全程只用 v4 ACK 回报的 revision，绝不混入旧 expectedRevision。
 */
export async function sendConfigCasCommandV4<T extends "switchModelConfig" | "switchCollaborationMode">(
  ctx: TaskAdapterContext,
  target: TaskTarget,
  type: T,
  payload: CommandPayloadMap[T],
  contextMessage: string,
): Promise<void> {
  await sendHostCasCommandV4({
    send: (envelope) =>
      ctx.options.zcodeAgentService.sendConversationCommandV4({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        envelope,
      }),
    type,
    payload,
    sessionId: target.taskId,
    contextMessage,
  });
}

/**
 * session/setMode → v4 switchCollaborationMode。
 * auto 例外保真：v4 命令值域刻意排除 auto（「auto 非用户可切，不进 UI 命令面」，
 * command.ts 裁决），而旧协议 ZCodeSessionMode 含 auto 且旧 op 接受它——为 UI 行为
 * 零变化，auto 继续走旧 op，其余值一律 v4 原生。过渡归宿 = auto 语义在 v4 侧裁决后收口。
 */
export async function switchCollaborationModeViaProtocol(
  ctx: TaskAdapterContext,
  target: TaskTarget,
  mode: ZCodeSessionMode,
): Promise<void> {
  if (mode === "auto") {
    await ctx.options.zcodeAgentService.setMode({
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      sessionId: target.taskId,
      mode,
    });
    return;
  }
  await sendConfigCasCommandV4(
    ctx,
    target,
    "switchCollaborationMode",
    { mode },
    `session=${target.taskId} mode=${mode}`,
  );
}

async function repairEmptyImportedClaudeSnapshot(
  ctx: TaskAdapterContext,
  params: TaskTargetWithMcpServers,
  snapshot: ZCodeSessionStateSnapshot,
): Promise<ZCodeSessionStateSnapshot> {
  const repaired = await repairImportedClaudeSessionSnapshot({
    snapshot,
    target: params,
    createSession: (input) => ctx.options.zcodeAgentService.createSession(input),
    onRepair: (history) => {
      logger.warn(
        undefined,
        `Claude 导入 protocol session 历史异常，按 ${history.source} 回填 taskId=${params.taskId}`,
      );
    },
  });
  if (!repaired) {
    return snapshot;
  }
  const meta = await syncTaskIndexSnapshot(ctx, repaired);
  await updateIndexedPresentation(ctx, { ...meta, migrationSource: "claudeCode" });
  return repaired;
}

async function readLegacyTaskSnapshot(
  ctx: TaskAdapterContext,
  params: TaskTarget,
): Promise<ZCodeTaskSnapshot | null> {
  const paths = [
    getLegacyTaskSessionSnapshotPath(
      params.workspacePath,
      params.taskId,
      params.workspaceIdentity,
    ),
    getLegacyDeletedTaskSessionSnapshotPath(
      params.workspacePath,
      params.taskId,
      params.workspaceIdentity,
    ),
  ];
  const snapshotPath = paths.find((path) => existsSync(path));
  if (!snapshotPath) {
    return null;
  }

  try {
    const rawSnapshot = JSON.parse(readFileSync(snapshotPath, "utf-8")) as unknown;
    const parsed = safeParseLegacyTaskSessionFile(rawSnapshot);
    if (!parsed.success) {
      logger.warn(
        undefined,
        `读取 legacy task snapshot 非法 taskId=${params.taskId}`,
        parsed.error.flatten(),
      );
      return null;
    }

    const legacyFile = parsed.data;
    const indexedMeta = await ctx.taskIndexRepo.getTaskMeta(params).catch(() => null);
    const legacyMeta: ZCodeTaskMeta = {
      ...legacyFile.meta,
      // Bugfix: 旧 ACP task 只落在 ~/.zcode/v2/sessions/*.json，没有写入
      // zcode-cli 的 sqlite session 表。新协议 resume 会把 taskId 当 sessionId
      // 直接报 Session not found；这里按旧快照恢复只读历史内容，并用 task index
      // 补齐用户改名、归档状态和终态 status，避免把旧 task 误当成可订阅的新 session。
      taskId: params.taskId,
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity ?? legacyFile.meta.workspaceIdentity,
      title: indexedMeta?.title ?? legacyFile.meta.title,
      updatedAt: indexedMeta?.updatedAt ?? legacyFile.meta.updatedAt,
      mode: legacyFile.meta.mode ?? indexedMeta?.mode ?? "default",
      provider: legacyFile.meta.provider ?? indexedMeta?.provider ?? GLM_PROVIDER,
      status: legacyFile.meta.status ?? indexedMeta?.status ?? "completed",
      lastError: legacyFile.meta.lastError ?? indexedMeta?.lastError,
    };
    const snapshot: ZCodeTaskSnapshot = {
      ...legacyFile,
      meta: {
        ...legacyMeta,
        ...(indexedMeta ? { title: indexedMeta.title, unreadAt: indexedMeta.unreadAt } : {}),
      },
      runtime: {
        apiRetry: ctx.state.apiRetryByTaskKey.get(taskKey(params)) ?? null,
        pendingCommands: ctx.state.runtimeCommands.get(taskKey(params)) ?? [],
      },
    };
    ctx.state.legacySnapshotTaskKeys.add(taskKey(params));
    rememberIndexedTaskMeta(ctx, snapshot.meta);
    return snapshot;
  } catch (error) {
    logger.warn(undefined, `读取 legacy task snapshot 失败 taskId=${params.taskId}`, error);
    return null;
  }
}

export async function resumeSnapshotOrLegacy(
  ctx: TaskAdapterContext,
  params: TaskTargetWithMcpServers,
): Promise<
  | { kind: "session"; snapshot: ZCodeSessionStateSnapshot }
  | { kind: "legacy"; snapshot: ZCodeTaskSnapshot }
> {
  try {
    const snapshot = await resumeSnapshot(ctx, params);
    return {
      kind: "session",
      snapshot: await repairEmptyImportedClaudeSnapshot(ctx, params, snapshot),
    };
  } catch (error) {
    if (!isSessionMissingError(error)) {
      throw error;
    }
    const legacySnapshot = await readLegacyTaskSnapshot(ctx, params);
    if (!legacySnapshot) {
      throw error;
    }
    if (legacySnapshot.meta.migrationSource === "claudeCode") {
      try {
        const mcpServers = await resolveProductMcpServers(ctx, params.mcpServers);
        const snapshot = await ctx.options.zcodeAgentService.createSession({
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
          sessionId: params.taskId,
          sessionTraceId: legacySnapshot.meta.traceId ?? createSessionTraceId(),
          persistence: "immediate",
          model: params.model ? parseModelPickerValue(params.model) : undefined,
          ...(mcpServers ? { mcpServers } : {}),
          ...(params.toolDenylist ? { toolDenylist: params.toolDenylist } : {}),
          importedHistory: {
            source: "claudeCode",
            title: legacySnapshot.meta.title,
            createdAt: legacySnapshot.meta.createdAt,
            updatedAt: legacySnapshot.meta.updatedAt,
            messages: legacySnapshot.messages.map((message) => ({
              role: message.role,
              content: message.content,
              timestamp: message.timestamp,
            })),
          },
        });
        const meta = await syncTaskIndexSnapshot(ctx, snapshot);
        await updateIndexedPresentation(ctx, { ...meta, migrationSource: "claudeCode" });
        logger.info(
          undefined,
          `legacy Claude 导入 task 已升级为 ZCode session taskId=${params.taskId}`,
        );
        return { kind: "session", snapshot };
      } catch (upgradeError) {
        logger.warn(
          undefined,
          `legacy Claude 导入 task 升级为 ZCode session 失败，继续只读恢复 taskId=${params.taskId}`,
          upgradeError,
        );
      }
    }
    logger.warn(
      undefined,
      `ZCode Protocol session 缺失，已按 legacy task snapshot 恢复 taskId=${params.taskId}`,
      error,
    );
    return { kind: "legacy", snapshot: legacySnapshot };
  }
}

function snapshotToMeta(
  ctx: TaskAdapterContext,
  snapshot: ZCodeSessionStateSnapshot,
): ZCodeTaskMeta {
  const target = {
    taskId: snapshot.session.sessionId,
    workspacePath: snapshot.session.workspace.workspacePath,
    workspaceIdentity: snapshot.session.workspace.workspaceIdentity,
  };
  rememberTaskTarget(ctx, target);
  return {
    taskId: snapshot.session.sessionId,
    traceId: snapshot.session.traceId ?? generateTraceId(snapshot.session.sessionId),
    title: deriveTitleFromSnapshot(snapshot),
    workspacePath: snapshot.session.workspace.workspacePath,
    workspaceIdentity: snapshot.session.workspace.workspaceIdentity,
    createdAt: snapshot.session.createdAt,
    updatedAt: snapshot.session.updatedAt,
    mode: fromZCodeMode(snapshot.session.mode),
    model: formatTaskMetaModelSelectionFromSnapshot(snapshot),
    thoughtLevel: snapshot.settings.thoughtLevel.current,
    provider: GLM_PROVIDER,
    status: deriveZCodeTaskStatusFromSessionSnapshot(snapshot),
    lastError: snapshot.projection.lastError
      ? {
          code: snapshot.projection.lastError.code ?? snapshot.projection.lastError.type,
          ...(snapshot.projection.lastError.detail
            ? { detail: snapshot.projection.lastError.detail }
            : {}),
          // 修复原因：service snapshot 是 mobile replayable/cold task meta 的来源，不能
          // 让它与 UI 直接投影的 lastError 产生归因漂移。
          ...(snapshot.projection.lastError.attribution
            ? { attribution: snapshot.projection.lastError.attribution }
            : {}),
          message: snapshot.projection.lastError.message,
        }
      : undefined,
    target: snapshot.projection.target
      ? fromZCodeGoal(snapshot.projection.target)
      : snapshot.projection.target,
  };
}

export async function resolveTaskIndexResumeHints(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  reason: "replayable_snapshot" | "resume_task",
): Promise<{ model?: string; thoughtLevel?: string }> {
  const meta = await ctx.taskIndexRepo.getTaskMeta(params).catch((error) => {
    logger.warn(undefined, "读取 task index resume hint 失败，继续不带历史配置恢复", {
      error: error instanceof Error ? error.message : String(error),
      reason,
      taskId: params.taskId,
      workspaceIdentity: params.workspaceIdentity ?? null,
      workspacePath: params.workspacePath,
    });
    return null;
  });
  const model = meta?.model?.trim();
  const thoughtLevel = meta?.thoughtLevel?.trim();
  if (model || thoughtLevel) {
    // task-local thoughtLevel 和 model 一样属于历史 session 恢复 hint。
    // 不回填 thoughtLevel 时，同 workspace 的 draft 默认值会在 session/resume 后覆盖 active task。
    logger.info(undefined, "从 task index 回填 ZCode session resume 配置", {
      model: model || null,
      thoughtLevel: thoughtLevel || null,
      reason,
      taskId: params.taskId,
      workspaceIdentity: params.workspaceIdentity ?? null,
      workspacePath: params.workspacePath,
    });
  }
  return {
    ...(model ? { model } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
  };
}

export async function updateIndexedPresentation(
  ctx: TaskAdapterContext,
  meta: ZCodeTaskMeta,
): Promise<ZCodeTaskMeta> {
  const {
    mode,
    model,
    thoughtLevel,
    lastError,
    target,
    migrationSource,
    cronAutomationId,
    offPeakTaskId,
  } = meta;
  const presentation = Object.fromEntries(
    Object.entries({
      mode,
      model,
      thoughtLevel,
      lastError,
      target,
      migrationSource,
      cronAutomationId,
      offPeakTaskId,
    }).filter(([, value]) => value !== undefined),
  );
  const indexedMeta = await ctx.taskIndexRepo.updateTaskPresentation({ ...meta, presentation });
  return rememberIndexedTaskMeta(ctx, indexedMeta ?? meta);
}

export async function syncTaskIndexSnapshot(
  ctx: TaskAdapterContext,
  snapshot: ZCodeSessionStateSnapshot,
  broadcastReason: ZCodeWorkspaceTaskListChanged["reason"] | null = "task_status_changed",
): Promise<ZCodeTaskMeta> {
  if (isAuxiliarySessionKind(snapshot.session.sessionKind)) return snapshotToMeta(ctx, snapshot);
  return rememberIndexedTaskMeta(
    ctx,
    await ctx.taskIndexSyncer.syncSnapshotAndBroadcast(snapshot, {
      broadcastReason,
    }),
  );
}

export async function updateIndexedTaskState(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  patch: { pinned?: boolean; archived?: boolean; unreadAt?: number },
): Promise<ZCodeTaskMeta> {
  return ctx.taskIndexRepo.updateTaskState({
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity,
    taskId: params.taskId,
    patch,
  });
}

export function snapshotToZCode(
  ctx: TaskAdapterContext,
  snapshot: ZCodeSessionStateSnapshot,
  options?: { includeEmptyPendingElicitations?: boolean },
): ZCodeTaskSnapshot {
  const meta = snapshotToMeta(ctx, snapshot);
  const activeGoalIterationCount = getSnapshotGoalActiveIterationCount(snapshot);
  const goalIterationByAssistantMessageId = getZCodeGoalIterationByAssistantMessageId(
    snapshot.messages,
    {
      ...(activeGoalIterationCount > 0 ? { maxGoalIteration: activeGoalIterationCount } : {}),
      target: snapshot.projection.target,
    },
  );
  const backgroundTaskNotifications = collectZCodeBackgroundTaskNotificationsByToolUseId(
    snapshot.messages,
  );
  const messages = mergeLiveToolProjectionIntoSnapshotMessages(
    ctx.state,
    meta,
    normalizeGoalVerificationTimelineMessageOrder(
      addGoalVerificationTimelineSnapshotFallback(
        addSessionForkSnapshotFallback(
          coalesceConsecutiveZCodeAssistants(
            getZCodeUserVisibleMessages(snapshot.messages, {
              target: snapshot.projection.target,
            }).map((message) =>
              mapMessage(
                message,
                message.info.role === "assistant"
                  ? goalIterationByAssistantMessageId.get(message.info.messageId)
                  : undefined,
                backgroundTaskNotifications,
              ),
            ),
          ),
          snapshot,
        ),
        snapshot,
      ),
    ),
  );
  const pendingPermissions: ZCodePermissionRequest[] = snapshot.projection.pendingPermissions
    .filter((permission) => !isUserInputBackedPermissionToolName(permission.toolName))
    .map((permission) => pendingPermissionToStreamEvent(snapshot.session.sessionId, permission));
  const pendingElicitations = snapshot.projection.pendingPermissions
    .filter((permission) => isUserInputBackedPermissionToolName(permission.toolName))
    .map((permission) =>
      pendingUserInputBackedPermissionToElicitationEvent(snapshot.session.sessionId, permission),
    )
    .filter(
      (event): event is Extract<ZCodeStreamEvent, { type: "elicitation_request" }> =>
        event !== null,
    );
  const backgroundTaskControls = parseZCodeBackgroundTaskControlItems(
    snapshot.projection.backgroundJobs,
  );
  setTaskBackgroundTaskControlCache(
    ctx.state.backgroundTaskControlsByTaskKey,
    taskKey(meta),
    backgroundTaskControls,
  );
  return {
    meta,
    messages,
    fileChanges: [],
    configOptions: settingsToConfigOptions(snapshot.settings),
    // agent 协议 snapshot 含有 `/compact` 等命令；task facade 投影时必须保留，
    // 否则 replayable/legacy task restore 会把 UI 的 slashCommands 回填成空。
    slashCommands: snapshot.slashCommands ?? EMPTY_SLASH_COMMANDS,
    runtime: {
      activeTurnKind: snapshot.runtime.activeTurnKind,
      apiRetry: ctx.state.apiRetryByTaskKey.get(taskKey(meta)) ?? null,
      contextUsage:
        contextUsageFromRuntime(snapshot.runtime.contextUsage) ??
        contextUsageFromProjection(snapshot.projection) ??
        undefined,
      pendingPermissions,
      backgroundBashJobs: backgroundTaskControls,
      // 手机 replayable 快照需要用空数组表达“用户输入队列已清空”。
      // desktop-continuous 主链路仍保持原投影形态，避免把 replayable 的集合恢复语义扩散过去。
      ...(pendingElicitations.length > 0 || options?.includeEmptyPendingElicitations
        ? { pendingElicitations }
        : {}),
      pendingCommands: ctx.state.runtimeCommands.get(taskKey(meta)) ?? [],
      // todo 的权威数据在 agent DB；历史恢复时必须随 snapshot 映射给 UI，
      // 不能只依赖 renderer 运行期收到过的 plan stream event。
      plan: sessionTodosToPlanSteps(snapshot.todos),
      goalStats: sessionGoalStatsToRuntime(snapshot.goalStats),
      goalVerifications: snapshot.runtime.goalVerifications ?? null,
      goalVerificationTimeline: snapshot.runtime.goalVerificationTimeline ?? null,
      todoGroups: sessionTodoGroupsToRuntime(snapshot.todoGroups),
    },
  };
}
