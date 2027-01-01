// ============================================================
// External Turn Executor Port
// ============================================================
// 与原生 LLM Loop 平级的 Turn 级外部执行器（例如 Antigravity ACP）。
// Core 只认识这里的最小宿主回调；协议、进程与持久化细节留在 adapters。

import type { PermissionDecision, SessionEventType } from "../events/session.events.js";
import type { RequestDocEditInput, RequestDocEditOutput } from "../tools/doc-edit.js";
import type {
  SearchPluginsInput,
  SearchPluginsOutput,
  SuggestPluginInstallInput,
  SuggestPluginInstallOutput,
} from "../tools/plugin-discovery.js";
import type { ModelExecutionTiming, ModelSelection, ModelUsage } from "../model/index.js";
import type { TodoItem } from "../tools/todo.js";
import type { PermissionUpdate } from "./permission.port.js";
import type { CollaborationMode, RiskLevel } from "./session.port.js";
import type { MessageWithParts, SessionEntryInfo, SessionTaskType } from "./session-store.port.js";
import type { TraceContext } from "../tracing/tracer.js";
import type { MessageId, SessionId, TurnId } from "./shared.js";

export interface ExternalTurnPartTime {
  start: number;
  end?: number;
}

export interface ExternalTurnPartBase {
  /** 稳定 part 身份；live 事件与冷恢复都用同一个 id。 */
  id: string;
  blockIndex?: number;
  metadata?: Record<string, unknown>;
}

export type ExternalTurnToolState =
  | {
      status: "pending";
      input: Record<string, unknown>;
      raw: string;
    }
  | {
      status: "running";
      input: Record<string, unknown>;
      title?: string;
      metadata?: Record<string, unknown>;
      time: { start: number };
    }
  | {
      status: "completed";
      input: Record<string, unknown>;
      output: string;
      title: string;
      metadata: Record<string, unknown>;
      time: { start: number; end: number };
    }
  | {
      status: "error";
      input: Record<string, unknown>;
      error: string;
      metadata?: Record<string, unknown>;
      time: { start: number; end: number };
    };

export type ExternalTurnPart =
  | (ExternalTurnPartBase & {
      type: "text";
      text: string;
      time?: ExternalTurnPartTime;
    })
  | (ExternalTurnPartBase & {
      type: "reasoning";
      text: string;
      time: ExternalTurnPartTime;
    })
  | (ExternalTurnPartBase & {
      type: "tool";
      callId: string;
      tool: string;
      state: ExternalTurnToolState;
    });

export type ExternalCommandShell = "powershell" | "posix";

export interface ExternalTurnPermissionRequest {
  requestId?: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  reason: string;
  riskLevel?: RiskLevel;
  mode?: CollaborationMode;
  suggestedPermissionUpdates?: PermissionUpdate[];
  optionsPolicy?: import("./permission.port.js").PermissionOptionsPolicy;
  /** 外部工具在 ACP 协议中的原始 kind（read/search/edit/delete/write/execute/fetch/other）。 */
  kind?: string;
  /**
   * 外部执行器实际执行 shell 命令所用的解释器（由执行器适配器按自身平台声明，不是 Zeno 会话 shell）。
   * Antigravity agy 在 Windows 用 PowerShell、macOS/Linux 用 POSIX shell；缺省时 Core 才回退 bashDialect。
   */
  commandShell?: ExternalCommandShell;
  /** 是否经宿主验证的 zcode-host 安全只读 MCP 调用。 */
  zcodeHostSafe?: boolean;
  /**
   * 工单 02：已验证 provenance 的 zcode-host 裸工具名（如 zcode_cua_task）。
   * 仅当 `zcodeHostSafe` 或显式分类验证通过时由 ACP 桥传入；Core 据此映射到原生工具
   * （zcode_cua_task → CuaTask）并应用 mode.intent.cuaRequiresWorkerDispatch 与执行策略。
   */
  zcodeHostToolName?: string;
  /** Antigravity child/subagent attribution when the permission bubbles from a child session. */
  childSessionId?: SessionId | string;
  subagentRole?: string;
}

