import {
  type SessionLifecycleSnapshot,
  offPeakControlParamsSchema,
  offPeakControlResultSchema,
  type OffPeakControlParams,
  type LocalTtftFacts,
  resolveWorkspaceKey,
  zcodeProtocolMethods,
  zcodeSessionCloseResultSchema,
} from "@zcode/shared";
import type {
  IZCodeAgentService,
  ZCodeAgentRuntimeExitedEvent,
  ZCodeAgentRuntimeLifecycleEvent,
  ZCodeAgentWorkspaceTarget,
  ZCodeAgentConversationResyncParams,
  ZCodeAgentConversationUnsubscribeParams,
  ZCodeAgentSessionsIndexSubscribeParams,
  ZCodeAgentWorkspaceConfigSubscribeParams,
} from "../zcodeAgent.js";
import {
  sessionsIndexTopic,
  sessionsIndexReconcileResultSchema,
  MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE,
  V4_METHODS,
  v4SessionsIndexSubscribeResultSchema,
  v4WorkspaceConfigSubscribeResultSchema,
  workspaceConfigTopic,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import { logger } from "./constants.js";
import type { ZCodeAgentServiceContext } from "./types.js";
import { supportsLegacyRemoteTaskAllowlist, buildWorkspaceRef } from "./helpers.js";
import type { V4SubscriptionRoutes } from "./v4SubscriptionRoutes.js";
import type { EventRouting } from "./eventRouting.js";
import type { ClientLifecycle } from "./clientLifecycle.js";

export function createV4SubscriptionAndLifecycleMethods(
  ctx: ZCodeAgentServiceContext,
  eventRouting: EventRouting,
  v4Routes: V4SubscriptionRoutes,
  clientLifecycle: ClientLifecycle,
) {
  const { processManager, pluginProcessManager, mcpStatusProcessManager, automationRepo, automationTaskIndexRepo, cuaOperationTurnTracker, contextComposition, pluginHostQueries } = ctx;
  const { sessionLifecycleEmitter, localTtftFactsEmitter, remoteConversationTelemetryEmitter, remoteConversationTelemetry, pluginUiToolResultEmitter, cuaPermissionObservationEmitter, processResourceSampleEmitter, toolExecResourceEmitter, mcpResourceSamplesEmitter, mcpTelemetryEmitter, pluginStartupDegradedEmitter, clientSessions, activeClientsByWorkspaceKey, worktreeCwdClients, extensionInputSourceClients, conversationQuoteCommentClients } = ctx.state;
  const { cancelWaitingWorkspaceStartup, invalidateWorkspaceClient, getConversationFrameEmitter, getConversationTelemetryFactEmitter, getOffPeakLifecycleEmitter, getSessionsIndexFrameEmitter, getWorkspaceConfigFrameEmitter, disposeLocalState } = eventRouting;
  const { v4ConnectionIdFor, resolveV4Connection, rememberV4SubscriptionRoute, clearV4SubscriptionRoutes } = v4Routes;
  const { getClient, getReadOnlyClient, unsubscribeV4Route, resyncV4Route } = clientLifecycle;

  return {
    async getSessionLifecycle(params) {
      const client = await getReadOnlyClient(params);
      try {
        return await client.sessionLifecycle.getState(params.sessionId);
      } catch (error) {
        // 较旧 CLI 尚无该协议；只对 method-not-found 回落旧订阅，不吞掉断线或真实初始化错误。
        if (error instanceof Error && "code" in error && error.code === -32601) return null;
        throw error;
      }
    },
    async ensureSessionReady(params) {
      const client = await getClient(params);
      await client.sessionLifecycle.ensureReady(params.sessionId, buildWorkspaceRef(params));
    },
    async stopSessionRuntime(params) {
      const client = await getClient(params);
      await client.sessionLifecycle.stop(params.sessionId);
    },
    async restartSessionRuntime(params) {
      const client = await getClient(params);
      try {
        await client.sessionLifecycle.restart(params.sessionId, buildWorkspaceRef(params));
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === -32601)
          throw new Error("fault.sessionLifecycle.unsupported", { cause: error });
        throw error;
      }
    },
    onDynamicSessionLifecycle(params) {
      return (listener: (snapshot: SessionLifecycleSnapshot) => void) =>
        sessionLifecycleEmitter.event((event) => {
          if (event.workspaceKey === resolveWorkspaceKey(params)) listener(event.snapshot);
        });
    },
    onDynamicConversationFrame(params: ZCodeAgentWorkspaceTarget) {
      return getConversationFrameEmitter(params).event;
    },

    onDynamicLocalTtftFacts(params: ZCodeAgentWorkspaceTarget) {
      return (listener: (facts: LocalTtftFacts) => void) =>
        localTtftFactsEmitter.event((event) => {
          if (event.workspaceKey === resolveWorkspaceKey(params)) listener(event.facts);
        });
    },
    onDynamicRemoteConversationTelemetry() {
      return remoteConversationTelemetryEmitter.event;
    },
    onDynamicConversationTelemetryFact(params: ZCodeAgentWorkspaceTarget) {
      return getConversationTelemetryFactEmitter(params).event;
    },
    getContextComposition: (params) => contextComposition.getContextComposition(params),
    getPluginMentionItems: (params) => pluginHostQueries.getPluginMentionItems(params),
    onDynamicContextCompositionChanged: (target) => contextComposition.onDidChange(target),
    onDynamicModelRequestMetrics: (target) => contextComposition.onModelRequestMetrics(target),
    onDynamicOffPeakLifecycle(params: ZCodeAgentWorkspaceTarget) {
      return getOffPeakLifecycleEmitter(params).event;
    },
    async controlOffPeakExecutionV4(
      params: ZCodeAgentWorkspaceTarget & { control: OffPeakControlParams },
    ) {
      const control = offPeakControlParamsSchema.parse(params.control);
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(V4_METHODS.offPeakControl, control, offPeakControlResultSchema);
    },

    onDynamicPluginUiToolResult() {
      return pluginUiToolResultEmitter.event;
    },
    onDynamicCuaPermissionObservation() {
      return cuaPermissionObservationEmitter.event;
    },

    // ── sessions-index 通道（列表活性）：复用 conversationSubscribe RPC，
    // 按 topic 前缀由 CLI server 分派 ──

    async reconcileSessionsIndexV4(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        V4_METHODS.sessionsIndexReconcile,
        { workspaceId: resolveWorkspaceKey(params), sessionIds: params.sessionIds },
        sessionsIndexReconcileResultSchema,
      );
    },

    async subscribeSessionsIndexV4(params: ZCodeAgentSessionsIndexSubscribeParams) {
      // 侧栏会同时登记所有 restored workspace。被动订阅若使用启动型 client，
      // workspace 数量会直接放大成 CLI 数量；existing-only 缺 runtime 时只进入 dormant。
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const connection = resolveV4Connection(params, v4ConnectionIdFor(params.subscriberScope));
      const topic = sessionsIndexTopic(resolveWorkspaceKey(params));
      // 3.3.6 的 CLI session 未写 remote workspace_id，但同版本 host task index
      // 已按完整 identity 隔离。升级时必须用当前 workspaceKey 下的 taskId 作归属证明；
      // 禁止只把 workspacePath 传给 CLI，否则同路径不同 SSH/WSL authority 会互相认领历史。
      let legacyTaskIds: string[] = [];
      if (supportsLegacyRemoteTaskAllowlist(params.workspaceIdentity)) {
        try {
          legacyTaskIds = (
            await automationTaskIndexRepo.listTaskMetas({
              workspacePath: params.workspacePath,
              workspaceIdentity: params.workspaceIdentity,
              provider: "glm",
            })
          )
            .slice(0, MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE)
            .map((task) => task.taskId);
        } catch (error) {
          // 归属证明只用于升级迁移；task index 不可用时仍要让已有完整
          // identity 的 3.4 会话走严格查询，不能让兼容读取故障变成整个列表不可用。
          logger.warn(undefined, "读取远端历史任务归属证明失败，继续按严格 identity 订阅", {
            error: error instanceof Error ? error.message : String(error),
            event: "sessions_index.legacy_remote_allowlist_read_failed",
            workspaceIdentity: params.workspaceIdentity,
            workspacePath: params.workspacePath,
          });
        }
      }
      // worktree 任务的 cwd 不是 workspace 目录，CLI 按 directory 冷扫描看不到它们；从 tasks-index
      // 精确提供 id（docs/git/worktree.md §6.6.2）。本地与远程相同（§3.13）。读取失败只影响这些任务的摘要。
      let worktreeSessionIds: string[] = [];
      if (!params.remoteSessionId) {
        try {
          worktreeSessionIds = (
            await automationTaskIndexRepo.listTaskMetas({
              workspacePath: params.workspacePath,
              ...(params.workspaceIdentity?.trim()
                ? { workspaceIdentity: params.workspaceIdentity.trim() }
                : {}),
              provider: "glm",
            })
          )
            .filter((task) => Boolean(task.worktreeRoot))
            .slice(0, MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE)
            .map((task) => task.taskId);
        } catch (error) {
          logger.warn(
            undefined,
            "读取 worktree 任务列表失败，sessions-index 不含这些任务的冷摘要",
            {
              error: error instanceof Error ? error.message : String(error),
              event: "sessions_index.worktree_task_ids_read_failed",
              workspacePath: params.workspacePath,
            },
          );
        }
      }
      const result = await client.request(
        V4_METHODS.conversationSubscribe,
        {
          topic,
          connectionId: connection.connectionId,
          clientMode: connection.clientMode,
          ...(legacyTaskIds.length > 0 ? { legacyTaskIds } : {}),
          ...(worktreeSessionIds.length > 0 ? { worktreeSessionIds } : {}),
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        },
        v4SessionsIndexSubscribeResultSchema,
      );
      rememberV4SubscriptionRoute(
        params,
        topic,
        result.ack.subscriptionId,
        connection.connectionId,
      );
      return result;
    },

    async unsubscribeSessionsIndexV4(params: ZCodeAgentConversationUnsubscribeParams) {
      await unsubscribeV4Route(params, "sessions-index/");
    },

    async resyncSessionsIndexV4(params: ZCodeAgentConversationResyncParams) {
      return resyncV4Route(params, "sessions-index/");
    },

    onDynamicSessionsIndexFrame(params: ZCodeAgentWorkspaceTarget) {
      return getSessionsIndexFrameEmitter(params).event;
    },

    // ── workspace-config 通道（配置目录活性）：复用 conversationSubscribe RPC，
    // 按 topic 前缀由 CLI server 分派 ──

    async subscribeWorkspaceConfigV4(params: ZCodeAgentWorkspaceConfigSubscribeParams) {
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const connection = resolveV4Connection(params, v4ConnectionIdFor(params.subscriberScope));
      const topic = workspaceConfigTopic(resolveWorkspaceKey(params));
      const result = await client.request(
        V4_METHODS.conversationSubscribe,
        {
          topic,
          connectionId: connection.connectionId,
          clientMode: connection.clientMode,
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        },
        v4WorkspaceConfigSubscribeResultSchema,
      );
      rememberV4SubscriptionRoute(
        params,
        topic,
        result.ack.subscriptionId,
        connection.connectionId,
      );
      return result;
    },

    async unsubscribeWorkspaceConfigV4(params: ZCodeAgentConversationUnsubscribeParams) {
      await unsubscribeV4Route(params, "workspace-config/");
    },

    async resyncWorkspaceConfigV4(params: ZCodeAgentConversationResyncParams) {
      return resyncV4Route(params, "workspace-config/");
    },

    onDynamicWorkspaceConfigFrame(params: ZCodeAgentWorkspaceTarget) {
      return getWorkspaceConfigFrameEmitter(params).event;
    },

    onDynamicProcessResourceSample() {
      return processResourceSampleEmitter.event;
    },

    onDynamicToolExecResource() {
      return toolExecResourceEmitter.event;
    },
    onDynamicMcpResourceSamples() {
      return mcpResourceSamplesEmitter.event;
    },

    onDynamicMcpTelemetry() {
      return mcpTelemetryEmitter.event;
    },
    onDynamicPluginStartupDegraded(params: ZCodeAgentWorkspaceTarget) {
      return (listener) => {
        const key = resolveWorkspaceKey(params);
        let seen: ZCodeProtocolClient | undefined;
        const accept = (client: ZCodeProtocolClient) => {
          if (client.isDisposed || !client.pluginStartupDegraded || seen === client) return;
          seen = client;
          listener();
        };
        const disposable = pluginStartupDegradedEmitter.event((event) => {
          if (event.workspaceKey === key) accept(event.client);
        });
        // 先订阅再回放，覆盖预热早于 UI 挂载和手机晚接入；只读取当前工作区进程。
        for (const runtime of processManager.listManagedProcesses()) {
          if (resolveWorkspaceKey(runtime) === key) accept(runtime.client);
        }
        return disposable;
      };
    },

    // （CLI 重连重订）：进程换代直通 process manager；v4 订阅方（task-index
    // syncer 等）据此重发 subscribe——订阅活在 CLI 进程内存，换代即静默失活。
    onAgentRuntimeRestarted(listener) {
      return processManager.onRuntimeRestarted(listener);
    },

    onAgentRuntimeLifecycle(listener: (event: ZCodeAgentRuntimeLifecycleEvent) => void) {
      return processManager.onRuntimeLifecycle(listener);
    },

    onAgentRuntimeExited(listener: (event: ZCodeAgentRuntimeExitedEvent) => void) {
      return processManager.onRuntimeExited(listener);
    },

    async disposeWorkspace(params): Promise<void> {
      const workspaces = processManager.getRuntimeWorkspaces(params);
      if (params.releasePreparation && processManager.isSharedRuntime(params)) {
        cancelWaitingWorkspaceStartup(resolveWorkspaceKey(params));
        const client = processManager.getExistingClient(params);
        if (client) {
          for (const [sessionId, key] of clientSessions.get(client) ?? []) {
            if (key !== resolveWorkspaceKey(params)) continue;
            await client.request(
              zcodeProtocolMethods.sessionClose,
              { sessionId, expectedPersistence: "deferred" },
              zcodeSessionCloseResultSchema,
              { invalidateConnectionOnTimeout: false },
            );
          }
        }
        return;
      }
      for (const target of workspaces.length ? workspaces : [params]) {
        const workspaceKey = resolveWorkspaceKey(target);
        // 释放不仅要终止当前进程，还要让已排队的 provider-ready continuation 失效；
        // 否则它会在 dispose 完成后把同一个 workspace 的 Agent 再次启动。
        cancelWaitingWorkspaceStartup(workspaceKey);
        clearV4SubscriptionRoutes(workspaceKey);
        cuaOperationTurnTracker?.clearWorkspaceKey(workspaceKey);
        const active = activeClientsByWorkspaceKey.get(workspaceKey);
        if (active) {
          invalidateWorkspaceClient(workspaceKey, active.client);
        }
        // 该入口被 restartWorkspaceProcess 用作 runtime invalidation，并非
        // workspace/service 真 teardown。销毁 workspace emitter 会让既有 UI/task-index
        // listener 永久绑在死对象上；emitters 只由 disposeLocalState/disposeAll 释放。
        remoteConversationTelemetry.get(workspaceKey)?.dispose();
        remoteConversationTelemetry.delete(workspaceKey);
      }
      await processManager.disposeWorkspace(params);
    },

    async supportsWorktreeCwd(target) {
      // 能力集合在 getClient 的启动屏障内写入，这里读到的是本次连接协商后的结果。
      const client = await getClient(target);
      return worktreeCwdClients.has(client);
    },

    async supportsExtensionInputSource(target) {
      // 与 supportsWorktreeCwd 同一启动屏障；CLI 换代后 getClient 返回新连接，结果随之重算。
      const client = await getClient(target);
      return extensionInputSourceClients.has(client);
    },

    async supportsConversationQuoteComment(target) {
      // 与 worktreeCwd 相同：能力集合在 getClient 的启动屏障内写入。
      const client = await getClient(target);
      return conversationQuoteCommentClients.has(client);
    },

    disposeAll(): void {
      processManager.disposeAll();
      pluginProcessManager.disposeAll();
      mcpStatusProcessManager.disposeAll();
      // automation 专用的 AutomationRepo / TaskIndexRepo 各持 tasks-index.sqlite
      // 连接句柄，dispose 后必须收口，否则 Windows 上句柄悬着（临时目录清理撞 EBUSY）
      automationRepo.close();
      automationTaskIndexRepo.close();
      disposeLocalState();
    },

    async disposeAllAndWait(): Promise<void> {
      await Promise.all([
        processManager.disposeAllAndWait(),
        pluginProcessManager.disposeAllAndWait(),
        mcpStatusProcessManager.disposeAllAndWait(),
      ]);
      automationRepo.close();
      automationTaskIndexRepo.close();
      disposeLocalState();
    },
  } satisfies Partial<IZCodeAgentService & { disposeAllAndWait(): Promise<void> }>;
}
