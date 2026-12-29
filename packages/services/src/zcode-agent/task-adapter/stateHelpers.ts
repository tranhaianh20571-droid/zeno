import { randomUUID } from "node:crypto";
import { Emitter } from "@zcode/rpc";
import {
  createZCodeToolProjectionMemory,
  mergeZCodeBackgroundTaskControlItems,
  parseZCodeBackgroundTaskControlItems,
  resolveWorkspaceKey,
  type TraceId,
  type ZCodeAgentMcpServer,
  type ZCodeBackgroundTaskControlItem,
  type ZCodeSessionSettingsState,
  type ZCodeStreamEvent,
  type ZCodeTaskMeta,
  type ZCodeToolProjectionMemory,
  type ZCodeWorkspaceEvent,
  type ZCodeWorkspaceTaskListChanged,
} from "@zcode/shared";
import { createZCodeAgentConnectionScope } from "#src/zcode-agent/zcodeAgentConnectionScope.js";
import type { ZCodeAgentWorkspaceTarget } from "../zcodeAgent.js";
import { settingsToConfigOptions } from "../zcodeConfigOptions.js";
import type { TaskAdapterContext, TaskTarget, WorkspaceEventInput } from "./types.js";
import { createTaskOwnerCommandError, taskKey } from "./valueHelpers.js";

export function botAgent(ctx: TaskAdapterContext, workspace: ZCodeAgentWorkspaceTarget) {
  const key = JSON.stringify([resolveWorkspaceKey(workspace), workspace.remoteSessionId ?? ""]);
  let scope = ctx.state.botConnectionScopes.get(key);
  if (!scope) {
    scope = createZCodeAgentConnectionScope(ctx.options.zcodeAgentService, {
      connectionId: `bot-${randomUUID()}`,
      clientMode: "desktop-continuous",
      role: "trusted-host-relay",
    });
    ctx.state.botConnectionScopes.set(key, scope);
  }
  return scope.service;
}

// 之前 adapter 自带 notifySyncerSession 时把 syncer 视为可选；现在 syncer 是构造必填项，
// 简化为直接调用，避免每个 callsite 都做空判断。
export function notifySyncerSession(ctx: TaskAdapterContext, target: TaskTarget): void {
  ctx.taskIndexSyncer.ensureSessionSubscription({
    workspacePath: target.workspacePath,
    workspaceIdentity: target.workspaceIdentity,
    sessionId: target.taskId,
  });
}

export async function resolveProductMcpServers(
  ctx: TaskAdapterContext,
  servers: ZCodeAgentMcpServer[] | undefined,
): Promise<ZCodeAgentMcpServer[] | undefined> {
  const configuredServers = (servers?.length ?? 0) > 0 ? servers : undefined;
  if (!configuredServers || !ctx.options.cuaProductMcpServerResolver) {
    return configuredServers;
  }
  return ctx.options.cuaProductMcpServerResolver.resolveMcpServers(configuredServers);
}

export function assertCurrentOwnerRun(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  ownerRunId: TraceId | undefined,
): void {
  if (!ownerRunId) {
    return;
  }
  const key = taskKey(params);
  const activeRunId = ctx.state.activePromptInputIds.get(key);
  if (!activeRunId) {
    // 手机端 owner command 到达 host 时，task 可能已经终态收口。
    // 没有 active run 时不能再把旧 command 写入 host 队列，否则会在桌面 shared host 上误发旧输入。
    throw createTaskOwnerCommandError("No active task owner.", "NO_ACTIVE_TASK_OWNER");
  }
  if (activeRunId !== ownerRunId) {
    // ownerRunId 是远控请求的 stale 防护边界。
    // 旧 run 的 enqueue/promote 不能修改当前 task command queue。
    throw createTaskOwnerCommandError("Stale task owner command.", "STALE_TASK_OWNER_COMMAND");
  }
}

export function rememberTaskTarget(ctx: TaskAdapterContext, params: TaskTarget): void {
  const existing = ctx.state.taskTargets.get(params.taskId);
  ctx.state.taskTargets.set(params.taskId, {
    ...params,
    // cronAutomationId 是会话的 sticky 归属标记，供 UI 展示和任务关联使用，不参与当前
    // turn 的工具权限。resume/onDynamicTaskEvent 等入口不带值时仍需保留权威归属；明确设置
    // 或清除只能走 rememberIndexedTaskMeta。
    cronAutomationId: params.cronAutomationId ?? existing?.cronAutomationId,
  });
}

export function getTaskTarget(ctx: TaskAdapterContext, taskId: string): TaskTarget {
  const target = ctx.state.taskTargets.get(taskId);
  if (!target) {
    throw Object.assign(new Error(`ZCode session target is not loaded: ${taskId}`), {
      code: "ZCODE_SESSION_TARGET_NOT_FOUND",
    });
  }
  return target;
}

