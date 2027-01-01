// 外部 Worker 桥接（dispatch / dispatchBatch / message / status）共享的状态索引、part 持久化与权限请求辅助。
// 从 external-turn-workers.ts 拆出以保持单文件职责与行数边界；权限与生命周期唯一所有者仍是 Core。
import {
  SessionEventType,
  createPartId,
  type MessageId,
  type ExternalTurnApprovalPending,
  type PermissionBrokerResult,
  type MessagePart,
  type ModelSelection,
  type SessionEvent,
  type ToolCallId,
  type TraceContext,
} from "@zcode/contracts";
import type { PermissionWorkerDispatchContext } from "@zcode/shared/zcode-protocol-v4";
import type { PermissionToolCapability } from "../../permission/service.js";
import type { AgentProfile } from "../../subagent/profile.js";
import type { ToolEntry } from "../../tool/types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { loadExternalProjectRules } from "../helpers/external-permission.js";
import { resolveGenUiOutputDirectory } from "../helpers/gen-ui-output.js";
import { resolveSubagentChildModelSelection } from "../helpers/subagent-selection.js";
import {
  captureRuntimeIntentTaskDocEditDecision,
  getRuntimeExternalApprovalLifetime,
  getRuntimeIntentApprovedDocPaths,
  grantRuntimeIntentWorkerDispatch,
  isRuntimeIntentWorkerDispatchAuthorized,
  readDeferredApprovalDenialFeedback,
  waitForRuntimeApproval,
  type RuntimeDeferredApprovalContext,
} from "../execution-state.js";
import { enqueueBackgroundTaskNotification } from "./background-notifications.js";

export const WORKER_TYPE = "worker";
export const AGENT_TOOL_NAME = "Agent";
export const SEND_MESSAGE_TOOL_NAME = "SendMessage";
const STATUS_ID_PREFIX = "zcode_worker_tool_";

export interface TrackedExternalWorker {
  agentId: string;
  role?: string;
  description: string;
  childSessionId?: string;
}

export interface ExternalTurnWorkerHostOptions {
  traceContext: TraceContext;
  abortSignal?: AbortSignal;
  events: SessionEvent[];
  ensureAssistantMessage: () => Promise<MessageId>;
}

export type EmitExternalWorkerEvent = (
  type: typeof SessionEventType.PermissionRequested | typeof SessionEventType.PermissionResolved,
  payload: Record<string, unknown>,
) => Promise<void>;

// 会话级已派发 Worker 索引以 runtime 为弱键共享：外部执行器的 host 每轮重建，若放在闭包里会在下一轮丢失。
const trackedWorkersByRuntime = new WeakMap<
  AgentRuntimeInternal,
  Map<string, TrackedExternalWorker>
>();

export function trackedWorkersFor(
  runtime: AgentRuntimeInternal,
): Map<string, TrackedExternalWorker> {
  let tracked = trackedWorkersByRuntime.get(runtime);
  if (!tracked) {
    tracked = new Map();
    trackedWorkersByRuntime.set(runtime, tracked);
  }
  return tracked;
}

export function createExternalWorkerToolCallId(): string {
  return `${STATUS_ID_PREFIX}${crypto.randomUUID()}`;
}

export function extractWorkerModelRef(
  runtime: AgentRuntimeInternal,
  input: {
    profile?: AgentProfile;
    parentSelection?: ModelSelection;
    model?: string;
    reasoningEffort?: string;
  },
  fallbackLabel: string,
): string {
  try {
    const profile = input.profile ?? {
      name: WORKER_TYPE,
      source: "built-in" as const,
      description: "",
      systemPrompt: "",
    };
    const { selection } = resolveSubagentChildModelSelection({
      profile,
      ...(input.parentSelection ? { parentSelection: input.parentSelection } : {}),
      ...(input.model?.trim() ? { explicitModel: input.model.trim() } : {}),
      ...(input.reasoningEffort?.trim()
        ? { explicitReasoningEffort: input.reasoningEffort.trim() }
        : {}),
      ...(runtime.modelCatalogPort ? { catalog: runtime.modelCatalogPort } : {}),
    });
    return `${selection.providerId}/${selection.modelId}`;
  } catch {
    return fallbackLabel;
  }
}

type SubagentPortLaunch = NonNullable<import("@zcode/contracts").SubagentPort["launch"]>;
export type LaunchedBackgroundOutput = Extract<
  Awaited<ReturnType<SubagentPortLaunch>>,
  { status: "async_launched" }
>;

