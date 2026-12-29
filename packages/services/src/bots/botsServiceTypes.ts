import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { BOT_MENU_COMMAND_ORDER } from "./commandOrder.js";
import {
  type BotActor,
  type BotConfig,
  type BotInboundMessage,
  type BotOutboundMessage,
  type BotProvider,
  type BotReplyGranularity,
  type BotRuntimeInfo,
  type BotWorkspaceRef,
  type Locale,
  type SelectionPrompt,
  type TaskStreamMirrorableEvent,
  ZCODE_AGENT_PROVIDER,
  type ZCodeAssistantMessagePart,
  type ZCodePromptAttachment,
  type ZCodeProvider,
  type ZCodeStreamEvent,
  type ZCodeTaskMeta,
} from "@zcode/shared";
import { createBotTaskStreamHub } from "#src/bots/taskStreamHub.js";
import { createTopicContinuation } from "#src/bots/topicContinuation.js";
import { createTopicPreparationState } from "#src/bots/topicPreparationState.js";
import { createGroupAdminAttention } from "#src/bots/groupAdminAttention.js";
import { createGroupDeliveryThrottle } from "#src/bots/groupDeliveryThrottle.js";
import { createGroupResultDelivery } from "#src/bots/groupResultDelivery.js";
import { createGroupQueueCardSync } from "#src/bots/groupQueueCard.js";
import type { BotMessageId } from "./messages.js";
import type { ICredentialService } from "../credential/credential.js";
import type { IZCodeTaskService } from "../session/zcodeTaskService.js";
import type { IProjectService } from "#src/project/contract.js";
import type { IRemoteProjectService } from "#src/remote-projects/contract.js";
import type { IBroadcastService } from "../broadcast/broadcast.js";
import type { ISettingService } from "../setting/setting.js";
import type { IModelSelectionService } from "../model-provider/providerFacadeServices.js";
import type { BotsRepo } from "./repo.js";
import type { BotRemoteRuntimeService } from "#src/bot-project-runtime/contract.js";
import type { BotProviderAdapter, BotTransientInteractionCardHandle, BotTypingTarget } from "./providers/types.js";
import type { IDisposable } from "@zcode/rpc";
import type { IBotsService } from "./bots.js";
import type { BotReplyToolCallState } from "./replyFormatter.js";

export const botsLogger = createServiceLogger("bots");

export const BOT_REPLY_GRANULARITY_OPTIONS = [
  {
    id: "assistant_changes",
    label: { "zh-CN": "标准回复", "en-US": "Standard reply" },
    aliases: ["assistant", "assistant_changes", "normal", "default", "standard", "标准回复"],
  },
  {
    id: "assistant_toolcalls_changes",
    label: { "zh-CN": "完整回复", "en-US": "Full reply" },
    aliases: ["full", "tool", "toolcalls", "assistant_toolcalls_changes", "完整回复"],
  },
  {
    id: "summary_changes",
    label: { "zh-CN": "摘要回复", "en-US": "Summary reply" },
    aliases: ["summary", "summary_changes", "latest", "摘要回复"],
  },
  {
    id: "streaming_card",
    label: { "zh-CN": "流式卡片", "en-US": "Streaming card" },
    aliases: ["stream", "streaming", "streaming_card", "流式", "流式卡片"],
  },
] as const satisfies ReadonlyArray<{
  id: BotReplyGranularity;
  label: Record<"zh-CN" | "en-US", string>;
  aliases: readonly string[];
}>;

export const BOT_EXCLUSIVE_CREDENTIAL_PROVIDERS = new Set<BotProvider>(["telegram", "feishu", "lark"]);

export const FEISHU_STREAMING_CARD_MIN_UPDATE_INTERVAL_MS = 1_000;

export const FEISHU_STREAMING_CARD_REQUEST_TIMEOUT_MS = 15_000;

export const FEISHU_STREAMING_CARD_FAILURE_BACKOFF_BASE_MS = 1_000;

export const FEISHU_STREAMING_CARD_FAILURE_CIRCUIT_THRESHOLD = 3;

export const BOT_ELICITATION_PROGRESS_BROADCAST_TIMEOUT_MS = 1_000;

export const BOT_PROVIDER_CALLBACK_ACK_TIMEOUT_MS = 3_000;

export type StreamingCardTimelineBlock =
  | {
      type: "message";
      text: string;
    }
  | {
      type: "tools";
      toolIds: string[];
    };

export const helpMessageByCommand = {
  help: "helpHelp",
  bind: "helpBind",
  status: "helpStatus",
  new: "helpNew",
  workspace: "helpWorkspace",
  model: "helpModel",
  mode: "helpMode",
  thoughtLevel: "helpThoughtLevel",
  reply: "helpReply",
} as const satisfies Record<(typeof BOT_MENU_COMMAND_ORDER)[number], BotMessageId>;

