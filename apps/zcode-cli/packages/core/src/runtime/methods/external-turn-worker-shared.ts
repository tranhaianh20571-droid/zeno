// 外部 Worker 桥接（dispatch / dispatchBatch / message / status）共享的状态索引、part 持久化与权限请求辅助。
// 从 external-turn-workers.ts 拆出以保持单文件职责与行数边界；权限与生命周期唯一所有者仍是 Core。
import {
  SessionEventType,
  createPartId,
  type MessageId,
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
  getRuntimeIntentApprovedDocPaths,
  grantRuntimeIntentWorkerDispatch,
  isRuntimeIntentWorkerDispatchAuthorized,
} from "../execution-state.js";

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
    intentSubagentAction?: "read_only_ok" | "worker_dispatch";
    workerDispatch?: PermissionWorkerDispatchContext;
    traceContext: TraceContext;
    events: SessionEvent[];
    abortSignal?: AbortSignal;
    emitEvent: EmitExternalWorkerEvent;
    defaultReason?: string;
  },
): Promise<{ allowed: boolean; reason?: string }> {
  const mode = runtime.getMode();
  const governanceMode = runtime.getGovernanceMode();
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
  // 修复原因：
  // 1. 旧实现只手抄 5 个 metadata 字段，漏透传 alwaysAsk / allowedInPlanMode / userApprovalRule /
  //    permissionCapabilityGroup 与 resolvePermissionCapability / resolvePermissionRulePolicy；
  // 2. 当 runtime.registry 缺少该工具且无受控 fallbackEntry 时，旧实现默认 readOnly:true / needsApproval:false，
  //    属于 fail-open，可能导致未注册写工具绕过确认静默放行；此处改为完整透传并严格 fail-closed 兜底。
  const { permission: runtimePermissionOverride, ...runtimeCapabilityRest } =
    runtimeCapability ?? {};
  const mergedPermission = resolvedEntry?.permission
    ? {
        ...resolvedEntry.permission,
        ...runtimePermissionOverride,
      }
    : undefined;
  const capability: PermissionToolCapability = resolvedEntry
    ? {
        ...resolvedEntry.metadata,
        ...runtimeCapabilityRest,
        ...(resolvedEntry.permissionCapabilityGroup
          ? { permissionCapabilityGroup: resolvedEntry.permissionCapabilityGroup }
          : {}),
        ...(mergedPermission ? { permission: mergedPermission } : {}),
        ...(input.intentSubagentAction
          ? { intentSubagentAction: input.intentSubagentAction }
          : {}),
        ...(input.workerDispatch ? { workerDispatch: input.workerDispatch } : {}),
      }
    : {
        readOnly: false,
        destructive: false,
        sideEffectScope: "workspace",
        riskLevel: "medium",
        needsApproval: true,
        ...(input.intentSubagentAction
          ? { intentSubagentAction: input.intentSubagentAction }
          : {}),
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

  const controller = new AbortController();
  const abortSignal = input.abortSignal;
  const onAbort = () => controller.abort(abortSignal?.reason);
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort(abortSignal.reason);
    else abortSignal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const resultPromise = runtime.permissionBroker.requestPermission(brokerRequest, {
      signal: controller.signal,
      ...(runtime.config.permissionTimeoutMs !== undefined
        ? { timeoutMs: runtime.config.permissionTimeoutMs }
        : {}),
    });
    if (resultPromise.registered) await resultPromise.registered;
    await input.emitEvent(SessionEventType.PermissionRequested, {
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
    });
    const result = await resultPromise;
    await input.emitEvent(SessionEventType.PermissionResolved, {
      requestId,
      toolCallId,
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
    });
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
    const message = error instanceof Error ? error.message : String(error);
    await input
      .emitEvent(SessionEventType.PermissionResolved, {
        requestId,
        toolCallId,
        decision: "deny",
        reason: message,
      })
      .catch(() => undefined);
    return { allowed: false, reason: message };
  } finally {
    abortSignal?.removeEventListener("abort", onAbort);
  }
}
