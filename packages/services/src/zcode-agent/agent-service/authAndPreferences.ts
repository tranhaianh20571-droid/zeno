import {
  isProjectTokenTransportFailureCode,
  ZCODE_PROVIDER_CONFIG_NETWORK_ERROR,
  ZCODE_PROVIDER_PROJECT_TOKEN_NETWORK_ERROR,
  zcodeProviderRuntimeHeadersErrorCode,
  requiresRequestVerification,
  type RequestVerificationConfig,
  requestVerificationInteractionAvailable,
  resolveWorkspaceKey,
  isRemoteWorkspaceIdentity,
  zcodeProviderRefreshRegistryResultSchema,
  zcodeProtocolMethods,
  zcodeWorkspaceUpdateExecutionPreferencesResultSchema,
  zcodeWorkspaceUpdateInteractionPreferencesResultSchema,
  zcodeWorkspaceUpdateModelIoPreferencesResultSchema,
  zcodeProviderUpdateAccountConfigResultSchema,
  zcodeWorkspaceUpdateDynamicWorkflowPolicyResultSchema,
  type DynamicWorkflowClientConfig,
  type DynamicWorkflowMode,
  applyDynamicWorkflowUserMode,
  createDynamicWorkflowClientConfig,
  DEFAULT_DYNAMIC_WORKFLOW_MODE,
  DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE,
  isDynamicWorkflowModeEnabled,
  normalizeDynamicWorkflowMode,
  type ZCodeProviderRuntimeHeadersRequestParams,
} from "@zcode/shared";
import type { AccountRequestAuthMaterial } from "#src/model-provider/accountRequestAuthService.js";
import type { ZCodeAgentAppRuntimePreferences, ZCodeAgentWorkspaceTarget } from "../zcodeAgent.js";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import { logger } from "./constants.js";
import type { PendingProviderRuntimeHeadersRequest, ActiveWorkspaceClient, ZCodeAgentServiceContext } from "./types.js";
import {
  isProtocolMethodNotFoundError,
  buildWorkspaceRef,
  isTemporaryVerificationConfigFailure,
  describeVerificationConfigError,
} from "./helpers.js";
import type { EventRouting } from "./eventRouting.js";

