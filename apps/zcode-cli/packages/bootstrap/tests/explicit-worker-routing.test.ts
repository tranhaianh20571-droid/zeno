// 入口确定性显式路由（selectedWorkerId / @mention → 运行中 Worker 1 跳直达 steerWorker）与 sendText 接线回归。
// entryDecider 猜路由已移除：本测试确保显式目标 1 跳直达、无显式目标回落主模型、steerWorker 结果与幂等完整保留。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SubagentSteerWorkerResult, TraceContext } from "@zcode/contracts";
import { parseCommandEnvelope, type CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { CommandInbox } from "../src/zcode-protocol-v4/command-inbox.js";
import { V4CommandExecutor } from "../src/zcode-protocol-v4/commands/executor.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";
import {
  ExplicitWorkerRouter,
  decideExplicitWorkerTarget,
} from "../src/zcode-protocol-v4/commands/explicitWorkerRouter.js";

vi.mock("../src/zcode-protocol-v4/commands/prompt-turn.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/zcode-protocol-v4/commands/prompt-turn.js")>();
  return {
    ...actual,
    startPromptTurn: vi.fn(async () => ({
      admission: { kind: "started" as const, messageId: "main-message" },
      turnStarted: Promise.resolve(),
    })),
  };
});

import { startPromptTurn } from "../src/zcode-protocol-v4/commands/prompt-turn.js";

const TRACE = { traceId: "trace-1", sessionId: "s-1" } as TraceContext;
const mountedStartPromptTurn = vi.mocked(startPromptTurn);

function makeRuntime(workers: Array<{ agentId: string; executionId: string }>) {
  const steerWorker = vi.fn(
    async (input: {
      agentId: string;
      executionId: string;
      message: string;
      commandId?: string;
    }): Promise<SubagentSteerWorkerResult> => ({
      status: "accepted",
      agentId: input.agentId,
      executionId: input.executionId,
      messageId: `steer_${input.commandId}`,
      delivery: "steered",
    }),
  );
  const recordExternalUserPrompt = vi.fn(async () => "echo-message");
  return {
    runtime: {
      listRunningWorkerSnapshots: vi.fn(() => workers),
      steerWorker,
      recordExternalUserPrompt,
      getSessionModelSelection: () => ({
        providerId: "provider-a",
        modelId: "model-a",
        options: { reasoningLevel: "high" },
      }),
      getPlanEnabled: () => false,
    } as unknown as V4SessionRecordView["app"]["runtime"],
    steerWorker,
    recordExternalUserPrompt,
  };
}

function makeRecord(
  runtime: V4SessionRecordView["app"]["runtime"],
  overrides: Partial<V4SessionRecordView> = {},
): V4SessionRecordView {
  return {
    app: {
      sessionId: "s-1",
      runtime,
      getMode: () => "build",
      getModel: () => "provider-a/model-a",
    } as unknown as V4SessionRecordView["app"],
    traceContext: TRACE,
    workspace: { workspacePath: "/w" },
    persistence: "immediate",
    ...overrides,
  } as V4SessionRecordView;
}

function makeEnvelope(
  payload: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): CommandEnvelope {
  const parsed = parseCommandEnvelope({
    commandId: "cmd-1",
    clientId: "client-1",
    sessionId: "s-1",
    type: "sendText",
    payload,
    issuedAt: 1,
    ...overrides,
  });
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.envelope;
}

function makeHost(record: V4SessionRecordView, options: { pending?: boolean } = {}) {
  const debug = vi.fn();
  const router = new ExplicitWorkerRouter({
    hasPendingInteractions: () => options.pending === true,
    logger: { debug, warn: vi.fn() },
  });
  const routeEntrySubmit = vi.fn(async (input: Parameters<ExplicitWorkerRouter["route"]>[0]) =>
    router.route(input),
  );
  const host: V4CommandCoreHost = {
    getRecord: (sessionId) => (sessionId === "s-1" ? record : undefined),
    logger: { debug },
    routeEntrySubmit,
  };
  return { host, router, routeEntrySubmit, debug };
}

beforeEach(() => {
  mountedStartPromptTurn.mockClear();
});