export interface ExternalTurnPermissionDecision {
  decision: PermissionDecision;
  reason?: string;
  modifiedInput?: unknown;
  permissionUpdates?: PermissionUpdate[];
}

export interface ExternalTurnUserInputQuestion {
  header: string;
  question: string;
  options: Array<{
    value: string;
    label: string;
    description?: string;
    preview?: string;
  }>;
  multiSelect?: boolean;
}

export interface ExternalTurnUserInputRequest {
  interactionId?: string;
  toolCallId?: string;
  prompt: string;
  questions: ExternalTurnUserInputQuestion[];
  input?: unknown;
  mode?: CollaborationMode;
}

export interface ExternalTurnUserInputResult {
  action: "accept" | "decline" | "cancel";
  /** 用户答案按问题文本索引。 */
  answers?: Record<string, string>;
  reason?: string;
}

export interface ExternalTurnFileChange {
  path: string;
  beforeContent: string | null;
  afterContent: string | null;
  existedBefore?: boolean;
}

export interface ExternalTurnFileCheckpointRequest {
  toolCallId: string;
  toolName: string;
  files: ExternalTurnFileChange[];
  assistantMessageId?: string;
}

export interface ExternalTurnAssistantMessageCompletion {
  completed?: number;
  finish?: string;
  error?: { name: string; data?: Record<string, unknown> };
  usage?: ModelUsage;
  /** 最新单步上下文占用 token（与整轮累加 usage 解耦，供历史基线与冷恢复读取）。 */
  contextUsed?: number;
  modelTiming?: ModelExecutionTiming;
}

export interface ExternalTurnSubagentSessionDescriptor {
  childSessionId: SessionId;
  agentId: string;
  agentType: string;
  parentToolCallId?: string;
  description?: string;
  prompt?: string;
  role?: string;
  readOnly?: boolean;
  background?: boolean;
  status: "running" | "completed" | "failed" | "stopped";
}

export interface ExternalTurnChildMessageRecord {
  sessionId: SessionId;
  messageId: MessageId;
  parentId?: MessageId;
  role: "user" | "assistant";
  createdAt: number;
  completedAt?: number;
  finish?: string;
  error?: { name: string; data?: Record<string, unknown> };
  metadata?: Record<string, unknown>;
}

export interface ExternalTurnChildPartRecord {
  sessionId: SessionId;
  messageId: MessageId;
  part: ExternalTurnPart;
}

/**
 * 只读子会话投影端口：Antigravity 子代理轨迹写入 ZCode 规范 session store / event store，
 * 让现有 SubagentSessionSidePane 与冷恢复无需特判即可展示。
 */
export interface ExternalTurnChildSessionHost {
  ensureSubagentSession(input: ExternalTurnSubagentSessionDescriptor): Promise<void>;
  emitEvent(
    sessionId: SessionId,
    type: SessionEventType,
    payload: unknown,
    options?: { turnId?: TurnId },
  ): Promise<void>;
  saveMessage(input: ExternalTurnChildMessageRecord): Promise<void>;
  upsertPart(input: ExternalTurnChildPartRecord): Promise<void>;
}

/** 外部意图层（如 Antigravity）按需查询的精简原生 Worker 模型条目。 */
export interface ExternalTurnWorkerModelInfo {
  /** `providerId/modelId` 形式的原生模型引用。 */
  id: string;
  name: string;
  reasoningLevels: string[];
  isDefaultWorker: boolean;
}

export interface ExternalTurnWorkerDispatchInput {
  role: string;
  rolePrompt?: string;
  description: string;
  prompt: string;
  acceptanceCriteria?: string;
  model?: string;
  reasoningEffort?: string;
  readOnly?: boolean;
  isolation?: "worktree";
}

export interface ExternalTurnApprovalOptions {
  readonly signal?: AbortSignal;
}

