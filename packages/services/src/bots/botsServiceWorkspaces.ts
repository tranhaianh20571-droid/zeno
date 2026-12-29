import { BotAdminRequiredError } from "#src/bots/groupAdminAttention.js";
import {
  getActorContextKey,
  isTerminalTaskMeta,
  requiresRemoteWorkspaceRuntime,
  workspaceRefsFromCatalog,
} from "./botsServiceDomainHelpers.js";
import { createOutbound, delay, msg } from "./botsServiceHelpers.js";
import {
  createWorkspaceRef,
  getWorkspaceKey,
  isWorkspaceAllowed,
  normalizeConfiguredAllowedWorkspaces,
} from "./workspaceHelpers.js";
import {
  type BotActor,
  type BotConfig,
  type BotContextState,
  type BotInboundMessage,
  type BotOutboundMessage,
  type BotsConfigFile,
  type BotWorkspaceRef,
  buildRemoteHostWorkspaceIdentity,
  type Locale,
  parseRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
  type ZCodeConfigOption,
  type ZCodeProvider,
  type ZCodeTaskMeta,
} from "@zcode/shared";
import { type ProjectCatalogSnapshot, readProjectCatalog } from "#src/project-catalog/index.js";
import {
  BOT_TASK_META_RETRY_DELAYS_MS,
  type BotAuthorizedCommand,
  type BotRemoteWorkspaceReconnectResult,
  type BotTaskSelectionEntry,
  type BotWorkspaceSelectionEntry,
} from "./botsServiceTypes.js";
import type { BotsServiceRuntime } from "./botsServiceRuntime.js";
import type { IZCodeTaskService } from "../session/zcodeTaskService.js";
import type { IModelSelectionService } from "../model-provider/providerFacadeServices.js";
import type { BotListWorkspaceRefsParams } from "./bots.js";