export function createAuthAndPreferences(
  ctx: ZCodeAgentServiceContext,
  eventRouting: EventRouting,
) {
  const {
    options,
    accountRequestAuthService,
    accountProviderConfigSource,
    state,
  } = ctx;
  const {
    providerRuntimeHeadersWorkspaceEmitters,
    pendingProviderRuntimeHeaders,
    activeClientsByWorkspaceKey,
    interactionPreferenceSyncByClient,
    dynamicWorkflowPolicySyncByClient,
    accountConfigSyncByClient,
    accountConfigReceivedRevisionByClient,
  } = state;
  const { emitSessionEvent } = eventRouting;

  async function resolveAccountRequestAuth(
    request: ZCodeProviderRuntimeHeadersRequestParams,
  ): Promise<AccountRequestAuthMaterial | undefined> {
    if (!request.accountAccess || !accountRequestAuthService) {
      return undefined;
    }
    return accountRequestAuthService.resolveCurrent({
      providerId: request.providerId,
      modelId: request.modelSelection.modelId,
      accountAccess: request.accountAccess,
      expectedAccountScope: request.expectedAccountScope,
      rejectedProjectTokenFingerprint: request.rejectedProjectTokenFingerprint,
      reason: request.reason,
    });
  }

  async function respondAccountRequestAuthWithoutInteraction(params: {
    key: string;
    pending: PendingProviderRuntimeHeadersRequest;
  }): Promise<void> {
    params.pending.responding = true;
    try {
      const requestAuth = await resolveAccountRequestAuth(params.pending.request);
      // 账号解析是异步 IO；取消/进程退出后不能把迟到材料发给已撤销的请求。
      if (pendingProviderRuntimeHeaders.get(params.key) !== params.pending) return;
      if (!requestAuth) {
        throw new Error("Account request auth resolver returned no material");
      }
      await params.pending.client.respond(params.pending.protocolRequestId, {
        headersApplied: true,
        requestAuth,
      });
      logger.info(undefined, "ZCode provider runtime headers 已应用", {
        modelId: params.pending.request.modelSelection.modelId,
        providerId: params.pending.request.providerId,
        requestId: params.pending.request.requestId,
        sessionId: params.pending.request.sessionId,
        workspaceKey: resolveWorkspaceKey(params.pending.request.workspace),
      });
    } catch (error) {
      if (pendingProviderRuntimeHeaders.get(params.key) !== params.pending) return;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.warn(undefined, "ZCode provider runtime headers 应用失败", {
        modelId: params.pending.request.modelSelection.modelId,
        providerId: params.pending.request.providerId,
        requestId: params.pending.request.requestId,
        sessionId: params.pending.request.sessionId,
        error: errorMessage,
        workspaceKey: resolveWorkspaceKey(params.pending.request.workspace),
      });
      // Bug 原因（ZCT-2122890271808978944 等）：冷缓存换证遇到断网/超时，原先与其它失败一样回
      // headersApplied:false，Agent 视为不可重试，整轮在首次模型尝试前结束。换证客户端只抛固定码
      // （见 ProjectAccessTokenClient），这里仅把这两个传输故障码改用结构化 RPC 错误码，
      // 交给 Agent 的 network_error 预算；其它失败码和应答形态保持不变。
      if (isProjectTokenTransportFailureCode(errorMessage)) {
        await params.pending.client.respondError(params.pending.protocolRequestId, {
          code: ZCODE_PROVIDER_PROJECT_TOKEN_NETWORK_ERROR,
          message: errorMessage,
        });
        return;
      }
      await params.pending.client.respond(params.pending.protocolRequestId, {
        headersApplied: false,
        errorMessage,
      });
    } finally {
      if (pendingProviderRuntimeHeaders.get(params.key) === params.pending) {
        pendingProviderRuntimeHeaders.delete(params.key);
      }
    }
  }

  async function routeProviderRuntimeHeadersRequest(
    key: string,
    pending: PendingProviderRuntimeHeadersRequest,
    workspace: ZCodeAgentWorkspaceTarget,
  ): Promise<void> {
    let configFailureCode:
      | (typeof zcodeProviderRuntimeHeadersErrorCode)[keyof typeof zcodeProviderRuntimeHeadersErrorCode]
      | undefined;
    try {
      const access = pending.request.accountAccess;
      if (requiresRequestVerification(access)) {
        let config: RequestVerificationConfig | null;
        try {
          config = (await options?.readRequestVerificationConfig?.()) ?? null;
        } catch (error) {
          // 根因：底层 fetch/远端错误正文不能进入 Agent 与界面可见的 errorMessage。
          // 稳定文案让 Agent 仍能区分“读取失败”和“凭据缺失”，原始异常只随 cause 进 Host 日志。
          configFailureCode = isTemporaryVerificationConfigFailure(error)
            ? zcodeProviderRuntimeHeadersErrorCode.configNetwork
            : zcodeProviderRuntimeHeadersErrorCode.configInvalid;
          throw new Error(
            configFailureCode === zcodeProviderRuntimeHeadersErrorCode.configNetwork
              ? "Request verification configuration read failed"
              : "Request verification configuration is invalid",
            { cause: error },
          );
        }
        if (pendingProviderRuntimeHeaders.get(key) !== pending) return;
        if (!config) {
          configFailureCode = zcodeProviderRuntimeHeadersErrorCode.configInvalid;
          throw new Error("Request verification configuration is invalid");
        }
        // 根因：关闭开关原来由 Renderer 判定，后台界面延迟也会耗尽鉴权 RPC 时限。
        // Host 绑定同一快照后再决定是否投递；跳过时直接复用账号鉴权，不等待界面。
        pending.request = { ...pending.request, requestVerificationConfig: config };
      }
      if (
        accountRequestAuthService &&
        access &&
        !requiresRequestVerification(access, pending.request.requestVerificationConfig)
      ) {
        await respondAccountRequestAuthWithoutInteraction({ key, pending });
        return;
      }
      if (!requestVerificationInteractionAvailable)
        throw new Error("Provider request auth is unavailable");
      // 只在决策完成后开放补投；配置 IO 期间的晚订阅不能抢先启动界面验证。
      pending.interactionRequired = true;
      emitSessionEvent(workspace, pending.request.sessionId, {
        type: "providerRuntimeHeaders.request",
        request: pending.request,
      });
      // session listener 可能同步应答或取消，不能再向 workspace 投递已撤销的请求。
      if (pendingProviderRuntimeHeaders.get(key) !== pending || pending.responding) return;
      providerRuntimeHeadersWorkspaceEmitters
        .get(resolveWorkspaceKey(workspace))
        ?.fire(pending.request);
    } catch (error) {
      if (pendingProviderRuntimeHeaders.get(key) !== pending) return;
      pendingProviderRuntimeHeaders.delete(key);
      const errorMessage = error instanceof Error ? error.message : String(error);
      // 配置读取异常的原文来自底层 HTTP 层，可能带 URL、query、token 或响应正文；
      // 日志落盘且会被采集，只保留可安全归类的字段，用户可见 errorMessage 用稳定文案。
      const cause = error instanceof Error ? error.cause : undefined;
      const loggedError =
        cause === undefined ? errorMessage : describeVerificationConfigError(cause);
      logger.warn(undefined, "ZCode provider runtime headers 应用失败", {
        modelId: pending.request.modelSelection.modelId,
        providerId: pending.request.providerId,
        requestId: pending.request.requestId,
        sessionId: pending.request.sessionId,
        error: loggedError,
        workspaceKey: resolveWorkspaceKey(pending.request.workspace),
      });
      if (configFailureCode === zcodeProviderRuntimeHeadersErrorCode.configNetwork) {
        await pending.client.respondError(pending.protocolRequestId, {
          code: ZCODE_PROVIDER_CONFIG_NETWORK_ERROR,
          message: errorMessage,
        });
        return;
      }
      await pending.client.respond(pending.protocolRequestId, {
        headersApplied: false,
        errorMessage,
      });
    }
  }

  async function syncAccountProviderConfigToClient(params: {
    client: ZCodeProtocolClient;
    reason: string;
    refreshRegistry?: boolean;
  }): Promise<void> {
    if (!accountProviderConfigSource) return;
    const previous = accountConfigSyncByClient.get(params.client) ?? Promise.resolve();
    const current = previous
      .catch(() => {
        // 前一次失败不能阻断后续较新的 Account Config；当前调用会重新尝试。
      })
      .then(async () => {
        // 排队前异步读取可能晚返回，把旧结果排在新结果之后。读取与交付
        // 共用现有 Client 串行队列；不新增发送屏障，也不按内容 revision 猜测时间先后。
        const snapshot = await accountProviderConfigSource.read();
        if (accountConfigReceivedRevisionByClient.get(params.client) !== snapshot.revision) {
          const result = await params.client.request(
            zcodeProtocolMethods.providerUpdateAccountConfig,
            {
              revision: snapshot.revision,
              basedOnZCodeBuiltinRevision: snapshot.basedOnZCodeBuiltinRevision,
              // Account 是运行时事实信封，不是磁盘 Provider 规则集合；保持原有协议字典。
              providers: Object.fromEntries(
                [...snapshot.providers.entries()].map(([providerId, config]) => [
                  providerId,
                  config.toJSON(),
                ]),
              ),
              states: snapshot.states ?? {},
            },
            zcodeProviderUpdateAccountConfigResultSchema,
          );
          if (result.receivedRevision !== snapshot.revision) {
            throw new Error("Account Config 接收回执版本与交付版本不一致");
          }
          accountConfigReceivedRevisionByClient.set(params.client, result.receivedRevision);
          logger.info(undefined, "account provider config 已交付到 ZCode agent", {
            providerCount: result.providerCount,
            reason: params.reason,
            receivedRevision: result.receivedRevision,
            status: result.status,
          });
        }
        if (params.refreshRegistry) {
          await params.client.request(
            zcodeProtocolMethods.providerRefreshRegistry,
            { reason: params.reason },
            zcodeProviderRefreshRegistryResultSchema,
          );
        }
      });
    accountConfigSyncByClient.set(params.client, current);
    try {
      await current;
    } finally {
      if (accountConfigSyncByClient.get(params.client) === current) {
        accountConfigSyncByClient.delete(params.client);
      }
    }
  }

  async function ensureAccountProviderConfigSynced(params: {
    client: ZCodeProtocolClient;
    reason: string;
    workspace: ZCodeAgentWorkspaceTarget;
    refreshRegistry?: boolean;
  }): Promise<void> {
    await syncAccountProviderConfigToClient({
      client: params.client,
      reason: params.reason,
      refreshRegistry: params.refreshRegistry,
    });
  }

  async function handleAccountProviderConfigChanged(reason: string): Promise<void> {
    await Promise.all(
      Array.from(activeClientsByWorkspaceKey.values()).map(async (active) => {
        await syncAccountProviderConfigToClient({
          client: active.client,
          reason,
        });
      }),
    );
  }

  function enqueueInteractionPreferenceSync(params: {
    client: ZCodeProtocolClient;
    preferences: ZCodeAgentAppRuntimePreferences;
    workspace: ZCodeAgentWorkspaceTarget;
  }): Promise<void> {
    // 同一物理连接上的全局偏好必须串行，防止旧工作区快照覆盖新设置。
    const previous = interactionPreferenceSyncByClient.get(params.client) ?? Promise.resolve();
    const current = previous
      .catch(() => {
        // 前一次失败不能打乱之后开关提交的顺序；当前快照仍需继续尝试。
      })
      .then(async () => {
        await params.client.request(
          zcodeProtocolMethods.workspaceUpdateInteractionPreferences,
          {
            workspace: buildWorkspaceRef(params.workspace),
            preferences: {
              askUserQuestionAutoResolutionEnabled:
                params.preferences.askUserQuestionAutoResolutionEnabled,
            },
          },
          zcodeWorkspaceUpdateInteractionPreferencesResultSchema,
        );
        try {
          await params.client.request(
            zcodeProtocolMethods.workspaceUpdateModelIoPreferences,
            {
              workspace: buildWorkspaceRef(params.workspace),
              preferences: {
                fullRetentionEnabled: params.preferences.modelIoFullRetentionEnabled === true,
              },
            },
            zcodeWorkspaceUpdateModelIoPreferencesResultSchema,
          );
        } catch (error) {
          // 新 Host 兼容尚未升级的 CLI：只有 method-not-found 可降级，其他同步失败仍需上抛。
          if (!isProtocolMethodNotFoundError(error)) throw error;
        }
        // 执行权限策略（Settings 统一管理）与新会话默认入口模式同步给活跃 CLI；
        // 旧 CLI 不认识 workspace/updateExecutionPreferences 时同样按 method-not-found 降级。
        const executionPreferences = {
          ...(params.preferences.defaultPermissionMode
            ? { defaultPermissionMode: params.preferences.defaultPermissionMode }
            : {}),
          ...(params.preferences.defaultGovernanceMode
            ? { defaultGovernanceMode: params.preferences.defaultGovernanceMode }
            : {}),
        };
        if (Object.keys(executionPreferences).length > 0) {
          try {
            await params.client.request(
              zcodeProtocolMethods.workspaceUpdateExecutionPreferences,
              {
                workspace: buildWorkspaceRef(params.workspace),
                preferences: executionPreferences,
              },
              zcodeWorkspaceUpdateExecutionPreferencesResultSchema,
            );
          } catch (error) {
            if (!isProtocolMethodNotFoundError(error)) throw error;
          }
        }
      });
    interactionPreferenceSyncByClient.set(params.client, current);
    void current.then(
      () => {
        if (interactionPreferenceSyncByClient.get(params.client) === current) {
          interactionPreferenceSyncByClient.delete(params.client);
        }
      },
      () => {
        if (interactionPreferenceSyncByClient.get(params.client) === current) {
          interactionPreferenceSyncByClient.delete(params.client);
        }
      },
    );
    return current;
  }

  // 3.12.2：远端灰度读取不能放进客户端就绪与创建命令：失败时串行重试会阻塞普通聊天。
  // 注册只判断本地支持能力；灰度、套餐与模型准入仍由 offPeak/create handler 在取号前校验。
  function isOffPeakToolSupported(params: {
    workspaceIdentity?: string;
    remoteSessionId?: string;
  }): boolean {
    if (!options?.resolveOffPeakClientConfig || !options.resolveOffPeakTaskService) return false;
    if (params.remoteSessionId) return false;
    return !params.workspaceIdentity || !isRemoteWorkspaceIdentity(params.workspaceIdentity);
  }

  /**
   * 服务端「提供」（docs/dynamic-workflow/launch.md「Gray release」）：Host 读取一次并在本进程内固定。
   * 三点理由：
   *   1. 判定落在 client 就绪路径上，不能每次建会话都等远端——3.12.2 已因此回归过一次；
   *   2. 读取失败按需加载（DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE = onDemand）闩住且不再重试，
   *      避免离线时每条 create 都赔上一次请求超时；代价是离线启动的 Host 到重启前都是 onDemand；
   *   3. 服务端翻转灰度按设计在下一个 Host 进程生效（provider 侧另有 1h 快照与 forceRefresh）。
   * 与 Off-Peak 不同：远程 workspace 同样可用，所以这里不看 workspaceIdentity / remoteSessionId。
   */
  function resolveDynamicWorkflowOffer(): Promise<DynamicWorkflowClientConfig | undefined> {
    const resolve = options?.resolveDynamicWorkflowClientConfig;
    if (!resolve) return Promise.resolve(undefined);
    state.dynamicWorkflowOffer ??= (async () => {
      try {
        return await resolve();
      } catch (error) {
        // 读取抛错说明不了服务端意图，与 provider 的请求失败同一裁决：按需加载提供。
        // 过去返回 undefined 再在 gate 回落 disabled，离线启动的 Host 会关掉工作流入口和工具；
        // 不用 alwaysOn 是因为它让每个新会话首轮就注册十个工作流工具，太占上下文。
        logger.warn(undefined, "动态工作流灰度读取失败，按需加载处理", {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return createDynamicWorkflowClientConfig(DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE, "default");
      }
    })();
    return state.dynamicWorkflowOffer;
  }

  /** 用户选择（launch.md「The user's choice」）：本机设置权威每次现读；否则用 desktop 推来的值。 */
  async function resolveDynamicWorkflowUserMode(): Promise<DynamicWorkflowMode | undefined> {
    const read = options?.resolveDynamicWorkflowUserMode;
    if (!read) return state.pushedDynamicWorkflowUserMode;
    try {
      return normalizeDynamicWorkflowMode(await read());
    } catch (error) {
      // 设置读失败不能把功能关掉，也不能阻断建会话：按「跟随服务端」处理。
      logger.warn(undefined, "动态工作流用户选择读取失败，按跟随服务端处理", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * 生效模式 = 闩住的「提供」+ 此刻的用户选择。策略同步与三条创建路径同源调用，所以不会出现
   * "策略说开、create 说关"的裂口；选择不闩，改设置后下一次建会话立刻拿到新值。
   * `onDemand` 原样送到 CLI：它决定十个工具是首请求就注册还是等首次 `/workflow`。
   *
   * 用户选择永远生效（launch.md「The user's choice」）：提供读取失败时按 onDemand（见
   * resolveDynamicWorkflowOffer），resolver 没给值时按缺省 disabled，再套用户选择。
   * 没装配 resolver 的 Host 不接这个功能，选择不生效。
   */
  async function resolveDynamicWorkflowGate(): Promise<DynamicWorkflowMode> {
    if (!options?.resolveDynamicWorkflowClientConfig) return "disabled";
    const offer =
      (await resolveDynamicWorkflowOffer()) ??
      createDynamicWorkflowClientConfig(DEFAULT_DYNAMIC_WORKFLOW_MODE, "default");
    return applyDynamicWorkflowUserMode(offer, await resolveDynamicWorkflowUserMode()).mode;
  }

  /**
   * 把生效模式同步给一个 workspace 的 CLI（launch.md「The user's choice」）。同一 CLI 串行：
   * 每一步在执行时才读生效模式，后入队的步骤必然读到更新的选择，慢请求不会在新结论之后落地。
   * 与 CLI 已持有的策略相同就不发；关闭时发 enabled:false，让在线 CLI 的斜杠目录去掉 workflow。
   */
  function enqueueDynamicWorkflowPolicySync(entry: ActiveWorkspaceClient): Promise<void> {
    const workspaceKey = resolveWorkspaceKey(entry.workspace);
    const previous = dynamicWorkflowPolicySyncByClient.get(entry.client) ?? Promise.resolve();
    const current = previous.then(async () => {
      const mode = await resolveDynamicWorkflowGate();
      if (mode === entry.dynamicWorkflowPolicyMode) return;
      const enabled = isDynamicWorkflowModeEnabled(mode);
      try {
        await entry.client.request(
          zcodeProtocolMethods.workspaceUpdateDynamicWorkflowPolicy,
          // mode 与布尔同行（launch.md「On demand: activation」）；只认布尔的旧 CLI 的 strict
          // schema 会拒绝 mode，走下面的 warn 分支保持缺省关闭——与其它非 -32601 错误同判。
          { workspace: buildWorkspaceRef(entry.workspace), enabled, ...(enabled ? { mode } : {}) },
          zcodeWorkspaceUpdateDynamicWorkflowPolicyResultSchema,
        );
        entry.dynamicWorkflowPolicyMode = mode;
      } catch (error) {
        // 与 Off-Peak 同判据：-32601 是旧 CLI 的正常降级（其 z.object 也会丢掉 session flag，
        // 整体退回 disabled）；其它错误只记 warn，不阻断客户端就绪。
        if (!isProtocolMethodNotFoundError(error)) {
          logger.warn(undefined, "动态工作流策略同步失败，CLI 维持原策略", {
            workspaceKey,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });
    dynamicWorkflowPolicySyncByClient.set(entry.client, current);
    return current;
  }

  /**
   * 等这个 CLI 已排队的动态工作流策略重发落地（launch.md「When it takes effect」）。
   * 修复原因：用户改选择后，策略重发只入队、不等应答（DWG-23），renderer 随即作废草稿并重读
   * slash 目录。关闭时 create 不带工作流字段、readPresentation 也没有参数，两者都读 CLI 缓存的
   * 策略；若先于重发到达 CLI，重建的预热会话和重读的目录仍是旧模式。重发在
   * syncDynamicWorkflowUserMode 返回前就已入队，所以在这里等队列即可保证先后，不靠时序。
   * 失败已在队列内记 warn，这里只要先后，不要结果。
   */
  async function awaitQueuedDynamicWorkflowPolicy(client: ZCodeProtocolClient): Promise<void> {
    await dynamicWorkflowPolicySyncByClient.get(client)?.catch(() => undefined);
  }

  /** 三条创建路径共用：布尔 + mode 的下发对（关闭时两者都缺席）。先等该 CLI 的策略追平。 */
  async function resolveDynamicWorkflowSessionFlags(client: ZCodeProtocolClient): Promise<{
    dynamicWorkflowEnabled: boolean;
    dynamicWorkflowMode?: DynamicWorkflowMode;
  }> {
    await awaitQueuedDynamicWorkflowPolicy(client);
    const mode = await resolveDynamicWorkflowGate();
    return isDynamicWorkflowModeEnabled(mode)
      ? { dynamicWorkflowEnabled: true, dynamicWorkflowMode: mode }
      : { dynamicWorkflowEnabled: false };
  }

  return {
    resolveAccountRequestAuth,
    respondAccountRequestAuthWithoutInteraction,
    routeProviderRuntimeHeadersRequest,
    syncAccountProviderConfigToClient,
    ensureAccountProviderConfigSynced,
    handleAccountProviderConfigChanged,
    enqueueInteractionPreferenceSync,
    isOffPeakToolSupported,
    resolveDynamicWorkflowOffer,
    resolveDynamicWorkflowUserMode,
    resolveDynamicWorkflowGate,
    enqueueDynamicWorkflowPolicySync,
    awaitQueuedDynamicWorkflowPolicy,
    resolveDynamicWorkflowSessionFlags,
  };
}

export type AuthAndPreferences = ReturnType<typeof createAuthAndPreferences>;
