import {
  credentialCipherRequestSchema,
  isAuxiliarySessionKind,
  zcodeSessionReadReplyLanguageParamsSchema,
  resolveWorkspaceKey,
  zcodeCuaModelResultSchema,
  zcodeOfficialMcpAuthHeadersRequestParamsSchema,
  zcodeProtocolMethods,
  zcodeSessionListResultSchema,
  type ProcessResourceCliLane,
} from "@zcode/shared";
import { executeCredentialCipherRequest } from "@zcode/shared/credential-security";
import { createAppControlReverseRpc } from "#src/app-control/index.js";
import { SessionControlError } from "@zcode/session-control/contracts";
import { randomUUID } from "node:crypto";
import { createTopicResourceBridge } from "../topicResourceBridge.js";
import { uploadTopicResourceToClient } from "../topicResourceUpload.js";
import type { ZCodeAgentWorkspaceTarget } from "../zcodeAgent.js";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import { logger } from "./constants.js";
import type { ZCodeAgentServiceContext } from "./types.js";
import { buildWorkspaceRef } from "./helpers.js";
import type { EventRouting } from "./eventRouting.js";
import type { AuthAndPreferences } from "./authAndPreferences.js";
import { handleClientNotification } from "./clientNotifications.js";
import { handleClientInteractionRequest } from "./clientInteractionRequests.js";
import { handleClientToolRequest } from "./clientToolRequests.js";
import { handleClientDomainRequest } from "./clientDomainRequests.js";

