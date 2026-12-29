import { describe, expect, it } from "vitest";
import { cuaTaskLifecycleEventSchema, cuaTaskOriginSchema } from "@zcode/shared";
import {
  commandPayloadSchemas,
  commandResultSchema,
  steerWorkerResultStatusSchema,
} from "../src/zcode-protocol-v4/command.js";

const steerWorker = commandPayloadSchemas.steerWorker;

describe("steerWorker 双目标兼容扩展（工单 02）", () => {
  it("旧 Worker 目标 { agentId, executionId, toolCallId? } 保持兼容", () => {
    expect(
      steerWorker.safeParse({
        sessionId: "s1",
        commandId: "c1",
        agentId: "agent-1",
        executionId: "exec-1",
        toolCallId: "tool-1",
        message: "focus on tests",
      }).success,
    ).toBe(true);
    expect(
      steerWorker.safeParse({
        sessionId: "s1",
        commandId: "c2",
        agentId: "agent-1",
        executionId: "exec-1",
        message: "focus on tests",
      }).success,
    ).toBe(true);
  });

  it("新增 cuaTaskId 目标，且二选一严格校验", () => {
    expect(
      steerWorker.safeParse({
        sessionId: "s1",
        commandId: "c1",
        cuaTaskId: "task-1",
        message: "click the save button",
      }).success,
    ).toBe(true);
    // 同时出现 Worker 与 CuaTask 目标：拒绝（绝不猜测目标）
    const both = steerWorker.safeParse({
      sessionId: "s1",
      commandId: "c2",
      agentId: "agent-1",
      executionId: "exec-1",
      cuaTaskId: "task-1",
      message: "x",
    });
    expect(both.success).toBe(false);
    // 缺目标：拒绝
    expect(
      steerWorker.safeParse({ sessionId: "s1", commandId: "c3", message: "x" }).success,
    ).toBe(false);
    // 只有 agentId 没有 executionId：拒绝
    expect(
      steerWorker.safeParse({
        sessionId: "s1",
        commandId: "c4",
        agentId: "agent-1",
        message: "x",
      }).success,
    ).toBe(false);
    // cuaTaskId 不得携带 toolCallId（只属于 Worker 目标）
    expect(
      steerWorker.safeParse({
        sessionId: "s1",
        commandId: "c5",
        cuaTaskId: "task-1",
        toolCallId: "tool-1",
        message: "x",
      }).success,
    ).toBe(false);
  });

  it("结果新增 targetKind/cuaTaskId/staleTask，保留旧 Worker 结果", () => {
    expect(steerWorkerResultStatusSchema.options).toEqual(
      expect.arrayContaining([
        "accepted",
        "staleGeneration",
        "noReceiver",
        "completed",
        "cancellationUnconfirmed",
        "duplicate",
        "staleTask",
      ]),
    );
    const legacy = commandResultSchema.safeParse({
      type: "steerWorker",
      status: "accepted",
      agentId: "agent-1",
      executionId: "exec-1",
      message: "delivered",
    });
    expect(legacy.success).toBe(true);
    const cuaTask = commandResultSchema.safeParse({
      type: "steerWorker",
      status: "staleTask",
      targetKind: "cuaTask",
      cuaTaskId: "task-1",
      message: "task ended",
    });
    expect(cuaTask.success).toBe(true);
    const worker = commandResultSchema.safeParse({
      type: "steerWorker",
      status: "accepted",
      targetKind: "worker",
      agentId: "agent-1",
      executionId: "exec-1",
    });
    expect(worker.success).toBe(true);
  });
});

describe("cuaTask 生命周期与归因 schema", () => {
  it("接受 queued/started/step/softPaused/ended 与可选 owner/origin 子代理字段", () => {
    expect(
      cuaTaskOriginSchema.safeParse({
        sessionId: "s1",
        turnId: "t1",
        workspaceKey: "ws",
        childSessionId: "child-1",
        subagentRole: "explore",
      }).success,
    ).toBe(true);
    for (const kind of [
      "cuaTaskQueued",
      "cuaTaskStarted",
      "cuaTaskStep",
      "cuaTaskSoftPaused",
      "cuaTaskEnded",
    ]) {
      expect(
        cuaTaskLifecycleEventSchema.safeParse({
          kind,
          taskId: "task-1",
          sessionId: "s1",
          turnId: "t1",
          workspaceKey: "ws",
          targetApp: "Notepad",
          owner: "worker-a",
          step: 2,
        }).success,
      ).toBe(true);
    }
  });
});
