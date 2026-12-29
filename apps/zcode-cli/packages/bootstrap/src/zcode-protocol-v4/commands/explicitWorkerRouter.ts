// 入口确定性显式路由：仅 selectedWorkerId / @mention 指向运行中 Worker 时 1 跳直达 steerWorker。
// 原外挂 LLM 猜路由 entryDecider 已彻底移除；本路由不访问任何 LLM / HTTP / Provider 凭据。
import type {
  RunningWorkerSnapshot,
  SubagentSteerWorkerResult,
  TurnInputIntentMetadata,
} from "@zcode/contracts";
import type {
  V4EntrySubmitRoutingInput,
  V4EntrySubmitRoutingOutcome,
  V4SessionRecordView,
} from "./types.js";

export interface ExplicitWorkerRouterLogger {
  debug?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
}

export interface ExplicitWorkerRouterDeps {
  /** 当前 session 是否存在挂起阻塞交互（不绕过审批/提问）。 */
  hasPendingInteractions(sessionId: string): boolean;
  logger?: ExplicitWorkerRouterLogger;
  now?: () => number;
  maxCachedCommands?: number;
}

export type ExplicitWorkerRouteReason =
  | "not_user_submit"
  | "read_only_verify"
  | "pending_interaction"
  | "stop_or_emergency"
  | "attachments_require_main"
  | "no_running_workers"
  | "no_explicit_target"
  | "explicit_target_unavailable"
  | "steer_staleGeneration"
  | "steer_noReceiver"
  | "steer_completed"
  | "steer_error"
  | "route_error";

// 明确的停止/暂停/急停词：确定性路由直接回落主模型，保留现有 stop 路径与主模型对文本的处理。
const STOP_OR_EMERGENCY_PATTERN =
  /\b(?:stop|pause|halt|abort|cancel|emergency)\b|急停|紧急停止|暂停|停止|停下|停住|别做了|不要做了|先停/i;

const MENTION_TOKEN_PATTERN = /(?:^|[\s,，。.!！?？、])@([a-zA-Z0-9._:-]+)/g;

const DEFAULT_MAX_CACHED_COMMANDS = 512;

export type ExplicitWorkerDecision =
  | { readonly kind: "main"; readonly reason: ExplicitWorkerRouteReason }
  | {
      readonly kind: "worker";
      readonly agentId: string;
      readonly executionId: string;
      readonly reason: "explicit_target";
    };

/**
 * 确定性显式目标裁决（纯函数）：
 * - 用户显式选中 Worker（selectedWorkerId）或正文 @agentId 命中唯一运行中 Worker → 直接路由该 Worker；
 * - 多个显式目标、目标已结束/不存在或选中项与正文冲突 → 回落主模型，绝不猜投恰好排在第一位的 Worker；
 * - 没有显式目标 → 回落主模型（不再有歧义猜测分支）。
 */
export function decideExplicitWorkerTarget(
  facts: {
    runningWorkers: readonly RunningWorkerSnapshot[];
    selectedWorkerId?: string;
    userText: string;
  },
  workers: readonly RunningWorkerSnapshot[] = facts.runningWorkers,
): ExplicitWorkerDecision {
  const targets = new Set(extractMentionTargets(facts.userText));
  const selectedId = facts.selectedWorkerId?.trim();
  if (selectedId) targets.add(selectedId);
  if (!targets.size) return { kind: "main", reason: "no_explicit_target" };
  const worker = workers.find((candidate) => targets.has(candidate.agentId));
  if (!worker || targets.size !== 1) {
    return { kind: "main", reason: "explicit_target_unavailable" };
  }
  return {
    kind: "worker",
    agentId: worker.agentId,
    executionId: worker.executionId,
    reason: "explicit_target",
  };
}

function extractMentionTargets(text: string): string[] {
  const targets: string[] = [];
  MENTION_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_TOKEN_PATTERN.exec(text)) !== null) {
    if (match[1]) targets.push(match[1]);
  }
  return targets;
}

export class ExplicitWorkerRouter {
  private readonly decisions = new Map<string, Promise<V4EntrySubmitRoutingOutcome>>();
  private readonly now: () => number;
  private readonly maxCachedCommands: number;

  constructor(private readonly deps: ExplicitWorkerRouterDeps) {
    this.now = deps.now ?? Date.now;
    this.maxCachedCommands = deps.maxCachedCommands ?? DEFAULT_MAX_CACHED_COMMANDS;
  }