export function createBotsServiceWorkspaces(ctx: BotsServiceRuntime) {
  const { deps } = ctx;

  async function isRemoteWorkspaceConnected(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">,
  ): Promise<boolean> {
    if (!context.workspaceIdentity) {
      return true;
    }
    if (!deps.remoteWorkspaceService) {
      // Bugfix: 远端 workspace 没有注入重连服务时，不能默认当作已连接。
      // 否则 Bot 会继续使用缓存模型创建 task，最终在远端 API 层才暴露“模型不存在”等误导性错误。
      return false;
    }
    return deps.remoteWorkspaceService
      .isConnected({
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
        ...(context.hostId ? { hostId: context.hostId } : {}),
      })
      .catch(() => false);
  }

  async function reconnectRemoteWorkspaceForBot(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">,
  ): Promise<BotRemoteWorkspaceReconnectResult> {
    if (!context.workspaceIdentity) {
      return { ok: true };
    }
    if (!deps.remoteWorkspaceService) {
      return {
        ok: false,
        message: "remote reconnect service unavailable",
      };
    }
    return deps.remoteWorkspaceService.ensureConnected({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
      ...(context.hostId ? { hostId: context.hostId } : {}),
    });
  }

  async function resolveZCodeTaskServiceForContext(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">,
  ): Promise<IZCodeTaskService> {
    if (!context.workspaceIdentity) {
      return deps.zcodeTaskService;
    }
    const remoteZCodeTaskService = await deps.remoteWorkspaceService?.getZCodeTaskService?.({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
      ...(context.hostId ? { hostId: context.hostId } : {}),
    });
    if (remoteZCodeTaskService) {
      return remoteZCodeTaskService;
    }
    // Bugfix: 远端 workspace 的 bot 请求不能缺 runtime 时静默走本地 zcodeTaskService。
    // 否则 /root 这类远端路径会在 macOS/Windows 本地 host 创建任务，模型和文件系统都错位。
    throw new BotAdminRequiredError(
      "remote",
      `当前远端项目 ${context.workspacePath} runtime 不可用，请发送 **/重连** 后重试。`,
    );
  }

  async function resolveModelSelectionServiceForContext(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">,
  ): Promise<Pick<IModelSelectionService, "getView">> {
    if (!context.workspaceIdentity) return deps.modelSelectionService;
    const service = await deps.remoteWorkspaceService?.getModelSelectionService?.({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
      ...(context.hostId ? { hostId: context.hostId } : {}),
    });
    if (service) return service;
    throw new BotAdminRequiredError(
      "remote",
      `当前远端项目 ${context.workspacePath} runtime 不可用，请发送 **/重连** 后重试。`,
    );
  }

  async function blockDisconnectedRemoteWorkspace(params: {
    message: BotInboundMessage;
    context: BotContextState;
    locale: Locale | undefined;
    requestedCommand: BotAuthorizedCommand;
  }): Promise<BotOutboundMessage[] | null> {
    if (
      !params.context.workspaceIdentity ||
      !requiresRemoteWorkspaceRuntime(params.requestedCommand)
    ) {
      return null;
    }
    if (await isRemoteWorkspaceConnected(params.context)) {
      ctx.state.adminAttention.clear(params.message.actor, params.context.group?.ownerId, "remote");
      return null;
    }
    // Bugfix: 普通消息、配置修改和权限响应不应该隐式改变远端连接状态。
    // 远端恢复只允许显式 /reconnect 触发，避免同一条消息有时执行、有时只是在后台打开连接。
    return [
      ctx.administratorReply(
        params.message.actor,
        { providerUserId: params.context.group?.ownerId },
        "remote",
        createOutbound(
          params.message.actor,
          msg(params.locale, "remoteDisconnected", {
            workspacePath: params.context.workspacePath,
          }),
        ),
      ),
    ];
  }

  async function normalizeWorkspaceRef(workspace: BotWorkspaceRef): Promise<BotWorkspaceRef> {
    if (!workspace.workspaceIdentity || !deps.remoteWorkspaceService?.resolveWorkspace)
      return workspace;
    const resolved = await deps.remoteWorkspaceService.resolveWorkspace({
      workspacePath: workspace.workspacePath,
      workspaceIdentity: workspace.workspaceIdentity,
    });
    if (
      !resolved ||
      (resolved.workspacePath === workspace.workspacePath &&
        resolved.workspaceIdentity === workspace.workspaceIdentity)
    )
      return workspace;
    return createWorkspaceRef(resolved.workspacePath, resolved.workspaceIdentity);
  }

  async function normalizeBotWorkspaceIdentities(bot: BotConfig): Promise<BotConfig> {
    // 只迁移 Host 已证明的远端 alias；未知 key 原样保留，绝不按相同路径扩大授权。
    const allowedWorkspaces = await Promise.all(
      bot.allowedWorkspaces.map(async (key) => {
        const parsed = parseRemoteWorkspaceIdentity(key);
        if (!parsed) return key;
        return (await normalizeWorkspaceRef(createWorkspaceRef(parsed.workspacePath, key))).id;
      }),
    );
    return { ...bot, allowedWorkspaces };
  }

  async function listWorkspaceRefs(
    _params: BotListWorkspaceRefsParams = {},
  ): Promise<BotWorkspaceRef[]> {
    return workspaceRefsFromCatalog(await readProjectCatalog(deps));
  }

  async function bindProject(
    workspace: BotWorkspaceRef,
  ): Promise<
    Pick<
      BotContextState,
      | "projectId"
      | "hostId"
      | "workspacePath"
      | "workspaceIdentity"
      | "workspaceId"
      | "additionalDirectories"
    >
  > {
    // 菜单只是展示快照。重新读取仍保留的项目，再由 owner 解析，迟到点击不能复活入口。
    const before = await readProjectCatalog(deps);
    const current = workspaceRefsFromCatalog(before).find((item) => item.id === workspace.id);
    if (!current?.projectId || !current.hostId)
      throw new Error("Bot project is no longer available");
    const execution = await deps.projectService.prepareSession({
      projectId: current.projectId,
      hostId: current.hostId,
    });
    const after = await readProjectCatalog(deps);
    const host = before.directory.hosts.find((item) => item.id === current.hostId);
    const retainedEntries = before.directory.entries.filter(
      (entry) =>
        entry.hostId === current.hostId &&
        (entry.projectId === current.projectId ||
          (entry.projectId === null &&
            entry.legacyWorkspace &&
            current.rootPaths?.includes(entry.legacyWorkspace.workspacePath))),
    );
    // 同一 ID 移除再添加也是新 admission；不能将旧 owner 的 prepare 结果保存为新绑定。
    if (
      !workspaceRefsFromCatalog(after).some((item) => item.id === current.id) ||
      (host &&
        (!after.directory.hosts.some(
          (item) => item.id === host.id && item.membershipId === host.membershipId,
        ) ||
          !retainedEntries.some((entry) =>
            after.directory.entries.some((item) => item.id === entry.id),
          )))
    )
      throw new Error("Bot project was removed during binding");
    return { ...execution, hostId: current.hostId, workspaceId: current.id };
  }

  function upgradeLegacyContext(
    context: BotContextState,
    catalog: ProjectCatalogSnapshot,
  ): BotContextState {
    const workspaces = workspaceRefsFromCatalog(catalog);
    const identity = context.workspaceIdentity;
    // 历史 canonical key 是执行身份，不能直接当作新 Source 的持库 host ID。
    const legacyHostId = catalog.directory.entries.find(
      (entry) =>
        entry.legacyWorkspace?.workspaceIdentity === identity &&
        entry.legacyWorkspace?.workspacePath === context.workspacePath,
    )?.hostId;
    const hostId = identity
      ? (legacyHostId ?? remoteHostIdFromWorkspaceIdentity(identity))
      : (deps.ownerHostId ?? "local");
    const candidates = workspaces.filter(
      (workspace) =>
        workspace.rootPaths?.includes(context.workspacePath) &&
        (identity
          ? workspace.hostId === hostId || workspace.workspaceIdentity === identity
          : !workspace.workspaceIdentity),
    );
    // 旧 path-only 远端只在唯一候选时补身份；已有 cwd 永远不跟随项目主要目录。
    const legacyRemote =
      !identity && candidates.length === 0
        ? workspaces.filter((workspace) => workspace.rootPaths?.includes(context.workspacePath))
        : [];
    const selected =
      candidates.length === 1
        ? candidates[0]
        : legacyRemote.length === 1
          ? legacyRemote[0]
          : undefined;
    const resolvedHostId = selected?.hostId ?? hostId ?? deps.ownerHostId ?? "local";
    const workspaceIdentity =
      identity ??
      (selected?.workspaceIdentity && selected.hostId
        ? buildRemoteHostWorkspaceIdentity(selected.hostId, context.workspacePath)
        : undefined);
    return {
      ...context,
      projectId: selected?.projectId ?? null,
      hostId: resolvedHostId,
      workspaceIdentity,
      workspaceId:
        selected?.id ??
        context.workspaceId ??
        getWorkspaceKey(context.workspacePath, workspaceIdentity),
      additionalDirectories: [],
    };
  }

  async function normalizeBotWorkspaceConfig(
    config: BotsConfigFile,
    bot: BotConfig,
    currentWorkspace?: BotWorkspaceRef,
  ): Promise<{
    config: BotsConfigFile;
    bot: BotConfig;
    user: BotConfig;
    workspaces: BotWorkspaceRef[];
  }> {
    const workspaces = await listWorkspaceRefs({ currentWorkspace });
    const nextAllowedWorkspaces = normalizeConfiguredAllowedWorkspaces(
      (await normalizeBotWorkspaceIdentities(bot)).allowedWorkspaces,
      workspaces,
    );
    const nextBot: BotConfig = {
      ...bot,
      // 旧路径授权只在项目候选唯一时交接；同 cwd 多项目不能扩大权限。
      allowedWorkspaces: nextAllowedWorkspaces,
    };
    const nextConfig: BotsConfigFile = {
      ...config,
      bots: config.bots.map((item) => (item.id === bot.id ? nextBot : item)),
    };
    const shouldWrite = nextBot.allowedWorkspaces.join("\n") !== bot.allowedWorkspaces.join("\n");
    if (shouldWrite) {
      await ctx.writeBotConfig(nextConfig);
    }
    return { config: nextConfig, bot: nextBot, user: nextBot, workspaces };
  }

  async function readTaskMeta(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">,
    taskId: string,
  ): Promise<ZCodeTaskMeta | null> {
    const zcodeTaskService = await resolveZCodeTaskServiceForContext(context);
    const tasks = await zcodeTaskService.listTasks({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
    });
    return tasks.find((task) => task.taskId === taskId) ?? null;
  }

  async function listContextTaskSelectionEntries(
    context: BotContextState,
    user: BotConfig,
  ): Promise<BotTaskSelectionEntry[]> {
    if (context.workspaceId && !isWorkspaceAllowed(context.workspaceId, user.allowedWorkspaces))
      return [];
    const tree = await deps.projectService.readTree({ hostId: context.hostId });
    const key = getWorkspaceKey(context.workspacePath, context.workspaceIdentity);
    return tree.tasks
      .filter(
        (task) =>
          task.projectId === (context.projectId ?? null) &&
          getWorkspaceKey(task.workspacePath, task.workspaceIdentity) === key,
      )
      .filter((task) => !context.group || context.group.taskIds.includes(task.taskId))
      .map((task) => ({
        task,
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      }));
  }

  function resolvePendingTaskSelectionEntry(
    actor: BotActor,
    value: string,
  ): BotTaskSelectionEntry | null {
    const actorContextKey = getActorContextKey(actor);
    const directEntry = ctx.state.pendingTaskSelectionsByContext.get(actorContextKey)?.get(value.trim());
    if (directEntry) {
      return directEntry;
    }
    const option = ctx.resolvePendingSelectionOption(actor, "task.set", value);
    if (!option) {
      return null;
    }
    return ctx.state.pendingTaskSelectionsByContext.get(actorContextKey)?.get(option.id) ?? null;
  }

  function resolvePendingWorkspaceSelectionEntry(
    actor: BotActor,
    value: string,
  ): BotWorkspaceSelectionEntry | null {
    const actorContextKey = getActorContextKey(actor);
    const directEntry = ctx.state.pendingWorkspaceSelectionsByContext.get(actorContextKey)?.get(value.trim());
    if (directEntry) {
      return directEntry;
    }
    const option = ctx.resolvePendingSelectionOption(actor, "workspace.set", value);
    if (!option) {
      return null;
    }
    return ctx.state.pendingWorkspaceSelectionsByContext.get(actorContextKey)?.get(option.id) ?? null;
  }

  async function readContextActiveTaskMeta(
    context: BotContextState,
  ): Promise<ZCodeTaskMeta | null> {
    if (!context.activeTaskId) {
      return null;
    }
    const listedTask = await readTaskMeta(context, context.activeTaskId).catch(() => null);
    if (listedTask) {
      return listedTask;
    }
    return (
      (
        await (
          await resolveZCodeTaskServiceForContext(context)
        )
          .getTaskSnapshot({
            taskId: context.activeTaskId,
            workspacePath: context.workspacePath,
            workspaceIdentity: context.workspaceIdentity,
          })
          .catch(() => null)
      )?.meta ?? null
    );
  }

  async function requireActiveTask(
    message: BotInboundMessage,
    auth: {
      context: BotContextState;
      locale: Locale | undefined;
    },
  ): Promise<
    | {
        ok: true;
        taskId: string;
        task: ZCodeTaskMeta;
        configOptions: ZCodeConfigOption[];
      }
    | { ok: false; reply: BotOutboundMessage[] }
  > {
    if (!auth.context.activeTaskId) {
      return {
        ok: false,
        reply: [createOutbound(message.actor, msg(auth.locale, "noActiveTask"))],
      };
    }
    const task = await readContextActiveTaskMeta(auth.context);
    if (!task) {
      return {
        ok: false,
        reply: [createOutbound(message.actor, msg(auth.locale, "noActiveTask"))],
      };
    }
    const configOptions = await ctx.listActiveTaskConfigOptions(
      auth.context,
      auth.context.activeTaskId,
    );
    return {
      ok: true,
      taskId: auth.context.activeTaskId,
      task,
      configOptions,
    };
  }

  async function broadcastTaskConfigSync(params: {
    context: BotContextState;
    taskId: string;
    task?: ZCodeTaskMeta | null;
    provider?: ZCodeProvider;
    configOptions?: ZCodeConfigOption[];
  }): Promise<void> {
    await ctx.broadcastTaskListChange(params.context, params.taskId, "updated", {
      ...(params.task ? { task: params.task } : {}),
      ...(params.provider ? { provider: params.provider } : {}),
      ...(params.configOptions ? { configOptions: params.configOptions } : {}),
    });
  }

  async function readTerminalTaskMeta(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">,
    taskId: string,
    eventType: "task_complete" | "task_error",
  ): Promise<ZCodeTaskMeta | null> {
    let latestTask = await readTaskMeta(context, taskId).catch(() => null);
    if (isTerminalTaskMeta(latestTask, eventType)) {
      return latestTask;
    }

    for (const retryDelayMs of BOT_TASK_META_RETRY_DELAYS_MS) {
      await delay(retryDelayMs);
      latestTask = await readTaskMeta(context, taskId).catch(() => latestTask);
      if (isTerminalTaskMeta(latestTask, eventType)) {
        return latestTask;
      }
    }

    return latestTask;
  }

  return {
    isRemoteWorkspaceConnected,
    reconnectRemoteWorkspaceForBot,
    resolveZCodeTaskServiceForContext,
    resolveModelSelectionServiceForContext,
    blockDisconnectedRemoteWorkspace,
    normalizeWorkspaceRef,
    normalizeBotWorkspaceIdentities,
    listWorkspaceRefs,
    bindProject,
    upgradeLegacyContext,
    normalizeBotWorkspaceConfig,
    readTaskMeta,
    listContextTaskSelectionEntries,
    resolvePendingTaskSelectionEntry,
    resolvePendingWorkspaceSelectionEntry,
    readContextActiveTaskMeta,
    requireActiveTask,
    broadcastTaskConfigSync,
    readTerminalTaskMeta,
  };
}