export interface ExternalTurnApprovalPending {
  status: "awaiting_user_approval";
  requestId?: string;
  message: string;
}

export interface ExternalTurnWorkerDispatchResult {
  status: "launched" | "launching" | "denied" | "unavailable" | "invalid_request" | "awaiting_user_approval";
  requestId?: string;
  agentId?: string;
  role: string;
  model?: string;
  message?: string;
}

/** 一次确认多个独立 Worker 的批量派发输入（1–16 项，每项结构同单条派发）。 */
export interface ExternalTurnWorkerBatchDispatchInput {
  workers: ExternalTurnWorkerDispatchInput[];
}

export interface ExternalTurnWorkerBatchDispatchItemResult {
  agentId?: string;
  role: string;
  model?: string;
  status: "launched" | "failed";
  message?: string;
}

export interface ExternalTurnWorkerBatchDispatchResult {
  status: "launched" | "launching" | "denied" | "unavailable" | "invalid_request" | "awaiting_user_approval";
  requestId?: string;
  workers?: ExternalTurnWorkerBatchDispatchItemResult[];
  message?: string;
}

export interface ExternalTurnWorkerMessageInput {
  agentId: string;
  message: string;
  summary?: string;
}

export interface ExternalTurnWorkerMessageResult {
  status: "sent" | "failed" | "denied" | "unavailable" | "awaiting_user_approval";
  requestId?: string;
  agentId: string;
  delivery?: string;
  message?: string;
}

export interface ExternalTurnWorkerStatusItem {
  agentId: string;
  description: string;
  role?: string;
  agentType?: string;
  status: string;
  model?: string;
  startedAt?: number;
  completedAt?: number;
  report?: string;
  error?: string;
}

export interface ExternalTurnWorkerWorktreeInput {
  agentId: string;
  action: "diff" | "merge" | "discard";
  operationId?: string;
  commitMode?: "patch" | "commit";
  commitMessage?: string;
  userAuthorizedRework?: boolean;
  includePatch?: boolean;
  maxBytes?: number;
}

export interface ExternalTurnWorkerStatusInput {
  agentId?: string;
}

export interface ExternalTurnWorkerStatusResult {
  workers: ExternalTurnWorkerStatusItem[];
  total: number;
  truncated: boolean;
}

/**
 * 外部意图层（Antigravity）经 zcode-host MCP 桥接触达 Zeno 唯一 subagentPort 的宿主能力。
 * 由 Core 独占实现：模型目录过滤、模式门控、Worker 派发审批、异步启动与 SendMessage 续接；
 * adapters 只按契约调用，绝不直接依赖 Core。
 */
export interface ExternalTurnWorkerHost {
  listModels(): Promise<ExternalTurnWorkerModelInfo[]>;
  dispatch(
    input: ExternalTurnWorkerDispatchInput,
    options?: ExternalTurnApprovalOptions,
  ): Promise<ExternalTurnWorkerDispatchResult>;
  /** 批量派发：Core 弹卡前全量预检，单次合并确认卡批准后并行启动全部 Worker。 */
  dispatchBatch?(
    input: ExternalTurnWorkerBatchDispatchInput,
    options?: ExternalTurnApprovalOptions,
  ): Promise<ExternalTurnWorkerBatchDispatchResult>;
  message(
    input: ExternalTurnWorkerMessageInput,
    options?: ExternalTurnApprovalOptions,
  ): Promise<ExternalTurnWorkerMessageResult>;
  status(input: ExternalTurnWorkerStatusInput): Promise<ExternalTurnWorkerStatusResult>;
  /** Inspect / merge / discard an isolated Worker's Host-managed worktree (5th fixed zcode-host tool). */
  worktree?(input: ExternalTurnWorkerWorktreeInput): Promise<Record<string, unknown>>;
  /** 同步只读快照：本 session 是否仍有在跑的 Zeno 后台 Worker（供进程 LRU 回收 pinned 判定）。 */
  hasRunningWorkers?(): boolean;
}

