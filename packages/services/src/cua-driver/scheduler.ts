// CuaDesktopScheduler：全局单活跃 CuaTask FIFO 队列；预算归 scheduler；排队不扣超时；AbortSignal 摘除；0ms 交棒。
import {
  CUA_DEFAULT_MAX_STEPS_PER_TASK,
  CUA_KEEP_ALIVE_DEFAULT_MINUTES,
  CUA_TASK_ABORTED_ERROR_CODE,
  CUA_TASK_BUDGET_EXCEEDED_ERROR_CODE,
  type CuaQueueActiveTask,
  type CuaQueueStatus,
  type CuaTaskOrigin,
  type CuaTaskProgress,
  type CuaTaskRequest,
  type CuaTaskResult,
  type CuaTaskSteerInput,
  type CuaTaskUserCorrection,
} from "@zcode/shared";

export const CUA_DEFAULT_MAX_TASK_DURATION_MS = 10 * 60_000;

export class CuaTaskBudgetExceededError extends Error {
  readonly code = CUA_TASK_BUDGET_EXCEEDED_ERROR_CODE;
  constructor(message: string) {
    super(message);
    this.name = "CuaTaskBudgetExceededError";
  }
}

export class CuaTaskAbortedError extends Error {
  readonly code = CUA_TASK_ABORTED_ERROR_CODE;
  constructor(message = "CuaTask aborted") {
    super(message);
    this.name = "CuaTaskAbortedError";
  }
}

export interface CuaTaskBudget {
  readonly maxSteps: number;
  readonly maxDurationMs: number;
  /** 已消耗步数（仅活跃执行期计数）。 */
  stepsUsed(): number;
  /** 已消耗执行时长（从激活时刻起算，不含排队等待）。 */
  durationMs(): number;
  remainingSteps(): number;
  /** 消耗一步；超出步数或时长预算时抛出 CuaTaskBudgetExceededError。 */
  consumeStep(): void;
  /** 检查时长/步数预算；超限抛出 CuaTaskBudgetExceededError。 */
  assertWithinBudget(): void;
}

export interface CuaTaskExecutionContext {
  readonly taskId: string;
  readonly request: CuaTaskRequest;
  readonly origin?: CuaTaskOrigin;
  readonly signal: AbortSignal;
  readonly budget: CuaTaskBudget;
  reportProgress(progress: Omit<CuaTaskProgress, "taskId"> & { taskId?: string }): void;
  registerSteerHandler(handler: (input: CuaTaskSteerInput) => void | Promise<void>): void;
  addUserCorrection(correction: Omit<CuaTaskUserCorrection, "at">): void;
  readonly softPaused: boolean;
  setSoftPaused(paused: boolean): void;
}

export interface CuaScheduledTaskInput {
  taskId: string;
  request: CuaTaskRequest;
  origin?: CuaTaskOrigin;
  signal?: AbortSignal;
  execute: (context: CuaTaskExecutionContext) => Promise<CuaTaskResult>;
  onProgress?: (progress: CuaTaskProgress) => void;
}

export interface ICuaDesktopScheduler {
  /** 入队并返回任务最终结果（单活跃 FIFO；排队期间被 AbortSignal 取消立即摘除）。 */
  enqueue(input: CuaScheduledTaskInput): Promise<CuaTaskResult>;
  getQueueStatus(): CuaQueueStatus;
  stop(taskId: string): boolean;
  steer(taskId: string, input: CuaTaskSteerInput): boolean;
  /** 队列为空进入轻态保活前触发（0ms）：隐藏虚拟光标等。 */
  onIdle(listener: () => void): () => void;
  setKeepAliveMinutes(minutes: number): void;
  dispose(): void;
}

export interface CuaDesktopSchedulerOptions {
  now?: () => number;
  defaultMaxSteps?: number;
  defaultMaxDurationMs?: number;
  keepAliveMinutes?: number;
  logger?: {
    debug?(message: string, fields?: Record<string, unknown>): void;
    warn?(message: string, fields?: Record<string, unknown>): void;
  };
}

interface QueuedTask {
  readonly taskId: string;
  readonly request: CuaTaskRequest;
  readonly origin?: CuaTaskOrigin;
  readonly signal?: AbortSignal;
  readonly execute: (context: CuaTaskExecutionContext) => Promise<CuaTaskResult>;
  readonly onProgress?: (progress: CuaTaskProgress) => void;
  readonly resolve: (result: CuaTaskResult) => void;
  settled: boolean;
  abortListener?: () => void;
}

