import { existsSync } from "node:fs";
import {
  resolveWorkspaceKey,
  type ZCodeConfigOption,
  type ZCodeTaskCreateResult,
  type ZCodeTaskMeta,
  type ZCodeTaskMode,
  type ZCodeTaskTokenUsageResult,
} from "@zcode/shared";
import type {
  IZCodeTaskService,
  ZCodeArchivedTaskDeletionResult,
} from "../../session/zcodeTaskService.js";
import { readModelTrajectory } from "../modelTrajectory.js";
import {
  MODE_CONFIG_ID,
  MODEL_CONFIG_ID,
  settingsToConfigOptions,
  THOUGHT_LEVEL_CONFIG_ID,
} from "../zcodeConfigOptions.js";
import {
  resumeSnapshot,
  sendConfigCasCommandV4,
  switchCollaborationModeViaProtocol,
  syncTaskIndexSnapshot,
  updateIndexedTaskState,
} from "./snapshotSync.js";
import { emitWorkspaceTaskListChanged, getTaskTarget } from "./stateHelpers.js";
import { GLM_PROVIDER, logger, type TaskAdapterContext } from "./types.js";
import {
  normalizeWorkspaceParams,
  parseModelPickerValue,
  resolveZCodeAgentCurrentLogFilePath,
  toZCodeMode,
  unsupported,
} from "./valueHelpers.js";

export function createConfigAndTaskStateMethods(
  ctx: TaskAdapterContext,
): Pick<
  IZCodeTaskService,
  | "setMode"
  | "setConfigOption"
  | "setModel"
  | "setAutomationSessionConfig"
  | "getWorkspaceProviderConfigFile"
  | "getTaskNativeSessionLogFile"
  | "getModelTrajectory"
  | "getTaskTokenUsage"
  | "getTaskSessionFilePath"
  | "restartWorkspaceProcess"
  | "previewArchivedTaskDeletion"
  | "previewArchivedTaskDeletions"
  | "permanentlyDeleteArchivedTask"
  | "deleteTask"
  | "deleteArchivedTask"
  | "deleteArchivedTasks"
  | "renameTask"
  | "setTaskPinned"
  | "setTaskUnread"
  | "archiveTask"
  | "unarchiveTask"
  | "branchTaskFromPrompt"