export interface BotsServiceDeps {
  credentialService: ICredentialService;
  zcodeTaskService: IZCodeTaskService;
  projectService: Pick<IProjectService, "readProjects" | "readTree" | "prepareSession">;
  remoteProjectService?: Pick<IRemoteProjectService, "readDirectory">;
  ownerHostId?: string;
  broadcastService?: IBroadcastService;
  settingService?: ISettingService;
  modelSelectionService: Pick<IModelSelectionService, "getView">;
  remoteWorkspaceService?: BotRemoteWorkspaceService;
  repo?: BotsRepo;
  // 修复原因：desktop-attached 远端启动阶段不应抢跑 bot 轮询、runtime lock 和模型候选缓存；
  // 这些后台任务属于本地桌面 host，不属于 SSH/Docker 远端首屏连接路径。
  runStartupBackgroundTasks?: boolean;
}

export type BotRemoteWorkspaceReconnectResult = Awaited<
  ReturnType<BotRemoteRuntimeService["ensureConnected"]>
>;

export type BotRemoteWorkspaceService = Pick<BotRemoteRuntimeService, "isConnected" | "ensureConnected"> &
  Partial<Omit<BotRemoteRuntimeService, "isConnected" | "ensureConnected">> & {
    resolveWorkspace?: (target: {
      workspacePath: string;
      workspaceIdentity: string;
    }) => Promise<{ workspacePath: string; workspaceIdentity: string } | null>;
  };

export interface PreparedTopicMessage {
  generation: number;
  message: BotInboundMessage;
  prepared: PreparedBotMessageContent;
}

export interface PreparedBotMessageContent {
  content: string;
  zcodeAttachments: ZCodePromptAttachment[];
}

export type BotAuthorizedCommand =
  | "help"
  | "status"
  | "new"
  | "reconnect"
  | "workspace"
  | "model"
  | "mode"
  | "thoughtLevel"
  | "task"
  | "reply"
  | "stop"
  | "message"
  | "approve";

export interface BindCodeRecord {
  botId: string;
  code: string;
  allowedWorkspaces: string[];
  expiresAt: number;
}

export interface BotModelOption {
  id: string;
  label: string;
  description?: string;
}

export interface BotModelProviderOption {
  id: string;
  label: string;
  description?: string;
  models: BotModelOption[];
}