/**
 * Core 实现给外部执行器的宿主端口：
 * 所有事件、消息、part、checkpoint 与交互都走 ZCode 规范通道，
 * 保证 Desktop/Web 投影与冷恢复不需要任何特判。
 */
export interface ExternalTurnHost {
  emitEvent(
    type: import("../events/session.events.js").SessionEventType,
    payload: unknown,
  ): Promise<void>;
  ensureAssistantMessage(): Promise<MessageId>;
  /** 运行中转向后开启新的 assistant message 段，确保冷恢复同样分离转向前的回复尾部。 */
  beginAssistantMessageSegment?(): Promise<MessageId>;
  upsertPart(part: ExternalTurnPart): Promise<void>;
  updateTodos(todos: TodoItem[]): Promise<void>;
  requestPermission(
    request: ExternalTurnPermissionRequest,
  ): Promise<ExternalTurnPermissionDecision>;
  requestUserInput(request: ExternalTurnUserInputRequest): Promise<ExternalTurnUserInputResult>;
  recordFileCheckpoint(request: ExternalTurnFileCheckpointRequest): Promise<void>;
  completeAssistantMessage(update?: ExternalTurnAssistantMessageCompletion): Promise<void>;
  /** 外部执行器回合中收到实时 usage_update 时增量上报上下文水位（不改写账单累计）。 */
  reportContextUsage?(update: {
    readonly contextWindowSize?: number;
    readonly contextUsed?: number;
    readonly usage?: ModelUsage;
  }): Promise<void>;
  /** 读取当前会话规范活动分支消息，供外部执行器按受控预算构建 Handoff。 */
  readCanonicalMessages?(): Promise<MessageWithParts[]>;
  /** 只读解析当前会话的图片 artifact，或以 inline:<partId> 引用该会话已保存的内联图片。 */
  readImageAttachment?(
    ref: string,
  ): Promise<
    { readonly dataBase64: string; readonly mimeType: string; readonly bytes: number } | undefined
  >;
  /** 读写会话级持久条目（例如 Antigravity 的 profileId 绑定与 Handoff 索引）。 */
  listSessionEntries?(input: { type?: string }): Promise<SessionEntryInfo[]>;
  saveSessionEntry?(input: SessionEntryInfo): Promise<void>;
  /** 只读子代理会话投影通道；旧宿主缺省时 Antigravity 仍可运行，只是不落库子会话轨迹。 */
  childSessions?: ExternalTurnChildSessionHost;
  /** Intent 外部意图层派发/续接/查询 Zeno 原生 Worker 的桥接通道；旧宿主缺省时 zcode-host Worker 工具返回不可用。 */
  workers?: ExternalTurnWorkerHost;
  /** Intent 外部意图层提交纯文档修改总卡的桥接通道；旧宿主缺省时 zcode_request_doc_edit 返回不可用。 */
  docEdit?: ExternalTurnDocEditHost;
  /** 官方插件发现与安装推荐桥接通道；工具静态注册，按轮次 pluginDiscoveryUi 实时门控。 */
  pluginDiscovery?: ExternalTurnPluginDiscoveryHost;
  /** 定时任务桥接通道；工具静态注册，写操作走 permissionBroker 并在定时执行轮硬拒。 */
  automation?: ExternalTurnAutomationHost;
  /** 跨会话协同桥接通道；按 sessionControlKind（cli/app）静态注册，写操作走 permissionBroker。 */
  sessionControl?: ExternalTurnSessionControlHost;
  /** 群聊/IM 话题附件下载桥接通道；复用 Core readTopicResourceFromSession 授权与托管落盘。 */
  topicResource?: ExternalTurnTopicResourceHost;
  /** 工单 02：Host CUA 能力门面（Antigravity zcode-host 的 zcode_cua_* 3 工具）。 */
  cua?: import("./cua.port.js").CuaHost;
}

export interface ExternalTurnTopicResourceHost {
  read(
    input: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly toolCallId?: string },
  ): Promise<
    { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: string }
  >;
}

