import type { Event } from "@zcode/rpc";
import { generateTraceId, type ZCodeStreamEvent, type ZCodeWorkspaceEvent } from "@zcode/shared";
import type {
  IZCodeTaskService,
  ZCodeTaskReadyOutcome,
  ZCodeTaskTerminalOutcome,
} from "../../session/zcodeTaskService.js";
import type { ZCodeAgentServiceEvent } from "../zcodeAgent.js";
import type {
  ZCodeTaskIndexReadyEvent,
  ZCodeTaskIndexTerminalEvent,
} from "../zcodeTaskIndexSyncer.js";
import {
  permissionRequestToStreamEvent,
  userInputRequestToElicitationStreamEvent,
  userInputResponseToElicitationStreamEvent,
} from "./interactionEvents.js";
import { rememberLiveToolProjection } from "./liveToolProjection.js";
import { recordAgentModelNetworkTelemetry } from "./networkTelemetry.js";
import {
  completeRuntimeCommandByInputId,
  completeRuntimeCommandForTerminalEvent,
  scheduleRuntimeCommandDrain,
} from "./runtimeCommands.js";
import { mapSessionEvent, mapStateUpdated } from "./sessionEventProjection.js";
import { syncTaskIndexSnapshot } from "./snapshotSync.js";
import {
  emitTaskEvent,
  emitWorkspaceConfig,
  getGlobalTaskEmitter,
  getTaskEmitter,
  getToolProjectionMemory,
  hasActiveTaskApiRetry,
  rememberTaskTarget,
  updateTaskApiRetryFromStreamEvent,
} from "./stateHelpers.js";
import { logger, type TaskAdapterContext, type TaskTarget } from "./types.js";
import {
  asRecord,
  stringValue,
  taskKey,
  toZCodeDeliveryKind,
  workspaceKey,
} from "./valueHelpers.js";

function mapServiceEvent(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  event: ZCodeAgentServiceEvent,
): void {
  if (event.type === "snapshot") {
    void syncTaskIndexSnapshot(ctx, event.snapshot).catch((error) => {
      logger.warn(undefined, "同步 ZCode snapshot 到 task index 失败", error);
    });
    const snapshotEvent: ZCodeStreamEvent = {
      type: "task_snapshot_updated",
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
      workspaceKey: workspaceKey(params),
      taskId: params.taskId,
      traceId: generateTraceId(params.taskId),
    };
    emitTaskEvent(ctx, params, snapshotEvent);
    emitWorkspaceConfig(ctx, params, event.snapshot.settings);
    return;
  }

  if (event.type === "state.updated") {
    for (const streamEvent of mapStateUpdated(params, event.notification)) {
      emitTaskEvent(ctx, params, streamEvent);
    }
    return;
  }

  if (event.type === "permission.request") {
    emitTaskEvent(ctx, params, permissionRequestToStreamEvent(params.taskId, event.request));
    return;
  }

  if (event.type === "userInput.request") {
    emitTaskEvent(
      ctx,
      params,
      userInputRequestToElicitationStreamEvent(params.taskId, event.request),
    );
    return;
  }

  if (event.type === "userInput.response") {
    emitTaskEvent(
      ctx,
      params,
      userInputResponseToElicitationStreamEvent(params.taskId, event.requestId, event.response),
    );
    return;
  }

  if (event.type === "providerRuntimeHeaders.request") {
    return;
  }

  if (event.type === "session.event") {
    recordAgentModelNetworkTelemetry(event.event);
    if (event.event.type === "turn.started") {
      const payload = asRecord(event.event.payload);
      const inputId = stringValue(payload.inputId);
      if (inputId) {
        // remote/replayable/fallback 订阅不一定由 sendPrompt 建立。
        // turn.started 是后续 model.streaming 事件归属当前输入的协议事实，必须在 services 投影层同步记录。
        ctx.state.activePromptInputIds.set(taskKey(params), inputId);
      }
    }
  }

  const activePromptInputId = ctx.state.activePromptInputIds.get(taskKey(params));
  const streamEvents = mapSessionEvent(
    params,
    event.event,
    ctx.state.streamedTurnText,
    activePromptInputId,
    getToolProjectionMemory(ctx, params),
    ctx.state.backgroundTaskControlsByTaskKey,
    hasActiveTaskApiRetry(ctx, params),
  );
  for (const streamEvent of streamEvents) {
    rememberLiveToolProjection(ctx.state, params, streamEvent);
    updateTaskApiRetryFromStreamEvent(ctx, params, streamEvent);
    emitTaskEvent(ctx, params, streamEvent);
    if (streamEvent.type === "task_complete" || streamEvent.type === "task_error") {
      completeRuntimeCommandForTerminalEvent(ctx, params, streamEvent);
    }
  }
  if (event.event.type === "turn.completed" || event.event.type === "turn.failed") {
    ctx.state.activePromptInputIds.delete(taskKey(params));
  }
}

export function handleTaskIndexTerminalEvent(
  ctx: TaskAdapterContext,
  event: ZCodeTaskIndexTerminalEvent,
): void {
  const params: TaskTarget = {
    taskId: event.target.sessionId,
    workspacePath: event.target.workspacePath,
    workspaceIdentity: event.target.workspaceIdentity,
  };
  const key = taskKey(params);
  if (!ctx.state.activePromptInputIds.has(key) && !ctx.state.runtimeCommands.has(key)) {
    return;
  }
  // 终态事件源换成 v4 sessions-index 的 phase 迁移，摘要不携带 inputId，
  // 一律用本地记录的 active input 收口（旧协议 payload.inputId 缺失时的兜底路径，语义不变）。
  const terminalInputId = ctx.state.activePromptInputIds.get(key);
  completeRuntimeCommandByInputId(ctx, params, terminalInputId, event.kind);
  // turn 终态只说明 stream 收口已到，不代表 agent server 的 active lock 已释放。
  // 这里仅收口当前 input；下一条 host command 必须等 ready 事件触发。
  ctx.state.activePromptInputIds.delete(key);
}

