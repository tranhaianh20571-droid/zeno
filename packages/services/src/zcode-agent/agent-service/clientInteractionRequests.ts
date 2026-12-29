import {
  channelReplyRequestSchema,
  zcodeTopicResourceCancelParamsSchema,
  type ZCodeProtocolTrace,
  subagentRuntimeConfigSchema,
  zcodeSubagentsReadRuntimeConfigParamsSchema,
  type SubagentRuntimeConfig,
  ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
  resolveWorkspaceKey,
  zcodePermissionRequestParamsSchema,
  zcodeProviderRuntimeHeadersRequestParamsSchema,
  zcodeOfficialMcpAuthHeadersRequestParamsSchema,
  summarizeOfficialMcpIdentityHeaders,
  zcodeProtocolMethods,
  zcodeSessionRequestRuntimePreferencesParamsSchema,
  zcodeSessionRuntimePreferencesResultSchema,
  zcodeUserInputRequestParamsSchema,
  type ProcessResourceCliLane,
  type ZCodeProtocolRequestId,
  type ZCodeSessionRuntimePreferencesResult,
} from "@zcode/shared";
import { randomUUID } from "node:crypto";
import { createTopicResourceBridge } from "../topicResourceBridge.js";
import type { ZCodeAgentSessionRuntimePreferencesRequest, ZCodeAgentWorkspaceTarget } from "../zcodeAgent.js";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import { logger } from "./constants.js";
import type { ZCodeAgentServiceContext } from "./types.js";
import {
  buildWorkspaceRef,
  permissionRequestKey,
  userInputRequestKey,
  providerRuntimeHeadersRequestKey,
  resolveSessionDirectories,
} from "./helpers.js";
import type { EventRouting } from "./eventRouting.js";
import type { AuthAndPreferences } from "./authAndPreferences.js";

export interface ClientInteractionRequestContext {
  ctx: ZCodeAgentServiceContext;
  eventRouting: EventRouting;
  authAndPrefs: AuthAndPreferences;
  client: ZCodeProtocolClient;
  workspace: ZCodeAgentWorkspaceTarget;
  lane: ProcessResourceCliLane;
  request: { id: ZCodeProtocolRequestId; method: string; params?: unknown; trace?: ZCodeProtocolTrace };
  mcpStatusAuth: ReturnType<typeof zcodeOfficialMcpAuthHeadersRequestParamsSchema.safeParse> | undefined;
  topicResources: Map<string, ReturnType<typeof createTopicResourceBridge>>;
  getTopicResources: (workspace: ZCodeAgentWorkspaceTarget) => ReturnType<typeof createTopicResourceBridge>;
}

