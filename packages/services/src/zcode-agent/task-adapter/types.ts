import type { Emitter } from "@zcode/rpc";
import {
  ZCODE_AGENT_PROVIDER,
  type InputId,
  type ZCodeAgentMcpServer,
  type ZCodeApiRetryStatus,
  type ZCodeBackgroundTaskControlItem,
  type ZCodeError,
  type ZCodePersistedToolCall,
  type ZCodeProvider,
  type ZCodeSlashCommand,
  type ZCodeStreamEvent,
  type ZCodeTaskRuntimeCommand,
  type ZCodeToolProjectionMemory,
} from "@zcode/shared";
import type { CuaProductMcpServerResolver } from "#src/cua-permission-broker/index.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import type { ZCodeWorkspaceEventSubscriptionParams } from "../../session/zcodeTaskService.js";
import type { ISettingService } from "#src/setting/setting.js";
import type { createBotTopicAdmission } from "../botTopicAdmission.js";
import type { IZCodeAgentService } from "../zcodeAgent.js";
import type { createZCodeAgentConnectionScope } from "../zcodeAgentConnectionScope.js";
import type { ZCodeTaskIndexSyncer } from "../zcodeTaskIndexSyncer.js";

export interface CreateZCodeTaskServiceAdapterOptions {
  zcodeAgentService: IZCodeAgentService;
  taskIndexRepo?: TaskIndexRepo;
  // syncer 现在持有 workspace emitter 和 broadcast 入口，adapter 必须共用同一实例，
  // 否则 desktop-continuous 路径和 task adapter 路径的事件订阅会分裂成两份，UI 收不全。
  taskIndexSyncer: ZCodeTaskIndexSyncer;
  settingService?: Pick<ISettingService, "get">;
  cuaProductMcpServerResolver?: CuaProductMcpServerResolver;
}

export interface TaskTarget {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  cronAutomationId?: string;
  remoteSessionId?: string;
}

export interface TaskTargetWithMcpServers extends TaskTarget {
  additionalDirectories?: string[];
  model?: string;
  thoughtLevel?: string;
  mcpServers?: ZCodeAgentMcpServer[];
  toolDenylist?: string[];
}

export type WorkspaceEventInput = string | ZCodeWorkspaceEventSubscriptionParams;
export type ZCodeSendPromptRuntimeCommand = Extract<
  ZCodeTaskRuntimeCommand,
  { type: "send_prompt" }
>;
export type ZCodeTerminalStreamEvent =
  | Extract<ZCodeStreamEvent, { type: "task_complete" }>
  | Extract<ZCodeStreamEvent, { type: "task_error" }>;

export interface LiveToolProjection {
  order: number;
  parentToolUseId: string | null;
  tool: ZCodePersistedToolCall;
  toolId: string;
}

export interface TaskAdapterState {
  // Bot 原来绕过连接 facade，导致真实附件 admission 缺少可信身份；复用既有 scope，
  // 同一 Bot 接入的附件、命令及对账共用连接，不改变桌面与手机各自的传输模式。
  botConnectionScopes: Map<string, ReturnType<typeof createZCodeAgentConnectionScope>>;
  errorEmitter: Emitter<ZCodeError>;
  taskEmitters: Map<string, Emitter<ZCodeStreamEvent>>;
  globalTaskEmitters: Map<string, Emitter<ZCodeStreamEvent>>;
  taskTargets: Map<string, TaskTarget>;
  topicAdmission: ReturnType<typeof createBotTopicAdmission>;
  runtimeCommands: Map<string, ZCodeTaskRuntimeCommand[]>;
  runtimeCommandDrains: Map<string, Promise<void>>;
  apiRetryByTaskKey: Map<string, ZCodeApiRetryStatus | null>;
  backgroundTaskControlsByTaskKey: Map<string, ZCodeBackgroundTaskControlItem[]>;
  streamedTurnText: Map<string, { messageId?: string; text: string }>;
  activePromptInputIds: Map<string, InputId>;
  toolProjectionMemoryByTaskKey: Map<string, ZCodeToolProjectionMemory>;
  liveToolProjectionsByTaskKey: Map<string, Map<string, LiveToolProjection>>;
  liveToolProjectionOrder: number;
  legacySnapshotTaskKeys: Set<string>;
  disposed: boolean;
}

export interface TaskAdapterContext {
  options: CreateZCodeTaskServiceAdapterOptions;
  state: TaskAdapterState;
  taskIndexRepo: TaskIndexRepo;
  taskIndexSyncer: ZCodeTaskIndexSyncer;
}

export const GLM_PROVIDER: ZCodeProvider = ZCODE_AGENT_PROVIDER;
export const EMPTY_SLASH_COMMANDS: ZCodeSlashCommand[] = [];
export const logger = createServiceLogger("zcode-task-service");
export const ASK_USER_QUESTION_TOOL_NAME = "AskUserQuestion";
export const EXIT_PLAN_MODE_TOOL_NAME = "ExitPlanMode";
export const EXIT_PLAN_MODE_APPROVAL_QUESTION = "Review this implementation plan.";
export const EXIT_PLAN_MODE_APPROVAL_APPROVE = "approve";

export const MAX_LIVE_TOOL_PROJECTION_TASKS = 128;
export const MAX_LIVE_TOOL_PROJECTION_TOOLS_PER_TASK = 2000;