> {
  const setModel: IZCodeTaskService["setModel"] = async (params): Promise<ZCodeConfigOption[]> => {
    // replayable facade 仍依赖 legacy op 返回的 Session
    // Snapshot；模型执行事实已经收敛到目标 Worker Registry，Host 只发送 Selection。
    // 过渡归宿 = task facade 原生消费 V4 config 投影与 revision。
    const target = getTaskTarget(ctx, params.taskId);
    await ctx.options.zcodeAgentService.setModel({
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      sessionId: params.taskId,
      // replayable/legacy facade 的 modelId 可能只是 UI 运行态模型名（如 gpt-5.5）。
      // 多个自定义 provider 同名时只能信任 UI 传入的结构化 ModelSelection。
      model: params.modelSelection,
    });
    const snapshot = await resumeSnapshot(ctx, target);
    await syncTaskIndexSnapshot(ctx, snapshot);
    return settingsToConfigOptions(snapshot.settings);
  };

  return {
    async setMode(params): Promise<void> {
      // session/setMode → v4 switchCollaborationMode（CAS，revision 收敛见
      // sendHostCasCommandV4）。v4 handler 不发旧 state.updated，观察端一致性与桌面
      // v4 工具条切换同批（读路径 v4 store 收口）；发起端由下方 resumeSnapshot 保真。
      const target = getTaskTarget(ctx, params.taskId);
      await switchCollaborationModeViaProtocol(ctx, target, toZCodeMode(params.mode) ?? "build");
      const snapshot = await resumeSnapshot(ctx, target);
      await syncTaskIndexSnapshot(ctx, snapshot);
    },

    async setConfigOption(params): Promise<ZCodeConfigOption[]> {
      const target = getTaskTarget(ctx, params.taskId);
      if (params.configId === MODEL_CONFIG_ID) {
        return setModel({
          taskId: params.taskId,
          traceId: params.traceId,
          modelSelection: parseModelPickerValue(params.value),
        });
      }
      if (params.configId === THOUGHT_LEVEL_CONFIG_ID) {
        // session/setThoughtLevel → v4 switchModelConfig（v4 无独立思考深度命令，
        // thought 字段承载；provider/model 取当前会话选型，与桌面 v4 工具条同一命令面）。
        // 同 provider 同 model 直切，不涉及 runtimeModel（provider 凭据）解析——这正是
        // setModel 尚不能迁移的原因（见下方 setModel 标注）。
        const current = await ctx.options.zcodeAgentService.readSession({
          workspacePath: target.workspacePath,
          workspaceIdentity: target.workspaceIdentity,
          sessionId: params.taskId,
        });
        const model = current.settings.model.current;
        // 未绑定会话可以查看，但单独切档位不能猜测 Provider/Model。
        if (!model) throw new Error("请先选择模型，再设置思考档位");
        await sendConfigCasCommandV4(
          ctx,
          target,
          "switchModelConfig",
          {
            provider: model.providerId,
            model: model.modelId,
            thought: params.value,
          },
          `session=${params.taskId} thought=${params.value}`,
        );
      } else if (params.configId === MODE_CONFIG_ID) {
        await switchCollaborationModeViaProtocol(
          ctx,
          target,
          toZCodeMode(params.value as ZCodeTaskMode) ?? "build",
        );
      }
      const snapshot = await resumeSnapshot(ctx, target);
      await syncTaskIndexSnapshot(ctx, snapshot);
      return settingsToConfigOptions(snapshot.settings);
    },

    setModel,

    async setAutomationSessionConfig(params): Promise<ZCodeConfigOption[]> {
      const target = getTaskTarget(ctx, params.taskId);
      const model = params.modelSelection;
      const thoughtLevel = params.thoughtLevel?.trim() ?? "";
      // automation 过去先走 legacy session/setModel，再发 V4 Think。若目标模型
      // 已带相同默认 Think，第二步会 noop 且不产 ModelSelected，导致 runtime 已切换但
      // conversation 投影仍显示旧模型。这里用一条 V4 命令原子更新 runtime 与投影。
      await sendConfigCasCommandV4(
        ctx,
        target,
        "switchModelConfig",
        {
          provider: model.providerId,
          model: model.modelId,
          thought: thoughtLevel,
        },
        `automation session=${params.taskId} model=${model.providerId}/${model.modelId} thought=${thoughtLevel}`,
      );
      if (thoughtLevel) {
        // 跨模型 switchModelConfig 会先采用目标模型默认 Think，避免误用源模型档位。
        // automation 的 thought 已由创建/编辑表单按目标模型校验，可在模型事件落地后
        // 再以同模型命令显式收敛；同默认值时 noop，非默认值时发布第二个 config delta。
        await sendConfigCasCommandV4(
          ctx,
          target,
          "switchModelConfig",
          {
            provider: model.providerId,
            model: model.modelId,
            thought: thoughtLevel,
          },
          `automation session=${params.taskId} thought=${thoughtLevel}`,
        );
      }
      if (params.mode?.trim()) {
        await switchCollaborationModeViaProtocol(ctx, target, toZCodeMode(params.mode) ?? "build");
      }
      const snapshot = await resumeSnapshot(ctx, target);
      await syncTaskIndexSnapshot(ctx, snapshot);
      return settingsToConfigOptions(snapshot.settings);
    },

    async getWorkspaceProviderConfigFile(params) {
      return {
        provider: GLM_PROVIDER,
        path: params.workspacePath,
        exists: false,
      };
    },

    async getTaskNativeSessionLogFile() {
      const path = resolveZCodeAgentCurrentLogFilePath();
      // 返回 ZCode Agent 的结构化日志 JSONL；日志行中的 sessionId 用于按当前任务排查。
      return { provider: GLM_PROVIDER, path, exists: existsSync(path) };
    },

    async getModelTrajectory(params) {
      // ZCode Agent 把 taskId 当作 sessionId 落盘 model-io（见本文件其它 sessionId: params.taskId 用法），
      // 这里按 sessionId 还原该 task 的模型调用轨迹，供 UI 侧边栏可视化。
      const trajectory = await readModelTrajectory(params.taskId, params.limit);
      logger.info(
        `[ZCodeTaskService] getModelTrajectory taskId=${params.taskId} records=${trajectory.records.length} files=${trajectory.sourceFiles.length} truncated=${trajectory.truncated}`,
      );
      return trajectory;
    },

    async getTaskTokenUsage(params): Promise<ZCodeTaskTokenUsageResult> {
      // 摘要面板需要展示 task 的累计模型消耗，不能复用 usage_update 的 context window。
      // 这里通过 ZCode Protocol 读 agent SQLite 的 model_usage 聚合，保持桌面和远控同一事实源。
      return ctx.options.zcodeAgentService.getTaskTokenUsage({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        sessionId: params.taskId,
      });
    },

    async getTaskSessionFilePath(params) {
      return {
        path: `${params.workspacePath}/${params.taskId}.zcode-session`,
        exists: false,
      };
    },

    async restartWorkspaceProcess(params): Promise<void> {
      await ctx.options.zcodeAgentService.disposeWorkspace(normalizeWorkspaceParams(params));
    },

    async previewArchivedTaskDeletion(params) {
      const preview = ctx.options.zcodeAgentService.previewSessionDeletion;
      if (!preview) throw new Error("session-data.unavailable");
      const archived = await ctx.taskIndexRepo.isTaskArchived(params);
      const result = await preview({
        sessionId: params.taskId,
        workspace: normalizeWorkspaceParams(params),
      });
      if (!archived && !result.completed && !result.incomplete)
        return { ...result, blockedReason: "not-archived" as const };
      return result;
    },

    async previewArchivedTaskDeletions({ tasks }) {
      const preview = ctx.options.zcodeAgentService.previewSessionDeletions;
      if (!preview) throw new Error("session-data.unavailable");
      if (!tasks.length) return { results: [] };
      const archived = await Promise.all(
        tasks.map((task) => ctx.taskIndexRepo.isTaskArchived(task)),
      );
      const { results } = await preview({
        items: tasks.map((task) => ({
          sessionId: task.taskId,
          workspace: normalizeWorkspaceParams(task),
        })),
      });
      // 未归档判定与单项预检一致：已在删除或已完成的续删不受归档状态影响。
      return {
        results: results.map((result, index) =>
          "preview" in result &&
          !archived[index] &&
          !result.preview.completed &&
          !result.preview.incomplete
            ? { preview: { ...result.preview, blockedReason: "not-archived" as const } }
            : result,
        ),
      };
    },

    async permanentlyDeleteArchivedTask(params) {
      const execute = ctx.options.zcodeAgentService.executeSessionDeletion;
      if (!execute) throw new Error("session-data.unavailable");
      if (!(await ctx.taskIndexRepo.reservePermanentDeletion(params)))
        return {
          sessionId: params.taskId,
          status: "blocked" as const,
          sessionIds: [],
          retainedArtifacts: 0,
          reason: "not-archived",
        };
      // 响应丢失时保留准入；重试向 CLI 查询同一身份的持久结果，不把未知结果当作可恢复会话。
      const result = await execute({
        sessionId: params.taskId,
        workspace: normalizeWorkspaceParams(params),
        revision: params.revision,
        operationId: params.operationId,
      });
      if (result.status === "deleted") {
        await ctx.taskIndexRepo.completePermanentDeletion(params, result.sessionIds);
        emitWorkspaceTaskListChanged(ctx, params, undefined, "task_deleted");
      } else if (result.status === "blocked")
        await ctx.taskIndexRepo.releasePermanentDeletion(params);
      return result;
    },

    async deleteTask(params): Promise<void> {
      await ctx.taskIndexSyncer.mutateSessionFacts(
        { ...params, sessionId: params.taskId },
        { type: "delete" },
      );
    },

    async deleteArchivedTask(params): Promise<boolean> {
      const meta = await ctx.taskIndexRepo.deleteArchivedTask(params);
      if (!meta) return false;
      await ctx.taskIndexSyncer.mutateSessionFacts(
        { ...params, sessionId: params.taskId },
        { type: "delete" },
      );
      emitWorkspaceTaskListChanged(ctx, params, meta, "task_deleted");
      return true;
    },

    async deleteArchivedTasks(params): Promise<ZCodeArchivedTaskDeletionResult> {
      const result: ZCodeArchivedTaskDeletionResult = {
        deletedTaskIds: [],
        skippedTaskIds: [],
        failedTaskIds: [],
      };
      const taskIds = [...new Set(params.taskIds)];
      if (taskIds.length === 0) return result;
      const startedAt = Date.now();
      for (const taskId of taskIds) {
        const target = {
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
          taskId,
        };
        try {
          // 保留逐项事务与归档 guard：一项失败不能回滚其它成功项，也不能提前隐藏失败项。
          const meta = await ctx.taskIndexRepo.deleteArchivedTask(target);
          if (!meta) {
            result.skippedTaskIds.push(taskId);
            continue;
          }
          await ctx.taskIndexSyncer.mutateSessionFacts(
            { ...target, sessionId: taskId },
            { type: "delete" },
          );
          result.deletedTaskIds.push(taskId);
        } catch (error) {
          result.failedTaskIds.push(taskId);
          logger.warn(undefined, "[ArchivedTaskDeletion] 批次目标删除失败", { ...target, error });
        }
      }
      if (result.deletedTaskIds.length > 0) {
        // 根因：循环调用单条接口会逐项广播，驱动 Host 与 UI 各自全量重读。
        // 批次完成只发一次 workspace 事件，仍使所有观察端换代 deleted membership，防止任务复活。
        emitWorkspaceTaskListChanged(ctx, params, undefined, "task_deleted");
      }
      logger.info(undefined, "[ArchivedTaskDeletion] batch completed", {
        workspaceKey: resolveWorkspaceKey(params),
        requested: taskIds.length,
        deleted: result.deletedTaskIds.length,
        skipped: result.skippedTaskIds.length,
        failed: result.failedTaskIds.length,
        durationMs: Date.now() - startedAt,
      });
      return result;
    },

    async renameTask(params): Promise<ZCodeTaskMeta> {
      const meta = await ctx.taskIndexSyncer.mutateSessionFacts(
        { ...params, sessionId: params.taskId },
        { type: "rename", title: params.title },
      );
      if (!meta) throw new Error("task.not-found");
      return meta;
    },

    async setTaskPinned(params): Promise<ZCodeTaskMeta> {
      const meta = await updateIndexedTaskState(ctx, params, {
        pinned: params.pinned,
      });
      emitWorkspaceTaskListChanged(ctx, params, meta, params.pinned ? "task_pinned" : "task_unpinned");
      return meta;
    },

    async setTaskUnread(params): Promise<ZCodeTaskMeta> {
      if (!params.unread && typeof params.expectedUnreadAt === "number") {
        const result = await ctx.taskIndexRepo.clearTaskUnreadIfMatches({
          taskId: params.taskId,
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
          expectedUnreadAt: params.expectedUnreadAt,
        });
        // Bug 原因：旧手机点击可能晚于新的终态未读到达。CAS 未命中时必须把当前 meta
        // 广播出去让 renderer 对账，不能先乐观清除后留下 renderer-only 已读状态。
        if (result.cleared) {
          emitWorkspaceTaskListChanged(ctx, params, result.meta, "task_meta_changed");
        }
        return result.meta;
      }

      const unreadAt = params.unread ? Date.now() : undefined;
      const meta = await updateIndexedTaskState(ctx, params, { unreadAt });
      // Bug 原因：repository 可能为避免同毫秒 CAS 版本碰撞而推进 unreadAt；
      // 必须把最终持久值广播给 renderer 对账，否则后续 snapshot 会继续暴露旧 marker。
      // unread 归属在 tasks-index、sessions-index 不携带，必须走 task_meta_changed 触发 membership 重拉。
      emitWorkspaceTaskListChanged(ctx, params, meta, "task_meta_changed");
      return meta;
    },

    async archiveTask(params): Promise<ZCodeTaskMeta> {
      const meta = await updateIndexedTaskState(ctx, params, { archived: true });
      emitWorkspaceTaskListChanged(ctx, params, meta, "task_archived");
      return meta;
    },

    async unarchiveTask(params): Promise<ZCodeTaskMeta> {
      const meta = await updateIndexedTaskState(ctx, params, { archived: false });
      emitWorkspaceTaskListChanged(ctx, params, meta, "task_unarchived");
      return meta;
    },

    async branchTaskFromPrompt(): Promise<ZCodeTaskCreateResult> {
      unsupported("branchTaskFromPrompt");
    },
  };
}