interface ActiveTask extends QueuedTask {
  /** 原始入队对象引用：用于 AbortSignal 监听区分排队中与活跃执行期。 */
  readonly sourceTask: QueuedTask;
  readonly controller: AbortController;
  readonly startedAt: number;
  readonly budget: CuaTaskBudget;
  steerHandler?: (input: CuaTaskSteerInput) => void | Promise<void>;
  readonly userCorrections: CuaTaskUserCorrection[];
  softPaused: boolean;
  targetApp?: string;
  step?: number;
  maxSteps: number;
  summary?: string;
}

function abortedResult(taskId: string, reason: string): CuaTaskResult {
  return {
    ok: false,
    action: "run",
    taskId,
    status: "aborted",
    error: { code: CUA_TASK_ABORTED_ERROR_CODE, message: reason },
  };
}

function budgetExceededResult(taskId: string, message: string): CuaTaskResult {
  return {
    ok: false,
    action: "run",
    taskId,
    status: "failed",
    error: { code: CUA_TASK_BUDGET_EXCEEDED_ERROR_CODE, message },
  };
}

export class CuaDesktopScheduler implements ICuaDesktopScheduler {
  private readonly queue: QueuedTask[] = [];
  private active: ActiveTask | undefined;
  private readonly now: () => number;
  private readonly defaultMaxSteps: number;
  private readonly defaultMaxDurationMs: number;
  private keepAliveMinutes: number;
  private keepAliveUntil: number | null = null;
  private wasBusy = false;
  private readonly idleListeners = new Set<() => void>();
  private readonly logger?: CuaDesktopSchedulerOptions["logger"];

  constructor(options: CuaDesktopSchedulerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.defaultMaxSteps = options.defaultMaxSteps ?? CUA_DEFAULT_MAX_STEPS_PER_TASK;
    this.defaultMaxDurationMs = options.defaultMaxDurationMs ?? CUA_DEFAULT_MAX_TASK_DURATION_MS;
    this.keepAliveMinutes = Math.max(
      0,
      Math.min(10, options.keepAliveMinutes ?? CUA_KEEP_ALIVE_DEFAULT_MINUTES),
    );
    this.logger = options.logger;
  }

  enqueue(input: CuaScheduledTaskInput): Promise<CuaTaskResult> {
    if (!input.taskId.trim()) {
      return Promise.resolve({
        ok: false,
        action: "run",
        status: "failed",
        error: { code: "invalid_task", message: "taskId is required" },
      });
    }
    if (input.signal?.aborted) {
      return Promise.resolve(abortedResult(input.taskId, "aborted before queueing"));
    }
    return new Promise<CuaTaskResult>((resolve) => {
      const task: QueuedTask = {
        taskId: input.taskId,
        request: input.request,
        ...(input.origin ? { origin: input.origin } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        execute: input.execute,
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        resolve,
        settled: false,
      };
      if (input.signal) {
        const listener = () => {
          if (task.settled) return;
          if (this.active?.sourceTask === task) {
            // 活跃任务：立即中止执行信号，由 executor 收口后 0ms 交棒。
            this.active.controller.abort();
            return;
          }
          const index = this.queue.indexOf(task);
          if (index >= 0) {
            this.queue.splice(index, 1);
            this.settle(task, abortedResult(task.taskId, "aborted while queued"));
            this.emitIdleIfEmpty();
          }
        };
        task.abortListener = listener;
        input.signal.addEventListener("abort", listener, { once: true });
      }
      this.keepAliveUntil = null;
      this.queue.push(task);
      this.pump();
    });
  }

  getQueueStatus(): CuaQueueStatus {
    const active = this.active;
    const activeSnapshot: CuaQueueActiveTask | null = active
      ? {
          taskId: active.taskId,
          ...(active.targetApp ? { targetApp: active.targetApp } : {}),
          ...(active.step !== undefined ? { step: active.step } : {}),
          maxSteps: active.maxSteps,
          ...(active.summary ? { summary: active.summary } : {}),
          softPaused: active.softPaused,
          ...(active.origin?.sessionId ? { sessionId: active.origin.sessionId } : {}),
        }
      : null;
    return {
      active: activeSnapshot,
      queued: this.queue.map((task, index) => ({
        taskId: task.taskId,
        position: index + 1,
        ...(task.origin?.sessionId ? { sessionId: task.origin.sessionId } : {}),
      })),
      queuedCount: this.queue.length,
      keepAliveUntil: this.keepAliveUntil,
    };
  }

  stop(taskId: string): boolean {
    if (this.active?.taskId === taskId) {
      this.active.controller.abort();
      return true;
    }
    const index = this.queue.findIndex((task) => task.taskId === taskId);
    if (index < 0) return false;
    const [task] = this.queue.splice(index, 1);
    if (task) {
      this.settle(task, abortedResult(task.taskId, "stopped while queued"));
      this.emitIdleIfEmpty();
    }
    return true;
  }

  steer(taskId: string, input: CuaTaskSteerInput): boolean {
    const active = this.active;
    if (!active || active.taskId !== taskId) return false;
    active.userCorrections.push({
      source: input.source,
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.commandId !== undefined ? { commandId: input.commandId } : {}),
      at: this.now(),
    });
    if (active.steerHandler) {
      void Promise.resolve(active.steerHandler(input)).catch((error: unknown) => {
        this.logger?.warn?.("[cua-driver] steer handler failed", {
          taskId,
          errorType: error instanceof Error ? error.name : "unknown",
        });
      });
    }
    return true;
  }

