import { describe, expect, it, vi } from "vitest";
import type { CuaTaskLifecycleEvent, ZCodeComputerUseOperationEvent } from "@zcode/shared";
import { createCuaOperationTurnTracker } from "../src/zcode-agent/cuaOperationTurnTracker.js";

const workspace = { workspacePath: "C:/proj", workspaceIdentity: "id-1" };

function taskEvent(
  kind: CuaTaskLifecycleEvent["kind"],
  overrides: Partial<CuaTaskLifecycleEvent> = {},
): CuaTaskLifecycleEvent {
  return {
    kind,
    taskId: "task-1",
    sessionId: "sess-1",
    turnId: "turn-1",
    workspaceKey: "id-1",
    targetApp: "Notepad",
    owner: "worker-1",
    ...overrides,
  } as CuaTaskLifecycleEvent;
}

describe("cuaOperationTurnTracker 新 cuaTask* 事件", () => {
  it("queued/started/step/softPaused/ended 按 taskId 跨 turn 引用计数并兼容旧事件", () => {
    const states: Array<{ active: boolean; turnId: string }> = [];
    const onTurnsActive = vi.fn();
    const onTurnsIdle = vi.fn();
    const tracker = createCuaOperationTurnTracker({
      reporter: { onStateChanged: (event) => states.push({ active: event.active, turnId: event.turnId }) },
      onTurnsActive,
      onTurnsIdle,
    });
    expect(tracker.hasActiveTurn()).toBe(false);

    tracker.accept(workspace, taskEvent("cuaTaskQueued"));
    expect(tracker.hasActiveTurn()).toBe(true);
    expect(onTurnsActive).toHaveBeenCalledTimes(1);

    // started 持有第二次引用，step/softPaused 只刷新状态
    tracker.accept(workspace, taskEvent("cuaTaskStarted", { step: 1 }));
    tracker.accept(workspace, taskEvent("cuaTaskStep", { step: 2, summary: "clicked" }));
    tracker.accept(workspace, taskEvent("cuaTaskSoftPaused"));
    expect(tracker.hasActiveTurn()).toBe(true);

    // 跨 turn：旧 turn-completed 不清除活跃 CUA 任务（任务可跨 turn 存活）
    const turnStarted: ZCodeComputerUseOperationEvent = {
      eventId: "e-1",
      sequenceNumber: 1,
      sessionId: "sess-1",
      timestamp: 1000,
      kind: "turn-started",
      turnId: "turn-1",
    };
    const turnCompleted: ZCodeComputerUseOperationEvent = {
      eventId: "e-2",
      sequenceNumber: 2,
      sessionId: "sess-1",
      timestamp: 1001,
      kind: "turn-completed",
      turnId: "turn-1",
    };
    tracker.accept(workspace, turnStarted);
    tracker.accept(workspace, turnCompleted);
    expect(tracker.hasActiveTurn()).toBe(true);

    // ended 释放引用并归零
    tracker.accept(workspace, taskEvent("cuaTaskEnded", { outcome: "completed" }));
    expect(tracker.hasActiveTurn()).toBe(false);
    expect(onTurnsIdle).toHaveBeenCalled();
    expect(states.some((state) => state.active)).toBe(true);
    expect(states.at(-1)).toMatchObject({ active: false, turnId: "turn-1" });
  });

  it("ended 后迟到事件被忽略；clearWorkspaceKey/clearAll 清理跨 turn 任务", () => {
    const states: Array<{ active: boolean }> = [];
    const tracker = createCuaOperationTurnTracker({
      reporter: { onStateChanged: (event) => states.push({ active: event.active }) },
    });
    tracker.accept(workspace, taskEvent("cuaTaskStarted"));
    tracker.accept(workspace, taskEvent("cuaTaskEnded"));
    expect(tracker.hasActiveTurn()).toBe(false);
    // 重复 ended 不重复报告
    const before = states.length;
    tracker.accept(workspace, taskEvent("cuaTaskEnded"));
    expect(states.length).toBe(before);

    tracker.accept(workspace, taskEvent("cuaTaskQueued", { taskId: "task-2" }));
    expect(tracker.hasActiveTurn()).toBe(true);
    tracker.clearWorkspaceKey("id-1");
    expect(tracker.hasActiveTurn()).toBe(false);

    tracker.accept(workspace, taskEvent("cuaTaskStarted", { taskId: "task-3" }));
    tracker.clearAll();
    expect(tracker.hasActiveTurn()).toBe(false);
  });

  it("旧 computer-use tool-scheduled/tool-started 回放仍激活并清除", () => {
    const tracker = createCuaOperationTurnTracker({});
    const base = { sequenceNumber: 1, sessionId: "sess-1", timestamp: 1000 };
    const scheduled: ZCodeComputerUseOperationEvent = {
      ...base,
      eventId: "old-1",
      kind: "tool-scheduled",
      turnId: "turn-old",
      toolCallId: "call-1",
      toolName: "mcp__computer-use__click",
      computerUse: true,
    };
    const started: ZCodeComputerUseOperationEvent = {
      ...base,
      eventId: "old-2",
      sequenceNumber: 2,
      kind: "tool-started",
      turnId: "turn-old",
      toolCallId: "call-1",
      toolName: "mcp__computer-use__click",
    };
    const completed: ZCodeComputerUseOperationEvent = {
      ...base,
      eventId: "old-3",
      sequenceNumber: 3,
      kind: "turn-completed",
      turnId: "turn-old",
    };
    tracker.accept(workspace, scheduled);
    expect(tracker.hasActiveTurn()).toBe(false);
    tracker.accept(workspace, started);
    expect(tracker.hasActiveTurn()).toBe(true);
    tracker.accept(workspace, completed);
    expect(tracker.hasActiveTurn()).toBe(false);
  });
});