/** 外部执行器（zcode-host）触达 Zeno 唯一 pluginDiscoveryPort 的契约。 */
export interface ExternalTurnPluginDiscoveryHost {
  search(
    input: SearchPluginsInput,
    options?: { readonly signal?: AbortSignal; readonly toolCallId?: string },
  ): Promise<SearchPluginsOutput | { readonly error: string; readonly unavailable?: boolean }>;
  suggest(
    input: SuggestPluginInstallInput,
    options?: { readonly signal?: AbortSignal; readonly toolCallId?: string },
  ): Promise<SuggestPluginInstallOutput>;
  isEnabledForTurn(): boolean;
}

export type ExternalTurnAutomationAction = "list" | "create" | "update" | "delete" | "pauseSelf";

export interface ExternalTurnAutomationHost {
  invoke(
    action: ExternalTurnAutomationAction,
    input: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly toolCallId?: string },
  ): Promise<
    | { readonly ok: true; readonly data: unknown }
    | { readonly ok: false; readonly error: string; readonly code?: string }
  >;
}

export type ExternalTurnSessionControlMethod =
  | "listSessions"
  | "readSession"
  | "createSession"
  | "forkSession"
  | "sendToSession"
  | "waitSessions"
  | "interruptSession"
  | "renameSession"
  | "listProjects"
  | "openSession"
  | "setSessionArchived"
  | "setSessionPinned";

export interface ExternalTurnSessionControlHost {
  readonly kind: "cli" | "app";
  invoke(
    method: ExternalTurnSessionControlMethod,
    input: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly toolCallId?: string },
  ): Promise<
    | { readonly ok: true; readonly data: unknown }
    | { readonly ok: false; readonly error: string; readonly code?: string }
  >;
}

/**
 * 外部意图层（Antigravity zcode-host）经 MCP 桥接触达 Zeno 唯一纯文档修改总卡的宿主能力。
 * 预检、磁盘 stat、弹唯一总卡、获批物理删除与写入本轮白名单的唯一所有者都是 Core。
 */
export interface ExternalTurnDocEditHost {
  requestDocEdit(
    input: RequestDocEditInput,
    options?: ExternalTurnApprovalOptions,
  ): Promise<RequestDocEditOutput>;
}

export interface ExternalTurnImageAttachment {
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly fileName?: string;
}

export interface ExternalTurnExecutionRequest {
  sessionId: SessionId;
  turnId: TurnId;
  userMessageId?: MessageId;
  traceContext: TraceContext;
  selection: ModelSelection;
  input: string;
  /** 仅首轮透传给支持 promptCapabilities.image 的外部 ACP 引擎（如 Antigravity）。 */
  images?: readonly ExternalTurnImageAttachment[];
  workspaceRoot: string;
  workingDirectory: string;
  mode: CollaborationMode;
  planEnabled?: boolean;
  /** 会话当前入口治理模式（权威）：native（默认）/ intent；旧 planEnabled 作为派生兼容镜像。 */
  governanceMode?: "native" | "intent";
  /** 宿主会话任务类型；外部执行器据此复用与原生一致的主记忆任务门控。 */
  taskType?: SessionTaskType;
  /** 宿主是否切换到 claude-mem 统一记忆提示词模式。 */
  memoryPromptMode?: "claude-mem";
  /** 宿主附加工作目录（仅 session/new 且非空时写入静态环境块）。 */
  additionalDirectories?: readonly string[];
  /** 宿主实时读取的回复语言偏好；null=未设置/清除，undefined=读取跳过/不改变。 */
  replyLanguage?: string | null;
  /** 当前轮冻结的 Output Style；null/undefined=默认样式。 */
  outputStyle?: { readonly name: string; readonly prompt: string } | null;
  /** 本轮输入是否来自支持 pluginInstall 卡片且开启「插件自动推荐」的端。 */
  pluginDiscoveryUi?: boolean;
  /** Host 准入注入的本轮定时任务身份（供 zcode_cron_pause_self 使用）。 */
  automationId?: string;
  /** 当前轮是否为定时任务执行轮（硬拒 zcode_cron_create/update/delete）。 */
  isAutomationTurn?: boolean;
  abortSignal: AbortSignal;
  host: ExternalTurnHost;
}