describe("decideExplicitWorkerTarget 确定性显式目标裁决", () => {
  const workers = [
    { agentId: "agent-a", executionId: "exec-a" },
    { agentId: "agent-b", executionId: "exec-b" },
  ];

  it("selectedWorkerId 或 @mention 命中唯一运行中 Worker → 直达", () => {
    expect(
      decideExplicitWorkerTarget({
        runningWorkers: workers,
        selectedWorkerId: "agent-b",
        userText: "switch to port 9543",
      }),
    ).toEqual({
      kind: "worker",
      agentId: "agent-b",
      executionId: "exec-b",
      reason: "explicit_target",
    });
    expect(
      decideExplicitWorkerTarget({
        runningWorkers: workers,
        userText: "@agent-a change the port to 9543",
      }),
    ).toEqual({
      kind: "worker",
      agentId: "agent-a",
      executionId: "exec-a",
      reason: "explicit_target",
    });
  });

  it("无显式目标 → main no_explicit_target，绝不猜投第一个 Worker", () => {
    expect(
      decideExplicitWorkerTarget({
        runningWorkers: workers,
        userText: "change the port to 9543",
      }),
    ).toEqual({ kind: "main", reason: "no_explicit_target" });
  });

  it("多目标冲突、目标已结束/不存在 → main explicit_target_unavailable", () => {
    for (const selectedWorkerId of [undefined, "agent-a"]) {
      expect(
        decideExplicitWorkerTarget({
          runningWorkers: workers,
          ...(selectedWorkerId ? { selectedWorkerId } : {}),
          userText: "@agent-a @agent-b change the port",
        }),
      ).toEqual({ kind: "main", reason: "explicit_target_unavailable" });
    }
    expect(
      decideExplicitWorkerTarget({
        runningWorkers: workers,
        selectedWorkerId: "agent-gone",
        userText: "change the port",
      }),
    ).toEqual({ kind: "main", reason: "explicit_target_unavailable" });
    expect(
      decideExplicitWorkerTarget({
        runningWorkers: workers,
        userText: "@agent-gone change the port",
      }),
    ).toEqual({ kind: "main", reason: "explicit_target_unavailable" });
  });
});

describe("ExplicitWorkerRouter 安全门控", () => {
  it("非用户提交、只读核对、挂起交互、急停、附件均回落主模型且不调用 steerWorker", async () => {
    const { runtime, steerWorker } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
    ]);
    const record = makeRecord(runtime);
    const router = new ExplicitWorkerRouter({ hasPendingInteractions: () => false });

    expect(
      await router.route({
        record,
        commandId: "cmd-tool",
        text: "@agent-a change the port",
        entry: "tool_loop",
        hasAttachmentsOrContext: false,
        intent: {} as never,
      }),
    ).toEqual({ kind: "main", reason: "not_user_submit" });

    const readonlyRecord = makeRecord(runtime, { readOnlyVerify: true });
    expect(
      await router.route({
        record: readonlyRecord,
        commandId: "cmd-readonly",
        text: "@agent-a change the port",
        entry: "user_submit",
        hasAttachmentsOrContext: false,
        intent: {} as never,
      }),
    ).toEqual({ kind: "main", reason: "read_only_verify" });

    const pendingRouter = new ExplicitWorkerRouter({ hasPendingInteractions: () => true });
    expect(
      await pendingRouter.route({
        record,
        commandId: "cmd-pending",
        text: "@agent-a change the port",
        entry: "user_submit",
        hasAttachmentsOrContext: false,
        intent: {} as never,
      }),
    ).toEqual({ kind: "main", reason: "pending_interaction" });

    for (const text of ["stop", "暂停一下", "急停！", "@agent-a please pause the worker"]) {
      expect(
        await router.route({
          record,
          commandId: `cmd-stop-${text}`,
          text,
          entry: "user_submit",
          selectedWorkerId: "agent-a",
          hasAttachmentsOrContext: false,
          intent: {} as never,
        }),
      ).toEqual({ kind: "main", reason: "stop_or_emergency" });
    }

    expect(
      await router.route({
        record,
        commandId: "cmd-attach",
        text: "@agent-a change the port",
        entry: "user_submit",
        selectedWorkerId: "agent-a",
        hasAttachmentsOrContext: true,
        intent: {} as never,
      }),
    ).toEqual({ kind: "main", reason: "attachments_require_main" });
    expect(steerWorker).not.toHaveBeenCalled();
  });

  it("steerWorker staleGeneration → main 且不重复投递", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
    ]);
    steerWorker.mockResolvedValueOnce({
      status: "staleGeneration",
      agentId: "agent-a",
      executionId: "exec-old",
    });
    const router = new ExplicitWorkerRouter({ hasPendingInteractions: () => false });
    const outcome = await router.route({
      record: makeRecord(runtime),
      commandId: "cmd-stale",
      text: "@agent-a change the port",
      entry: "user_submit",
      hasAttachmentsOrContext: false,
      intent: {} as never,
    });
    expect(outcome).toEqual({ kind: "main", reason: "steer_staleGeneration" });
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(recordExternalUserPrompt).not.toHaveBeenCalled();
  });
});