export function rememberIndexedTaskMeta(
  ctx: TaskAdapterContext,
  meta: ZCodeTaskMeta,
): ZCodeTaskMeta {
  const existing = ctx.state.taskTargets.get(meta.taskId);
  // 权威归属刷新：index meta 是唯一可以设置/清除 cronAutomationId 的来源，直接以 meta 为准
  // 写入（绕过 rememberTaskTarget 的 merge-preserve），以便解绑/删除 automation 后能真正清空。
  ctx.state.taskTargets.set(meta.taskId, {
    ...existing,
    taskId: meta.taskId,
    workspacePath: meta.workspacePath,
    workspaceIdentity: meta.workspaceIdentity,
    cronAutomationId: meta.cronAutomationId,
  });
  return meta;
}

export function getToolProjectionMemory(
  ctx: TaskAdapterContext,
  params: TaskTarget,
): ZCodeToolProjectionMemory {
  const key = taskKey(params);
  let memory = ctx.state.toolProjectionMemoryByTaskKey.get(key);
  if (!memory) {
    memory = createZCodeToolProjectionMemory();
    ctx.state.toolProjectionMemoryByTaskKey.set(key, memory);
  }
  return memory;
}

export function clearStreamingToolInputCache(ctx: TaskAdapterContext, params: TaskTarget): void {
  ctx.state.toolProjectionMemoryByTaskKey.get(taskKey(params))?.streamingToolInputById?.clear();
}

// Bugfix: workspace emitter 已上提到 syncer，adapter 通过 syncer 获取共享 emitter，
// 保证 task adapter 路径和 desktop-continuous 路径走同一份订阅，UI 不会漏事件。
export function getWorkspaceEmitter(
  ctx: TaskAdapterContext,
  workspace: WorkspaceEventInput,
): Emitter<ZCodeWorkspaceEvent> {
  return ctx.taskIndexSyncer.getWorkspaceEmitter(workspace);
}

export function getTaskEmitter(
  ctx: TaskAdapterContext,
  params: TaskTarget,
): Emitter<ZCodeStreamEvent> {
  const key = taskKey(params);
  let emitter = ctx.state.taskEmitters.get(key);
  if (!emitter) {
    emitter = new Emitter<ZCodeStreamEvent>();
    ctx.state.taskEmitters.set(key, emitter);
  }
  return emitter;
}

export function getGlobalTaskEmitter(
  ctx: TaskAdapterContext,
  taskId: string,
): Emitter<ZCodeStreamEvent> {
  let emitter = ctx.state.globalTaskEmitters.get(taskId);
  if (!emitter) {
    emitter = new Emitter<ZCodeStreamEvent>();
    ctx.state.globalTaskEmitters.set(taskId, emitter);
  }
  return emitter;
}

export function emitTaskEvent(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  event: ZCodeStreamEvent,
): void {
  getTaskEmitter(ctx, params).fire(event);
  getGlobalTaskEmitter(ctx, params.taskId).fire(event);
}

// 委托到 syncer，让 archive/rename/pin/delete 等 task 元数据变更和
// desktop-continuous 路径（turn.completed 等）走同一条广播通道。
// 设计修正：reason 必填，发射点必须声明变更类别。
export function emitWorkspaceTaskListChanged(
  ctx: TaskAdapterContext,
  params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId?: string;
  },
  taskMeta: ZCodeTaskMeta | undefined,
  reason: ZCodeWorkspaceTaskListChanged["reason"],
): void {
  ctx.taskIndexSyncer.emitWorkspaceTaskListChanged(params, taskMeta, reason);
}

export function emitWorkspaceConfig(
  ctx: TaskAdapterContext,
  params: ZCodeAgentWorkspaceTarget,
  settings: ZCodeSessionSettingsState,
): void {
  getWorkspaceEmitter(ctx, params).fire({
    type: "workspace_config_options_update",
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity,
    configOptions: settingsToConfigOptions(settings),
  });
}

export function updateTaskApiRetryFromStreamEvent(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  event: ZCodeStreamEvent,
): void {
  const key = taskKey(params);
  if (event.type === "session_info_update" && event.apiRetry !== undefined) {
    ctx.state.apiRetryByTaskKey.set(key, event.apiRetry ?? null);
    return;
  }
  if (event.type === "task_complete" || event.type === "task_error") {
    ctx.state.apiRetryByTaskKey.set(key, null);
  }
}

export function hasActiveTaskApiRetry(ctx: TaskAdapterContext, params: TaskTarget): boolean {
  return ctx.state.apiRetryByTaskKey.get(taskKey(params)) != null;
}

export function setTaskBackgroundTaskControlCache(
  cache: Map<string, ZCodeBackgroundTaskControlItem[]> | undefined,
  cacheKey: string,
  jobs: ZCodeBackgroundTaskControlItem[],
) {
  cache?.set(cacheKey, jobs);
}

export function updateTaskBackgroundTaskControlCacheFromPayload(
  cache: Map<string, ZCodeBackgroundTaskControlItem[]> | undefined,
  cacheKey: string,
  payload: Record<string, unknown>,
): ZCodeBackgroundTaskControlItem[] | null {
  const parsedJobs = parseZCodeBackgroundTaskControlItems([payload]);
  if (parsedJobs.length === 0) {
    return null;
  }
  if (!cache) {
    return parsedJobs;
  }
  const nextJobs = mergeZCodeBackgroundTaskControlItems(cache.get(cacheKey) ?? [], parsedJobs);
  cache.set(cacheKey, nextJobs);
  return nextJobs;
}