export interface ExternalTurnExecutionResult {
  response: string;
  toolCallCount: number;
  usage?: ModelUsage;
  /** 外部执行器上报的当前模型上下文容量上限（例如 ACP usage_update.size）；缺省保持 undefined。 */
  contextWindowSize?: number;
  /** 外部执行器上报的当前会话上下文已占用 token（例如 ACP usage_update.used）。 */
  contextUsed?: number;
  stopReason?: string;
  /** ACP 请求边界与排除本地阻塞后的模型用时样本。 */
  modelTiming?: ModelExecutionTiming & { startedAt: number; firstTokenAt?: number };
}

export interface ExternalTurnCompactRequest {
  sessionId: SessionId;
  turnId: TurnId;
  traceContext: TraceContext;
  selection: ModelSelection;
  workspaceRoot: string;
  workingDirectory: string;
  mode: CollaborationMode;
  planEnabled?: boolean;
  governanceMode?: "native" | "intent";
  /** 恢复外部会话时与普通轮共用记忆工具门控。 */
  taskType?: ExternalTurnExecutionRequest["taskType"];
  memoryPromptMode?: ExternalTurnExecutionRequest["memoryPromptMode"];
  customInstructions?: string;
  abortSignal: AbortSignal;
}

export interface ExternalTurnCompactResult {
  compacted: boolean;
  reason?: "nothing_to_compact";
  stopReason?: string;
  usage?: ModelUsage;
  contextWindowSize?: number;
  contextUsed?: number;
}

export interface ExternalTurnBindingInvalidationOptions {
  /** 触发作废的 rewind/CDP 分支锚点；绑定同步点早于该点时立即作废。 */
  rewindTargetMessageId?: MessageId;
  /** rewind 后仍保留在规范分支上的消息 ID 列表；若绑定 lastSyncedMessageId 仍在其中则无需作废。 */
  keptMessageIds?: readonly MessageId[];
}

export interface ExternalTurnSteerResult {
  accepted: boolean;
  reason?: string;
  response?: string;
  stopReason?: string;
}

export interface ExternalTurnExecutorPort {
  supportsSelection(selection: ModelSelection): boolean;
  executeTurn(request: ExternalTurnExecutionRequest): Promise<ExternalTurnExecutionResult>;
  /** 原生手动上下文压缩（例如 Antigravity ACP `/compact`）；复用既有会话绑定。 */
  compactSession?(request: ExternalTurnCompactRequest): Promise<ExternalTurnCompactResult>;
  /**
   * 编辑/重试、对话撤回、跨引擎压缩或签名损坏时立即作废该会话的外部引擎会话绑定，
   * 下一轮由执行器从 ZCode 规范历史干净重建。
   */
  invalidateSessionBindings?(
    sessionId: SessionId,
    reason: string,
    options?: ExternalTurnBindingInvalidationOptions,
  ): Promise<void>;
  /** 运行中插话转向：返回当前执行器是否支持（Antigravity >= 1.5.0）。 */
  supportsTurnSteering?(sessionId: SessionId): Promise<boolean> | boolean;
  /** 运行中插话转向：以新的 session/prompt 而非 session/cancel 注入当前轮。 */
  steerTurn?(sessionId: SessionId, input: string): Promise<ExternalTurnSteerResult>;
  /** 标记当前窗口聚焦会话（供空闲进程 LRU 回收保活至少 1 个聚焦会话）；传 undefined 取消标记。 */
  setFocusedSession?(sessionId: SessionId | string | undefined): void;
  close?(): Promise<void>;
  closeSession?(sessionId: SessionId): Promise<void>;
}
