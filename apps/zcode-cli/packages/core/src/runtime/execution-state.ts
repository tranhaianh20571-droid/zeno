import {
  resolveExecutionState,
  type ExecutionState,
  type GovernanceMode,
  type ResolvedExecutionState,
} from "@zcode/shared";
import {
  SESSION_ENTRY_EXECUTION_STATE,
  SessionEventType,
  type TraceContext,
  type SessionId,
  type SessionEntryInfo,
  type ExternalTurnApprovalPending,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "./internal.js";
import {
  unpublishedPermissionGrants,
  recoverPendingPermissionGrant,
} from "./permission-grant-recovery.js";

export function readRuntimeExecutionState(runtime: AgentRuntimeInternal): ResolvedExecutionState {
  return resolveExecutionState(runtime.config);
}

export function getRuntimeGovernanceMode(runtime: AgentRuntimeInternal): GovernanceMode {
  return readRuntimeExecutionState(runtime).governanceMode;
}

export async function persistExecutionState(
  runtime: AgentRuntimeInternal,
  state = readRuntimeExecutionState(runtime),
): Promise<void> {
  if (!runtime.sessionPersisted || !runtime.sessionStore?.saveSessionEntry) return;
  await runtime.sessionStore.saveSessionEntry(buildExecutionStateEntry(runtime.sessionId, state));
}

export function buildExecutionStateEntry(
  sessionId: SessionId,
  state: { mode: ExecutionState["mode"]; planEnabled: boolean; governanceMode?: GovernanceMode },
): SessionEntryInfo {
  const timestamp = Date.now();
  return {
    id: `${sessionId}:runtime-execution-state`,
    sessionID: sessionId,
    type: SESSION_ENTRY_EXECUTION_STATE,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: {
      mode: state.mode,
      planEnabled: state.governanceMode ? state.governanceMode === "intent" : state.planEnabled,
      ...(state.governanceMode ? { governanceMode: state.governanceMode } : {}),
    },
  };
}

/** 权限与入口治理模式是一个已消费状态；保存失败不发布成功快照，也不提前改内存。 */
export async function applyRuntimeExecutionState(
  runtime: AgentRuntimeInternal,
  input: { mode?: string; planEnabled?: boolean; governanceMode?: string },
  cause: { source: "command" | "tool"; toolCallId?: string; traceContext?: TraceContext },
): Promise<ReturnType<typeof resolveExecutionState>> {
  if (runtime.permissionFullAccessPending)
    throw new Error("Permission update is busy; retry mode change");
  if (unpublishedPermissionGrants.has(runtime)) await recoverPendingPermissionGrant(runtime);
  const previous = readRuntimeExecutionState(runtime);
  const next = resolveExecutionState(input, previous);
  if (
    next.mode === previous.mode &&
    next.governanceMode === previous.governanceMode &&
    next.planEnabled === previous.planEnabled
  )
    return next;
  if (next.governanceMode === "intent" && previous.governanceMode !== "intent") {
    const goal = await runtime.readSessionTargetForContext?.(
      cause.traceContext ?? runtime.rootTraceContext,
    );
    if (goal?.status === "active")
      throw new Error("Intent mode and Goal cannot be active at the same time.");
  }
  await persistExecutionState(runtime, next);
  runtime.config.mode = next.mode;
  runtime.config.planEnabled = next.planEnabled;
  runtime.config.governanceMode = next.governanceMode;
  if (previous.governanceMode !== next.governanceMode) {
    runtime.needsPlanModeExitReminder = next.governanceMode !== "intent";
    // Native ↔ Intent 任意方向切换都清空本轮运行命令授权、本轮 Worker 派发授权与本轮纯文档白名单（纯内存，不跨轮）。
    clearRuntimeIntentTurnGrants(runtime);
    clearRuntimeIntentApprovalLifecycle(runtime, "Governance mode changed");
  }
  const trace = cause.traceContext ?? runtime.rootTraceContext;
  await runtime.appendEvent(
    runtime.createEvent(
      SessionEventType.SessionModeChanged,
      {
        ...next,
        previousMode: previous.mode,
        previousPlanEnabled: previous.planEnabled,
        previousGovernanceMode: previous.governanceMode,
        source: cause.source,
        ...(cause.toolCallId ? { toolCallId: cause.toolCallId } : {}),
      },
      trace,
    ),
    trace,
  );
  return next;
}

/** 本轮 Intent 主 Agent 是否已获得运行非只读命令的授权（单一布尔，仅内存）。 */
export function isRuntimeIntentCommandRunAuthorized(runtime: AgentRuntimeInternal): boolean {
  return runtime.intentCommandRunAuthorized === true;
}

/** 清空本轮运行命令授权（turn 结束 / 中止 / Native ↔ Intent 切换时调用）。 */
export function clearRuntimeIntentCommandRun(runtime: AgentRuntimeInternal): void {
  runtime.intentCommandRunAuthorized = false;
}

/** 用户批准「允许本轮运行命令」后写入授权；只在仍处于 Intent 模式时生效。 */
export function grantRuntimeIntentCommandRun(runtime: AgentRuntimeInternal): void {
  if (getRuntimeGovernanceMode(runtime) === "intent") {
    runtime.intentCommandRunAuthorized = true;
  }
}

/** 本轮 Intent 是否已获「批准并允许本轮后续派发」授权（单一内存布尔，execution-state 唯一持有）。 */
export function isRuntimeIntentWorkerDispatchAuthorized(runtime: AgentRuntimeInternal): boolean {
  return runtime.intentWorkerDispatchAuthorized === true;
}

/** 清空本轮 Worker 派发授权（所有 clearRuntimeIntentCommandRun 生命周期节点必须同步调用）。 */
export function clearRuntimeIntentWorkerDispatch(runtime: AgentRuntimeInternal): void {
  runtime.intentWorkerDispatchAuthorized = false;
}

/** 本轮 Intent 主 Agent 已获批纯文档路径集合（规范化 realPathKey 快照；子代理永远为空）。 */
export function getRuntimeIntentApprovedDocPaths(runtime: AgentRuntimeInternal): readonly string[] {
  if (runtime.config.taskType === "subagent_child") return [];
  return [...(runtime.intentApprovedDocPaths ?? [])];
}

/** 文档修改总卡获批后累加写入本轮纯文档白名单；仅 Intent 主会话生效，绝不落盘、不传子代理。 */
export function addRuntimeIntentApprovedDocPaths(
  runtime: AgentRuntimeInternal,
  keys: readonly string[],
): void {
  if (getRuntimeGovernanceMode(runtime) !== "intent") return;
  if (runtime.config.taskType === "subagent_child") return;
  const normalized = keys
    .map((key) => key.trim())
    .filter((key) => key.length > 0)
    .map((key) => (process.platform === "win32" ? key.toLowerCase() : key));
  if (normalized.length === 0) return;
  runtime.intentApprovedDocPaths ??= new Set<string>();
  for (const key of normalized) runtime.intentApprovedDocPaths.add(key);
}

/** 清空本轮纯文档白名单（所有 clearRuntimeIntentCommandRun 生命周期节点必须同步调用）。 */
export function clearRuntimeIntentApprovedDocPaths(runtime: AgentRuntimeInternal): void {
  runtime.intentApprovedDocPaths?.clear();
}

/** 清空全部单轮 Intent 授权（运行命令 + Worker 派发 + 纯文档白名单）：供外部 turn 开始/结束/中止统一调用，避免成对清零漏项。 */
export function clearRuntimeIntentTurnGrants(runtime: AgentRuntimeInternal): void {
  clearRuntimeIntentCommandRun(runtime);
  clearRuntimeIntentWorkerDispatch(runtime);
  clearRuntimeIntentApprovedDocPaths(runtime);
}

/** 用户批准 allowTurn 后写入派发授权；只在仍处于 Intent 模式时生效，绝不持久化或透传子代理。 */
export function grantRuntimeIntentWorkerDispatch(runtime: AgentRuntimeInternal): void {
  if (runtime.getGovernanceMode() === "intent") {
    runtime.intentWorkerDispatchAuthorized = true;
  }
}

const NEW_MESSAGE_APPROVAL_CANCELLATION = "Cancelled because the user sent a new message.";

// 仅主 runtime 内存持有任务续期，与轮末清零的精确路径白名单分离。
const intentTaskDocEditContinuationAuthorized = new WeakMap<
  AgentRuntimeInternal,
  { branchGeneration: number }
>();

function canRuntimeAuthorizeTaskDocEdits(runtime: AgentRuntimeInternal): boolean {
  return (
    !runtime.shuttingDown &&
    runtime.config.taskType !== "subagent_child" &&
    runtime.getGovernanceMode() === "intent"
  );
}

export function isRuntimeIntentTaskDocEditContinuationAuthorized(
  runtime: AgentRuntimeInternal,
): boolean {
  const grant = intentTaskDocEditContinuationAuthorized.get(runtime);
  return (
    grant !== undefined &&
    grant.branchGeneration === runtime.branchGeneration &&
    canRuntimeAuthorizeTaskDocEdits(runtime)
  );
}

function clearRuntimeIntentTaskDocEditContinuation(runtime: AgentRuntimeInternal): void {
  intentTaskDocEditContinuationAuthorized.delete(runtime);
}

/** 切模式、回退和关闭使已发的卡、任务续期与本轮全部 Intent 授权均失效；普通轮只撤挂起卡，不收回已批准任务。 */
export function clearRuntimeIntentApprovalLifecycle(
  runtime: AgentRuntimeInternal,
  reason: string,
): void {
  // 修复原因：回退与关闭路径只清挂起卡和续期会遗留已批准文档白名单，
  // 与切模式保持一致，在会话/分支边界同步清空本轮全部授权，避免旧授权跨分支泄漏。
  clearRuntimeIntentTurnGrants(runtime);
  clearRuntimeIntentTaskDocEditContinuation(runtime);
  cancelRuntimeDeferredApprovals(runtime, reason);
  clearRuntimePendingContinuationDocEditGrants(runtime);
}

/** 在发卡前绑定分支与审批生命周期，迟到的旧卡回复不能恢复免弹。 */
export function captureRuntimeIntentTaskDocEditDecision(runtime: AgentRuntimeInternal): (
  result: PermissionBrokerResult,
  approved: boolean | undefined,
) => void {
  const branchGeneration = runtime.branchGeneration;
  const lifetime = getRuntimeExternalApprovalLifetime(runtime);
  const canAuthorize = canRuntimeAuthorizeTaskDocEdits(runtime);
  return (result, approved) => {
    if (
      !canAuthorize ||
      lifetime.aborted ||
      runtime.branchGeneration !== branchGeneration ||
      !canRuntimeAuthorizeTaskDocEdits(runtime)
    ) {
      return;
    }
    if (result.decision === "deny") {
      // V4 将新消息撤卡编码成 deny；它不是用户点「拒绝」，不能收回跨轮的任务授权。
      if (!result.reason?.trim().endsWith(NEW_MESSAGE_APPROVAL_CANCELLATION)) {
        clearRuntimeIntentTaskDocEditContinuation(runtime);
      }
    } else if (result.decision === "allow" || result.decision === "modify") {
      if (approved === true) {
        intentTaskDocEditContinuationAuthorized.set(runtime, { branchGeneration });
      } else if (approved === false) {
        // 文件总卡批准了空集合，等价于拒绝。
        clearRuntimeIntentTaskDocEditContinuation(runtime);
      }
    }
  };
}

export const EXTERNAL_MCP_APPROVAL_SYNC_HANDOFF_MS = 150_000;

interface RuntimeDeferredApproval {
  requestId: string;
  controller: AbortController;
  branchGeneration: number;
}

interface RuntimeContinuationDocEditGrant {
  branchGeneration: number;
  approvedUpsertKeys: readonly string[];
}

// 会话拥有交接后的卡与待续跑授权；不进入持久化配置，也不随子代理构造参数传递。
const externalApprovalLifetimes = new WeakMap<AgentRuntimeInternal, AbortController>();
const deferredExternalApprovals = new WeakMap<AgentRuntimeInternal, Set<RuntimeDeferredApproval>>();
const pendingContinuationDocEditGrants = new WeakMap<
  AgentRuntimeInternal,
  RuntimeContinuationDocEditGrant[]
>();

export function registerRuntimeDeferredApproval(
  runtime: AgentRuntimeInternal,
  entry: RuntimeDeferredApproval,
): () => void {
  const approvals = deferredExternalApprovals.get(runtime) ?? new Set<RuntimeDeferredApproval>();
  deferredExternalApprovals.set(runtime, approvals);
  approvals.add(entry);
  return () => approvals.delete(entry);
}

/** 抓住外部调用进入权限预检时的生命周期，防止异步预检结束后补发已失效的卡。 */
export function getRuntimeExternalApprovalLifetime(runtime: AgentRuntimeInternal): AbortSignal {
  let owner = externalApprovalLifetimes.get(runtime);
  if (!owner) {
    owner = new AbortController();
    externalApprovalLifetimes.set(runtime, owner);
  }
  return owner.signal;
}

export function cancelRuntimeDeferredApprovals(
  runtime: AgentRuntimeInternal,
  reason: string,
): void {
  const lifetime = externalApprovalLifetimes.get(runtime);
  const approvals = deferredExternalApprovals.get(runtime);
  externalApprovalLifetimes.delete(runtime);
  deferredExternalApprovals.delete(runtime);
  const error = new Error(reason);
  lifetime?.abort(error);
  for (const approval of approvals ?? []) approval.controller.abort(error);
}

export function addRuntimePendingContinuationDocEditGrant(
  runtime: AgentRuntimeInternal,
  grant: RuntimeContinuationDocEditGrant,
): void {
  const grants = pendingContinuationDocEditGrants.get(runtime) ?? [];
  grants.push(grant);
  pendingContinuationDocEditGrants.set(runtime, grants);
}

export function clearRuntimePendingContinuationDocEditGrants(runtime: AgentRuntimeInternal): void {
  pendingContinuationDocEditGrants.delete(runtime);
}

export function consumeRuntimePendingContinuationDocEditGrants(
  runtime: AgentRuntimeInternal,
): void {
  const grants = pendingContinuationDocEditGrants.get(runtime);
  clearRuntimePendingContinuationDocEditGrants(runtime);
  for (const grant of grants ?? []) {
    if (grant.branchGeneration === runtime.branchGeneration) {
      addRuntimeIntentApprovedDocPaths(runtime, grant.approvedUpsertKeys);
    }
  }
}

export interface RuntimeDeferredApprovalContext {
  requestId: string;
  branchGeneration: number;
  signal: AbortSignal;
  isCurrent(): boolean;
}

type EmitApprovalEvent = (
  type: typeof SessionEventType.PermissionRequested | typeof SessionEventType.PermissionResolved,
  payload: Record<string, unknown>,
) => Promise<void>;

function approvalErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readDeferredApprovalDenialFeedback(
  result: PermissionBrokerResult,
): string | undefined {
  // V4 broker 仅对有手写内容的拒绝标记 preserveReasonFormatting；发新消息的自动拒绝也经过这条通路。
  if (!result.preserveReasonFormatting) return undefined;
  const reason = result.reason?.trim();
  if (!reason || reason.endsWith(NEW_MESSAGE_APPROVAL_CANCELLATION)) return undefined;
  return reason;
}

/** 同步窗口由 HTTP/单轮共同拥有；交接后只有 runtime 生命周期能撤卡。 */
export async function waitForRuntimeApproval(
  runtime: AgentRuntimeInternal,
  input: {
    request: PermissionBrokerRequest;
    requestedPayload: Record<string, unknown>;
    emitEvent: EmitApprovalEvent;
    turnSignal?: AbortSignal;
    requestSignal?: AbortSignal;
    lifetimeSignal?: AbortSignal;
    syncDeadlineAt?: number;
    onHandoff?: () => Promise<unknown>;
    onDecision?: (result: PermissionBrokerResult) => void;
    onDeferred?: (
      result: PermissionBrokerResult,
      context: RuntimeDeferredApprovalContext,
    ) => Promise<void>;
  },
): Promise<PermissionBrokerResult | ExternalTurnApprovalPending> {
  const { request, emitEvent, onDeferred } = input;
  const signals = [input.turnSignal, input.requestSignal, input.lifetimeSignal].filter(
    (signal) => signal !== undefined,
  );
  const upstream = AbortSignal.any(signals);
  upstream.throwIfAborted();
  if (input.lifetimeSignal && runtime.shuttingDown) throw new Error("Session runtime closed");
  const branchGeneration = runtime.branchGeneration;
  const { requestId, toolCallId } = request;
  const controller = new AbortController();
  const abort = () => controller.abort(upstream.reason);
  upstream.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let announced = false;
  let resolutionStarted = false;
  const emitResolved = (decision: PermissionBrokerResult["decision"], reason?: string) =>
    emitEvent(SessionEventType.PermissionResolved, {
      requestId,
      toolCallId,
      decision,
      ...(reason ? { reason } : {}),
    });
  const logDeferredFailure = (error: unknown) =>
    runtime.logger?.warn("Deferred external approval failed", {
      requestId,
      errorMessage: approvalErrorMessage(error),
    });
  try {
    // 外部卡从登记起就不用 broker 截止计时，否则交接后仍会被旧计时器误杀。
    const pending = runtime.permissionBroker.requestPermission(request, {
      signal: controller.signal,
      ...(!onDeferred && runtime.config.permissionTimeoutMs !== undefined
        ? { timeoutMs: runtime.config.permissionTimeoutMs }
        : {}),
    });
    // broker 可能在登记或事件落盘期间拒绝，必须立即接管拒绝而不是等到发卡结束。
    const outcome = pending.then(
      (result) => ({ kind: "result" as const, result }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
    if (pending.registered) await pending.registered;
    controller.signal.throwIfAborted();
    announced = true;
    const published = emitEvent(SessionEventType.PermissionRequested, input.requestedPayload);
    const settlement = onDeferred
      ? Promise.race([
          outcome,
          new Promise<"handoff">((resolve) => {
            timer = setTimeout(
              () => resolve("handoff"),
              input.syncDeadlineAt === undefined
                ? (runtime.config.externalApprovalSyncTimeoutMs ?? EXTERNAL_MCP_APPROVAL_SYNC_HANDOFF_MS)
                : Math.max(0, input.syncDeadlineAt - Date.now()),
            );
          }),
        ])
      : outcome;
    await published;
    const settled = await settlement;
    controller.signal.throwIfAborted();
    if (settled === "handoff" && onDeferred) {
      const unregister = registerRuntimeDeferredApproval(runtime, {
        requestId,
        controller,
        branchGeneration,
      });
      upstream.removeEventListener("abort", abort);
      const context: RuntimeDeferredApprovalContext = {
        requestId,
        branchGeneration,
        signal: controller.signal,
        isCurrent: () =>
          !controller.signal.aborted &&
          !runtime.shuttingDown &&
          runtime.branchGeneration === branchGeneration &&
          runtime.getGovernanceMode() === "intent",
      };
      // 当调用方需要原轮父消息时，在原轮仍活跃时开始保存，不能在后台批准后改写最新消息锚点。
      const handoffReady = input.onHandoff?.().catch(logDeferredFailure);
      const continuation = outcome
        .then(async (completion) => {
          if (controller.signal.aborted || completion.kind === "error") {
            const error = completion.kind === "error" ? completion.error : controller.signal.reason;
            await emitResolved("deny", approvalErrorMessage(error));
            return;
          }
          const { result } = completion;
          if (context.isCurrent()) input.onDecision?.(result);
          await emitResolved(result.decision, result.reason);
          if (!context.isCurrent()) {
            runtime.logger?.warn("Ignored stale deferred external approval", {
              requestId,
              branchGeneration,
            });
            return;
          }
          await handoffReady;
          if (context.isCurrent()) await onDeferred(result, context);
        })
        .finally(unregister)
        .catch(logDeferredFailure);
      // 关闭时等待撤卡事件完成，防止关闭 session store 后丢失终态。
      void runtime.trackResidencyBlockingWork?.(continuation).catch(logDeferredFailure);
      return {
        status: "awaiting_user_approval",
        requestId,
        message:
          "Waiting for the user's approval. This request remains open in Zeno; do not repeat it. Zeno will handle the decision after this turn.",
      };
    }
    if (settled === "handoff") throw new Error("Invalid approval handoff");
    if (settled.kind === "error") throw settled.error;
    input.onDecision?.(settled.result);
    resolutionStarted = true;
    await emitResolved(settled.result.decision, settled.result.reason);
    return settled.result;
  } catch (error) {
    controller.abort(error);
    if (announced && !resolutionStarted)
      await emitResolved("deny", approvalErrorMessage(error)).catch(logDeferredFailure);
    throw error;
  } finally {
    clearTimeout(timer);
    upstream.removeEventListener("abort", abort);
  }
}