export async function persistLaunchedWorkerToolPart(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnWorkerHostOptions,
  input: {
    toolCallId: string;
    agentInput: Record<string, unknown>;
    description: string;
    agentType: string;
    output: LaunchedBackgroundOutput;
    startedAt: number;
    traceContext: TraceContext;
  },
): Promise<void> {
  try {
    const messageID = await options.ensureAssistantMessage();
    const facts = {
      agentId: input.output.agentId,
      childSessionId: input.output.childSessionId,
      outputFile: input.output.outputFile,
      background: true as const,
      agentType: input.agentType,
      description: input.description,
    };
    // 与原生后台 Agent 工具结算后的 part 同形：subagent-session-query 据此把该 Worker 纳入侧边栏目录、
    // 1 跳纠偏与冷恢复索引（只收 tool:"Agent"/"Task" 且 part.metadata 带结构化事实的 part）。
    const part: MessagePart = {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID,
      type: "tool",
      callID: input.toolCallId as ToolCallId,
      tool: AGENT_TOOL_NAME,
      metadata: facts,
      state: {
        status: "completed",
        input: input.agentInput,
        output: JSON.stringify(input.output),
        title: input.description,
        metadata: facts,
        time: { start: input.startedAt, end: Date.now() },
      },
    };
    await runtime.persistPart(part, input.traceContext);
  } catch (error) {
    runtime.logger?.warn("Failed to persist zcode-host worker dispatch part for side pane", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "external_turn.worker.part_persist_failed",
      module: "core.runtime",
      sessionId: String(runtime.sessionId),
    });
  }
}