export function handleClientInteractionRequest({
  ctx,
  eventRouting,
  authAndPrefs,
  client,
  workspace,
  lane,
  request,
  mcpStatusAuth,
  topicResources,
  getTopicResources,
}: ClientInteractionRequestContext): boolean {
  const {
    options,
    officialMcpIssuanceAudit,
    sessionRuntimePreferencesAuthority,
    resolveSessionRuntimePreferences,
    state,
  } = ctx;
  const {
    sessionRuntimePreferencesRequestEmitter,
    pendingPermissions,
    pendingUserInputs,
    pendingProviderRuntimeHeaders,
    pendingSessionRuntimePreferences,
    activeClientsByWorkspaceKey,
  } = state;
  const {
    emitSessionEvent,
    expireSessionRuntimePreferencesRequest,
  } = eventRouting;
  const { routeProviderRuntimeHeadersRequest } = authAndPrefs;

  if (request.method === zcodeProtocolMethods.subagentsReadRuntimeConfig) {
    void (async () => {
      const parsed = zcodeSubagentsReadRuntimeConfigParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        await client.respondError(request.id, {
          code: -32602,
          message: "Invalid subagent runtime config request",
        });
        return;
      }
      let configuration: SubagentRuntimeConfig;
      try {
        if (!options?.readSubagentRuntimeConfig)
          throw new Error("Subagent runtime config is unavailable on this Host");
        configuration = subagentRuntimeConfigSchema.parse(
          await options.readSubagentRuntimeConfig(workspace),
        );
      } catch (error) {
        await client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      await client.respond(request.id, configuration);
    })().catch((error) =>
      logger.debug(undefined, "Subagent 配置响应发送失败", { error: String(error) }),
    );
    return true;
  }
  if (request.method === zcodeProtocolMethods.channelReply) {
    void (async () => {
      const params = channelReplyRequestSchema.parse(request.params);
      if (!options?.channelReplyExecutor) throw new Error("Channel reply unavailable");
      const active = activeClientsByWorkspaceKey.get(resolveWorkspaceKey(workspace));
      if (active?.client !== client)
        throw new Error("Channel reply client is no longer active");
      const currentWorkspace = active.workspace;
      const result = await options.channelReplyExecutor({
        ...params,
        // 活跃连接还携带 V4 envelope 等内部字段；跨回复契约只能投影工作区身份，不能展开整个对象。
        workspacePath: currentWorkspace.workspacePath,
        workspaceIdentity: currentWorkspace.workspaceIdentity,
        remoteSessionId: currentWorkspace.remoteSessionId,
        trace: request.trace,
      });
      await client.respond(request.id, result);
    })().catch((error: unknown) =>
      client.respondError(request.id, {
        code: -32603,
        message: error instanceof Error ? error.message : "Channel reply failed",
      }),
    );
    return true;
  }
  if (request.method === zcodeProtocolMethods.topicResourceRead) {
    void getTopicResources(workspace)
      .read(request.params, request.trace)
      .then((result) => client.respond(request.id, result))
      .catch((error: unknown) =>
        client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : "Topic resource read failed",
        }),
      );
    return true;
  }
  if (request.method === zcodeProtocolMethods.topicResourceCancel) {
    const parsed = zcodeTopicResourceCancelParamsSchema.safeParse(request.params);
    void client.respond(request.id, {
      cancelled:
        parsed.success &&
        (topicResources.get(resolveWorkspaceKey(workspace))?.cancel(parsed.data) ?? false),
    });
    return true;
  }
  if (request.method === zcodeProtocolMethods.sessionRequestRuntimePreferences) {
    const reportResponseFailure = (error: unknown): void => {
      logger.debug(undefined, "运行时偏好响应发送失败", {
        error: error instanceof Error ? error.message : String(error),
        workspaceKey: resolveWorkspaceKey(workspace),
      });
    };
    const parsed = zcodeSessionRequestRuntimePreferencesParamsSchema.safeParse(
      request.params,
    );
    if (!parsed.success) {
      void client
        .respondError(request.id, {
          code: -32602,
          message: "Invalid session runtime preferences request params",
          data: parsed.error.flatten(),
        })
        .catch(reportResponseFailure);
      return true;
    }
    if (sessionRuntimePreferencesAuthority === "local") {
      void (async () => {
        let preferences: ZCodeSessionRuntimePreferencesResult;
        try {
          preferences = zcodeSessionRuntimePreferencesResultSchema.parse(
            // 同一 RPC 承载 runtime 创建与首次执行两个时机；必须继续传递
            // 已校验的 scope，避免首次执行为了 Shell 再次等待远端 client config。
            (await resolveSessionRuntimePreferences?.(parsed.data.scope)) ?? {
              askUserQuestionAutoResolutionEnabled: true,
              nativeSearchEnhancementsEnabled: true,
              memoryEnabled: false,
              claudeMemEnabled: false,
            },
          );
          if (
            parsed.data.scope === "runtime-materialization" &&
            options?.resolveSessionDirectories
          ) {
            preferences.additionalDirectories = await resolveSessionDirectories(
              options, { ...workspace, sessionId: parsed.data.sessionId },
              parsed.data.directorySessionId,
            );
          }
          // 修复：这里曾按 workspace 身份排除远程。R3 远端 Core 也走本分支，它的 workspace 都是远端身份，
          // 子智能体快照因此从不交给 CLI，推送或远端设置页新建的子智能体要新建 task 才能用。
          // CLI 由本 Host 在本机启动、读本机文件，是否提供只看本 Host 是否持有快照。
          preferences.subagentRuntimeConfigEnabled = Boolean(
            options?.readSubagentRuntimeConfig,
          );
          preferences.appControlEnabled = Boolean(options?.resolveAppControlService?.());
        } catch (error) {
          await client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        // 响应发送失败表示 transport 已关闭，不能再把它当成设置读取失败
        // 并尝试发送第二个 error response。
        await client.respond(request.id, preferences);
      })().catch(reportResponseFailure);
      return true;
    }

    const requestId = randomUUID();
    const dynamicRequest: ZCodeAgentSessionRuntimePreferencesRequest = {
      ...parsed.data,
      requestId,
    };
    pendingSessionRuntimePreferences.set(requestId, {
      client,
      protocolRequestId: request.id,
      request: dynamicRequest,
      workspace,
      timeout: setTimeout(
        () => expireSessionRuntimePreferencesRequest(requestId),
        ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
      ),
      workspaceKey: resolveWorkspaceKey(workspace),
    });
    logger.info(undefined, "运行时偏好请求已转发给 Host", {
      event: "zcode_agent.runtime_preferences.host_request_dispatched",
      module: "services.zcode_agent",
      requestId,
      scope: dynamicRequest.scope,
      sessionId: dynamicRequest.sessionId,
      workspaceKey: resolveWorkspaceKey(workspace),
    });
    sessionRuntimePreferencesRequestEmitter.fire(dynamicRequest);
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionRequestPermission) {
    const parsed = zcodePermissionRequestParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid permission request params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const key = permissionRequestKey({
      ...workspace,
      sessionId: parsed.data.sessionId,
      requestId: parsed.data.requestId,
    });
    const wasPending = pendingPermissions.has(key);
    pendingPermissions.set(key, {
      client,
      protocolRequestId: request.id,
    });
    if (!wasPending) {
      emitSessionEvent(workspace, parsed.data.sessionId, {
        type: "permission.request",
        request: parsed.data,
      });
    }
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionRequestUserInput) {
    const parsed = zcodeUserInputRequestParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid user input request params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const key = userInputRequestKey({
      ...workspace,
      sessionId: parsed.data.sessionId,
      requestId: parsed.data.requestId,
    });
    const wasPending = pendingUserInputs.has(key);
    pendingUserInputs.set(key, { client, protocolRequestId: request.id });
    if (!wasPending) {
      // agent 为恢复丢失的 protocol id 会重发同一业务 requestId。
      // host 需要刷新可响应的 protocolRequestId，但不能重复广播给 UI，
      // 否则多问题 AskUserQuestion 会在用户翻到后续问题时被重置回第一页。
      emitSessionEvent(workspace, parsed.data.sessionId, {
        type: "userInput.request",
        request: parsed.data,
      });
    }
    return true;
  }

  if (request.method === zcodeProtocolMethods.interactionRequestProviderRuntimeHeaders) {
    const parsed = zcodeProviderRuntimeHeadersRequestParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid provider runtime headers request params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const pendingKey = providerRuntimeHeadersRequestKey({
      ...workspace,
      sessionId: parsed.data.sessionId,
      requestId: parsed.data.requestId,
    });
    const pending = {
      client,
      protocolRequestId: request.id,
      request: parsed.data,
    };
    pendingProviderRuntimeHeaders.set(pendingKey, pending);
    logger.info(request.trace?.traceId, "收到 ZCode provider runtime headers 请求", {
      modelId: parsed.data.modelSelection.modelId,
      providerId: parsed.data.providerId,
      requestId: parsed.data.requestId,
      sessionId: parsed.data.sessionId,
      turnId: parsed.data.turnId ?? null,
      workspaceKey: resolveWorkspaceKey(workspace),
      workspacePath: workspace.workspacePath,
    });
    // 根因：路由失败时 catch 要 await 失败响应，transport 已关闭或写入失败会让
    // respond 拒绝，void 调用把它变成未处理拒绝。拒绝前 pending 已删除，这里只
    // 记录，不能再补发第二个响应。
    void routeProviderRuntimeHeadersRequest(pendingKey, pending, workspace).catch(
      (error: unknown) => {
        logger.warn(undefined, "ZCode provider runtime headers 响应发送失败", {
          modelId: parsed.data.modelSelection.modelId,
          providerId: parsed.data.providerId,
          requestId: parsed.data.requestId,
          sessionId: parsed.data.sessionId,
          error: error instanceof Error ? error.message : String(error),
          workspaceKey: resolveWorkspaceKey(workspace),
        });
      },
    );
    return true;
  }

  // 官方 Server MCP 身份头：纯 RPC 中继，host 自动解析并响应。
  // 不 emitSessionEvent、不进 pending map——该请求没有 UI 语义，renderer 不参与。
  if (request.method === zcodeProtocolMethods.interactionRequestOfficialMcpAuthHeaders) {
    const parsed =
      mcpStatusAuth ??
      zcodeOfficialMcpAuthHeadersRequestParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid interaction/requestOfficialMcpAuthHeaders params",
        data: parsed.error.flatten(),
      });
      return true;
    }
    const authWorkspace = mcpStatusAuth
      ? buildWorkspaceRef(workspace)
      : parsed.data.workspace;
    // 命令进程（plugin-command）没有 MCP：mcpKey 留空，只用 pluginId 归属；
    // 可信判定不看这两个字段，只看 targetOrigin。
    const consumer = parsed.data.consumer ?? "mcp-server";
    const mcpKey = parsed.data.mcpKey ?? "";
    // host 侧二次校验必须发生在**读取凭据之前**：未命中即返回，resolveHeaders 不被调用，
    // 因此不会有任何凭据被读入内存。
    void (async () => {
      const trustedOrigins = options?.officialMcpTrustedOrigins;
      const trust = trustedOrigins
        ? await trustedOrigins
            .isTrusted({
              mcpKey,
              origin: parsed.data.targetOrigin,
              pluginId: parsed.data.pluginId,
            })
            // 判定自身异常也按不可信处理，绝不因为校验失败就放行。
            .catch(() => ({ detail: "validator_error", trusted: false }))
        : { detail: "validator_missing", trusted: false };
      if (!trust.trusted) {
        // 只记录非敏感的请求上下文；凭据未被读取，自然也无从泄露。
        logger.warn(request.trace?.traceId, "官方 MCP 身份头请求未通过 host 侧可信校验", {
          detail: trust.detail ?? "unknown",
          mcpKey,
          consumer,
          pluginId: parsed.data.pluginId,
          requestId: parsed.data.requestId,
          targetOrigin: parsed.data.targetOrigin,
          workspaceKey: authWorkspace.workspaceKey,
        });
        void client.respond(request.id, {
          ok: false,
          reason: "official_mcp_origin_untrusted",
        });
        return;
      }
      const resolver = options?.officialMcpAuthHeadersResolver;
      if (!resolver) {
        void client.respond(request.id, {
          ok: false,
          reason: "official_auth_unavailable",
        });
        return;
      }
      try {
        const resolveStartedAt = Date.now();
        const result = await resolver.resolveHeaders({
          mcpKey,
          consumer,
          pluginId: parsed.data.pluginId,
          targetOrigin: parsed.data.targetOrigin,
          workspace: authWorkspace,
        });
        // host 侧不能只在失败时留日志，成功路径完全静默会无法回答"到底发了哪几个头"。
        // 只记 header 名与套餐维度：凭证值绝不入日志（日志留存周期不受控）。
        if (result.ok) {
          const firstIssuance = officialMcpIssuanceAudit.markFirst(
            parsed.data.pluginId,
            mcpKey,
            authWorkspace.workspaceKey,
          );
          const logIssuance = firstIssuance ? logger.info : logger.debug;
          logIssuance(request.trace?.traceId, "官方 MCP 身份头已解析", {
            lane,
            firstIssuance,
            ...summarizeOfficialMcpIdentityHeaders(result.headers),
            mcpKey,
            consumer,
            pluginId: parsed.data.pluginId,
            requestId: parsed.data.requestId,
            resolveDurationMs: Date.now() - resolveStartedAt,
            targetOrigin: parsed.data.targetOrigin,
          });
        } else {
          logger.info(request.trace?.traceId, "官方 MCP 身份头不可用", {
            mcpKey,
            consumer,
            pluginId: parsed.data.pluginId,
            reason: result.reason,
            requestId: parsed.data.requestId,
            resolveDurationMs: Date.now() - resolveStartedAt,
            targetOrigin: parsed.data.targetOrigin,
          });
        }
        void client.respond(request.id, result);
      } catch (error: unknown) {
        // 解析异常按不可用返回而非 respondError：adapter 只按可枚举 reason 分流，
        // 且此处绝不能让 MCP 退化成匿名请求。凭证原文不进日志。
        logger.warn(request.trace?.traceId, "官方 MCP 身份头解析失败", {
          error: error instanceof Error ? error.message : String(error),
          mcpKey,
          consumer,
          pluginId: parsed.data.pluginId,
          requestId: parsed.data.requestId,
          targetOrigin: parsed.data.targetOrigin,
        });
        void client.respond(request.id, {
          ok: false,
          reason: "official_auth_unavailable",
        });
      }
    })();
    return true;
  }

  return false;
}
