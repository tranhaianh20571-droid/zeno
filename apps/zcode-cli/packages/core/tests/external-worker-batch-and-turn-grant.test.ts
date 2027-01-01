import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createSessionId,
  type MessageId,
  type ModelCatalogEntry,
  type ModelSelection,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type PermissionRuleset,
  type SessionEvent,
} from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import {
  createBuiltInExploreAgentProfile,
  createBuiltInWorkerAgentProfile,
} from "../src/subagent/profile.js";
import { agentToolEntry } from "../src/tool/handlers/agent.js";
import { sendMessageToolEntry } from "../src/tool/handlers/send-message.js";
import { createExternalTurnWorkerHost } from "../src/runtime/methods/external-turn-workers.js";
import {
  applyRuntimeExecutionState,
  clearRuntimeIntentWorkerDispatch,
  grantRuntimeIntentWorkerDispatch,
  isRuntimeIntentTaskDocEditContinuationAuthorized,
  isRuntimeIntentWorkerDispatchAuthorized,
} from "../src/runtime/execution-state.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

const SESSION_ID = createSessionId("sess-external-batch-workers");
const NATIVE_A: ModelSelection = { providerId: "native-a", modelId: "model-a" };
const AGY_SELECTION: ModelSelection = {
  providerId: "antigravity-profile-acct-a",
  modelId: "gemini-3-pro",
};

function catalogEntry(
  providerId: string,
  modelId: string,
  overrides: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  return {
    providerId,
    modelId,
    providerApiType: providerId.startsWith("antigravity-")
      ? "antigravity-acp"
      : "anthropic-messages",
    reasoningLevels: ["low", "high"],
    defaultReasoningLevel: "high",
    current: false,
    ...overrides,
  } as ModelCatalogEntry;
}

interface FakeRuntimeOptions {
  governanceMode?: "native" | "intent";
  parentSelection?: ModelSelection;
  brokerDecision?: (
    request: PermissionBrokerRequest,
    index: number,
  ) => PermissionBrokerResult | Promise<PermissionBrokerResult>;
  externalApprovalSyncTimeoutMs?: number;
  sessionPermission?: PermissionRuleset;
  launchImpl?: (request: Record<string, unknown>) => Promise<unknown>;
  workerWorktreePort?: boolean;
}