describe("sendText 接纳路径确定性显式路由", () => {
  it("selectedWorkerId 1 跳直达：协议字段保留、steerWorker 一次、不启动主模型 turn", async () => {
    const { runtime, steerWorker } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
      { agentId: "agent-b", executionId: "exec-b" },
    ]);
    const record = makeRecord(runtime);
    const { host, routeEntrySubmit } = makeHost(record);
    const envelope = makeEnvelope({
      text: "switch to port 9543",
      selectedWorkerId: "agent-b",
      inkAnchorPurpose: "target",
    });

    expect(envelope.payload).toMatchObject({
      selectedWorkerId: "agent-b",
      inkAnchorPurpose: "target",
    });

    const result = await new V4CommandExecutor(host).execute(envelope);

    expect(result).toEqual({
      type: "inputAccepted",
      delivery: "startNow",
      inputId: "cmd-1",
      messageId: "echo-message",
    });
    expect(routeEntrySubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: "cmd-1",
        text: "switch to port 9543",
        selectedWorkerId: "agent-b",
        inkAnchorPurpose: "target",
        hasAttachmentsOrContext: false,
      }),
    );
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(steerWorker).toHaveBeenCalledWith({
      agentId: "agent-b",
      executionId: "exec-b",
      message: "switch to port 9543",
      commandId: "cmd-1",
      traceContext: TRACE,
    });
    expect(mountedStartPromptTurn).not.toHaveBeenCalled();
  });

  it("@mention 1 跳直达运行中 Worker", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
      { agentId: "agent-b", executionId: "exec-b" },
    ]);
    const { host } = makeHost(makeRecord(runtime));
    const result = await new V4CommandExecutor(host).execute(
      makeEnvelope({ text: "@agent-a change the port to 9543" }),
    );
    expect(result).toEqual({
      type: "inputAccepted",
      delivery: "startNow",
      inputId: "cmd-1",
      messageId: "echo-message",
    });
    expect(steerWorker).toHaveBeenCalledWith({
      agentId: "agent-a",
      executionId: "exec-a",
      message: "@agent-a change the port to 9543",
      commandId: "cmd-1",
      traceContext: TRACE,
    });
    expect(recordExternalUserPrompt).toHaveBeenCalledWith(
      "@agent-a change the port to 9543",
      expect.objectContaining({ traceContext: TRACE }),
    );
    expect(mountedStartPromptTurn).not.toHaveBeenCalled();
  });

  it("无显式目标的普通文本回落主模型（不再有歧义猜测分支）", async () => {
    const { runtime, steerWorker } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
      { agentId: "agent-b", executionId: "exec-b" },
    ]);
    const { host, debug } = makeHost(makeRecord(runtime));
    const result = await new V4CommandExecutor(host).execute(
      makeEnvelope({ text: "change the port to 9543" }),
    );
    expect(result).toEqual({ type: "inputAccepted", delivery: "startNow", inputId: "cmd-1" });
    expect(steerWorker).not.toHaveBeenCalled();
    expect(mountedStartPromptTurn).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledWith(
      "Explicit worker submit routed",
      expect.objectContaining({ fallbackReason: "no_explicit_target", outcome: "main" }),
    );
  });

  it("有工具限制时保留主流程，不丢弃限制后投给 Worker", async () => {
    const { runtime, steerWorker } = makeRuntime([{ agentId: "agent-a", executionId: "exec-a" }]);
    const { host } = makeHost(makeRecord(runtime));
    await new V4CommandExecutor(host).execute(
      makeEnvelope({
        text: "change the port",
        selectedWorkerId: "agent-a",
        toolDisallowlist: ["Bash"],
      }),
    );
    expect(steerWorker).not.toHaveBeenCalled();
    expect(mountedStartPromptTurn).toHaveBeenCalledTimes(1);
  });

  it("投递后父会话回显失败也不重复执行或返回子会话消息 ID", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
    ]);
    recordExternalUserPrompt.mockRejectedValueOnce(new Error("echo unavailable"));
    const { host } = makeHost(makeRecord(runtime));
    const result = await new V4CommandExecutor(host).execute(
      makeEnvelope({
        text: "change the port",
        selectedWorkerId: "agent-a",
      }),
    );
    expect(result).toEqual({ type: "inputAccepted", delivery: "startNow", inputId: "cmd-1" });
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(mountedStartPromptTurn).not.toHaveBeenCalled();
  });

  it("同 commandId 重放经 CommandInbox 返回 duplicate，不重复 steerWorker", async () => {
    const { runtime, steerWorker } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
      { agentId: "agent-b", executionId: "exec-b" },
    ]);
    const record = makeRecord(runtime);
    const { host, router } = makeHost(record);
    const envelope = makeEnvelope({ text: "@agent-a change the port to 9543" });
    const inbox = new CommandInbox({
      getRevision: () => 4,
      getLogEpoch: () => "epoch-1",
      now: () => 1_000,
    });
    const executor = new V4CommandExecutor(host);

    const process = async (raw: unknown) => {
      const outcome = await inbox.handle(raw);
      if (outcome.kind === "ack") return outcome.ack;
      const result = await executor.execute(outcome.envelope, {
        admissionSeq: outcome.admissionSeq,
        admittedAt: outcome.admittedAt,
        queueItemId: outcome.queueItemId,
      });
      outcome.settle({ status: "accepted", ...(result ? { result } : {}) });
      return { ...outcome.ack, status: "accepted", result };
    };

    const first = await process(envelope);
    const replay = await process(envelope);
    // 直接重放路由（跳过 CommandInbox）也由 router 自身 commandId 幂等缓存兜底。
    const directReplay = await router.route({
      record,
      commandId: "cmd-1",
      text: "@agent-a change the port to 9543",
      entry: "user_submit",
      hasAttachmentsOrContext: false,
      intent: {} as never,
    });

    expect(first.status).toBe("accepted");
    expect(first.result).toMatchObject({ type: "inputAccepted", inputId: "cmd-1" });
    expect(replay.status).toBe("duplicate");
    expect(replay.result).toEqual(first.result);
    expect(directReplay).toEqual({
      kind: "steeredWorker",
      agentId: "agent-a",
      executionId: "exec-a",
      messageId: "echo-message",
      delivery: "steered",
    });
    expect(steerWorker).toHaveBeenCalledTimes(1);
  });

  it("取消失败/超时经入口返回领域错误，不启动主模型 turn 也不写回显", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
    ]);
    steerWorker.mockResolvedValueOnce({
      status: "cancellationUnconfirmed",
      agentId: "agent-a",
      executionId: "exec-a",
      cancellation: { toolCallId: "call-slow", status: "unconfirmed", toolName: "Bash" },
    });
    const { host } = makeHost(makeRecord(runtime));
    const run = new V4CommandExecutor(host).execute(
      makeEnvelope({ text: "change the port", selectedWorkerId: "agent-a" }),
    );

    await expect(run).rejects.toMatchObject({
      reasonCode: "fault.command.steerWorkerCancellationUnconfirmed",
    });
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(recordExternalUserPrompt).not.toHaveBeenCalled();
    expect(mountedStartPromptTurn).not.toHaveBeenCalled();
  });
});