export function createClientWirer(
  ctx: ZCodeAgentServiceContext,
  eventRouting: EventRouting,
  authAndPrefs: AuthAndPreferences,
) {
  const { options, state } = ctx;
  const {
    v4ConnectionId,
    wiredClients,
    clientWorkspaces,
    clientSessions,
    clientDisposables,
    activeClientsByWorkspaceKey,
  } = state;
  const {
    rememberClientTarget,
    routeClientMessage,
    invalidateWorkspaceClient,
  } = eventRouting;

  function wireClient(
    client: ZCodeProtocolClient,
    initialWorkspace: ZCodeAgentWorkspaceTarget,
    /**
     * 该 client 所属的进程泳道。CLI 进程不知道自己被哪个进程管理器拉起，
     * 因此资源样本的 lane 只能在这里按调用方补齐。
     */
    lane: ProcessResourceCliLane,
  ): void {
    rememberClientTarget(client, initialWorkspace);
    if (wiredClients.has(client)) {
      return;
    }
    wiredClients.add(client);
    const topicResources = new Map<string, ReturnType<typeof createTopicResourceBridge>>();
    const getTopicResources = (workspace: ZCodeAgentWorkspaceTarget) => {
      const key = resolveWorkspaceKey(workspace);
      const existing = topicResources.get(key);
      if (existing) return existing;
      // 每个逻辑工作区独立取消域；物理连接只安装一组监听。
      const bridge = createTopicResourceBridge(() => {
        const active = activeClientsByWorkspaceKey.get(key);
        const resourceWorkspace = active?.client === client ? active.workspace : workspace;
        return {
          validate: (request, signal, trace) => {
            if (!options?.topicResourceValidator)
              throw new Error("Topic resource authorization is unavailable");
            return options.topicResourceValidator(
              { ...request, ...resourceWorkspace, trace },
              signal,
            );
          },
          read: (request, signal, trace) => {
            if (!options?.topicResourceExecutor)
              throw new Error("Topic attachment retrieval is unavailable on this host");
            return options.topicResourceExecutor(
              { ...request, ...resourceWorkspace, trace },
              signal,
            );
          },
          upload: (request, attachment, signal, trace) =>
            uploadTopicResourceToClient(
              client,
              v4ConnectionId,
              { ...resourceWorkspace, sessionId: request.taskId },
              attachment,
              signal,
              trace,
            ),
        };
      });
      topicResources.set(key, bridge);
      return bridge;
    };
    const appControlConnectionId = `app-control:${randomUUID()}`;
    const appControl = createAppControlReverseRpc({
      client,
      service: () => options?.resolveAppControlService?.(),
      onResponseError: (error) =>
        // 这条是唯一记录包装前原因的地方；debug 在生产构建里是 no-op，排查冷会话读取失败时
        // 完全看不到原因（2026-11-03 现场）。失败是可恢复的单次调用，用 warn 保留原因。
        logger.warn(undefined, "App control response failed", { error: String(error) }),
      bind: async ({ callerSessionId, callId, turnId, trace, signal }) => {
        // 共享 CLI 会承载多个 workspace，首次连接目录不再代表调用者。
        // 只按 Host 已登记的 session→workspace 归属路由，随后仍用持久会话事实复核。
        const callerWorkspace = routeClientMessage(client, { sessionId: callerSessionId });
        if (!callerWorkspace)
          throw new SessionControlError(
            "forbidden",
            "App caller workspace is not owned by this CLI",
          );
        const callerWorkspaceKey = resolveWorkspaceKey(callerWorkspace);
        const assertCurrent = () => {
          const active = activeClientsByWorkspaceKey.get(callerWorkspaceKey);
          if (active?.client !== client || client.isDisposed || signal.aborted)
            throw new SessionControlError("forbidden", "App caller connection is no longer active");
        };
        assertCurrent();
        const currentWorkspace = activeClientsByWorkspaceKey.get(callerWorkspaceKey)!.workspace;
        // callerSessionId 来自 CLI 工具运行上下文，但仍须由同一个实际连接的持久事实核对。
        // 不能信任模型参数或把未知 root 降级为当前路径中的任意会话。
        const { sessions } = await client.request(
          zcodeProtocolMethods.sessionList,
          { workspace: buildWorkspaceRef(currentWorkspace), sessionIds: [callerSessionId] },
          zcodeSessionListResultSchema,
        );
        const session = sessions.find((item) => item.sessionId === callerSessionId);
        if (
          !session ||
          isAuxiliarySessionKind(session.sessionKind) ||
          session.workspace.workspacePath !== currentWorkspace.workspacePath ||
          resolveWorkspaceKey(session.workspace) !== resolveWorkspaceKey(currentWorkspace)
        )
          throw new SessionControlError(
            "forbidden",
            "App caller is not a bound product root session",
          );
        assertCurrent();
        return {
          workspacePath: currentWorkspace.workspacePath,
          workspaceIdentity: currentWorkspace.workspaceIdentity,
          remoteSessionId: currentWorkspace.remoteSessionId,
          callerSessionId,
          callId,
          turnId,
          trace,
          signal,
          assertCurrent,
          sourceServerId: options?.appControlSourceServerId ?? "local",
          connectionId: appControlConnectionId,
        };
      },
    });
    // 工单 02：Host TS 快慢脑的 CuaModelPort 经此发 interaction/cuaModel 到 CLI 侧模型适配器。
    options?.registerCuaModelExecutor?.((cuaRequest, cuaOptions) =>
      client.request(
        zcodeProtocolMethods.interactionCuaModel,
        {
          requestId: `cua_model_${Date.now()}_${Math.random().toString(36).slice(2)}`,
          request: cuaRequest,
        },
        zcodeCuaModelResultSchema,
        cuaOptions?.signal ? { signal: cuaOptions.signal } : {},
      ),
    );
    const disposables = [
      {
        dispose() {
          for (const bridge of topicResources.values()) bridge.dispose();
          topicResources.clear();
        },
      },
      appControl,
      client.onNotification((message) => {
        handleClientNotification({
          ctx,
          eventRouting,
          client,
          initialWorkspace,
          lane,
          message,
        });
      }),
      client.onRequest((request) => {
        if (request.method === zcodeProtocolMethods.interactionRequestCredentialCipher) {
          const parsed = credentialCipherRequestSchema.safeParse(request.params);
          if (!parsed.success || !options?.credentialCipherProvider) {
            void client
              .respondError(request.id, {
                code: -32602,
                message: "Credential cipher is unavailable",
              })
              .catch(() => {});
            return;
          }
          // 该私有能力属于已建立的 stdio 进程连接，不转发至 UI，也不记录载荷。
          void executeCredentialCipherRequest(options.credentialCipherProvider, parsed.data)
            .then((reply) => client.respond(request.id, reply))
            .catch(() => {});
          return;
        }
        // 回复语言是 Host 级的值，不按 workspace 路由；放在守卫之后，服务多个 workspace 的
        // CLI 会被误拒。从内存同步应答，不做 IO（docs/i18n/agent-reply-language.md）。
        if (request.method === zcodeProtocolMethods.sessionReadReplyLanguage) {
          if (!zcodeSessionReadReplyLanguageParamsSchema.safeParse(request.params).success) {
            void client
              .respondError(request.id, {
                code: -32602,
                message: "Invalid reply language request",
              })
              .catch(() => {});
            return;
          }
          // 注入的值已在 Host 收消息时按 replyLanguageSchema 校验，这里不再重复。
          void client
            .respond(request.id, { language: options?.resolveReplyLanguage?.() ?? null })
            .catch(() => {});
          return;
        }
        // App 控制反向请求不带 sessionId/workspace 顶层字段；共享 CLI 的路由守卫会误拒它。
        // 它在 bind 中按调用者 session 单独路由，因此必须先于守卫处理。
        if (appControl.handle(request)) return;
        const mcpStatusAuth =
          lane === "mcp-status" &&
          request.method === zcodeProtocolMethods.interactionRequestOfficialMcpAuthHeaders
            ? zcodeOfficialMcpAuthHeadersRequestParamsSchema.safeParse(request.params)
            : undefined;
        // 设置探测有独立 CLI，不是项目的聊天 owner。只允许合法 MCP 授权回调使用
        // Host 出站前登记的目标；不能因存在聊天 runtime 而拒绝，也不能由回调自建归属。
        const routed = mcpStatusAuth
          ? mcpStatusAuth.success && (mcpStatusAuth.data.consumer ?? "mcp-server") === "mcp-server"
            ? clientWorkspaces.get(client)?.get(resolveWorkspaceKey(mcpStatusAuth.data.workspace))
            : undefined
          : routeClientMessage(client, request.params);
        const data = request.params as {
          sessionId?: unknown;
          taskId?: unknown;
          workspace?: unknown;
        } | null;
        if (
          !routed &&
          (mcpStatusAuth ||
            (clientWorkspaces.get(client)?.size ?? 0) > 1 ||
            data?.sessionId ||
            data?.taskId ||
            data?.workspace)
        ) {
          if (request.method === zcodeProtocolMethods.interactionRequestOfficialMcpAuthHeaders) {
            logger.warn(request.trace?.traceId, "官方 MCP 身份头请求未通过工作区路由", {
              lane,
              stage: "workspace-routing",
              code: -32602,
              protocolRequestId: request.id,
              registeredWorkspaceCount: clientWorkspaces.get(client)?.size ?? 0,
            });
          }
          void client.respondError(request.id, {
            code: -32602,
            message: "Request workspace is not owned by this CLI",
          });
          return;
        }
        const workspace = routed ?? initialWorkspace;
        if (
          handleClientInteractionRequest({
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
          })
        ) {
          return;
        }
        if (handleClientToolRequest({ ctx, client, workspace, request })) {
          return;
        }
        if (handleClientDomainRequest({ ctx, client, workspace, request })) {
          return;
        }

        void client.respondError(request.id, {
          code: -32601,
          message: `Unsupported ZCode Protocol request: ${request.method}`,
        });
      }),
      client.onClose(() => {
        for (const key of clientWorkspaces.get(client)?.keys() ?? [])
          invalidateWorkspaceClient(key, client);
        clientWorkspaces.delete(client);
        clientSessions.delete(client);
      }),
    ];
    clientDisposables.set(client, disposables);
  }

  return wireClient;
}

export type WireClientFn = ReturnType<typeof createClientWirer>;
