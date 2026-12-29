import {
  supportsHistoryFirst,
  supportsPluginDiscoveryUi,
  ensureGenUiContextSupport,
  supportsHighspeedCardOwner,
  ensureIndependentPlanSupport,
} from "../independentPlanSupport.js";
import { resolveWorkspaceKey } from "@zcode/shared";
import { mergeAutomationMutationToolDenylist, mergeOffPeakMutationToolDenylist } from "#src/zcode-agent/automationToolPolicy.js";
import type {
  IZCodeAgentService,
  ZCodeAgentConversationCommandParams,
  ZCodeAgentCommandsQueryParams,
  ZCodeAgentConversationResyncParams,
  ZCodeAgentConversationSubscribeParams,
  ZCodeAgentConversationUnsubscribeParams,
  ZCodeAgentConnectionFlowParams,
} from "../zcodeAgent.js";
import {
  V4_WIRE_PROTOCOL_VERSION,
  clientHelloSchema,
  commandAckSchema,
  commandPayloadSchemas,
  commandsQueryParamsSchema,
  commandsQueryResultSchema,
  conversationTopic,
  V4_METHODS,
  v4ConnectionFlowResultSchema,
  v4ConversationSubscribeResultSchema,
  type CommandAck,
  type CommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import { readTrustedZCodeAgentV4Connection } from "../zcodeAgentConnectionScope.js";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import { collectBrowserAmbientContext } from "../zcodeAgentBrowserAmbientContext.js";
import { logger } from "./constants.js";
import type { ZCodeAgentServiceContext } from "./types.js";
import {
  buildWorkspaceRef,
  coldResumeWorkspace,
  requiresProviderRegistryRefresh,
  isHostWorktreeCommand,
  assertNoHostOnlyWorktreeFields,
} from "./helpers.js";
import type { V4SubscriptionRoutes } from "./v4SubscriptionRoutes.js";
import type { EventRouting } from "./eventRouting.js";
import type { AuthAndPreferences } from "./authAndPreferences.js";
import type { ClientLifecycle } from "./clientLifecycle.js";

export function createV4ConversationMethods(
  ctx: ZCodeAgentServiceContext,
  eventRouting: EventRouting,
  v4Routes: V4SubscriptionRoutes,
  authAndPrefs: AuthAndPreferences,
  clientLifecycle: ClientLifecycle,
) {
  const { options, processManager, automationTaskIndexRepo, state } = ctx;
  const { v4ConnectionId } = ctx.state;
  const { rememberClientTarget } = eventRouting;
  const { resolveV4Connection, rememberV4SubscriptionRoute } = v4Routes;
  const { ensureAccountProviderConfigSynced, isOffPeakToolSupported, resolveDynamicWorkflowSessionFlags } = authAndPrefs;
  const { readSessionDirectories, getClient, getReadOnlyClient, unsubscribeV4Route, resyncV4Route } = clientLifecycle;

  async function buildConversationCommandEnvelope(
    params: ZCodeAgentConversationCommandParams,
    client: ZCodeProtocolClient,
  ): Promise<CommandEnvelope> {
    const envelope = params.envelope;
    // cwd / worktreeCreation / targetCwd 只允许 Host 的 worktree 服务设置（docs/git/worktree.md §5.1）：
    // 渲染进程与手机经 RPC 传来的 JSON 无法携带 Symbol 键，因此不能伪造。
    if (!isHostWorktreeCommand(params)) assertNoHostOnlyWorktreeFields(envelope);
    if (envelope.type === "createSession") {
      const { dynamicWorkflowEnabled, dynamicWorkflowMode } =
        await resolveDynamicWorkflowSessionFlags(client);
      const payload = commandPayloadSchemas.createSession.parse(envelope.payload);
      if (params.projectId !== undefined && !options?.prepareSessionCreation)
        throw new Error("project.creation-unavailable");
      // 旧请求缺少 ID，必须由持库 Host 原子分配并记住；CLI 去重发生在预留之后。
      const prepared = await options?.prepareSessionCreation?.({
        ...params,
        sessionId: payload.sessionId,
        projectId: params.projectId ?? null,
        creationCommand: { clientId: envelope.clientId, commandId: envelope.commandId },
        additionalDirectories: payload.additionalDirectories,
      });
      const sessionId = prepared?.sessionId ?? payload.sessionId;
      const additionalDirectories =
        prepared?.additionalDirectories ?? payload.additionalDirectories;
      const offPeakToolEnabled = isOffPeakToolSupported(params);
      return {
        ...envelope,
        payload: {
          ...payload,
          ...(dynamicWorkflowEnabled ? { dynamicWorkflowEnabled: true, dynamicWorkflowMode } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
          ...(offPeakToolEnabled ? { offPeakToolEnabled: true } : {}),
        },
      };
    }
    if (envelope.type !== "sendText") return envelope;

    const payload = commandPayloadSchemas.sendText.parse(envelope.payload);
    // 读取持久化 cronAutomationId 后不能把整个绑定会话永久视为 automation
    // 执行上下文。用户后续主动输入也因此丢失 CronUpdate/CronDelete。这里只认 Host 调度器在
    // 本轮 payload 显式注入的身份；runId/inputId 是追踪字段，CLI 不得用它恢复授权身份。
    if (payload.automationId) {
      // desktop continuous 的 automation 派发不一定经过 task adapter；在协议信封处合并本轮
      // denylist，且不覆盖调用方已有策略。
      return {
        ...envelope,
        payload: {
          ...payload,
          toolDisallowlist: mergeAutomationMutationToolDenylist(payload.toolDisallowlist ?? []),
        },
      };
    }
    if (payload.offPeakTaskId) {
      // 闲时派发轮同型纵深——只 deny OffPeakCreate（OffPeakList 只读保留）。
      return {
        ...envelope,
        payload: {
          ...payload,
          toolDisallowlist: mergeOffPeakMutationToolDenylist(payload.toolDisallowlist ?? []),
        },
      };
    }
    return envelope;
  }

  return {
    async helloConversationV4() {
      return {
        kind: "hello" as const,
        protocolVersion: V4_WIRE_PROTOCOL_VERSION,
        connectionId: v4ConnectionId,
        clientMode: "desktop-continuous" as const,
        deliveryProfile: "continuous" as const,
        serverTime: Date.now(),
        capabilities: {
          nativeDialogs: true,
          localTerminal: true,
          binaryFrames: false,
          compression: "none" as const,
          workspaceHookReview: true,
          independentPlanState: true,
          genUiContext: true,
          // 与 connection scope 的 hello 同一份能力集：直连 base service 的宿主内部消费者
          // 也能收到 `workflowRun.*` 增量（是否真收由它自己的 clientHello 决定）。
          workflowRunDeltas: true,
          historyFirst: true,
          residentRowsRange: true,
        },
        auth: {},
      };
    },

    async initializeConversationV4(rawClientHello) {
      clientHelloSchema.parse(rawClientHello);
    },

    async setConnectionFlowStateV4(params: ZCodeAgentConnectionFlowParams) {
      const trusted = readTrustedZCodeAgentV4Connection(params);
      if (!trusted) throw new Error("fault.connection.flowControlUntrusted");
      const client = await getReadOnlyClient(params);
      await client.request(
        V4_METHODS.connectionFlow,
        { connectionId: trusted.connectionId, state: params.state },
        v4ConnectionFlowResultSchema,
      );
    },

    async subscribeConversationV4(params: ZCodeAgentConversationSubscribeParams) {
      const subscribeStartedAt = performance.now();
      const existingClient = processManager.getExistingClient(params);
      const cliProcessState: "reused" | "spawned" =
        existingClient && !existingClient.isDisposed ? "reused" : "spawned";
      const cliBootstrapStartedAt = performance.now();
      // 历史 topic 是任务列表点击后的只读事实源。provider/model 未配置时若复用
      // 模型执行门禁，列表虽然能出现但点击后仍无法打开；订阅只启动 CLI，不提升写能力。
      const client = await getReadOnlyClient(params);
      const cliBootstrapMs =
        cliProcessState === "spawned"
          ? Math.max(0, Math.round(performance.now() - cliBootstrapStartedAt))
          : undefined;
      // conversation 冷订阅会在 CLI 内部直接恢复历史 Session 并立即发布首帧。
      // 若 Account Config 尚未到达，首帧会先按缺少 Account Overlay 的 Registry 解析；这里只建立
      // Account Config 顺序屏障，不提升模型执行权限。ZCode Built-in / Personal 仍由 Worker 维护。
      const providerRegistryStartedAt = performance.now();
      await ensureAccountProviderConfigSynced({
        client,
        reason: "conversation_subscribe",
        workspace: params,
        refreshRegistry: true,
      });
      const providerRegistrySyncMs = Math.max(
        0,
        Math.round(performance.now() - providerRegistryStartedAt),
      );
      const connection = resolveV4Connection(params);
      const historyFirst = connection.historyFirst === true && (await supportsHistoryFirst(client));
      const topic = conversationTopic(params.sessionId);
      const taskMetaStartedAt = performance.now();
      const resumeThoughtLevel = await automationTaskIndexRepo
        .getTaskMeta({
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
          taskId: params.sessionId,
        })
        .then((meta) => meta?.thoughtLevel?.trim() || undefined)
        .catch((error) => {
          // desktop-continuous 的 V4 冷订阅绕过 task adapter，旧 session 没有
          // Agent durable selection 时也就丢了 task-local thought。索引读取失败仍允许只读恢复。
          logger.warn(undefined, "读取 V4 cold resume thought hint 失败，继续无 hint 订阅", {
            error: error instanceof Error ? error.message : String(error),
            event: "v4.conversation.subscribe.resume_thought_hint_failed",
            sessionId: params.sessionId,
            workspaceIdentity: params.workspaceIdentity ?? null,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          return undefined;
        });
      const additionalDirectories = await readSessionDirectories(client, params);
      const taskMetaReadMs = Math.max(0, Math.round(performance.now() - taskMetaStartedAt));
      const cliRequestStartedAt = performance.now();
      const result = await client.request(
        V4_METHODS.conversationSubscribe,
        {
          topic,
          connectionId: connection.connectionId,
          clientMode: connection.clientMode,
          // 与 clientMode 同族的可信位（10 §3.1）：只由这里从连接的 clientHello 注入。
          // 缺席即 CLI 按旧消费者发整键 patch，并先裁到旧界——重订阅、recovery、手机
          // relay attachment 都走这一条 subscribe，所以这一处写全即可。
          ...(connection.workflowRunDeltas === true ? { workflowRunDeltas: true } : {}),
          ...(connection.pluginDiscoveryUi && (await supportsPluginDiscoveryUi(client))
            ? { pluginDiscoveryUi: true }
            : {}),
          ...(historyFirst
            ? {
                historyFirst: true,
                ...(params.retryInitialization
                  ? { retryInitialization: params.retryInitialization }
                  : {}),
              }
            : {}),
          // Bug 根因：冷订阅过去只传 sessionId，CLI 只能从历史 session.path 反推
          // workspace 身份；该路径已可能被 path.resolve 改写。当前 attachment 才是权威来源。
          workspace: buildWorkspaceRef(params),
          ...(resumeThoughtLevel ? { resumeThoughtLevel } : {}),
          ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        },
        v4ConversationSubscribeResultSchema,
      );
      const cliRequestMs = Math.max(0, Math.round(performance.now() - cliRequestStartedAt));
      const hostPrepareMs = Math.max(0, Math.round(cliRequestStartedAt - subscribeStartedAt));
      const openTiming = {
        ...(result.ack.openTiming ? result.ack.openTiming : {}),
        version: 1 as const,
        hostPrepareMs,
        ...(cliBootstrapMs !== undefined ? { cliBootstrapMs } : {}),
        cliProcessState,
        providerRegistrySyncMs,
        taskMetaReadMs,
        cliRequestMs,
      };
      rememberV4SubscriptionRoute(
        params,
        topic,
        result.ack.subscriptionId,
        connection.connectionId,
      );
      return {
        ...result,
        ack: {
          ...result.ack,
          openTiming,
        },
      };
    },

    async unsubscribeConversationV4(params: ZCodeAgentConversationUnsubscribeParams) {
      await unsubscribeV4Route(params, "conversation/");
    },

    async resyncConversationV4(params: ZCodeAgentConversationResyncParams) {
      return resyncV4Route(params, "conversation/");
    },

    async sendConversationCommandV4(params: ZCodeAgentConversationCommandParams) {
      const ttft =
        !params.workspaceIdentity?.trim() &&
        !params.remoteSessionId &&
        (readTrustedZCodeAgentV4Connection(params)?.clientMode ??
          params.clientMode ??
          "desktop-continuous") === "desktop-continuous"
          ? params.envelope.ttft
          : undefined;
      const logStage = (phase: string, status: string, at: number, durationMs?: number) => {
        if (!ttft) return;
        try {
          logger.info(undefined, "[ttft]", {
            event: "ttft.phase",
            observationId: ttft.observationId,
            commandId: params.envelope.commandId,
            sessionId: params.envelope.sessionId,
            phase,
            status,
            source: "host",
            at,
            durationMs,
            pid: process.pid,
          });
        } catch {
          /* 观测失败不改变命令裁决。 */
        }
      };
      const measure = async <T>(phase: string, operation: () => Promise<T>): Promise<T> => {
        if (!ttft) return operation();
        const start = performance.timeOrigin + performance.now();
        logStage(phase, "started", start);
        try {
          const result = await operation();
          const end = performance.timeOrigin + performance.now();
          logStage(phase, "completed", end, end - start);
          return result;
        } catch (error) {
          const end = performance.timeOrigin + performance.now();
          logStage(phase, "failed", end, end - start);
          throw error;
        }
      };
      const client = await measure("host.runtime", () => getClient(params));
      // 新 Host 可能连接旧 CLI；先检查执行端，避免 z.object 静默丢弃状态后仍执行用户输入。
      const genUiContext = (params.envelope.payload as { genUiContext?: unknown } | null)
        ?.genUiContext;
      if (
        params.envelope.type === "sendText" &&
        Array.isArray(genUiContext) &&
        genUiContext.length > 0
      ) {
        await ensureGenUiContextSupport(client);
      }
      const planPayload = params.envelope.payload as {
        planEnabled?: boolean;
        config?: { planEnabled?: boolean };
        firstInput?: { planEnabled?: boolean };
      };
      if (
        planPayload.planEnabled ||
        planPayload.config?.planEnabled ||
        planPayload.firstInput?.planEnabled
      ) {
        await measure("host.plan_support", () => ensureIndependentPlanSupport(client));
      }
      // RPC facade 会清掉调用方可伪造的顶层 clientMode，再用 trusted carrier 注入 host
      // 真值；host 内部 adapter 直调仍兼容显式 clientMode。
      const commandClientMode =
        readTrustedZCodeAgentV4Connection(params)?.clientMode ??
        params.clientMode ??
        "desktop-continuous";
      let envelope = {
        ...(await measure("host.envelope", () => buildConversationCommandEnvelope(params, client))),
        inputOrigin:
          commandClientMode === "web-remote-replayable"
            ? ("mobile" as const)
            : ("desktop" as const),
      };
      // 来自 UI 的同名字段永远不是授权；relay 透传的是下游握手。旧 CLI 严格校验，缺席比发送 false 安全。
      delete envelope.pluginDiscoveryUi;
      if (
        envelope.type === "createSession" &&
        envelope.payload &&
        typeof envelope.payload === "object"
      ) {
        const { pluginDiscoveryToolEnabled: _untrusted, ...payload } = envelope.payload as Record<
          string,
          unknown
        >;
        envelope.payload = payload;
      }
      if (
        readTrustedZCodeAgentV4Connection(params)?.pluginDiscoveryUi &&
        (await supportsPluginDiscoveryUi(client))
      ) {
        // 偏好控制下一次输入的工具面；已展示的确认卡片仍可完成或跳过，避免关开关后卡住旧轮。
        if (
          state.latestAppRuntimePreferences?.pluginAutoRecommendationEnabled === true ||
          envelope.type === "resolveInteraction"
        ) {
          envelope.pluginDiscoveryUi = true;
        }
      }
      const highspeedPayload = envelope.payload as { highspeedMeta?: { ownerKey?: string } };
      if (highspeedPayload.highspeedMeta?.ownerKey && !(await supportsHighspeedCardOwner(client))) {
        // 旧执行端strict schema会拒绝新字段；只剥离归属，不改变本轮发送和加速材料。
        const { ownerKey: _ownerKey, ...legacyMeta } = highspeedPayload.highspeedMeta;
        envelope = { ...envelope, payload: { ...highspeedPayload, highspeedMeta: legacyMeta } };
      }
      if (requiresProviderRegistryRefresh(envelope.type)) {
        await measure("host.provider_sync", () =>
          ensureAccountProviderConfigSynced({
            client,
            reason: "v4_command",
            workspace: params,
            refreshRegistry: true,
          }),
        );
      }
      // TTFT 首版只允许可信桌面本地 continuous，手机/远端透传不能开启本地观测。
      if (
        commandClientMode !== "desktop-continuous" ||
        params.workspaceIdentity?.trim() ||
        params.remoteSessionId
      ) {
        const { ttft: _ttft, ...withoutTtft } = envelope;
        envelope = withoutTtft;
      }
      if (envelope.type === "sendText" && envelope.sessionId) {
        const sessionId = envelope.sessionId;
        const payload = {
          ...commandPayloadSchemas.sendText.parse(envelope.payload),
          inputOrigin:
            commandClientMode === "web-remote-replayable"
              ? ("mobile" as const)
              : ("desktop" as const),
        };
        envelope = { ...envelope, payload };
        const browserAmbientContext = await measure("host.browser_context", () =>
          collectBrowserAmbientContext(options?.browserControlExecutor, {
            sessionId,
            workspacePath: params.workspacePath,
            ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
            ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
            clientMode: commandClientMode,
          }),
        );
        if (browserAmbientContext) {
          envelope = {
            ...envelope,
            payload: { ...payload, browserAmbientContext },
          };
        }
      }
      if (envelope.type === "createSession") {
        const payload = commandPayloadSchemas.createSession.parse(envelope.payload);
        if (payload.sessionId) rememberClientTarget(client, params, payload.sessionId);
      }
      envelope = { ...envelope, ...coldResumeWorkspace(params) };
      // ACK 往返可与执行重叠，诊断单列，不能与六个 TTFT 主阶段相加。
      const ack: CommandAck = await measure("host.cli_ack", () =>
        client.request(V4_METHODS.command, envelope, commandAckSchema),
      );
      if (
        envelope.type === "forkAssistant" &&
        envelope.sessionId &&
        // fork 到新 worktree 已由 Host 在发送前预留目标 cwd；ACK 不能再按父目录继承并覆盖它。
        !commandPayloadSchemas.forkAssistant.parse(envelope.payload).targetCwd &&
        (ack.status === "accepted" || ack.status === "duplicate") &&
        ack.result?.type === "forkAssistant"
      ) {
        // 正文提交不代表 Host 组织态已写入；等待归属交接再允许界面立即打开，失败可重放同一 ACK。
        await options?.prepareForkCreation?.({
          ...params,
          sessionId: ack.result.sessionId,
          parentSessionId: envelope.sessionId,
        });
      }
      // Prompt command 在 committed TurnStarted 或 committed WorkspaceHookReviewRequested
      // 任一 authority 到达后即返回；人工审核不能占用 Host RPC，因此继续使用统一默认
      // timeout/watchdog。放宽到审核领域 deadline 只会掩盖串行协议队列死锁。
      // duplicate 只证明 commandId 曾处理过，不证明其目标仍是当前 session 配置。
      // 旧 B 命令在用户已切 C 后重放时，不能借 duplicate 把派生缓存再改回 B。
      return ack;
    },

    async queryConversationCommandsV4(params: ZCodeAgentCommandsQueryParams) {
      if (!readTrustedZCodeAgentV4Connection(params)) {
        throw new Error("fault.command.queryConnectionUntrusted");
      }
      const query = commandsQueryParamsSchema.parse({
        commands: params.commands,
        ...(params.clock ? { clock: true } : {}),
      });
      const client = await getReadOnlyClient(params);
      return client.request(V4_METHODS.commandsQuery, query, commandsQueryResultSchema);
    },

  } satisfies Partial<IZCodeAgentService & { disposeAllAndWait(): Promise<void> }>;
}
