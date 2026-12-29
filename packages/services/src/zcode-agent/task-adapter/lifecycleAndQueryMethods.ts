import { createHash } from "node:crypto";
import {
  createSessionTraceId,
  type ModelSelection,
  type ZCodeAssistantMessageFeedback,
  type ZCodeConfigOption,
  type ZCodeImportableSessionCandidate,
  type ZCodeImportSessionsResult,
  type ZCodeSessionFile,
  type ZCodeSessionStateSnapshot,
  type ZCodeSwitchAgentResult,
  type ZCodeSyncTaskSessionBindingResult,
  type ZCodeTaskCreateResult,
  type ZCodeTaskMeta,
  type ZCodeTaskSnapshot,
  type ZCodeTaskSnapshotBody,
  type ZCodeTaskSnapshotRefContent,
  type ZCodeTaskSnapshotToolCallsSlice,
} from "@zcode/shared";
import { claudeNativeSessionImportRepo } from "#src/session/claude-native/claudeNativeSessionImportRepo.js";
import { importClaudeNativeSessions } from "#src/session/claude-native/claudeNativeSessionImportService.js";
import type {
  IZCodeTaskService,
  ZCodeTaskListQuery,
  ZCodeTaskListResult,
} from "../../session/zcodeTaskService.js";
import { settingsToConfigOptions } from "../zcodeConfigOptions.js";
import { assertV4CommandAckOk, createHostCommandEnvelope } from "../zcodeV4HostCommand.js";
import {
  getTaskSnapshotMessageDiagnostics,
  limitTaskSnapshotMessages,
} from "./snapshotMessageProjection.js";
import {
  resolveTaskIndexResumeHints,
  resumeSnapshot,
  resumeSnapshotOrLegacy,
  snapshotToZCode,
  syncTaskIndexSnapshot,
  updateIndexedPresentation,
} from "./snapshotSync.js";
import {
  emitWorkspaceConfig,
  emitWorkspaceTaskListChanged,
  getTaskTarget,
  notifySyncerSession,
  rememberIndexedTaskMeta,
  resolveProductMcpServers,
} from "./stateHelpers.js";
import { EMPTY_SLASH_COMMANDS, GLM_PROVIDER, logger, type TaskAdapterContext } from "./types.js";
import {
  normalizeWorkspaceParams,
  parseModelPickerValue,
  toZCodeMode,
  unsupported,
  workspaceKey,
} from "./valueHelpers.js";

export function createLifecycleAndQueryMethods(
  ctx: TaskAdapterContext,
): Pick<
  IZCodeTaskService,
  | "createTask"
  | "resumeTask"
  | "listTasks"
  | "listPinnedTaskIds"
  | "listPinnedTasks"
  | "listDeletedTaskIds"
  | "listActiveTaskIds"
  | "listPermanentlyDeletedTaskIds"
  | "listTaskList"
  | "listArchivedTasks"
  | "getTaskSnapshot"
  | "getTaskSnapshotWithEtag"
  | "getTaskSnapshotBody"
  | "getTaskSnapshotRef"
  | "getTaskSnapshotToolCallsSlice"
  | "getTaskMeta"
  | "getTaskConfigOptions"
  | "getTaskModelSelection"
  | "setAssistantMessageFeedback"
  | "syncTaskSessionBinding"
  | "switchAgent"
  | "scanImportableClaudeSessions"
  | "importClaudeSessions"