export async function requestWorkerPermission(
  runtime: AgentRuntimeInternal,
  input: {
    toolName: string;
    toolInput: Record<string, unknown>;
    toolCallId: string;
    fallbackEntry?: ToolEntry;
    intentSubagentAction?: "read_only_ok" | "worker_resume_ok" | "worker_dispatch";
    workerDispatch?: PermissionWorkerDispatchContext;
    traceContext: TraceContext;
    events: SessionEvent[];
    abortSignal?: AbortSignal;
    requestSignal?: AbortSignal;
    syncDeadlineAt?: number;
    onHandoff?: () => Promise<unknown>;
    onDeferred?: (
      result: PermissionBrokerResult,
      context: RuntimeDeferredApprovalContext,
    ) => Promise<void>;
    emitEvent: EmitExternalWorkerEvent;
    defaultReason?: string;
  },
): Promise<{ allowed: boolean; reason?: string; pending?: ExternalTurnApprovalPending }> {
  const lifetimeSignal = input.onDeferred ? getRuntimeExternalApprovalLifetime(runtime) : undefined;
  const signal = AbortSignal.any(
    [input.abortSignal, input.requestSignal, lifetimeSignal].filter((entry) => entry !== undefined),
  );
  const cancelled = { allowed: false, reason: "Worker permission request cancelled." };
  if (signal.aborted || runtime.shuttingDown) return cancelled;
  const mode = runtime.getMode();
  const governanceMode = runtime.getGovernanceMode();
  const recordDispatchDecision =
    governanceMode === "intent" && input.toolName === AGENT_TOOL_NAME
      ? captureRuntimeIntentTaskDocEditDecision(runtime)
      : undefined;
  const genUiOutputDirectory = resolveGenUiOutputDirectory(runtime);
  const resolvedEntry = runtime.registry.get(input.toolName) ?? input.fallbackEntry;
  const runtimeCapabilityContext = {
    runtimeScope: "main" as const,
    governanceMode,
    workingDirectory: runtime.workingDirectory,
    workspaceRoot: runtime.workspaceRoot,
    ...(genUiOutputDirectory ? { genUiOutputDirectory } : {}),
  };
  const runtimeCapability = resolvedEntry?.resolvePermissionCapability?.(
    input.toolInput,
    runtimeCapabilityContext,
  );
  // YOLO 只放行已知工具；没有注册声明或受控 fallback 时无法验证边界。
  if (!resolvedEntry) return { allowed: false, reason: "Worker tool is not registered." };
  const { permission: runtimePermissionOverride, ...runtimeCapabilityRest } =
    runtimeCapability ?? {};
  const mergedPermission = resolvedEntry?.permission
    ? {
        ...resolvedEntry.permission,
        ...runtimePermissionOverride,
      }
    : undefined;
  const capability: PermissionToolCapability = {
    ...resolvedEntry.metadata,
    ...runtimeCapabilityRest,
    ...(resolvedEntry.permissionCapabilityGroup
      ? { permissionCapabilityGroup: resolvedEntry.permissionCapabilityGroup }
      : {}),
    ...(mergedPermission ? { permission: mergedPermission } : {}),
    ...(input.intentSubagentAction ? { intentSubagentAction: input.intentSubagentAction } : {}),
    ...(input.workerDispatch ? { workerDispatch: input.workerDispatch } : {}),
  };
  const permissionContext = {
    toolName: input.toolName,
    input: input.toolInput,
    riskLevel: capability.riskLevel ?? resolvedEntry?.metadata?.riskLevel ?? ("medium" as const),
    mode,
    governanceMode,
    planEnabled: governanceMode === "intent" || runtime.getPlanEnabled(),
    workingDirectory: runtime.workingDirectory,
    workspaceRoot: runtime.workspaceRoot,
    genUiOutputDirectory,
    intentWorkerDispatchAuthorized: isRuntimeIntentWorkerDispatchAuthorized(runtime),
    intentApprovedDocPaths: getRuntimeIntentApprovedDocPaths(runtime),
    runtimeScope: "main" as const,
  };
  const rulePolicy = resolvedEntry?.resolvePermissionRulePolicy?.(
    input.toolInput,
    runtimeCapabilityContext,
  );
  const projectRules = await loadExternalProjectRules(runtime);
  if (signal.aborted) return cancelled;
  const decision = runtime.permissionService.checkPermission(
    permissionContext,
    capability,
    projectRules,
    rulePolicy,
  );
  if (decision.decision === "deny") {
    return { allowed: false, reason: decision.reason ?? "Denied by permission rules." };
  }
  if (decision.decision === "allow") {
    return { allowed: true };
  }

  const requestId = `perm_${input.toolCallId}`;
  const toolCallId = input.toolCallId as ToolCallId;
  const approvalMode = decision.approvalMode ?? "user-once";
  const optionsPolicy = decision.optionsPolicy ?? "no-always-allow";
  const resolvedWorkerDispatch = decision.workerDispatch ?? input.workerDispatch;
  const brokerRequest = {
    approvalMode,
    ...(optionsPolicy ? { optionsPolicy } : {}),
    ...(decision.reasonCode ? { reasonCode: decision.reasonCode } : {}),
    ...(resolvedWorkerDispatch ? { workerDispatch: resolvedWorkerDispatch } : {}),
    input: input.toolInput,
    mode,
    requestId,
    requestedAt: new Date(),
    reason: decision.reason ?? input.defaultReason ?? "Worker action requires approval",
    riskLevel: decision.riskLevel,
    ruleId: decision.ruleId,
    sessionId: runtime.sessionId,
    toolCallId,
    toolName: input.toolName,
    traceId: input.traceContext.traceId,
    ...(input.traceContext.turnId ? { turnId: input.traceContext.turnId } : {}),
    ...(decision.sideEffectScope ? { sideEffectScope: decision.sideEffectScope } : {}),
    suggestedPermissionUpdates: [],
  };

  try {
    const result = await waitForRuntimeApproval(runtime, {
      request: brokerRequest,
      requestedPayload: {
        requestId,
        toolCallId,
        toolName: input.toolName,
        riskLevel: decision.riskLevel,
        reason: brokerRequest.reason,
        input: input.toolInput,
        suggestedPermissionUpdates: [],
        ...(brokerRequest.approvalMode ? { approvalMode: brokerRequest.approvalMode } : {}),
        ...(brokerRequest.optionsPolicy ? { optionsPolicy: brokerRequest.optionsPolicy } : {}),
        ruleId: brokerRequest.ruleId,
        ...(brokerRequest.reasonCode ? { reasonCode: brokerRequest.reasonCode } : {}),
        ...(brokerRequest.workerDispatch ? { workerDispatch: brokerRequest.workerDispatch } : {}),
      },
      emitEvent: input.emitEvent,
      turnSignal: input.abortSignal,
      requestSignal: input.requestSignal,
      lifetimeSignal,
      syncDeadlineAt: input.syncDeadlineAt,
      onHandoff: input.onHandoff,
      // 单条与批量共用同一真实用户决议；延迟批准不能等到 Worker 冷启动后才生效。
      onDecision: recordDispatchDecision
        ? (response) =>
            recordDispatchDecision(
              response,
              input.intentSubagentAction === "worker_dispatch" ? true : undefined,
            )
        : undefined,
      // Native 的显式 ask 保持同步，不签发只能在 Intent 消费的延迟批准。
      onDeferred: governanceMode === "intent" ? input.onDeferred : undefined,
    });
    if ("status" in result) return { allowed: false, pending: result };
    if (signal.aborted) return cancelled;
    const allowed = result.decision === "allow" || result.decision === "modify";
    // 用户点了「批准并允许本轮后续派发」（allowTurn）：broker 合成 grantTurnWorkerDispatch，
    // 只写 Core runtime 的单轮内存布尔（grantRuntimeIntentWorkerDispatch 内部再校验仍处于 Intent 模式），
    // 绝不携带 permissionUpdates、不落项目规则；轮末/中止/切模式由 execution-state 同步清零。
    if (allowed && result.grantTurnWorkerDispatch === true) {
      grantRuntimeIntentWorkerDispatch(runtime);
    }
    return {
      allowed,
      ...(result.reason ? { reason: result.reason } : {}),
    };
  } catch (error) {
    return { allowed: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function launchWithinWorkerDispatchBudget<T extends { status: string }>(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnWorkerHostOptions,
  input: {
    toolCallId: string;
    syncDeadlineAt: number;
    execute: () => Promise<T>;
    shouldNotify: (output: T) => boolean;
  },
): Promise<T | { status: "launching"; message: string }> {
  const branchGeneration = runtime.branchGeneration;
  const work = input.execute();
  const remainingMs = Math.max(0, input.syncDeadlineAt - Date.now());
  if (remainingMs > 0) {
    // 审批与冷启动曾分别消耗同步窗口，导致 Worker 已开始准备却撞上 agy.exe 的 MCP 硬超时。
    // 定时器只结束本次同步等待，不取消 execute 或绑定外部请求的 signal。
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const output = await Promise.race([
        work,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), remainingMs);
        }),
      ]);
      if (output !== undefined) return output;
    } finally {
      clearTimeout(timer);
    }
  }

  const logFailure = (error: unknown) =>
    runtime.logger?.warn("Deferred external Worker launch failed", {
      toolCallId: input.toolCallId,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  // 交接时先锚定原轮父消息，避免主轮结束后才新建父消息、丢失 Agent part 的归属。
  const parentReady = options.ensureAssistantMessage().catch(logFailure);
  const notify = async (output: { status: string }) => {
    await parentReady;
    if (runtime.shuttingDown || runtime.branchGeneration !== branchGeneration) return;
    notifyDeferredExternalApproval(runtime, {
      taskId: `deferred_zcode_worker_dispatch_${input.toolCallId}`,
      toolName: "zcode_worker_dispatch",
      traceContext: options.traceContext,
      output,
    });
  };
  const continuation = work.then(
    (output) => input.shouldNotify(output) ? notify(output) : parentReady,
    (error: unknown) => {
      const output = {
        status: "invalid_request",
        message: error instanceof Error ? error.message : String(error),
      };
      return notify(output);
    },
  ).catch(logFailure);
  void runtime.trackResidencyBlockingWork?.(continuation).catch(logFailure);
  return {
    status: "launching",
    message:
      "Worker dispatch is approved and continues in the background, including isolated worktree preparation where requested. Zeno will notify you automatically of completion or launch failure. Do not dispatch again.",
  };
}

export function deferWorkerAction<T extends { status: string }>(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  toolName: "zcode_worker_dispatch" | "zcode_worker_message",
  execute: () => Promise<T>,
  shouldNotify: (result: T) => boolean,
) {
  return async (result: PermissionBrokerResult, context: RuntimeDeferredApprovalContext) => {
    const notify = <TOutput extends { status: string }>(output: TOutput) => {
      if (!context.isCurrent()) return;
      notifyDeferredExternalApproval(runtime, {
        taskId: `deferred_${toolName}_${context.requestId}`,
        toolName,
        traceContext,
        output,
      });
    };
    if (result.decision !== "allow" && result.decision !== "modify") {
      const feedback = readDeferredApprovalDenialFeedback(result);
      if (feedback) notify({ status: "denied", feedback });
      return;
    }
    // allowTurn 不得授予已结束的原轮或当前另一轮；正常在跑的 Worker 会自行通知完工。
    const output = await execute();
    if (shouldNotify(output)) notify(output);
  };
}

export function notifyDeferredExternalApproval(
  runtime: AgentRuntimeInternal,
  input: {
    taskId: string;
    toolName: string;
    traceContext: TraceContext;
    output: { status: string };
  },
): void {
  const { output, taskId, toolName, traceContext } = input;
  // 外部后台续跑从 <result> 取报告；仅传原始 JSON 会被当作空报告丢弃。
  const result = JSON.stringify(output)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  enqueueBackgroundTaskNotification.call(runtime, {
    taskId,
    toolName,
    text: `<task-notification><task-id>${taskId}</task-id><status>${output.status}</status><summary>Deferred ${toolName} approval result</summary><result>${result}</result></task-notification>`,
    traceContext,
  });
}