  onIdle(listener: () => void): () => void {
    this.idleListeners.add(listener);
    return () => {
      this.idleListeners.delete(listener);
    };
  }

  setKeepAliveMinutes(minutes: number): void {
    if (!Number.isFinite(minutes)) return;
    this.keepAliveMinutes = Math.max(0, Math.min(10, Math.round(minutes)));
  }

  dispose(): void {
    const active = this.active;
    if (active) {
      active.controller.abort();
    }
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.settle(task, abortedResult(task.taskId, "scheduler disposed"));
    }
    this.active = undefined;
    this.idleListeners.clear();
  }

  private pump(): void {
    if (this.active) return;
    const next = this.queue.shift();
    if (!next) {
      this.emitIdleIfEmpty();
      return;
    }
    if (next.settled) {
      this.pump();
      return;
    }
    this.wasBusy = true;
    this.keepAliveUntil = null;
    const startedAt = this.now();
    const maxSteps = next.request.maxSteps ?? this.defaultMaxSteps;
    const maxDurationMs = next.request.maxDurationMs ?? this.defaultMaxDurationMs;
    const budget = this.createBudget(next.taskId, maxSteps, maxDurationMs, startedAt);
    const controller = new AbortController();
    if (next.signal?.aborted) {
      this.settle(next, abortedResult(next.taskId, "aborted before start"));
      this.pump();
      return;
    }
    const active: ActiveTask = {
      ...next,
      sourceTask: next,
      controller,
      startedAt,
      budget,
      userCorrections: [],
      softPaused: false,
      maxSteps,
    };
    // 保留排队期注册的 abort 监听：若在活跃期触发，需中止 controller。
    if (next.signal && next.abortListener) {
      next.signal.removeEventListener("abort", next.abortListener);
    }
    if (next.signal) {
      const activeAbortListener = () => {
        if (!active.settled) controller.abort();
      };
      active.abortListener = activeAbortListener;
      next.signal.addEventListener("abort", activeAbortListener, { once: true });
    }
    this.active = active;
    this.logger?.debug?.("[cua-driver] scheduler task started", {
      taskId: active.taskId,
      queuedCount: this.queue.length,
      maxSteps,
      maxDurationMs,
    });
    const context: CuaTaskExecutionContext = {
      taskId: active.taskId,
      request: active.request,
      ...(active.origin ? { origin: active.origin } : {}),
      signal: controller.signal,
      budget,
      reportProgress: (progress) => {
        if (active.step !== undefined) {
          active.step = progress.step ?? active.step;
        } else if (progress.step !== undefined) {
          active.step = progress.step;
        }
        if (progress.targetApp !== undefined) active.targetApp = progress.targetApp;
        if (progress.maxSteps !== undefined) active.maxSteps = progress.maxSteps;
        if (progress.summary !== undefined) active.summary = progress.summary;
        if (progress.softPaused !== undefined) active.softPaused = progress.softPaused;
        const full: CuaTaskProgress = {
          ...progress,
          taskId: progress.taskId ?? active.taskId,
          ...(progress.sessionId ?? active.origin?.sessionId
            ? { sessionId: progress.sessionId ?? active.origin?.sessionId }
            : {}),
          ...(progress.turnId ?? active.origin?.turnId
            ? { turnId: progress.turnId ?? active.origin?.turnId }
            : {}),
          ...(progress.workspaceKey ?? active.origin?.workspaceKey
            ? { workspaceKey: progress.workspaceKey ?? active.origin?.workspaceKey }
            : {}),
          queuedCount: this.queue.length,
        };
        active.onProgress?.(full);
      },
      registerSteerHandler: (handler) => {
        active.steerHandler = handler;
      },
      addUserCorrection: (correction) => {
        active.userCorrections.push({ ...correction, at: this.now() });
      },
      get softPaused() {
        return active.softPaused;
      },
      setSoftPaused: (paused) => {
        active.softPaused = paused;
      },
    };

    void Promise.resolve()
      .then(() => active.execute(context))
      .then(
        (result) => this.finishActive(active, result),
        (error: unknown) => this.finishActive(active, undefined, error),
      );
  }

  private finishActive(
    active: ActiveTask,
    result?: CuaTaskResult,
    error?: unknown,
  ): void {
    if (active.settled) return;
    if (this.active === active) this.active = undefined;
    let finalResult: CuaTaskResult;
    if (error !== undefined) {
      if (error instanceof CuaTaskBudgetExceededError) {
        finalResult = budgetExceededResult(active.taskId, error.message);
      } else if (active.controller.signal.aborted || error instanceof CuaTaskAbortedError) {
        finalResult = abortedResult(active.taskId, "aborted");
      } else {
        finalResult = {
          ok: false,
          action: "run",
          taskId: active.taskId,
          status: "failed",
          error: {
            code: "task_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    } else if (result) {
      finalResult = { ...result, taskId: result.taskId ?? active.taskId };
      if (active.controller.signal.aborted && finalResult.status !== "aborted") {
        finalResult = abortedResult(active.taskId, "aborted");
      }
    } else {
      finalResult = {
        ok: false,
        action: "run",
        taskId: active.taskId,
        status: "failed",
        error: { code: "task_failed", message: "task finished without result" },
      };
    }
    if (active.userCorrections.length > 0) {
      finalResult = {
        ...finalResult,
        userCorrections: [...(finalResult.userCorrections ?? []), ...active.userCorrections],
      };
    }
    this.settle(active, finalResult);
    // 0ms 交棒：同步启动队列下一个，不引入定时器或额外延迟。
    this.pump();
  }

  private settle(task: QueuedTask, result: CuaTaskResult): void {
    if (task.settled) return;
    task.settled = true;
    if (task.signal && task.abortListener) {
      task.signal.removeEventListener("abort", task.abortListener);
    }
    task.resolve(result);
  }

  private emitIdleIfEmpty(): void {
    if (this.active || this.queue.length > 0 || !this.wasBusy) return;
    this.wasBusy = false;
    this.keepAliveUntil = this.now() + this.keepAliveMinutes * 60_000;
    for (const listener of Array.from(this.idleListeners)) {
      try {
        listener();
      } catch (error) {
        this.logger?.warn?.("[cua-driver] idle listener failed", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
      }
    }
  }

  private createBudget(
    taskId: string,
    maxSteps: number,
    maxDurationMs: number,
    startedAt: number,
  ): CuaTaskBudget {
    let stepsUsed = 0;
    const now = this.now;
    const durationMs = () => Math.max(0, now() - startedAt);
    const assertWithinBudget = () => {
      if (stepsUsed > maxSteps) {
        throw new CuaTaskBudgetExceededError(
          `task ${taskId} exceeded step budget ${maxSteps}`,
        );
      }
      if (durationMs() > maxDurationMs) {
        throw new CuaTaskBudgetExceededError(
          `task ${taskId} exceeded duration budget ${maxDurationMs}ms`,
        );
      }
    };
    return {
      maxSteps,
      maxDurationMs,
      stepsUsed: () => stepsUsed,
      durationMs,
      remainingSteps: () => Math.max(0, maxSteps - stepsUsed),
      consumeStep: () => {
        stepsUsed += 1;
        assertWithinBudget();
      },
      assertWithinBudget,
    };
  }
}

export function createCuaDesktopScheduler(
  options?: CuaDesktopSchedulerOptions,
): CuaDesktopScheduler {
  return new CuaDesktopScheduler(options);
}
