import { Emitter } from "@zcode/rpc";
import type {
  InputId,
  ZCodeApiRetryStatus,
  ZCodeBackgroundTaskControlItem,
  ZCodeCodexConnectivityCheckResult,
  ZCodeError,
  ZCodeStreamEvent,
  ZCodeTaskRuntimeCommand,
  ZCodeToolProjectionMemory,
} from "@zcode/shared";
import { createBotTopicAdmission } from "#src/zcode-agent/botTopicAdmission.js";
import { registerMemoryDiagnosticsProvider } from "#src/memoryDiagnostics.js";
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import type { IZCodeTaskService } from "../session/zcodeTaskService.js";
import type { IZCodeAgentService } from "./zcodeAgent.js";
import type { createZCodeAgentConnectionScope } from "./zcodeAgentConnectionScope.js";
import { createBotGroupMethods } from "./task-adapter/botGroupMethods.js";
import { createConfigAndTaskStateMethods } from "./task-adapter/configAndTaskStateMethods.js";
import {
  createTaskEventSubscriptions,
  handleTaskIndexReadyEvent,
  handleTaskIndexTerminalEvent,
} from "./task-adapter/eventBridge.js";
import { createExecutionMethods } from "./task-adapter/executionMethods.js";
import { createLifecycleAndQueryMethods } from "./task-adapter/lifecycleAndQueryMethods.js";
import type {
  CreateZCodeTaskServiceAdapterOptions,
  LiveToolProjection,
  TaskAdapterContext,
  TaskAdapterState,
  TaskTarget,
} from "./task-adapter/types.js";
import { normalizeWorkspaceParams } from "./task-adapter/valueHelpers.js";

export function createZCodeTaskServiceAdapter(
  options: CreateZCodeTaskServiceAdapterOptions,
): IZCodeTaskService {
  const state: TaskAdapterState = {
    botConnectionScopes: new Map<string, ReturnType<typeof createZCodeAgentConnectionScope>>(),
    errorEmitter: new Emitter<ZCodeError>(),
    taskEmitters: new Map<string, Emitter<ZCodeStreamEvent>>(),
    globalTaskEmitters: new Map<string, Emitter<ZCodeStreamEvent>>(),
    taskTargets: new Map<string, TaskTarget>(),
    topicAdmission: createBotTopicAdmission(),
    runtimeCommands: new Map<string, ZCodeTaskRuntimeCommand[]>(),
    runtimeCommandDrains: new Map<string, Promise<void>>(),
    apiRetryByTaskKey: new Map<string, ZCodeApiRetryStatus | null>(),
    backgroundTaskControlsByTaskKey: new Map<string, ZCodeBackgroundTaskControlItem[]>(),
    streamedTurnText: new Map<string, { messageId?: string; text: string }>(),
    activePromptInputIds: new Map<string, InputId>(),
    toolProjectionMemoryByTaskKey: new Map<string, ZCodeToolProjectionMemory>(),
    liveToolProjectionsByTaskKey: new Map<string, Map<string, LiveToolProjection>>(),
    liveToolProjectionOrder: 0,
    legacySnapshotTaskKeys: new Set<string>(),
    disposed: false,
  };
  // 内存诊断计数器（docs/monitoring/memory-diagnostics-log.md）：对应审计里 deleteTask
  // 不清理的 per-task 表，只读 size。
  const memoryDiagnostics = registerMemoryDiagnosticsProvider("task", () => ({
    runtimeCommands: state.runtimeCommands.size,
    toolMemoryTasks: state.toolProjectionMemoryByTaskKey.size,
    taskEmitters: state.taskEmitters.size,
  }));
  const taskIndexRepo = options.taskIndexRepo ?? new TaskIndexRepo();
  const taskIndexSyncer = options.taskIndexSyncer;
  const ctx: TaskAdapterContext = {
    options,
    state,
    taskIndexRepo,
    taskIndexSyncer,
  };

  const taskIndexTerminalDisposable = taskIndexSyncer.onSessionTerminalEvent((event) => {
    queueMicrotask(() => {
      if (!state.disposed) {
        handleTaskIndexTerminalEvent(ctx, event);
      }
    });
  });

  const taskIndexReadyDisposable = taskIndexSyncer.onSessionReadyEvent((event) => {
    queueMicrotask(() => {
      if (!state.disposed) {
        handleTaskIndexReadyEvent(ctx, event);
      }
    });
  });

  function disposeLocalTaskState(): void {
    taskIndexTerminalDisposable.dispose();
    taskIndexReadyDisposable.dispose();
    taskIndexRepo.close();
    for (const emitter of state.taskEmitters.values()) emitter.dispose();
    for (const emitter of state.globalTaskEmitters.values()) emitter.dispose();
    state.errorEmitter.dispose();
    state.taskEmitters.clear();
    state.globalTaskEmitters.clear();
    state.runtimeCommandDrains.clear();
    state.streamedTurnText.clear();
  }

  async function disposeZCodeAgentServiceAndWait(): Promise<void> {
    const agentService = options.zcodeAgentService as IZCodeAgentService & {
      disposeAllAndWait?: () => Promise<void>;
    };
    if (agentService.disposeAllAndWait) {
      await agentService.disposeAllAndWait();
      return;
    }
    agentService.disposeAll();
  }

  const service: IZCodeTaskService & {
    disposeAll(): void;
    disposeAllAndWait(): Promise<void>;
  } = {
    async initialize(params) {
      const result = await options.zcodeAgentService.initialize(params);
      return {
        available: result.available,
        version: result.protocolName
          ? `${result.protocolName}/${result.protocolVersion ?? 1}`
          : undefined,
      };
    },

    async releaseWorkspacePreparation(params): Promise<void> {
      await options.zcodeAgentService.disposeWorkspace({
        ...normalizeWorkspaceParams(params),
        releasePreparation: true,
      });
    },

    async checkCodexConnectivity(): Promise<ZCodeCodexConnectivityCheckResult> {
      return { target: "zcode-agent", reachable: true };
    },

    ...createLifecycleAndQueryMethods(ctx),
    ...createBotGroupMethods(ctx),
    ...createExecutionMethods(ctx),
    ...createConfigAndTaskStateMethods(ctx),
    ...createTaskEventSubscriptions(ctx),

    onError: state.errorEmitter.event,

    disposeAll(): void {
      if (state.disposed) {
        return;
      }
      state.disposed = true;
      memoryDiagnostics.dispose();
      // syncer 持有 agentService 的 v4 帧订阅（sessions-index/workspace-config），
      // 必须在 agentService.disposeAll 前释放，否则 emitter dispose 时仍会回调到已失效的 syncer。
      // workspaceEmitters 已下沉到 syncer，由 syncer.disposeAll 统一回收。
      taskIndexSyncer.disposeAll();
      for (const scope of state.botConnectionScopes.values()) void scope.dispose();
      state.botConnectionScopes.clear();
      options.zcodeAgentService.disposeAll();
      disposeLocalTaskState();
    },

    async disposeAllAndWait(): Promise<void> {
      if (state.disposed) {
        return;
      }
      state.disposed = true;
      // app 退出必须先断开 task index syncer 的订阅，再等待 agent 进程树完成清理；
      // 否则 host 退出时会把 zcode-cli 的 SIGKILL 兜底 timer 一起带走。
      taskIndexSyncer.disposeAll();
      await Promise.all([...state.botConnectionScopes.values()].map((scope) => scope.dispose()));
      state.botConnectionScopes.clear();
      await disposeZCodeAgentServiceAndWait();
      disposeLocalTaskState();
    },
  };

  return service;
}