  /**
   * 同一 {sessionId, commandId} 只执行一次路由（含 steerWorker 投递）。
   * CommandInbox 负责协议层 duplicate；这里是 handler/测试直调时的第二道幂等保护。
   */
  async route(input: V4EntrySubmitRoutingInput): Promise<V4EntrySubmitRoutingOutcome> {
    const key = `${input.record.app.sessionId}\0${input.commandId}`;
    const cached = this.decisions.get(key);
    if (cached) return cached;
    const startedAt = this.now();
    const decision = this.routeOnce(input).catch((error: unknown) => {
      this.log(input, {
        durationMs: Math.max(0, this.now() - startedAt),
        entry: input.entry,
        errorType: error instanceof Error ? error.name : "unknown",
        event: "v4.explicit_worker.route",
        fallbackReason: "route_error",
        module: "bootstrap.zcode_protocol_v4.explicit_worker",
        outcome: "main",
      });
      return { kind: "main" as const, reason: "route_error" as const };
    });
    this.decisions.set(key, decision);
    while (this.decisions.size > this.maxCachedCommands) {
      const oldest = this.decisions.keys().next().value;
      if (oldest === undefined) break;
      this.decisions.delete(oldest);
    }
    return decision;
  }

  private async routeOnce(input: V4EntrySubmitRoutingInput): Promise<V4EntrySubmitRoutingOutcome> {
    const startedAt = this.now();
    const record = input.record;
    const workers = this.readRunningWorkers(record);
    const gate = this.decideGate(input, record, workers);
    const context: RouteContext = {
      startedAt,
      gate,
      steerStatus: undefined,
    };

    if (gate.kind === "main") {
      return this.finishMain(input, context, gate.reason);
    }
    const worker = workers.find(
      (candidate) =>
        candidate.agentId === gate.agentId && candidate.executionId === gate.executionId,
    );
    if (!worker) {
      return this.finishMain(input, context, "explicit_target_unavailable");
    }
    return await this.steerToWorker(input, context, worker);
  }

  private decideGate(
    input: V4EntrySubmitRoutingInput,
    record: V4SessionRecordView,
    workers: readonly RunningWorkerSnapshot[],
  ): ExplicitWorkerDecision {
    if (input.entry !== "user_submit") {
      return { kind: "main", reason: "not_user_submit" };
    }
    if (record.readOnlyVerify === true) {
      return { kind: "main", reason: "read_only_verify" };
    }
    if (this.deps.hasPendingInteractions(record.app.sessionId)) {
      return { kind: "main", reason: "pending_interaction" };
    }
    if (STOP_OR_EMERGENCY_PATTERN.test(input.text)) {
      return { kind: "main", reason: "stop_or_emergency" };
    }
    if (input.hasAttachmentsOrContext === true) {
      return { kind: "main", reason: "attachments_require_main" };
    }
    if (workers.length === 0) {
      return { kind: "main", reason: "no_running_workers" };
    }
    return decideExplicitWorkerTarget(
      {
        runningWorkers: workers,
        ...(input.selectedWorkerId !== undefined
          ? { selectedWorkerId: input.selectedWorkerId }
          : {}),
        userText: input.text,
      },
      workers,
    );
  }

  private readRunningWorkers(record: V4SessionRecordView): RunningWorkerSnapshot[] {
    const runtime = record.app.runtime;
    if (typeof runtime?.listRunningWorkerSnapshots !== "function") return [];
    try {
      return runtime
        .listRunningWorkerSnapshots()
        .filter(
          (worker) =>
            typeof worker?.agentId === "string" &&
            worker.agentId.length > 0 &&
            typeof worker.executionId === "string" &&
            worker.executionId.length > 0,
        )
        .map((worker) => ({
          agentId: worker.agentId,
          executionId: worker.executionId,
          ...(typeof worker.description === "string" && worker.description
            ? { description: worker.description }
            : {}),
          ...(worker.parked === true ? { parked: true } : {}),
        }));
    } catch {
      return [];
    }
  }