export interface BotTaskSelectionEntry {
  task: ZCodeTaskMeta;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface BotWorkspaceSelectionEntry {
  workspace: BotWorkspaceRef;
}

export type BotPermissionOptionDisplayKind =
  | "allowOnce"
  | "allowAlways"
  | "rejectOnce"
  | "rejectAlways"
  | "custom";

export const BOT_PERMISSION_OPTION_PRIORITY = {
  allowOnce: 0,
  allowAlways: 1,
  rejectOnce: 2,
  rejectAlways: 3,
  custom: 4,
} as const satisfies Record<BotPermissionOptionDisplayKind, number>;

export const DEFAULT_BOT_ZCODE_PROVIDER: ZCodeProvider = ZCODE_AGENT_PROVIDER;

// Bot 模式硬锁 yolo：所有 bot task 一律免交互权限，且禁止通过 /mode 切换运行模式。
export const BOT_FORCED_MODE = "yolo";

export const BOT_TYPING_INTERVAL_MS = 4_000;

export const BOT_TASK_META_RETRY_DELAYS_MS = [80, 160, 320] as const;

export const BOT_MAX_ATTACHMENTS_PER_MESSAGE = 4;

export const BOT_ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 30_000;

export const REMOTE_RECONNECT_DEDUPE_TTL_MS = 3_000;

export const REMOTE_RECONNECT_DELIVERY_DEDUPE_TTL_MS = 2 * 60_000;

export const BOT_INBOUND_DELIVERY_DEDUPE_TTL_MS = 2 * 60_000;

export const BOT_AUTOMATION_DELIVERY_WARNING_TTL_MS = 5 * 60_000;

export const BOT_ELICITATION_CUSTOM_OPTION_ID = "__custom__";

export const BOT_ELICITATION_SUBMIT_OPTION_ID = "__submit__";

export const BOT_ELICITATION_SKIP_OPTION_ID = "__skip__";

export const BOT_ELICITATION_FORM_VALUE_PREFIX = "__form__:";


export interface FailedPrivateDeliveryRecord {
  id: string;
  message: BotOutboundMessage;
  bindingId: string | undefined;
  taskId: string;
  sending: boolean;
}

export interface TransientInteractionCardRecord {
  bot: BotConfig;
  taskId: string;
  handle: BotTransientInteractionCardHandle;
}

export interface LiveStatusProgressEntry {
  kind: "message" | "thought" | "tool";
  text: string;
}

export type TaskStreamSubscriptionEntry = IDisposable & {
  automation(runId?: string): void;
  imInput(): void;
};

export type BotsProviders = Record<BotProvider, BotProviderAdapter | null>;

export type BotsServiceInstance = IBotsService & {
  disposeAll(): void;
  disposeAllAndWait(): Promise<void>;
};

export interface BotsServiceState {
  bindCodes: Map<string, BindCodeRecord>;
  automationDeliveryWarningAtByKey: Map<string, number>;
  streamSubscriptions: Map<string, TaskStreamSubscriptionEntry>;
  taskStreamHub: ReturnType<
    typeof createBotTaskStreamHub<ZCodeStreamEvent | TaskStreamMirrorableEvent>
  >;
  failedPrivateDeliveries: Map<string, FailedPrivateDeliveryRecord>;
  privateReconciliations: Map<string, Promise<void>>;
  privateImTraces: Set<string>;
  watchStarts: Map<string, Promise<void>>;
  privateWatches: Map<string, { signature: string; key: string }>;
  forwardedTaskEvents: WeakSet<object>;
  privateRecoveryTimer: ReturnType<typeof setInterval> | undefined;
  privateRecoveryPending: boolean;
  streamingCardRequestControllers: Set<AbortController>;
  transientInteractionCards: Map<string, TransientInteractionCardRecord>;
  typingIntervals: Map<string, ReturnType<typeof setInterval>>;
  typingTargets: Map<string, { bot: BotConfig; target: BotTypingTarget }>;
  runningTasks: Set<string>;
  topicContinuations: Map<string, ReturnType<typeof createTopicContinuation<PreparedTopicMessage>>>;
  topicHistoryReady: Map<string, string>;
  botHistoryEpoch: Map<string, number>;
  groupHistoryEpoch: Map<string, number>;
  topicStops: Map<string, Promise<void>>;
  topicPreparation: ReturnType<typeof createTopicPreparationState>;
  topicGenerations: Map<string, number>;
  topicReplies: Map<string, Map<string, (replies: BotOutboundMessage[]) => void>>;
  liveStatusProgressByTaskId: Map<string, LiveStatusProgressEntry>;
  runtimeByBotId: Map<string, BotRuntimeInfo>;
  pendingSelectionsByContext: Map<string, SelectionPrompt>;
  pendingTaskSelectionsByContext: Map<string, Map<string, BotTaskSelectionEntry>>;
  pendingWorkspaceSelectionsByContext: Map<string, Map<string, BotWorkspaceSelectionEntry>>;
  pendingRemoteReconnectsByKey: Map<string, Promise<BotOutboundMessage[]>>;
  recentRemoteReconnectAtByKey: Map<string, number>;
  recentRemoteReconnectDeliveryAtByKey: Map<string, number>;
  recentInboundDeliveryAtByKey: Map<string, number>;
  inboundProcessingQueuesByContext: Map<string, Promise<void>>;
  botStorageMigrationPromise: Promise<void> | null;
  cachedLocale: Locale | undefined;
  shutdownPromise: Promise<void> | null;
  storageRecoveryPromise: Promise<void> | null;
  storageGeneration: number;
  stateWriteTail: Promise<void>;
  adminAttention: ReturnType<typeof createGroupAdminAttention>;
  waitForGroupDeliverySlot: ReturnType<typeof createGroupDeliveryThrottle>;
  groupDeliverySenders: Map<string, ReturnType<typeof createGroupResultDelivery>>;
  queueCards: ReturnType<typeof createGroupQueueCardSync>;
}

export interface TaskStreamSession {
  disposed: boolean;
  actor: BotActor;
  user: BotConfig;
  automationPending: boolean;
  automationRun: boolean;
  automationRuns: Set<string>;
  imInteractionRun: boolean;
  privateDeliveryFailed: boolean;
  privateCardDeliveryUnknown: boolean;
  resultRunId: string;
  resultSourceCommandId: string | undefined;
  resultInputOrigin: "desktop" | "mobile";
  resultPart: number;
  resultMentionedUserIds: string[] | undefined;
  terminalRuns: Set<string>;
  assistantParts: ZCodeAssistantMessagePart[];
  assistantReplyBuffer: string;
  sentAnyAssistantReply: boolean;
  assistantPartToolIds: Set<string>;
  toolCalls: Map<string, BotReplyToolCallState>;
  sentToolCallReplyIds: Set<string>;
}

export interface StreamingCardController {
  supportsStreamingCardReply: () => boolean;
  appendStreamingCardMessageChunk: (content: string) => void;
  appendStreamingCardMessages: (messages: readonly string[]) => void;
  hasStreamingCardMessageText: () => boolean;
  appendStreamingCardTool: (toolId: string) => void;
  setStatus: (status: "running" | "sealed" | "completed" | "error") => void;
  reset: () => void;
  syncStreamingCardReply: (trigger: string, force?: boolean) => Promise<void>;
  sealStreamingCardReply: () => Promise<void>;
  flushAssistantReplyBuffer: (force?: boolean) => Promise<void>;
}