export function handleTaskIndexReadyEvent(
  ctx: TaskAdapterContext,
  event: ZCodeTaskIndexReadyEvent,
): void {
  const params: TaskTarget = {
    taskId: event.target.sessionId,
    workspacePath: event.target.workspacePath,
    workspaceIdentity: event.target.workspaceIdentity,
  };
  const key = taskKey(params);
  if (!ctx.state.activePromptInputIds.has(key) && !ctx.state.runtimeCommands.has(key)) {
    return;
  }
  const activeInputId = ctx.state.activePromptInputIds.get(key);
  completeRuntimeCommandByInputId(ctx, params, activeInputId, event.reason);
  // prompt_completed/prompt_failed 由 agent server 在释放 activeAbortController 后发出。
  // 手机 host command queue 以它作为“下一条可以发送”的 ready 边界，避免 fixed delay 重试，
  // 也不改变桌面 continuous 的 renderer-local queue。
  ctx.state.activePromptInputIds.delete(key);
  scheduleRuntimeCommandDrain(ctx, params, "session-ready");
}

export function createTaskEventSubscriptions(
  ctx: TaskAdapterContext,
): Pick<
  IZCodeTaskService,
  | "onDynamicStreamEvent"
  | "onDynamicTaskTerminalOutcome"
  | "onDynamicTaskReady"
  | "onDynamicTaskEvent"
  | "onDynamicWorkspaceEvent"
> {
  return {
    onDynamicStreamEvent(taskId: string): Event<ZCodeStreamEvent> {
      return getGlobalTaskEmitter(ctx, taskId).event;
    },

    onDynamicTaskTerminalOutcome(taskId: string): Event<ZCodeTaskTerminalOutcome> {
      // 合并迁移：V4 syncer 只暴露归一化后的终态 kind，不再携带旧协议 event payload。
      // automation 只需要稳定收口运行结果，因此 completed/failed 在此映射为公开 outcome。
      return (listener) =>
        ctx.taskIndexSyncer.onSessionTerminalEvent((terminal) => {
          if (terminal.target.sessionId !== taskId) {
            return;
          }
          const target = {
            taskId,
            workspacePath: terminal.target.workspacePath,
            workspaceIdentity: terminal.target.workspaceIdentity,
          };
          const inputId = ctx.state.activePromptInputIds.get(taskKey(target));
          listener({
            taskId,
            ...(inputId ? { inputId } : {}),
            outcome: terminal.kind === "turn.failed" ? "failed" : "succeeded",
          });
        });
    },

    onDynamicTaskReady(taskId: string): Event<ZCodeTaskReadyOutcome> {
      return (listener) =>
        ctx.taskIndexSyncer.onSessionReadyEvent((ready) => {
          if (ready.target.sessionId !== taskId) {
            return;
          }
          listener({ taskId, reason: ready.reason });
        });
    },

    onDynamicTaskEvent(params): Event<ZCodeStreamEvent> {
      const target = {
        taskId: params.taskId,
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      };
      rememberTaskTarget(ctx, target);
      return (listener) => {
        const localDisposable = getTaskEmitter(ctx, target).event(listener);
        if (ctx.state.legacySnapshotTaskKeys.has(taskKey(target))) {
          // Bugfix: legacy ACP task 没有 zcode-cli sqlite session，恢复后只能作为只读历史。
          // 若继续向 ZCode Protocol 建 desktop-continuous/replayable 订阅，会反复触发
          // Session is not active 并刷爆日志；本地 emitter 已足够承接 rename/archive 等元数据事件。
          return localDisposable;
        }
        // M5 ③-2 复核（2026-07-06）：这里仍是 services/ 内旧 session/subscribe 词表的
        // 最后消费点（replayable/bots 的 stream 投影源）。写路径（send/stop/交互回执）
        // 本波已收敛 v4 命令；读路径消费方是 bots handleStreamEvent（10 种事件词表）与
        // host 镜像 taskRealtimePort（词表同为 ZCodeStreamEvent），二者换 v4 帧 = relay
        // 协议 + 手机 store + bots 投影整波重做（且 ui/store 本波由并行 agent 主修，避让）。
        // 死期改判 = replayable 读路径 v4 store 波次（波次 3），与 host/index.ts 镜像、
        // mapStateUpdated/mapServiceEvent、agentService.onDynamicSessionEvent 同批摘除。
        const upstreamDisposable = ctx.options.zcodeAgentService.onDynamicSessionEvent({
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
          sessionId: params.taskId,
          deliveryKind: toZCodeDeliveryKind(params.deliveryKind),
          includeSnapshot: params.deliveryKind === "replayable",
        })((event) => mapServiceEvent(ctx, target, event));
        return {
          dispose() {
            upstreamDisposable.dispose();
            localDisposable.dispose();
          },
        };
      };
    },

    onDynamicWorkspaceEvent(workspace): Event<ZCodeWorkspaceEvent> {
      return ctx.taskIndexSyncer.onDynamicWorkspaceEvent(workspace);
    },
  };
}