  private async steerToWorker(
    input: V4EntrySubmitRoutingInput,
    context: RouteContext,
    worker: RunningWorkerSnapshot,
  ): Promise<V4EntrySubmitRoutingOutcome> {
    const runtime = input.record.app.runtime;
    if (typeof runtime?.steerWorker !== "function") {
      context.steerStatus = "noReceiver";
      return this.finishMain(input, context, "steer_noReceiver");
    }
    let result: SubagentSteerWorkerResult;
    try {
      result = await runtime.steerWorker({
        agentId: worker.agentId,
        executionId: worker.executionId,
        message: input.text,
        commandId: input.commandId,
        traceContext: input.record.traceContext,
      });
    } catch {
      context.steerStatus = "error";
      return this.finishMain(input, context, "steer_error");
    }
    context.steerStatus = result.status;
    if (result.status !== "accepted") {
      if (result.status === "cancellationUnconfirmed") {
        // Ticket 05 Pass 5A-3c：取消未确认（超时/失败/取消通道异常）只保留结构化结果：Worker 保持运行、
        // 纠偏未投递；绝不回落父模型重复执行用户纠偏，也不写 controlOnly 回显。
        const outcome: V4EntrySubmitRoutingOutcome = {
          kind: "workerStopping",
          agentId: result.agentId || worker.agentId,
          executionId: result.executionId || worker.executionId,
          reason: "cancellationUnconfirmed",
        };
        this.finishLog(input, context, outcome);
        return outcome;
      }
      const reason: ExplicitWorkerRouteReason =
        result.status === "staleGeneration"
          ? "steer_staleGeneration"
          : result.status === "noReceiver"
            ? "steer_noReceiver"
            : "steer_completed";
      return this.finishMain(input, context, reason);
    }
    // 父会话 ACK 只能关联本会话的回显 ID，避免将 Worker 内部消息误当成父会话消息。
    const messageId = await this.recordVisibleEcho(input, context);
    const outcome: V4EntrySubmitRoutingOutcome = {
      kind: "steeredWorker",
      agentId: result.agentId || worker.agentId,
      executionId: result.executionId || worker.executionId,
      ...(messageId ? { messageId } : {}),
      ...(result.delivery ? { delivery: result.delivery } : {}),
    };
    this.finishLog(input, context, outcome);
    return outcome;
  }

  /**
   * 路由到 Worker 后沿用既有 controlOnly 用户轮回显/记录路径：提升 durable session_input 并写可见 user 消息，
   * 不启动模型 turn、不唤醒主模型。回显失败不能把已投递给 Worker 的纠偏再回落主模型造成重复。
   */
  private async recordVisibleEcho(
    input: V4EntrySubmitRoutingInput,
    context: RouteContext,
  ): Promise<string | undefined> {
    const runtime = input.record.app.runtime;
    if (typeof runtime?.recordExternalUserPrompt !== "function") return;
    try {
      const messageId = await runtime.recordExternalUserPrompt(input.text, {
        intent: input.intent as TurnInputIntentMetadata,
        traceContext: input.record.traceContext,
      });
      // controlOnly 回显已持久化会话；同步协议 record 标记，避免 draft 会话已落库却被列表过滤。
      if (input.record.persistence === "deferred") input.record.persistence = "immediate";
      return messageId;
    } catch (error) {
      this.log(input, {
        durationMs: Math.max(0, this.now() - context.startedAt),
        entry: input.entry,
        errorType: error instanceof Error ? error.name : "unknown",
        event: "v4.explicit_worker.echo_failed",
        module: "bootstrap.zcode_protocol_v4.explicit_worker",
        outcome: "steeredWorker",
      });
    }
  }

  private finishMain(
    input: V4EntrySubmitRoutingInput,
    context: RouteContext,
    reason: ExplicitWorkerRouteReason,
  ): V4EntrySubmitRoutingOutcome {
    const outcome: V4EntrySubmitRoutingOutcome = { kind: "main", reason };
    this.finishLog(input, context, outcome);
    return outcome;
  }

  private finishLog(
    input: V4EntrySubmitRoutingInput,
    context: RouteContext,
    outcome: V4EntrySubmitRoutingOutcome,
  ): void {
    const gate = context.gate;
    this.log(input, {
      commandId: input.commandId,
      durationMs: Math.max(0, this.now() - context.startedAt),
      entry: input.entry,
      event: "v4.explicit_worker.route",
      ...(outcome.kind === "main" ? { fallbackReason: outcome.reason } : {}),
      gate: gate.kind,
      gateReason: gate.reason,
      module: "bootstrap.zcode_protocol_v4.explicit_worker",
      outcome: outcome.kind,
      ...(outcome.kind === "steeredWorker" || outcome.kind === "workerStopping"
        ? { agentId: outcome.agentId, executionId: outcome.executionId }
        : {}),
      ...(outcome.kind === "workerStopping" ? { workerStoppingReason: outcome.reason } : {}),
      ...(context.steerStatus !== undefined ? { steerStatus: context.steerStatus } : {}),
    });
  }

  private log(input: V4EntrySubmitRoutingInput, fields: Record<string, unknown>): void {
    this.deps.logger?.debug?.("Explicit worker submit routed", {
      sessionId: input.record.app.sessionId,
      ...fields,
    });
  }
}

interface RouteContext {
  startedAt: number;
  gate: ExplicitWorkerDecision;
  steerStatus?: string;
}