function createFakeRuntime(options: FakeRuntimeOptions = {}) {
  const governanceMode = options.governanceMode ?? "intent";
  const brokerRequests: PermissionBrokerRequest[] = [];
  const persistedParts: Array<Record<string, unknown>> = [];
  const appendedEvents: SessionEvent[] = [];
  let launchSeq = 0;

  const launch = vi.fn(async (request: Record<string, unknown>) => {
    launchSeq += 1;
    const agentId = `agent_${launchSeq}`;
    if (options.launchImpl) return options.launchImpl(request);
    return {
      status: "async_launched" as const,
      isAsync: true,
      agentId,
      childSessionId: `subagent_${agentId}`,
      description: String(request.description ?? ""),
      prompt: String(request.prompt ?? ""),
      outputFile: `/tmp/workers/${agentId}/output.md`,
      canReadOutputFile: false,
    };
  });

  const workerProfile = createBuiltInWorkerAgentProfile({ inheritParentModel: true });
  const exploreProfile = createBuiltInExploreAgentProfile();

  const runtime = {
    sessionId: SESSION_ID,
    workingDirectory: "/workspace/project",
    workspaceRoot: "/workspace/project",
    config: {
      mode: "build",
      governanceMode,
      planEnabled: governanceMode === "intent",
      permissionTimeoutMs: 5_000,
      externalApprovalSyncTimeoutMs: options.externalApprovalSyncTimeoutMs,
      subagents: { enabled: true },
    },
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission(request: PermissionBrokerRequest) {
        brokerRequests.push(request);
        const result = options.brokerDecision
          ? options.brokerDecision(request, brokerRequests.length - 1)
          : ({ decision: "allow" } as PermissionBrokerResult);
        const promise = Promise.resolve(result) as Promise<PermissionBrokerResult> & {
          registered?: Promise<void>;
        };
        promise.registered = Promise.resolve();
        return promise;
      },
    },
    registry: {
      get(name: string) {
        if (name === "Agent") return agentToolEntry;
        if (name === "SendMessage") return sendMessageToolEntry;
        return undefined;
      },
    },
    subagentPort: {
      launch,
      sendMessage: vi.fn(async () => ({ status: "success" as const, agentId: "x" })),
    },
    runtimeTaskRegistry: {
      all: () => ({}),
      get: () => undefined,
    },
    modelCatalogPort: {
      listModels: () => [
        catalogEntry("antigravity-profile-acct-a", "gemini-3-pro"),
        catalogEntry("native-a", "model-a"),
        catalogEntry("native-b", "model-b"),
      ],
    },
    ...(options.workerWorktreePort
      ? {
          workerWorktreePort: {
            acquire: vi.fn(async () => ({ ok: true })),
            inspect: vi.fn(async () => ({ status: "clean" })),
            merge: vi.fn(async () => ({ status: "merged" })),
            discard: vi.fn(async () => ({ status: "discarded" })),
          },
        }
      : {}),
    externalTurnExecutor: {
      supportsSelection: (selection: ModelSelection) =>
        selection.providerId.startsWith("antigravity-"),
    },
    getAgentDefinitions: () => ({ activeAgents: [workerProfile, exploreProfile] }),
    getSessionModelSelection: () => options.parentSelection ?? NATIVE_A,
    getGovernanceMode: () => runtime.config.governanceMode ?? governanceMode,
    getMode: () => "build",
    getPlanEnabled: () => runtime.config.planEnabled ?? true,
    createEvent: (type: string, payload: unknown) =>
      ({
        id: `evt_${appendedEvents.length + 1}`,
        type,
        sessionID: SESSION_ID,
        sessionId: SESSION_ID,
        timestamp: Date.now(),
        payload,
      }) as unknown as SessionEvent,
    appendEvent: async (event: SessionEvent) => {
      appendedEvents.push(event);
    },
    persistPart: async (part: Record<string, unknown>) => {
      persistedParts.push(part);
    },
    ...(options.sessionPermission !== undefined
      ? {
          sessionStore: {
            getSession: async () => ({ permission: options.sessionPermission }),
            getProjectPermission: async () => options.sessionPermission,
          },
          getProjectId: () => "proj_test",
        }
      : {}),
    enqueueRuntimeCommand: vi.fn(),
    trackResidencyBlockingWork: vi.fn((work: Promise<unknown>) => work),
    logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
  } as unknown as AgentRuntimeInternal;

  const events: SessionEvent[] = [];
  const host = createExternalTurnWorkerHost(runtime, {
    traceContext: {
      traceId: "trace_batch_test",
      spanId: "span_batch_test",
      sessionId: SESSION_ID,
    } as never,
    events,
    ensureAssistantMessage: async () => "msg_assistant_batch" as MessageId,
  });

  return {
    runtime,
    host,
    launch,
    brokerRequests,
    persistedParts,
    appendedEvents,
    events,
  };
}

