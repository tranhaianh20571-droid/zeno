import type {
  SessionLifecycleSnapshot,
  RendererTelemetryEventPayload,
  OffPeakLifecycleNotification,
  RequestVerificationConfig,
  ChannelReplyHostRequest,
  ChannelReplyResult,
  LocalTtftFacts,
  ZCodeTopicResourceReadParams,
  ZCodeProtocolTrace,
  ZCodePromptAttachment,
  SubagentRuntimeConfig,
  TraceId,
  OfficialAuthConsumerKind,
  ZCodeAutomation,
  ZCodeAutomationRun,
  DynamicWorkflowClientConfig,
  DynamicWorkflowMode,
  AgentLaneResourceSample,
  ZCodeMcpTelemetryEvent,
  ZCodeMcpResourceSample,
  ZCodeToolExecResource,
  ZCodePluginOperationProgressNotification,
  ZCodeProtocolRequestId,
  ZCodeProviderRuntimeHeadersCancelled,
  ZCodeSessionRuntimePreferencesScope,
  ZCodeSessionRuntimePreferencesResult,
} from "@zcode/shared";
import type { CredentialCipher } from "@zcode/shared/credential-security";
import type { WorkerWorktreeHostService } from "#src/managed-worktree-tasks/index.js";
import type { RemoteConversationTelemetry } from "#src/conversation-telemetry/remoteConversationTelemetry.js";
import type { RemoteConversationTelemetryEvent } from "@zcode/shared/conversation-telemetry";
import type { AppControlService } from "#src/app-control/contract.js";
import type { IImageGenerationService } from "#src/image-generation/contract.js";
import type { IWebSearchService } from "#src/web-search/contract.js";
import type { PluginUiToolResultNotification } from "@zcode/shared/mcp-apps";
import type { Emitter, IDisposable } from "@zcode/rpc";
import type { AccountProviderConfigSnapshot, ModelSelectionView, ProviderSource } from "@zcode/provider";
import type { OffPeakClientConfig } from "#src/coding-plan-subscription/codingPlanSubscription.js";
import { createOfficialMcpIssuanceAudit } from "#src/official-mcp/officialMcpIssuanceAudit.js";
import type { IAccountRequestAuthService } from "#src/model-provider/accountRequestAuthService.js";
import { createContextCompositionClient } from "#src/zcode-agent/contextCompositionClient.js";
import { createPluginHostQueriesClient } from "#src/zcode-agent/pluginHostQueriesClient.js";
import type {
  ZCodeAgentAppRuntimePreferences,
  ZCodeAgentServiceEvent,
  ZCodeAgentProviderRuntimeHeadersRequest,
  ZCodeAgentSessionTarget,
  ZCodeAgentSessionRuntimePreferencesRequest,
  ZCodeAgentWorkspaceTarget,
  ZCodeAgentCuaPermissionObservation,
} from "../zcodeAgent.js";
import type {
  ConversationTopicWireCandidate,
  ConversationTelemetryInput,
  SessionsIndexTopicWireCandidate,
  WorkspaceConfigTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import type { AutomationService } from "#src/session/automationService.js";
import type { AutomationRepo } from "#src/session/automationRepo.js";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import type { ZCodeAgentProcessManager, ZCodeAgentProcessManagerOptions } from "../zcodeAgentProcessManager.js";
import type { IOffPeakTaskService } from "#src/session/offPeakTask.js";
import type { ZCodeProtocolClient } from "../zcodeProtocolClient.js";
import type { BrowserAmbientContextExecutor } from "../zcodeAgentBrowserAmbientContext.js";
import { createCuaOperationTurnTracker, type CuaOperationWorkspaceTarget, type CuaOperationStateReporter } from "../cuaOperationTurnTracker.js";
import type { PipSessionEvent } from "@zcode/zcode-cua/pip-session";

export interface PendingPermissionRequest {
  client: ZCodeProtocolClient;
  protocolRequestId: ZCodeProtocolRequestId;
}

export interface PendingProviderRuntimeHeadersRequest extends PendingPermissionRequest {
  request: ZCodeAgentProviderRuntimeHeadersRequest;
  interactionRequired?: boolean;
  responding?: boolean;
}

export interface PendingSessionRuntimePreferencesRequest extends PendingPermissionRequest {
  workspace: ZCodeAgentWorkspaceTarget;
  request: ZCodeAgentSessionRuntimePreferencesRequest;
  timeout: ReturnType<typeof setTimeout>;
  workspaceKey: string;
}

export type SessionCreateCompatField =
  | "persistence"
  | "thoughtLevel"
  | "mcpServers"
  | "toolAllowlist"
  | "toolDenylist"
  | "offPeakToolEnabled"
  | "dynamicWorkflowEnabled"
  | "dynamicWorkflowMode";
export type SessionResumeCompatField =
  | "thoughtLevel"
  | "mcpServers"
  | "toolAllowlist"
  | "toolDenylist"
  | "offPeakToolEnabled"
  | "dynamicWorkflowEnabled"
  | "dynamicWorkflowMode";
export type SessionSendCompatField =
  | "browserAmbientContext"
  | "automationId"
  | "offPeakTaskId"
  | "offPeakRunType"
  | "botDeliveryTarget"
  | "toolDenylist";

export interface SessionEventSequenceState {
  assignedSeqByEventId: Map<string, number>;
  assignedSeqEventIds: string[];
  liveEventIds: Set<string>;
  liveEventIdOrder: string[];
  lastAssignedSeq: number;
}

export interface ModelSelectionReadinessSource {
  getView(): Promise<ModelSelectionView>;
  onDidChange?: (listener: (view: ModelSelectionView) => void) => IDisposable;
}

export interface ZCodeAgentProviderReadinessSnapshot {
  readonly providerCount: number;
  readonly revision: string;
  readonly readiness: {
    readonly ready: boolean;
    readonly providerId?: string;
    readonly modelId?: string;
  };
}

export interface WaitingWorkspaceStartup {
  cancelled: boolean;
  lastLoggedRevision?: string;
  starting?: Promise<ZCodeProtocolClient>;
  workspace: ZCodeAgentWorkspaceTarget;
}

export interface ActiveWorkspaceClient {
  client: ZCodeProtocolClient;
  interactionPreferencesReady?: Promise<void>;
  /**
   * 只记录该进程生命周期内是否曾通过 provider/model 启动门禁。
   * 只读 topic 可以先启动 CLI，但不能因此让后续 create/command 绕过门禁。
   */
  modelExecutionEnabled: boolean;
  workspace: ZCodeAgentWorkspaceTarget;
  /**
   * 该 CLI 进程当前持有的动态工作流策略（launch.md「The user's choice」）。CLI 启动时缺省关闭，
   * 只在 workspace/updateDynamicWorkflowPolicy 成功后更新；重同步据此跳过没有变化的请求。
   */
  dynamicWorkflowPolicyMode: DynamicWorkflowMode;
}

export type AccountRequestAuthOptions =
  | { accountRequestAuthService?: undefined; readRequestVerificationConfig?: undefined }
  | {
      accountRequestAuthService: IAccountRequestAuthService;
      readRequestVerificationConfig: () => Promise<RequestVerificationConfig | null>;
    };

export type CreateZCodeAgentServiceOptions = CreateZCodeAgentServiceBaseOptions &
  AccountRequestAuthOptions;

export interface CreateZCodeAgentServiceBaseOptions extends Omit<
  ZCodeAgentProcessManagerOptions,
  "idleTimeoutMs"
> {
  /** 仅供 MCP 状态探测进程使用，不能把空闲回收传给 chat。 */
  mcpStatusIdleTimeoutMs?: number;
  /** Desktop Host 注入：Agent 插件推荐事实在此单点转成插件业务埋点。 */
  reportPluginTelemetryEvent?: (event: RendererTelemetryEventPayload) => void;
  accountProviderConfigSource?: ProviderSource<AccountProviderConfigSnapshot>;
  /** Desktop Host 请求 Main 登记 Agent 已授权的精确本地视频路径。 */
  authorizeLocalMediaPreviewPath?: (path: string) => Promise<string>;
  modelSelectionReadinessSource?: ModelSelectionReadinessSource;
  prepareRuntimeWorkspace?: (workspace: ZCodeAgentWorkspaceTarget) => Promise<void>;
  readSubagentRuntimeConfig?: (workspace: {
    workspacePath: string;
    workspaceIdentity?: string;
  }) => Promise<SubagentRuntimeConfig>;
  /**
   * Agent 回复语言（同步、只读内存，null 为未设置），应答 CLI 的 session/readReplyLanguage。
   * 只有 Desktop Host 注入（值由 Main 持有并推送）；未注入的 Host（远端、Web）回答 null。
   */
  resolveReplyLanguage?: () => string | null;
  sessionRuntimePreferencesAuthority?: "local" | "external";
  prepareProjectExecution?: (
    projectId: string,
  ) => Promise<import("@zcode/shared").ProjectExecutionSnapshot>;
  prepareSessionCreation?: (
    target: Omit<ZCodeAgentSessionTarget, "sessionId"> & {
      sessionId?: string;
      projectId: string | null;
      creationCommand?: { clientId: string; commandId: string };
      additionalDirectories?: string[];
    },
  ) => Promise<{ sessionId: string; additionalDirectories: string[] }>;
  /** fork 提交后、ACK 返回前完成 Host 归属交接；duplicate 重放须幂等。 */
  prepareForkCreation?: (
    target: ZCodeAgentSessionTarget & { parentSessionId: string },
  ) => Promise<void>;
  resolveSessionDirectories?: (target: ZCodeAgentSessionTarget) => Promise<string[]>;
  /**
   * 会话操作闸门（受管 worktree 删除租约，docs/git/worktree.md §8.3）：会话命令与冷订阅经它执行，
   * 会话 cwd 位于删除中的 worktree 时被拒绝。由受管 worktree 服务提供。
   */
  runSessionOperation?: <T>(
    target: ZCodeAgentSessionTarget,
    operation: () => Promise<T>,
  ) => Promise<T>;
  resolveSessionRuntimePreferences?: (
    scope: ZCodeSessionRuntimePreferencesScope,
  ) => Promise<ZCodeSessionRuntimePreferencesResult>;
  /** manual run 落库后由当前 host 直接派发；返回时 prompt 必须已被 session 接受。 */
  onAutomationManualRunRequested?: (params: {
    automation: ZCodeAutomation;
    run: ZCodeAutomationRun;
  }) => Promise<void>;
  /**
   * Off-Peak 会话内创建。config 同时承担曝光门（enabled && Selection View 非空 →
   * session create/resume 下发 offPeakToolEnabled）与缺省解析（model=白名单末位 /
   * thoughtLevel=最高档）；service 供 offPeak/create、offPeak/list 协议 handler 调用。
   * 两者任一缺省即整体关闭（纯 CLI / desktop-attached-remote 装配不传）。
   */
  resolveOffPeakClientConfig?: () => Promise<OffPeakClientConfig | undefined>;
  /**
   * 动态工作流灰度快照。Host 是唯一裁决者：
   * 结果既作为 workspace 级事实下发给 CLI，也决定 session create/resume/v4 是否带
   * dynamicWorkflowEnabled。缺省不传（纯 CLI 装配）= 永远关闭，与 CLI 缺省一致。
   */
  resolveDynamicWorkflowClientConfig?: () => Promise<DynamicWorkflowClientConfig | undefined>;
  /**
   * 用户选择的读取点（launch.md「The user's choice」）：拥有设置权威的 Host 注入，每次使用时读取
   * 设置文件。desktop-attached remote Host 不注入，改用 desktop 推来的值（syncDynamicWorkflowUserMode）。
   */
  resolveDynamicWorkflowUserMode?: () => Promise<DynamicWorkflowMode | undefined>;
  /** 用户选择同步后交给装配层转发（Desktop Host 推给本窗口的远程 Host）；值取自本机设置。 */
  forwardDynamicWorkflowUserMode?: (mode: DynamicWorkflowMode | undefined) => void;
  resolveOffPeakTaskService?: () =>
    | Pick<IOffPeakTaskService, "createTask" | "list" | "getCodingPlanSupport">
    | undefined;
  /** Worker 按需受管 worktree 的 Host 服务（worktreeWorkerWorktree/* 协议 handler 调用）；缺省 = 不支持。 */
  resolveWorkerWorktreeService?: () => WorkerWorktreeHostService | undefined;
  /** 工单 02：Host CUA 驱动服务（interaction/cuaApps 反向请求）。 */
  resolveCuaDriverService?: () => import("../../cua-driver/contracts.js").ICuaDriverService | undefined;
  /** 工单 02：CuaOverlay 命令执行桥（Host → Desktop Main 透明叠加层）；缺省返回 unavailable。 */
  cuaOverlayExecutor?: (
    command: import("@zcode/shared").CuaOverlayCommand,
  ) => Promise<import("@zcode/shared").CuaOverlayResult>;
  /** 工单 02：CLI 侧 CuaModelPort 执行器注册（Host 快慢脑 → interaction/cuaModel → CLI 模型适配器）。 */
  registerCuaModelExecutor?: (
    executor: (
      request: import("@zcode/shared").CuaModelRequest,
      options?: { signal?: AbortSignal },
    ) => Promise<import("@zcode/shared").CuaModelResult>,
  ) => void;
  /**
   * browser-use 执行桥：把 agent 的 interaction/browserExecute 反向请求转发到 main
   * （WebContentsView+CDP）。desktop host 装配时注入；缺省（纯 CLI/远控无 main）则
   * browser 命令返回 backend_unavailable，不影响其它功能。
   */
  browserControlExecutor?: BrowserAmbientContextExecutor;
  /** Gen UI 离屏沙箱预检执行桥（host→main）；缺省（纯 CLI/远控无桌面）返回 unavailable。 */
  genUiInspectExecutor?: (
    input: import("@zcode/shared/gen-ui").GenUiInspectParams,
  ) => Promise<import("@zcode/shared/gen-ui").GenUiInspectResult>;
  /** 原生图片生成 Host 唯一所有者：interaction/imageGenerate、imageInspect 直接路由到此。 */
  imageGenerationService?: IImageGenerationService;
  /** 独立托管联网搜索 Host 唯一所有者：interaction/webSearch 直接路由到此。 */
  webSearchService?: IWebSearchService;
  /** App 工具只在受信 Host 装配；handler 不接受模型自报权限。 */
  resolveAppControlService?: () => AppControlService | undefined;
  appControlSourceServerId?: string;
  channelReplyExecutor?: (request: ChannelReplyHostRequest) => Promise<ChannelReplyResult>;
  topicResourceExecutor?: (
    request: ZCodeTopicResourceReadParams &
      ZCodeAgentWorkspaceTarget & { trace?: ZCodeProtocolTrace },
    signal: AbortSignal,
  ) => Promise<ZCodePromptAttachment>;
  topicResourceValidator?: (
    request: ZCodeTopicResourceReadParams &
      ZCodeAgentWorkspaceTarget & { trace?: ZCodeProtocolTrace },
    signal: AbortSignal,
  ) => Promise<void>;
  /**
   * 官方 Server MCP 身份头解析器。Agent 进程不持有用户身份权威，
   * 经 interaction/requestOfficialMcpAuthHeaders 向 host 索取本次请求的身份头。
   *
   * 缺省时该请求一律返回 official_auth_unavailable，绝不降级为匿名请求——
   * 例如 standalone CLI 没有 host auth port 的场景。
   */
  officialMcpAuthHeadersResolver?: {
    resolveHeaders(request: {
      /** plugin-command 按「套餐可选」解析：没有套餐时只返回 ZCode 登录身份。 */
      consumer: OfficialAuthConsumerKind;
      mcpKey: string;
      pluginId: string;
      targetOrigin: string;
      workspace: { workspaceIdentity?: string; workspaceKey: string; workspacePath: string };
    }): Promise<
      | { ok: true; headers: Record<string, string> }
      | { ok: false; reason: "official_auth_unavailable" | "official_auth_plan_required" }
    >;
  };
  /**
   * 官方 MCP 可信 Origin 校验器。**host 是身份权威边界**，因此
   * targetOrigin 的校验必须在这里执行，不能只依赖 agent adapter 的 fetch wrapper——那等于让
   * 被审查方自己当审查者。desktop-attached remote 场景下 agent 跑在远端而 host 持有本地用户身份。
   *
   * 此校验约束凭据请求的目标 origin，不提供逐插件权限控制。
   * HTTP 鉴权由宿主 fetch wrapper 注入，stdio 鉴权会将凭据交给插件进程；后者
   * 必须按受信任的可执行代码管理。服务端仍须校验每次调用的身份、权限和配额。
   *
   * 缺省时一律拒绝（fail closed），不退化为"只做 schema 校验就发凭据"。
   */
  officialMcpTrustedOrigins?: {
    isTrusted(input: { pluginId: string; mcpKey: string; origin: string }): Promise<{
      detail?: string;
      trusted: boolean;
    }>;
  };
  /** 已连接的内置 CLI 复用宿主加解密，不直接访问桌面系统钥匙串。 */
  credentialCipherProvider?: CredentialCipher;
  /** desktop-local Host 注入；只消费已校验、已去重的 live session event。 */
  cuaOperationStateReporter?: CuaOperationStateReporter;
  onCuaPipSessionLifecycle?: (
    workspace: CuaOperationWorkspaceTarget,
    event: Exclude<PipSessionEvent, { kind: "focus-changed" }>,
  ) => void;
}

export interface V4SubscriptionRoute {
  workspaceKey: string;
  topic: string;
  subscriptionId: string;
  connectionId: string;
}

export interface ZCodeAgentServiceState {
  readonly sessionEmitters: Map<string, Emitter<ZCodeAgentServiceEvent>>;
  readonly providerRuntimeHeadersWorkspaceEmitters: Map<
    string,
    Emitter<ZCodeAgentProviderRuntimeHeadersRequest>
  >;
  readonly providerRuntimeHeadersCancelledEmitters: Map<
    string,
    Emitter<ZCodeProviderRuntimeHeadersCancelled>
  >;
  readonly sessionRuntimePreferencesRequestEmitter: Emitter<ZCodeAgentSessionRuntimePreferencesRequest>;
  readonly processResourceSampleEmitter: Emitter<AgentLaneResourceSample>;
  readonly pluginStartupDegradedEmitter: Emitter<{
    workspaceKey: string;
    client: ZCodeProtocolClient;
  }>;
  readonly toolExecResourceEmitter: Emitter<ZCodeToolExecResource>;
  readonly mcpResourceSamplesEmitter: Emitter<ZCodeMcpResourceSample[]>;
  readonly mcpTelemetryEmitter: Emitter<ZCodeMcpTelemetryEvent>;
  readonly pluginOperationProgressEmitters: Map<
    string,
    Emitter<ZCodePluginOperationProgressNotification>
  >;
  readonly sessionLifecycleEmitter: Emitter<{
    workspaceKey: string;
    snapshot: SessionLifecycleSnapshot;
  }>;
  readonly conversationFrameEmitters: Map<string, Emitter<ConversationTopicWireCandidate>>;
  readonly localTtftFactsEmitter: Emitter<{ workspaceKey: string; facts: LocalTtftFacts }>;
  readonly conversationTelemetryFactEmitters: Map<string, Emitter<ConversationTelemetryInput>>;
  readonly remoteConversationTelemetryEmitter: Emitter<RemoteConversationTelemetryEvent>;
  readonly remoteConversationTelemetry: Map<string, RemoteConversationTelemetry>;
  readonly offPeakLifecycleEmitters: Map<string, Emitter<OffPeakLifecycleNotification>>;
  readonly pluginUiToolResultEmitter: Emitter<
    PluginUiToolResultNotification & ZCodeAgentWorkspaceTarget
  >;
  readonly cuaPermissionObservationEmitter: Emitter<ZCodeAgentCuaPermissionObservation>;
  readonly sessionsIndexFrameEmitters: Map<string, Emitter<SessionsIndexTopicWireCandidate>>;
  readonly workspaceConfigFrameEmitters: Map<string, Emitter<WorkspaceConfigTopicWireCandidate>>;
  readonly v4ConnectionId: string;
  readonly v4SubscriptionRoutes: Map<string, V4SubscriptionRoute>;
  readonly v4RouteKeyByOwnership: Map<string, string>;
  readonly sessionEventSequenceStates: Map<string, SessionEventSequenceState>;
  readonly wiredClients: WeakSet<ZCodeProtocolClient>;
  readonly clientWorkspaces: WeakMap<ZCodeProtocolClient, Map<string, ZCodeAgentWorkspaceTarget>>;
  readonly clientSessions: WeakMap<ZCodeProtocolClient, Map<string, string>>;
  readonly clientDisposables: WeakMap<ZCodeProtocolClient, IDisposable[]>;
  readonly pendingPermissions: Map<string, PendingPermissionRequest>;
  readonly pendingUserInputs: Map<string, PendingPermissionRequest>;
  readonly activeImageGenerations: Map<string, AbortController>;
  readonly pendingProviderRuntimeHeaders: Map<string, PendingProviderRuntimeHeadersRequest>;
  readonly pendingSessionRuntimePreferences: Map<string, PendingSessionRuntimePreferencesRequest>;
  readonly activeClientsByWorkspaceKey: Map<string, ActiveWorkspaceClient>;
  readonly interactionPreferenceSyncByClient: WeakMap<ZCodeProtocolClient, Promise<void>>;
  latestAppRuntimePreferences: ZCodeAgentAppRuntimePreferences | undefined;
  dynamicWorkflowOffer: Promise<DynamicWorkflowClientConfig | undefined> | undefined;
  pushedDynamicWorkflowUserMode: DynamicWorkflowMode | undefined;
  readonly dynamicWorkflowPolicySyncByClient: WeakMap<ZCodeProtocolClient, Promise<void>>;
  readonly waitingWorkspaceStartups: Map<string, WaitingWorkspaceStartup>;
  readonly worktreeCwdClients: WeakSet<ZCodeProtocolClient>;
  readonly extensionInputSourceClients: WeakSet<ZCodeProtocolClient>;
  readonly conversationQuoteCommentClients: WeakSet<ZCodeProtocolClient>;
  readonly accountConfigSyncByClient: WeakMap<ZCodeProtocolClient, Promise<void>>;
  readonly accountConfigReceivedRevisionByClient: WeakMap<ZCodeProtocolClient, string>;
  readonly sessionTraceIdBySessionKey: Map<string, TraceId>;
  memoryDiagnostics: IDisposable | undefined;
  v4RouteRuntimeRestartDisposable: IDisposable | undefined;
  runtimeLifecycleDisposable: IDisposable | undefined;
  modelSelectionSubscription: IDisposable | undefined;
  accountProviderConfigUnsubscribe: (() => void) | undefined;
}

export interface ZCodeAgentServiceContext {
  readonly options: CreateZCodeAgentServiceOptions | undefined;
  readonly processManager: ZCodeAgentProcessManager;
  readonly cuaOperationTurnTracker: ReturnType<typeof createCuaOperationTurnTracker> | undefined;
  readonly automationRepo: AutomationRepo;
  readonly automationService: AutomationService;
  readonly automationTaskIndexRepo: TaskIndexRepo;
  readonly pluginProcessManager: ZCodeAgentProcessManager;
  readonly mcpStatusProcessManager: ZCodeAgentProcessManager;
  readonly officialMcpIssuanceAudit: ReturnType<typeof createOfficialMcpIssuanceAudit>;
  readonly contextComposition: ReturnType<typeof createContextCompositionClient>;
  readonly pluginHostQueries: ReturnType<typeof createPluginHostQueriesClient>;
  readonly accountRequestAuthService: IAccountRequestAuthService | undefined;
  readonly accountProviderConfigSource: ProviderSource<AccountProviderConfigSnapshot> | undefined;
  readonly modelSelectionReadinessSource: ModelSelectionReadinessSource | undefined;
  readonly sessionRuntimePreferencesAuthority: "local" | "external";
  readonly resolveSessionRuntimePreferences:
    | ((scope: ZCodeSessionRuntimePreferencesScope) => Promise<ZCodeSessionRuntimePreferencesResult>)
    | undefined;
  readonly state: ZCodeAgentServiceState;
}
