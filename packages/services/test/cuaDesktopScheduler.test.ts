import { describe, expect, it, vi } from "vitest";
import {
  CuaDesktopScheduler,
  CuaTaskBudgetExceededError,
} from "../src/cua-driver/scheduler.js";
import type { CuaTaskResult } from "@zcode/shared";

function okResult(taskId: string): CuaTaskResult {
  return { ok: true, action: "run", taskId, status: "completed", summary: `done:${taskId}` };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("CuaDesktopScheduler 单活跃 FIFO 队列", () => {
  it("多 Worker 并发入队按 FIFO 顺序串行执行且不报错", async () => {
    const events: string[] = [];
    const scheduler = new CuaDesktopScheduler();
    const gates = new Map<string, ReturnType<typeof deferred<CuaTaskResult>>>();
    const run = (taskId: string) =>
      scheduler.enqueue({
        taskId,
        request: { action: "run", goal: taskId },
        execute: async () => {
          events.push(`start:${taskId}`);
          const gate = deferred<CuaTaskResult>();
          gates.set(taskId, gate);
          const result = await gate.promise;
          events.push(`end:${taskId}`);
          return result;
        },
      });

    const first = run("t1");
    const second = run("t2");
    const third = run("t3");
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["start:t1"]);
    expect(scheduler.getQueueStatus()).toMatchObject({
      active: { taskId: "t1" },
      queuedCount: 2,
      queued: [
        { taskId: "t2", position: 1 },
        { taskId: "t3", position: 2 },
      ],
    });

    gates.get("t1")!.resolve(okResult("t1"));
    await first;
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["start:t1", "end:t1", "start:t2"]);

    gates.get("t2")!.resolve(okResult("t2"));
    await second;
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["start:t1", "end:t1", "start:t2", "end:t2", "start:t3"]);

    gates.get("t3")!.resolve(okResult("t3"));
    expect(await third).toMatchObject({ ok: true, taskId: "t3" });
    expect(scheduler.getQueueStatus()).toMatchObject({
      active: null,
      queued: [],
      queuedCount: 0,
    });
  });

  it("排队等待时间绝不扣减执行超时预算（等待不触发超时）", async () => {
    let now = 1_000;
    const scheduler = new CuaDesktopScheduler({ now: () => now });
    const firstGate = deferred<CuaTaskResult>();
    const first = scheduler.enqueue({
      taskId: "slow-first",
      request: { action: "run", goal: "first" },
      execute: async () => await firstGate.promise,
    });
    let secondBudgetDuration: number | undefined;
    let secondStartedAt: number | undefined;
    const second = scheduler.enqueue({
      taskId: "budgeted-second",
      request: { action: "run", goal: "second", maxSteps: 2, maxDurationMs: 500 },
      execute: async (context) => {
        secondStartedAt = now;
        context.budget.assertWithinBudget();
        secondBudgetDuration = context.budget.durationMs();
        context.budget.consumeStep();
        context.budget.consumeStep();
        // 执行期推进 200ms 仍在 500ms 预算内。
        now += 200;
        context.budget.assertWithinBudget();
        return okResult("budgeted-second");
      },
    });
    // 排队期间虚拟时钟推进 10 秒，远超 second 的 500ms 预算。
    now += 10_000;
    firstGate.resolve(okResult("slow-first"));
    await first;
    const result = await second;
    expect(result).toMatchObject({ ok: true, status: "completed", taskId: "budgeted-second" });
    expect(secondStartedAt).toBe(11_000);
    expect(secondBudgetDuration).toBe(0);
  });

  it("执行期超出步数预算返回结构化 CUA_TASK_BUDGET_EXCEEDED", async () => {
    const scheduler = new CuaDesktopScheduler();
    const result = await scheduler.enqueue({
      taskId: "over-budget",
      request: { action: "run", goal: "over", maxSteps: 1 },
      execute: async (context) => {
        context.budget.consumeStep();
        context.budget.consumeStep();
        return okResult("over-budget");
      },
    });
    expect(result).toMatchObject({
      ok: false,
      status: "failed",
      error: { code: "CUA_TASK_BUDGET_EXCEEDED" },
    });
    expect(() => {
      throw new CuaTaskBudgetExceededError("x");
    }).toThrow(CuaTaskBudgetExceededError);
  });

  it("排队中 AbortSignal 立刻摘除且不阻塞后续任务", async () => {
    const scheduler = new CuaDesktopScheduler();
    const firstGate = deferred<CuaTaskResult>();
    const first = scheduler.enqueue({
      taskId: "active",
      request: { action: "run" },
      execute: async () => await firstGate.promise,
    });
    const controller = new AbortController();
    const aborted = scheduler.enqueue({
      taskId: "queued-abort",
      request: { action: "run" },
      signal: controller.signal,
      execute: vi.fn(async () => okResult("queued-abort")),
    });
    const next = scheduler.enqueue({
      taskId: "after",
      request: { action: "run" },
      execute: async () => okResult("after"),
    });
    controller.abort();
    const abortedResult = await aborted;
    expect(abortedResult).toMatchObject({
      ok: false,
      status: "aborted",
      taskId: "queued-abort",
      error: { code: "CUA_TASK_ABORTED" },
    });
    expect(scheduler.getQueueStatus().queued.map((item) => item.taskId)).toEqual(["after"]);
    firstGate.resolve(okResult("active"));
    await first;
    expect(await next).toMatchObject({ ok: true, taskId: "after" });
  });

  it("任务结束 0ms 无缝交棒下一个且不依赖定时器", async () => {
    let now = 5_000;
    const startTimes: number[] = [];
    const scheduler = new CuaDesktopScheduler({ now: () => now });
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    const first = scheduler.enqueue({
      taskId: "a",
      request: { action: "run" },
      execute: async () => {
        startTimes.push(now);
        return okResult("a");
      },
    });
    const second = scheduler.enqueue({
      taskId: "b",
      request: { action: "run" },
      execute: async () => {
        startTimes.push(now);
        return okResult("b");
      },
    });
    await Promise.all([first, second]);
    expect(startTimes).toEqual([5_000, 5_000]);
    expect(timerSpy).not.toHaveBeenCalled();
    timerSpy.mockRestore();
  });

  it("队列为空 0ms 触发 idle 回调并记录 keepAliveUntil", async () => {
    let now = 20_000;
    const scheduler = new CuaDesktopScheduler({ now: () => now, keepAliveMinutes: 3 });
    const idle = vi.fn();
    scheduler.onIdle(idle);
    const result = await scheduler.enqueue({
      taskId: "t",
      request: { action: "run" },
      execute: async () => okResult("t"),
    });
    expect(result.ok).toBe(true);
    expect(idle).toHaveBeenCalledTimes(1);
    expect(scheduler.getQueueStatus().keepAliveUntil).toBe(20_000 + 3 * 60_000);
  });

  it("stop 活跃任务中止信号并返回 aborted；steer 注入纠偏并回传 userCorrections", async () => {
    const scheduler = new CuaDesktopScheduler();
    const started = deferred<void>();
    const gate = deferred<CuaTaskResult>();
    const run = scheduler.enqueue({
      taskId: "steerable",
      request: { action: "run" },
      execute: async (context) => {
        context.registerSteerHandler(() => {
          // scheduler.steer 已记录 userCorrections；handler 只负责把纠偏交给执行脑。
        });
        started.resolve();
        const result = await gate.promise;
        return result;
      },
    });
    await started.promise;
    expect(scheduler.steer("missing", { source: "text", text: "x" })).toBe(false);
    expect(scheduler.steer("steerable", { source: "voice", text: "use port 9543" })).toBe(true);
    expect(scheduler.getQueueStatus().active).toMatchObject({ taskId: "steerable" });
    gate.resolve(okResult("steerable"));
    const result = await run;
    expect(result.userCorrections).toEqual([
      expect.objectContaining({ source: "voice", text: "use port 9543" }),
    ]);

    const stopGate = deferred<CuaTaskResult>();
    let signal: AbortSignal | undefined;
    const stopStarted = deferred<void>();
    const stoppable = scheduler.enqueue({
      taskId: "stoppable",
      request: { action: "run" },
      execute: async (context) => {
        signal = context.signal;
        stopStarted.resolve();
        return await stopGate.promise;
      },
    });
    await stopStarted.promise;
    expect(scheduler.stop("stoppable")).toBe(true);
    expect(signal?.aborted).toBe(true);
    stopGate.resolve(okResult("stoppable"));
    expect(await stoppable).toMatchObject({ ok: false, status: "aborted" });
  });
});