describe.each(["single", "batch"] as const)("%s 隔离派发同步预算", (form) => {
  it.each(["late-approval", "turn-grant", "fast", "failed", "sync-finish"] as const)(
    "%s：审批与启动共享同一截止时间",
    async (scenario) => {
      vi.useFakeTimers();
      try {
        const approval = Promise.withResolvers<PermissionBrokerResult>();
        const finishLaunch = Promise.withResolvers<void>();
        const { host, runtime, launch, brokerRequests, persistedParts } = createFakeRuntime({
          externalApprovalSyncTimeoutMs: 100,
          workerWorktreePort: true,
          brokerDecision: () => approval.promise,
          launchImpl: async (request) => {
            await finishLaunch.promise;
            const role = String(request.role);
            if (scenario === "failed" && role === "a") throw new Error("worktree unavailable");
            if (scenario === "sync-finish" && role === "a") {
              return { status: "completed", agentId: "agent_a" };
            }
            return {
              status: "async_launched",
              agentId: `agent_${role}`,
              description: request.description,
              prompt: request.prompt,
              childSessionId: `child_${role}`,
              outputFile: `/tmp/${role}/output.md`,
            };
          },
        });
        if (scenario === "turn-grant") grantRuntimeIntentWorkerDispatch(runtime);
        const controller = new AbortController();
        const worker = { role: "a", description: "A", prompt: "Do A", isolation: "worktree" } as const;
        const workerCount = form === "single" ? 1 : 2;
        const result = form === "single"
          ? host.dispatch(worker, { signal: controller.signal })
          : host.dispatchBatch!({ workers: [worker, { ...worker, role: "b" }] }, { signal: controller.signal });
        let status: string | undefined;
        void result.then((output) => { status = output.status; });
        await vi.advanceTimersByTimeAsync(0);
        expect(brokerRequests).toHaveLength(scenario === "turn-grant" ? 0 : 1);
        const approvalDelay = scenario === "turn-grant" ? 0 : scenario === "fast" ? 20 : 95;
        await vi.advanceTimersByTimeAsync(approvalDelay);
        approval.resolve({ decision: "allow" });
        await vi.advanceTimersByTimeAsync(0);
        expect(launch).toHaveBeenCalledTimes(workerCount);
        expect(persistedParts).toHaveLength(0);

        if (scenario === "fast") {
          await vi.advanceTimersByTimeAsync(20);
          finishLaunch.resolve();
          await expect(result).resolves.toMatchObject({ status: "launched" });
          expect(persistedParts).toHaveLength(workerCount);
        } else {
          await vi.advanceTimersByTimeAsync(99 - approvalDelay);
          expect(status).toBeUndefined();
          await vi.advanceTimersByTimeAsync(1);
          expect(status).toBe("launching");
          expect(await result).toMatchObject({ message: expect.stringMatching(/do not dispatch/i) });
          expect(runtime.trackResidencyBlockingWork).toHaveBeenCalledTimes(1);
          expect(persistedParts).toHaveLength(0);
          controller.abort(); // MCP 已交接，关闭请求不得取消已批准的启动。
          finishLaunch.resolve();
          const [backgroundWork] = vi.mocked(runtime.trackResidencyBlockingWork).mock.calls[0]!;
          await backgroundWork;
          const notifies = scenario === "failed" || scenario === "sync-finish";
          expect(launch).toHaveBeenCalledTimes(workerCount);
          expect(persistedParts).toHaveLength(workerCount - Number(notifies));
          if (notifies) {
            expect(runtime.enqueueRuntimeCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
              text: expect.stringContaining("<task-notification>"),
            }));
            if (scenario === "failed") {
              expect(runtime.enqueueRuntimeCommand).toHaveBeenCalledWith(expect.objectContaining({
                text: expect.stringContaining("worktree unavailable"),
              }));
            }
          }
        }
        if (scenario !== "failed" && scenario !== "sync-finish") {
          expect(runtime.enqueueRuntimeCommand).not.toHaveBeenCalled();
        }
        expect(persistedParts.every((part) => part.tool === "Agent")).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("dispatchBatch：全量预检、合并确认卡与并行启动", () => {
  it("Native 模式或空数组 / 缺字段时不弹窗不启动，返回 unavailable / invalid_request", async () => {
    const native = createFakeRuntime({ governanceMode: "native" });
    const unavailable = await native.host.dispatchBatch!({
      workers: [{ role: "a", description: "d", prompt: "p" }],
    });
    expect(unavailable.status).toBe("unavailable");
    expect(native.brokerRequests).toHaveLength(0);
    expect(native.launch).not.toHaveBeenCalled();

    const intent = createFakeRuntime({ governanceMode: "intent" });
    for (const workers of [[], [{ role: "a", description: "d" }]] as never) {
      const result = await intent.host.dispatchBatch!({ workers });
      expect(result.status).toBe("invalid_request");
    }
    expect(intent.brokerRequests).toHaveLength(0);
    expect(intent.launch).not.toHaveBeenCalled();
  });

  it("任一条目为 antigravity-acp 时弹卡前整体拒绝：不弹确认卡、不启动任何 Worker，文案含序号/角色与纯净原生候选", async () => {
    const ctx = createFakeRuntime({ governanceMode: "intent" });
    const result = await ctx.host.dispatchBatch!({
      workers: [
        { role: "前端", description: "写前端", prompt: "实现页面", model: "native-a/model-a" },
        {
          role: "后端",
          description: "写后端",
          prompt: "实现接口",
          model: "antigravity-profile-acct-a/gemini-3-pro",
        },
      ],
    });

    expect(result.status).toBe("invalid_request");
    expect(result.message).toContain("Worker #2");
    expect(result.message).toContain("后端");
    expect(result.message).toContain("native-a/model-a");
    expect(result.message).toContain("zcode_list_worker_models");
    expect(result.message).not.toContain("call ListModels");
    expect(ctx.brokerRequests).toHaveLength(0);
    expect(ctx.launch).not.toHaveBeenCalled();
    expect(ctx.persistedParts).toHaveLength(0);
  });

  it("任一条目不存在的模型（非 antigravity）同样在弹卡前拒绝且候选不含 antigravity-acp", async () => {
    const ctx = createFakeRuntime({ governanceMode: "intent" });
    const result = await ctx.host.dispatchBatch!({
      workers: [
        { role: "前端", description: "d1", prompt: "p1", model: "native-a/model-a" },
        { role: "视觉", description: "d2", prompt: "p2", model: "native-a/does-not-exist" },
      ],
    });
    expect(result.status).toBe("invalid_request");
    expect(result.message).toContain("Worker #2 (视觉)");
    expect(result.message).toContain("zcode_list_worker_models");
    expect(ctx.brokerRequests).toHaveLength(0);
    expect(ctx.launch).not.toHaveBeenCalled();
  });

  it("全量通过后只弹一张携带 items 的合并确认卡，批准后并行启动全部 Worker 并各自落 Agent part", async () => {
    let activeLaunches = 0;
    let maxConcurrentLaunches = 0;
    let agentSeq = 0;
    const ctx = createFakeRuntime({
      governanceMode: "intent",
      launchImpl: async (request) => {
        activeLaunches += 1;
        maxConcurrentLaunches = Math.max(maxConcurrentLaunches, activeLaunches);
        // 两个 launch 同步发起后在此挂起 15ms；只有真正并行才会同时处于在飞状态。
        await new Promise((resolve) => setTimeout(resolve, 15));
        activeLaunches -= 1;
        agentSeq += 1;
        const id = `agent_parallel_${agentSeq}`;
        return {
          status: "async_launched" as const,
          isAsync: true,
          agentId: id,
          childSessionId: `sub_${id}`,
          description: String(request.description ?? ""),
          prompt: String(request.prompt ?? ""),
          outputFile: `/tmp/${id}.md`,
          canReadOutputFile: false,
        };
      },
    });

    const result = await ctx.host.dispatchBatch!({
      workers: [
        {
          role: "前端视觉",
          description: "精修前端卡片",
          prompt: "实现前端卡片样式",
          model: "native-a/model-a",
          reasoningEffort: "high",
        },
        {
          role: "后端接口",
          description: "实现后端接口",
          prompt: "实现 API 接口",
          model: "native-b/model-b",
        },
      ],
    });

    // 一次合并确认卡，optionsPolicy 提供 allowTurn 策略
    expect(ctx.brokerRequests).toHaveLength(1);
    const req = ctx.brokerRequests[0]!;
    expect(req).toMatchObject({
      toolName: "Agent",
      ruleId: "mode.intent.workerDispatch",
      approvalMode: "user-once",
      optionsPolicy: "worker-dispatch-turn-allow",
    });
    expect(req.workerDispatch?.action).toBe("dispatch");
    expect(req.workerDispatch?.items).toHaveLength(2);
    expect(req.workerDispatch?.items?.[0]).toMatchObject({ role: "前端视觉" });
    expect(req.workerDispatch?.items?.[0]?.resolvedModelLabel).toContain("model-a");
    expect(req.workerDispatch?.items?.[1]?.resolvedModelLabel).toContain("model-b");

    // 并行启动：两个 launch 同时在飞
    expect(maxConcurrentLaunches).toBe(2);
    expect(ctx.launch).toHaveBeenCalledTimes(2);

    const parentToolCallIds = ctx.launch.mock.calls.map(
      (call) => (call[0] as { parentToolCallId: string }).parentToolCallId,
    );
    expect(new Set(parentToolCallIds).size).toBe(2);
    // 权限请求与 launch 的 parentToolCallId 彼此独立
    expect(parentToolCallIds).not.toContain(String(req.toolCallId));

    expect(result.status).toBe("launched");
    expect(result.workers).toHaveLength(2);
    expect(result.workers?.every((w) => w.status === "launched")).toBe(true);
    expect(result.workers?.[0]?.model).toBe("native-a/model-a");
    expect(result.workers?.[1]?.model).toBe("native-b/model-b");

    // 每个 Worker 独立落一个 tool: "Agent" part，callID 对应各自 parentToolCallId
    expect(ctx.persistedParts).toHaveLength(2);
    const partCallIds = ctx.persistedParts.map((part) => String(part.callID));
    expect(new Set(partCallIds).size).toBe(2);
    for (const id of parentToolCallIds) expect(partCallIds).toContain(id);
    for (const part of ctx.persistedParts) {
      expect(part.tool).toBe("Agent");
      expect(part.metadata).toMatchObject({ agentType: "worker", background: true });
    }
  });

  it("单个子任务 launch 抛错不影响其它 Worker 并行启动，失败项标记 failed 并带原因", async () => {
    const ctx = createFakeRuntime({
      governanceMode: "intent",
      launchImpl: async (request) => {
        if (String(request.requestedModel) === "native-b/model-b") {
          throw new Error("profile temporarily unavailable");
        }
        return {
          status: "async_launched" as const,
          isAsync: true,
          agentId: "agent_ok_1",
          childSessionId: "sub_agent_ok_1",
          description: String(request.description ?? ""),
          prompt: String(request.prompt ?? ""),
          outputFile: "/tmp/agent_ok_1.md",
          canReadOutputFile: false,
        };
      },
    });
    const result = await ctx.host.dispatchBatch!({
      workers: [
        { role: "好模型", description: "d1", prompt: "p1", model: "native-a/model-a" },
        { role: "坏模型", description: "d2", prompt: "p2", model: "native-b/model-b" },
      ],
    });
    expect(result.status).toBe("launched");
    expect(result.workers).toHaveLength(2);
    expect(result.workers?.[0]).toMatchObject({ status: "launched", agentId: "agent_ok_1" });
    expect(result.workers?.[1]).toMatchObject({
      status: "failed",
      role: "坏模型",
      message: expect.stringContaining("profile temporarily unavailable"),
    });
    expect(ctx.persistedParts).toHaveLength(1);
  });

  it("denied 确认返回 status=denied 且不启动任何 Worker", async () => {
    const ctx = createFakeRuntime({
      governanceMode: "intent",
      brokerDecision: () => ({ decision: "deny", reason: "用户拒绝整批" }),
    });
    const result = await ctx.host.dispatchBatch!({
      workers: [
        { role: "a", description: "d1", prompt: "p1", model: "native-a/model-a" },
        { role: "b", description: "d2", prompt: "p2", model: "native-b/model-b" },
      ],
    });
    expect(result).toMatchObject({ status: "denied", message: "用户拒绝整批" });
    expect(ctx.launch).not.toHaveBeenCalled();
    expect(ctx.persistedParts).toHaveLength(0);
  });
});

describe("intentWorkerDispatchAuthorized 单轮纯内存授权（Antigravity 外部宿主路径）", () => {
  it("允许本轮后续派发（grantTurnWorkerDispatch=true）后串行多次派发免弹窗；仅 allow 不置布尔则每次确认", async () => {
    const turnGrant = createFakeRuntime({
      governanceMode: "intent",
      brokerDecision: () =>
        ({ decision: "allow", grantTurnWorkerDispatch: true }) as PermissionBrokerResult,
    });
    const first = await turnGrant.host.dispatch({
      role: "前端",
      description: "改前端",
      prompt: "写前端",
      model: "native-a/model-a",
    });
    expect(first.status).toBe("launched");
    expect(turnGrant.brokerRequests).toHaveLength(1);
    expect(turnGrant.runtime.intentWorkerDispatchAuthorized).toBe(true);

    // 模拟 agy.exe 串行第二次 tools/call：不再弹窗
    const second = await turnGrant.host.dispatch({
      role: "后端",
      description: "改后端",
      prompt: "写后端",
      model: "native-b/model-b",
    });
    expect(second.status).toBe("launched");
    expect(turnGrant.brokerRequests).toHaveLength(1);
    expect(turnGrant.launch).toHaveBeenCalledTimes(2);

    // 普通 allowOnce（无 grantTurnWorkerDispatch）不会置布尔
    const onceOnly = createFakeRuntime({ governanceMode: "intent" });
    await onceOnly.host.dispatch({
      role: "前端",
      description: "d",
      prompt: "p",
      model: "native-a/model-a",
    });
    expect(onceOnly.runtime.intentWorkerDispatchAuthorized).not.toBe(true);
    await onceOnly.host.dispatch({
      role: "后端",
      description: "d2",
      prompt: "p2",
      model: "native-b/model-b",
    });
    expect(onceOnly.brokerRequests).toHaveLength(2);
    expect(isRuntimeIntentTaskDocEditContinuationAuthorized(onceOnly.runtime)).toBe(true);
  });

  it.each(["single", "batch"] as const)(
    "records explicit %s approval and denial for file continuation",
    async (kind) => {
      const ctx = createFakeRuntime({
        brokerDecision: (_request, index) => ({ decision: index === 0 ? "allow" : "deny" }),
      });
      const worker = {
        role: "builder",
        description: "make change",
        prompt: "apply patch",
        model: "native-a/model-a",
      };
      const dispatch = () =>
        kind === "batch" ? ctx.host.dispatchBatch!({ workers: [worker] }) : ctx.host.dispatch(worker);
      expect(isRuntimeIntentTaskDocEditContinuationAuthorized(ctx.runtime)).toBe(false);
      expect((await dispatch()).status).toBe("launched");
      expect(isRuntimeIntentTaskDocEditContinuationAuthorized(ctx.runtime)).toBe(true);
      expect((await dispatch()).status).toBe("denied");
      expect(isRuntimeIntentTaskDocEditContinuationAuthorized(ctx.runtime)).toBe(false);
    },
  );

  it("项目 deny / ask 规则始终优先于本轮派发授权", async () => {
    const denyProject: PermissionRuleset = {
      version: 1,
      scope: "session",
      deny: [{ toolName: "Agent" }],
    };
    const denied = createFakeRuntime({
      governanceMode: "intent",
      sessionPermission: denyProject,
    });
    grantRuntimeIntentWorkerDispatch(denied.runtime);
    expect(isRuntimeIntentWorkerDispatchAuthorized(denied.runtime)).toBe(true);
    const deniedResult = await denied.host.dispatch({
      role: "a",
      description: "d",
      prompt: "p",
      model: "native-a/model-a",
    });
    expect(deniedResult.status).toBe("denied");
    expect(denied.brokerRequests).toHaveLength(0);
    expect(denied.launch).not.toHaveBeenCalled();

    const askProject: PermissionRuleset = {
      version: 1,
      scope: "session",
      ask: [{ toolName: "Agent" }],
    };
    const asked = createFakeRuntime({
      governanceMode: "intent",
      sessionPermission: askProject,
    });
    grantRuntimeIntentWorkerDispatch(asked.runtime);
    await asked.host.dispatch({
      role: "a",
      description: "d",
      prompt: "p",
      model: "native-a/model-a",
    });
    // 项目 ask 命中 → 即使本轮已授权仍然弹 broker
    expect(asked.brokerRequests).toHaveLength(1);
  });

  it("PermissionService：子代理 runtimeScope=subagent 与非 Intent 模式不继承本轮派发授权", () => {
    const service = new PermissionService();
    const baseContext = {
      toolName: "Agent",
      input: { subagent_type: "worker", description: "d", prompt: "p" },
      riskLevel: "low" as const,
      mode: "build" as const,
      governanceMode: "intent" as const,
      intentWorkerDispatchAuthorized: true,
      runtimeScope: "main" as const,
    };
    const capability = {
      readOnly: true,
      destructive: false,
      intentSubagentAction: "worker_dispatch" as const,
      workerDispatch: {
        action: "dispatch" as const,
        effectivePermissionMode: "build",
        permissionSource: "settings" as const,
      },
    };

    const mainAllowed = service.checkPermission(baseContext, capability);
    expect(mainAllowed).toMatchObject({
      decision: "allow",
      allowed: true,
      ruleId: "mode.intent.workerDispatchTurnAuthorized",
    });

    const subagentDecision = service.checkPermission(
      { ...baseContext, runtimeScope: "subagent" },
      capability,
    );
    expect(subagentDecision).toMatchObject({
      decision: "ask",
      ruleId: "mode.intent.workerDispatch",
      optionsPolicy: "worker-dispatch-turn-allow",
    });

    const nativeMode = service.checkPermission(
      { ...baseContext, governanceMode: "native", planEnabled: false },
      capability,
    );
    expect(nativeMode.ruleId).not.toBe("mode.intent.workerDispatchTurnAuthorized");
  });

  it("生命周期清零：applyRuntimeExecutionState 切治理模式清空派发授权，Native 下不可授予，非持久化", async () => {
    const ctx = createFakeRuntime({ governanceMode: "intent" });
    const runtime = ctx.runtime;
    runtime.intentCommandRunAuthorized = true;
    runtime.intentWorkerDispatchAuthorized = true;
    // 挂接 persistExecutionState 需要的字段：sessionPersisted=false 跳过落盘，appendEvent/createEvent 已具备。
    await applyRuntimeExecutionState(
      runtime,
      { governanceMode: "native", planEnabled: false },
      { source: "command" },
    );
    expect(runtime.intentWorkerDispatchAuthorized).toBe(false);
    expect(runtime.intentCommandRunAuthorized).toBe(false);

    // Native 模式下 grantRuntimeIntentWorkerDispatch 拒绝写入
    grantRuntimeIntentWorkerDispatch(runtime);
    expect(runtime.intentWorkerDispatchAuthorized).toBe(false);
    expect(
      (runtime.config as Record<string, unknown>).intentWorkerDispatchAuthorized,
    ).toBeUndefined();

    // 切回 Intent 重新授予后再 clearRuntimeIntentWorkerDispatch 立即清零
    await applyRuntimeExecutionState(
      runtime,
      { governanceMode: "intent", planEnabled: true },
      { source: "command" },
    );
    grantRuntimeIntentWorkerDispatch(runtime);
    expect(runtime.intentWorkerDispatchAuthorized).toBe(true);
    clearRuntimeIntentWorkerDispatch(runtime);
    expect(runtime.intentWorkerDispatchAuthorized).toBe(false);

    // SessionModeChanged 事件里绝不携带授权布尔
    const modeEvents = ctx.appendedEvents.filter(
      (e) => e.type === SessionEventType.SessionModeChanged,
    );
    expect(modeEvents.length).toBeGreaterThanOrEqual(2);
    for (const event of modeEvents) {
      expect(event.payload).not.toHaveProperty("intentWorkerDispatchAuthorized");
    }
  });
});

describe("可选只读 Worker 与隔离标记（read_only / isolation）", () => {
  it("单条 read_only 派发免审批且把 readOnly 传给 launch；read_only+isolation 预检拒绝", async () => {
    const ctx = createFakeRuntime({ governanceMode: "intent" });
    const result = await ctx.host.dispatch({
      role: "独立审阅",
      description: "评审 diff",
      prompt: "只读审阅",
      readOnly: true,
    });
    expect(result.status).toBe("launched");
    expect(ctx.brokerRequests).toHaveLength(0);
    expect(ctx.launch).toHaveBeenCalledTimes(1);
    expect(ctx.launch.mock.calls[0]![0]).toMatchObject({ readOnly: true });

    const invalid = await ctx.host.dispatch({
      role: "冲突",
      description: "冲突",
      prompt: "冲突",
      readOnly: true,
      isolation: "worktree",
    });
    expect(invalid.status).toBe("invalid_request");
    expect(ctx.launch).toHaveBeenCalledTimes(1);
  });

  it("混合批量确认卡只列可写条目；全部只读零弹窗；可写被拒整批不启动", async () => {
    const ctx = createFakeRuntime({ governanceMode: "intent", workerWorktreePort: true });
    const mixed = await ctx.host.dispatchBatch!({
      workers: [
        { role: "审阅", description: "只读审阅", prompt: "审阅", readOnly: true },
        { role: "实现", description: "写代码", prompt: "实现", isolation: "worktree" },
      ],
    });
    expect(mixed.status).toBe("launched");
    expect(ctx.brokerRequests).toHaveLength(1);
    expect(ctx.brokerRequests[0]!.workerDispatch?.items).toHaveLength(1);
    expect(ctx.brokerRequests[0]!.workerDispatch?.items?.[0]?.role).toBe("实现");
    expect(ctx.launch).toHaveBeenCalledTimes(2);
    const launchRequests = ctx.launch.mock.calls.map((call) => call[0] as Record<string, unknown>);
    expect(launchRequests.some((r) => r.readOnly === true)).toBe(true);
    expect(
      launchRequests.some(
        (r) => r.isolation === "worktree" && typeof r.isolationBatchId === "string",
      ),
    ).toBe(true);

    const allReadOnly = createFakeRuntime({ governanceMode: "intent" });
    const readonlyResult = await allReadOnly.host.dispatchBatch!({
      workers: [
        { role: "审阅A", description: "只读A", prompt: "审阅A", readOnly: true },
        { role: "审阅B", description: "只读B", prompt: "审阅B", readOnly: true },
      ],
    });
    expect(readonlyResult.status).toBe("launched");
    expect(allReadOnly.brokerRequests).toHaveLength(0);
    expect(allReadOnly.launch).toHaveBeenCalledTimes(2);

    const denied = createFakeRuntime({
      governanceMode: "intent",
      brokerDecision: () => ({ decision: "deny", reason: "nope" }),
    });
    const deniedResult = await denied.host.dispatchBatch!({
      workers: [
        { role: "审阅", description: "只读审阅", prompt: "审阅", readOnly: true },
        { role: "实现", description: "写代码", prompt: "实现" },
      ],
    });
    expect(deniedResult.status).toBe("denied");
    expect(denied.launch).not.toHaveBeenCalled();
  });

  it("批量派发不自动隔离开关：省略 isolation 走共享目录，仅显式 isolation: 'worktree' 的可写项分配隔离并共享 batchId", async () => {
    const explicit = createFakeRuntime({
      governanceMode: "intent",
      workerWorktreePort: true,
    });
    const mixed = await explicit.host.dispatchBatch!({
      workers: [
        { role: "审阅", description: "只读审阅", prompt: "审阅", readOnly: true },
        { role: "共享写", description: "写无关模块", prompt: "写无关模块" },
        { role: "隔离A", description: "写代码A", prompt: "实现 A", isolation: "worktree" },
        { role: "隔离B", description: "写代码B", prompt: "实现 B", isolation: "worktree" },
      ],
    });
    expect(mixed.status).toBe("launched");
    expect(explicit.brokerRequests[0]!.workerDispatch?.items).toHaveLength(3);
    const launches = explicit.launch.mock.calls.map((call) => call[0] as Record<string, unknown>);
    expect(launches.filter((item) => item.isolation === "worktree")).toHaveLength(2);
    expect(launches.some((item) => item.readOnly === true)).toBe(true);
    expect(
      launches.find((item) => item.role === "共享写"),
    ).not.toHaveProperty("isolation");
    const worktreeLaunches = launches.filter((item) => item.isolation === "worktree");
    expect(typeof worktreeLaunches[0]!.isolationBatchId).toBe("string");
    expect(worktreeLaunches[0]!.isolationBatchId).toBe(worktreeLaunches[1]!.isolationBatchId);

    const sharedAll = createFakeRuntime({
      governanceMode: "intent",
      workerWorktreePort: true,
    });
    const sharedResult = await sharedAll.host.dispatchBatch!({
      workers: [
        { role: "实现A", description: "写代码A", prompt: "实现 A" },
        { role: "实现B", description: "写代码B", prompt: "实现 B" },
      ],
    });
    expect(sharedResult.status).toBe("launched");
    for (const call of sharedAll.launch.mock.calls) {
      expect(call[0]).not.toHaveProperty("isolation");
    }
  });

  it("显式传 isolation: 'worktree' 但 Host 不支持隔离时 fail-closed：拒绝启动而非静默竞写", async () => {
    const unsupported = createFakeRuntime({
      governanceMode: "intent",
    });
    const result = await unsupported.host.dispatchBatch!({
      workers: [
        { role: "实现A", description: "写代码A", prompt: "实现 A", isolation: "worktree" },
        { role: "实现B", description: "写代码B", prompt: "实现 B" },
      ],
    });
    expect(result.status).toBe("invalid_request");
    expect(String(result.message)).toContain("unsupported-host");
    expect(unsupported.launch).not.toHaveBeenCalled();
    expect(unsupported.brokerRequests).toHaveLength(0);
  });
});