> {
  const getTaskSnapshot: IZCodeTaskService["getTaskSnapshot"] = async (
    params,
  ): Promise<ZCodeTaskSnapshot | null> => {
    const startedAt = Date.now();
    const resumeStartedAt = Date.now();
    const explicitModel = params.model?.trim();
    const explicitThoughtLevel = params.thoughtLevel?.trim();
    const shouldBackfillTaskIndexResumeHints =
      params.clientMode === "web-remote-replayable" &&
      params.resumeModelPolicy !== "ui-resolved-only" &&
      (!explicitModel || !explicitThoughtLevel);
    const indexHints = shouldBackfillTaskIndexResumeHints
      ? await resolveTaskIndexResumeHints(ctx, params, "replayable_snapshot")
      : {};
    const model = explicitModel || indexHints.model;
    const thoughtLevel = explicitThoughtLevel || indexHints.thoughtLevel;
    const restored = await resumeSnapshotOrLegacy(ctx, {
      taskId: params.taskId,
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
      // 手机 replayable 首屏 snapshot 会先于后续 resumeTask 读取。
      // 这里必须把 task meta 解析出的历史模型和 thoughtLevel 传进 session/resume，
      // 避免冷恢复用 workspace/draft 默认配置污染 context window 与思考强度。
      model,
      thoughtLevel,
    });
    const resumeDurationMs = Date.now() - resumeStartedAt;
    if (restored.kind === "legacy") {
      const limitStartedAt = Date.now();
      const legacySnapshot = limitTaskSnapshotMessages(restored.snapshot, params.messageLimit);
      const limitDurationMs = Date.now() - limitStartedAt;
      const indexStartedAt = Date.now();
      const indexedMeta = (await ctx.taskIndexRepo.getTaskMeta(params)) ?? legacySnapshot.meta;
      const indexDurationMs = Date.now() - indexStartedAt;
      logger.info(undefined, "[zcode-task-service] 历史快照读取完成", {
        clientMode: params.clientMode ?? "unknown",
        durationMs: Date.now() - startedAt,
        indexDurationMs,
        limitDurationMs,
        messageLimit: params.messageLimit ?? null,
        resumeDurationMs,
        snapshotKind: "legacy",
        stats: getTaskSnapshotMessageDiagnostics(legacySnapshot),
        taskId: params.taskId,
        workspaceIdentity: params.workspaceIdentity ?? null,
        workspacePath: params.workspacePath,
      });
      return { ...legacySnapshot, meta: indexedMeta };
    }
    const snapshot = restored.snapshot;
    const projectionStartedAt = Date.now();
    const zcodeSnapshot = limitTaskSnapshotMessages(
      snapshotToZCode(ctx, snapshot, {
        includeEmptyPendingElicitations: params.clientMode === "web-remote-replayable",
      }),
      params.messageLimit,
    );
    const projectionDurationMs = Date.now() - projectionStartedAt;
    // 恢复先从 CLI 对账事实，再补模型/思考深度/正文；快照不再推导持久状态。
    const indexStartedAt = Date.now();
    const indexedMeta = await syncTaskIndexSnapshot(ctx, snapshot);
    const indexDurationMs = Date.now() - indexStartedAt;
    logger.info(undefined, "[zcode-task-service] 历史快照读取完成", {
      clientMode: params.clientMode ?? "unknown",
      durationMs: Date.now() - startedAt,
      indexDurationMs,
      messageLimit: params.messageLimit ?? null,
      projectionDurationMs,
      resumeDurationMs,
      snapshotKind: "session",
      stats: getTaskSnapshotMessageDiagnostics(zcodeSnapshot),
      taskId: params.taskId,
      workspaceIdentity: params.workspaceIdentity ?? null,
      workspacePath: params.workspacePath,
    });
    return { ...zcodeSnapshot, meta: indexedMeta };
  };

  return {
    async createTask(params): Promise<ZCodeTaskCreateResult> {
      const target = normalizeWorkspaceParams(params);
      const requestedSelection =
        params.modelSelection ??
        (params.model
          ? {
              ...parseModelPickerValue(params.model),
              ...(params.thoughtLevel ? { options: { reasoningLevel: params.thoughtLevel } } : {}),
            }
          : undefined);
      const mcpServers = await resolveProductMcpServers(ctx, params.mcpServers);
      let snapshot: ZCodeSessionStateSnapshot;
      // M5 ③-2 评估标注（生命周期 op，不迁）：v4 createSession 命令已原生（desktop
      // v4 UI 在用），但 replayable createTask 需要 mcpServers/model/importedHistory
      // 载荷与 snapshot 返回值（task index 同步依赖），v4 命令面均未建模；
      // 迁移属 ③-3/波次 3 生命周期收口。
      if (params.v4Create === true) {
        const model = requestedSelection;
        const ack = assertV4CommandAckOk(
          "createSession",
          await ctx.options.zcodeAgentService.sendConversationCommandV4({
            ...target,
            projectId: params.projectId ?? null,
            envelope: createHostCommandEnvelope({
              type: "createSession",
              sessionId: null,
              payload: {
                workspaceId: target.workspaceIdentity?.trim() || target.workspacePath,
                ...(params.additionalDirectories !== undefined
                  ? { additionalDirectories: params.additionalDirectories }
                  : {}),
                ...(params.permissionScope ? { permissionScope: params.permissionScope } : {}),
                config: {
                  ...(model ? { provider: model.providerId, model: model.modelId } : {}),
                  ...(model?.options?.reasoningLevel
                    ? { thought: model.options.reasoningLevel }
                    : {}),
                  ...(params.mode ? { mode: toZCodeMode(params.mode) } : {}),
                },
                ...(mcpServers ? { mcpServers } : {}),
              },
            }),
          }),
          `workspace=${target.workspacePath}`,
        );
        const sessionId = ack.result?.type === "createSession" ? ack.result.sessionId : undefined;
        if (!sessionId) {
          throw new Error("v4 createSession accepted without sessionId result");
        }
        snapshot = await ctx.options.zcodeAgentService.readSession({
          ...target,
          sessionId,
        });
      } else {
        snapshot = await ctx.options.zcodeAgentService.createSession({
          ...target,
          projectId: params.projectId ?? null,
          additionalDirectories: params.additionalDirectories,
          sessionTraceId: createSessionTraceId(),
          mode: toZCodeMode(params.mode),
          model: requestedSelection,
          thoughtLevel: requestedSelection?.options?.reasoningLevel,
          ...(params.automationId || params.deferPersistenceUntilFirstPrompt
            ? {
                // 修复原因：automation / 闲时任务新建空 session 后会立即 sendText。session_input 有
                // session 外键，必须让 V4 admission 在首发前统一持久化 session 主记录；
                // 否则 create 返回成功后第一条 prompt 会稳定触发 FOREIGN KEY constraint failed。
                persistence: "deferred" as const,
              }
            : {}),
          ...(params.automationId
            ? {
                titleGenerationEnabled: false,
              }
            : {}),
          // Bugfix: replayable task facade 创建 session 时同样会启动 runtime；
          // 之前这里丢掉 mcpServers，导致手机远控路径和 desktop-continuous 的 MCP 行为不一致。
          mcpServers,
        });
      }
      const baseMeta = await syncTaskIndexSnapshot(ctx, snapshot, null);
      const meta = await updateIndexedPresentation(ctx, {
        ...baseMeta,
        ...(params.automationId ? { cronAutomationId: params.automationId } : {}),
        // 闲时派发在创建时即盖章持久归属；月亮图标与后续系统分组归属都只看该标记。
        ...(params.offPeakTaskId ? { offPeakTaskId: params.offPeakTaskId } : {}),
      });

      notifySyncerSession(ctx, {
        taskId: meta.taskId,
        workspacePath: meta.workspacePath,
        workspaceIdentity: meta.workspaceIdentity,
      });
      emitWorkspaceConfig(ctx, target, snapshot.settings);
      // 手机端通过 shared-host 创建 task 时，桌面 renderer 没有本地乐观插入。
      // create 事件必须保留 task_created 语义，否则 UI 会按普通 meta 事件只重排已存在项，远控首页就拿不到新任务。
      emitWorkspaceTaskListChanged(ctx, target, meta, "task_created");
      // task 创建结果需要携带 agent 协议快照里的命令列表；否则 replayable 首屏会覆盖为空。
      return {
        ...meta,
        initialSlashCommands: snapshot.slashCommands ?? EMPTY_SLASH_COMMANDS,
      };
    },

    async resumeTask(params): Promise<ZCodeTaskMeta> {
      // v4 侧 resume 已走 subscribe 冷恢复钩子
      // （CLI cold-resume），但 replayable resumeTask 还承担 model/thoughtLevel 回填与
      // snapshot→task index 正文索引回源，旧 resumeSession op 保留到 v4 生命周期收口。
      const explicitModel = params.model?.trim();
      const explicitThoughtLevel = params.thoughtLevel?.trim();
      const indexHints =
        explicitModel && explicitThoughtLevel
          ? {}
          : await resolveTaskIndexResumeHints(ctx, params, "resume_task");
      const model = explicitModel || indexHints.model;
      const thoughtLevel = explicitThoughtLevel || indexHints.thoughtLevel;
      const restored = await resumeSnapshotOrLegacy(ctx, {
        taskId: params.taskId,
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        model,
        thoughtLevel,
        mcpServers: params.mcpServers,
        additionalDirectories: params.additionalDirectories,
      });
      if (restored.kind === "legacy") {
        const meta = await updateIndexedPresentation(ctx, {
          ...restored.snapshot.meta,
          ...(params.automationId ? { cronAutomationId: params.automationId } : {}),
          // D48：pre-打点会话被闲时续跑恢复时补写归属；backfill 之外的双保险。
          ...(params.offPeakTaskId ? { offPeakTaskId: params.offPeakTaskId } : {}),
        });
        // 打开/恢复任务是快照收敛，不涉及归属，与 resumeSession 广播同语义。
        emitWorkspaceTaskListChanged(ctx, params, meta, "task_status_changed");
        return meta;
      }
      const snapshot = restored.snapshot;
      emitWorkspaceConfig(ctx, params, snapshot.settings);
      const snapshotMeta = await syncTaskIndexSnapshot(ctx, snapshot);
      const meta =
        params.automationId || params.offPeakTaskId
          ? await updateIndexedPresentation(ctx, {
              ...snapshotMeta,
              ...(params.automationId ? { cronAutomationId: params.automationId } : {}),
              // 续跑时补写闲时归属标记。
              ...(params.offPeakTaskId ? { offPeakTaskId: params.offPeakTaskId } : {}),
            })
          : snapshotMeta;
      notifySyncerSession(ctx, {
        taskId: meta.taskId,
        workspacePath: meta.workspacePath,
        workspaceIdentity: meta.workspaceIdentity,
      });
      return meta;
    },

    async listTasks(params): Promise<ZCodeTaskMeta[]> {
      const tasks = await ctx.taskIndexRepo.listTaskMetas({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        provider: GLM_PROVIDER,
        pinned: false,
        archived: false,
      });
      return tasks.map((task) => rememberIndexedTaskMeta(ctx, task));
    },

    async listPinnedTaskIds(): Promise<string[]> {
      const tasks = await ctx.taskIndexRepo.listTaskMetas({
        provider: GLM_PROVIDER,
        pinned: true,
        archived: false,
      });
      return tasks.map((task) => task.taskId);
    },

    async listPinnedTasks(params): Promise<ZCodeTaskMeta[]> {
      const tasks = await ctx.taskIndexRepo.listTaskMetas({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        provider: GLM_PROVIDER,
        pinned: true,
        archived: false,
      });
      return tasks.map((task) => rememberIndexedTaskMeta(ctx, task));
    },

    async listDeletedTaskIds(params): Promise<string[]> {
      return ctx.taskIndexRepo.listDeletedTaskIds({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        provider: GLM_PROVIDER,
      });
    },

    async listActiveTaskIds(params): Promise<string[]> {
      const key = workspaceKey(params);
      return ctx.taskIndexSyncer
        .activeTaskRefs()
        .filter((ref) => workspaceKey(ref) === key)
        .map((ref) => ref.taskId);
    },

    async listPermanentlyDeletedTaskIds(params) {
      return ctx.taskIndexRepo.listPermanentlyDeletedTaskIds(params);
    },

    // 保留全局搜索与 Controller 的显式 scopes 查询；项目侧栏不再维护旧远端列表镜像。
    async listTaskList(params: ZCodeTaskListQuery): Promise<ZCodeTaskListResult> {
      const result = await ctx.taskIndexRepo.queryTaskList({
        ...params,
        provider: GLM_PROVIDER,
      });
      return {
        ...result,
        items: result.items.map((item) => rememberIndexedTaskMeta(ctx, item)),
      };
    },

    async listArchivedTasks(params): Promise<ZCodeTaskMeta[]> {
      const tasks = await ctx.taskIndexRepo.listTaskMetas({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        provider: GLM_PROVIDER,
        archived: true,
      });
      return tasks.map((task) => rememberIndexedTaskMeta(ctx, task));
    },

    getTaskSnapshot,

    async getTaskSnapshotWithEtag(params) {
      const startedAt = Date.now();
      const snapshot = await getTaskSnapshot(params);
      if (!snapshot) {
        logger.info(undefined, "[zcode-task-service] 历史快照 ETag 读取为空", {
          clientMode: params.clientMode ?? "unknown",
          durationMs: Date.now() - startedAt,
          messageLimit: params.messageLimit ?? null,
          taskId: params.taskId,
          workspaceIdentity: params.workspaceIdentity ?? null,
          workspacePath: params.workspacePath,
        });
        return { snapshot: null };
      }
      const etagStartedAt = Date.now();
      const etag = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      const etagDurationMs = Date.now() - etagStartedAt;
      if (params.ifNoneMatch && params.ifNoneMatch === etag) {
        logger.info(undefined, "[zcode-task-service] 历史快照 ETag 命中缓存", {
          clientMode: params.clientMode ?? "unknown",
          durationMs: Date.now() - startedAt,
          etagDurationMs,
          messageLimit: params.messageLimit ?? null,
          stats: getTaskSnapshotMessageDiagnostics(snapshot),
          taskId: params.taskId,
          workspaceIdentity: params.workspaceIdentity ?? null,
          workspacePath: params.workspacePath,
        });
        return { snapshot: null, etag, notModified: true };
      }
      logger.info(undefined, "[zcode-task-service] 历史快照 ETag 生成完成", {
        clientMode: params.clientMode ?? "unknown",
        durationMs: Date.now() - startedAt,
        etagDurationMs,
        messageLimit: params.messageLimit ?? null,
        stats: getTaskSnapshotMessageDiagnostics(snapshot),
        taskId: params.taskId,
        workspaceIdentity: params.workspaceIdentity ?? null,
        workspacePath: params.workspacePath,
      });
      return { snapshot, etag };
    },

    async getTaskSnapshotBody(): Promise<ZCodeTaskSnapshotBody | null> {
      return null;
    },

    async getTaskSnapshotRef(): Promise<ZCodeTaskSnapshotRefContent | null> {
      return null;
    },

    async getTaskSnapshotToolCallsSlice(): Promise<ZCodeTaskSnapshotToolCallsSlice | null> {
      return null;
    },

    async getTaskMeta(params): Promise<ZCodeTaskMeta | null> {
      const meta = await ctx.taskIndexRepo.getTaskMeta(params);
      return meta ? rememberIndexedTaskMeta(ctx, meta) : null;
    },

    async getTaskConfigOptions(params): Promise<ZCodeConfigOption[]> {
      const snapshot = await resumeSnapshot(ctx, getTaskTarget(ctx, params.taskId));
      return settingsToConfigOptions(snapshot.settings);
    },

    async getTaskModelSelection(params): Promise<ModelSelection | null> {
      const target = getTaskTarget(ctx, params.taskId);
      const snapshot = await ctx.options.zcodeAgentService.readSession({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        sessionId: params.taskId,
      });
      return snapshot.settings.model.current ?? null;
    },

    async setAssistantMessageFeedback(params): Promise<ZCodeSessionFile> {
      const snapshot = await getTaskSnapshot(params);
      if (!snapshot) {
        unsupported("setAssistantMessageFeedback");
      }
      const assistantMessages = snapshot.messages.filter((message) => message.role === "assistant");
      const targetMessage = assistantMessages[params.turnIndex];
      if (targetMessage) {
        targetMessage.feedback = params.feedback as ZCodeAssistantMessageFeedback | undefined;
      }
      return snapshot;
    },

    async syncTaskSessionBinding(): Promise<ZCodeSyncTaskSessionBindingResult> {
      unsupported("syncTaskSessionBinding");
    },

    async switchAgent(): Promise<ZCodeSwitchAgentResult> {
      unsupported("switchAgent");
    },

    async scanImportableClaudeSessions(params: {
      workspacePath?: string;
      workspaceIdentity?: string;
      modifiedSince?: number;
      limit?: number;
    }): Promise<ZCodeImportableSessionCandidate[]> {
      // legacy ACP 下线后 scanImportableClaudeSessions 被留成空桩，迁移向导扫不到 ~/.claude/projects。
      // workspaceIdentity 仅影响导入落盘目录，扫描仍按 jsonl 内 cwd 与可选 workspacePath 过滤。
      void params.workspaceIdentity;
      return claudeNativeSessionImportRepo.scanImportableSessions({
        workspacePath: params.workspacePath,
        modifiedSince: params.modifiedSince,
        limit: params.limit,
      });
    },

    async importClaudeSessions(params: {
      workspacePath?: string;
      workspaceIdentity?: string;
      sessionIds: string[];
    }): Promise<ZCodeImportSessionsResult> {
      return importClaudeNativeSessions({
        taskIndexRepo: ctx.taskIndexRepo,
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        sessionIds: params.sessionIds,
        createImportedSession: async (source) => {
          const targetWorkspaceIdentity = params.workspacePath
            ? params.workspaceIdentity
            : undefined;
          const snapshot = await ctx.options.zcodeAgentService.createSession({
            workspacePath: source.workspacePath,
            workspaceIdentity: targetWorkspaceIdentity,
            // 显式重新导入产生新 CLI 会话，不能用来源 hash 覆盖已删除或已继续对话的记录。
            sessionTraceId: createSessionTraceId(),
            persistence: "immediate",
            importedHistory: {
              source: "claudeCode",
              title: source.title,
              createdAt: source.createdAt,
              updatedAt: source.updatedAt,
              messages: source.messages.map((message) => ({
                role: message.role,
                content: message.content,
                timestamp: message.timestamp,
              })),
            },
          });
          const meta = await syncTaskIndexSnapshot(ctx, snapshot);
          // 导入后的任务必须是真实 ZCode session，setModel/sendPrompt 才能继续命中 runtime。
          // 同时保留 migrationSource，避免任务列表把 Claude Code 迁移历史当成本地新会话。
          return updateIndexedPresentation(ctx, { ...meta, migrationSource: "claudeCode" });
        },
        onTaskImported: (meta) => {
          rememberIndexedTaskMeta(ctx, meta);
          emitWorkspaceTaskListChanged(
            ctx,
            {
              workspacePath: meta.workspacePath,
              workspaceIdentity: meta.workspaceIdentity,
              taskId: meta.taskId,
            },
            meta,
            // 导入沿用 task_meta_changed 旧语义。
            "task_meta_changed",
          );
        },
      });
    },
  };
}
