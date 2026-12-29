import { describe, expect, it, vi } from "vitest";
import {
  CUA_MODEL_DISABLED_RESULT,
  createProtocolCuaBroker,
  createProtocolCuaSteerBroker,
  handleProtocolCuaModelRequest,
} from "../src/zcode-protocol/cua-broker.js";

function makeModelContext(options: {
  sessionSelection?: { providerId: string; modelId: string } | undefined;
  generateCuaModel?: ReturnType<typeof vi.fn>;
  providerRegistry?: {
    getModel: (providerId: string, modelId: string) => unknown;
  };
}) {
  const generateCuaModel =
    options.generateCuaModel ??
    vi.fn(async () => ({
      text: '{"action":"noop"}',
      usage: { promptTokens: 10, cachedTokens: 8, completionTokens: 2 },
      finishReason: "stop",
    }));
  const context = {
    ...(options.providerRegistry ? { deps: { providerRegistry: options.providerRegistry } } : {}),
    sessions: new Map([
      [
        "sess-1",
        {
          traceContext: { traceId: "trace-1" },
          restoredModelSelection: undefined,
          app: {
            runtime: {
              getSessionModelSelection: () => options.sessionSelection,
              generateCuaModel,
            },
          },
        },
      ],
    ]),
  };
  return { context: context as never, generateCuaModel };
}

const baseRequest = {
  sessionId: "sess-1",
  purpose: "fast",
  system: "SYS",
  messages: [{ role: "user", content: [{ type: "text", text: "observe\n\n[MODE: FAST_ACTION]" }] }],
  maxOutputTokens: 768,
  temperature: 0.1,
};

describe("CLI 反向 RPC CUA model broker", () => {
  it("invalid params / missing session / no model 返回结构化错误", async () => {
    const { context } = makeModelContext({});
    expect(await handleProtocolCuaModelRequest(context, { bad: true })).toMatchObject({
      ok: false,
      error: { code: "invalid_params" },
    });
    expect(
      await handleProtocolCuaModelRequest(context, {
        requestId: "r1",
        request: { ...baseRequest, sessionId: "missing" },
      }),
    ).toMatchObject({ ok: false, error: { code: "session_not_found" } });
    expect(
      await handleProtocolCuaModelRequest(context, { requestId: "r2", request: baseRequest }),
    ).toMatchObject({ ok: false, error: { code: "no_model_selected" } });
  });

  it("显式 request.model 优先；否则用当前会话模型；透传 temperature/responseFormat 并映射 cachedTokens", async () => {
    const { context, generateCuaModel } = makeModelContext({
      sessionSelection: { providerId: "session-provider", modelId: "session-model" },
    });
    const explicit = await handleProtocolCuaModelRequest(context, {
      requestId: "r1",
      request: {
        ...baseRequest,
        model: { providerId: "visual-provider", modelId: "visual-model" },
        responseFormat: "text",
      },
    });
    expect(explicit).toEqual({
      ok: true,
      text: '{"action":"noop"}',
      usage: { promptTokens: 10, cachedTokens: 8, completionTokens: 2 },
      finishReason: "stop",
    });
    expect(generateCuaModel).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { providerId: "visual-provider", modelId: "visual-model" },
        system: "SYS",
        maxOutputTokens: 768,
        temperature: 0.1,
        purpose: "fast",
      }),
      { traceContext: { traceId: "trace-1" } },
    );

    await handleProtocolCuaModelRequest(context, { requestId: "r2", request: baseRequest });
    expect(generateCuaModel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        selection: { providerId: "session-provider", modelId: "session-model" },
      }),
      expect.anything(),
    );
  });

  it("合成 origin（语音指挥/画笔桌面执行）带显式 cuaVisualModel 时借用活跃会话 runtime", async () => {
    const { context, generateCuaModel } = makeModelContext({
      sessionSelection: { providerId: "session-provider", modelId: "session-model" },
    });
    const explicit = await handleProtocolCuaModelRequest(context, {
      requestId: "r-voice",
      request: {
        ...baseRequest,
        sessionId: "desktop-voice-command",
        model: { providerId: "visual-provider", modelId: "visual-model" },
      },
    });
    expect(explicit).toMatchObject({ ok: true, text: '{"action":"noop"}' });
    expect(generateCuaModel).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { providerId: "visual-provider", modelId: "visual-model" },
      }),
      { traceContext: { traceId: "trace-1" } },
    );
    // 未显式指定模型时不能借用别的会话模型，仍返回 session_not_found。
    expect(
      await handleProtocolCuaModelRequest(context, {
        requestId: "r-voice-2",
        request: { ...baseRequest, sessionId: "desktop-voice-command" },
      }),
    ).toMatchObject({ ok: false, error: { code: "session_not_found" } });
  });

  it("CLI 刚启动尚无会话时，显式 cuaVisualModel 短等主窗恢复的会话物化后再生成", async () => {
    const sessions = new Map<string, unknown>();
    const generateCuaModel = vi.fn(async () => ({
      text: '{"action":"noop"}',
      finishReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1 },
    }));
    const context = { sessions } as never;
    const pending = handleProtocolCuaModelRequest(context, {
      requestId: "r-race",
      request: {
        ...baseRequest,
        sessionId: "screen-ink",
        model: { providerId: "visual-provider", modelId: "visual-model" },
      },
    });
    setTimeout(() => {
      sessions.set("sess-restored", {
        traceContext: { traceId: "trace-restored" },
        restoredModelSelection: undefined,
        app: {
          runtime: {
            getSessionModelSelection: () => undefined,
            generateCuaModel,
          },
        },
      });
    }, 150);
    expect(await pending).toMatchObject({ ok: true, text: '{"action":"noop"}' });
    expect(generateCuaModel).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { providerId: "visual-provider", modelId: "visual-model" },
      }),
      { traceContext: { traceId: "trace-restored" } },
    );
  });

  it("显式 cuaVisualModel 缺 reasoningLevel 时按 registry 最低公开档位补齐；模型不存在时原样透出错误", async () => {
    const getModel = vi.fn((providerId: string, modelId: string) =>
      providerId === "visual-provider" && modelId === "visual-model"
        ? { config: { optionSpecs: { reasoningLevel: { values: ["disabled", "low"] } } } }
        : undefined,
    );
    const { context, generateCuaModel } = makeModelContext({ providerRegistry: { getModel } });
    const completed = await handleProtocolCuaModelRequest(context, {
      requestId: "r-reasoning",
      request: {
        ...baseRequest,
        model: { providerId: "visual-provider", modelId: "visual-model" },
      },
    });
    expect(completed).toMatchObject({ ok: true });
    expect(generateCuaModel).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: {
          providerId: "visual-provider",
          modelId: "visual-model",
          options: { reasoningLevel: "disabled" },
        },
      }),
      expect.anything(),
    );
    // 模型不在目录中：不凭空补档位，交给 generateCuaModel 抛出的模型目录校验错误透出。
    await handleProtocolCuaModelRequest(context, {
      requestId: "r-missing-model",
      request: {
        ...baseRequest,
        model: { providerId: "new-provider-2", modelId: ":gpt-6.2-sol" },
      },
    });
    expect(generateCuaModel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        selection: { providerId: "new-provider-2", modelId: ":gpt-6.2-sol" },
      }),
      expect.anything(),
    );
  });

  it("provider 拒绝 temperature 时返回 temperatureRejected 供快慢脑记忆并省略重试", async () => {
    const { context } = makeModelContext({
      sessionSelection: { providerId: "p", modelId: "m" },
      generateCuaModel: vi.fn(async () => {
        const error = new Error("temperature is not supported");
        error.name = "CuaModelTemperatureRejectedError";
        throw error;
      }),
    });
    expect(
      await handleProtocolCuaModelRequest(context, { requestId: "r1", request: baseRequest }),
    ).toMatchObject({
      ok: false,
      temperatureRejected: true,
      error: { code: "temperature_rejected" },
    });
  });

  it("多 workspace 路由：CuaPort/steer broker 在 Host 声明能力后附带 workspace，缺归属 fail-closed", async () => {
    const workspace = {
      workspacePath: "C:\\ws\\draft-1",
      workspaceIdentity: "C:\\ws\\draft-1",
      workspaceKey: "C:\\ws\\draft-1",
    };
    const routedRequest = vi.fn(async () => ({
      ok: true,
      action: "run",
      taskId: "task-1",
      status: "queued",
    }));
    const record = { workspace };
    const routed = createProtocolCuaBroker(
      {
        sessionWorkspaceRoutingEnabled: true,
        requestClient: routedRequest,
        sessions: new Map([["sess-1", record]]),
      } as never,
      () => record as never,
    );
    await routed.task({ action: "run", goal: "open bilibili" });
    expect(routedRequest).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ workspace }),
      expect.anything(),
    );
    // 缺归属 fail-closed：不借用首个连接工作区。
    const missing = createProtocolCuaBroker(
      { sessionWorkspaceRoutingEnabled: true, requestClient: routedRequest } as never,
      () => undefined,
    );
    expect(await missing.task({ action: "run", goal: "x" })).toMatchObject({
      ok: false,
      error: { code: "cua_unavailable", message: expect.stringContaining("Session workspace is unavailable") },
    });
    // 旧 Host 未声明能力时不附带 workspace（保持严格 schema 兼容）。
    const legacyRequest = vi.fn(async () => ({ ok: true, apps: [] }));
    const legacy = createProtocolCuaBroker(
      { requestClient: legacyRequest, sessions: new Map([["sess-1", record]]) } as never,
      () => record as never,
    );
    await legacy.apps({ includeWindows: true, includeDoctor: false });
    expect(legacyRequest.mock.calls[0]?.[1]).not.toHaveProperty("workspace");

    const steerRequest = vi.fn(async () => ({
      ok: true,
      action: "steer",
      taskId: "task-1",
      status: "running",
      summary: "steer accepted",
    }));
    const steer = createProtocolCuaSteerBroker({
      sessionWorkspaceRoutingEnabled: true,
      requestClient: steerRequest,
      sessions: new Map([["sess-1", record]]),
    } as never);
    expect(
      await steer.steer({
        taskId: "task-1",
        input: { commandId: "c1", source: "text", text: "fix" },
        initiator: "v4",
        sessionId: "sess-1",
      }),
    ).toMatchObject({ ok: true, status: "accepted" });
    expect(steerRequest).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ workspace }),
      expect.anything(),
    );
    expect(
      await steer.steer({
        taskId: "task-1",
        input: { commandId: "c2", source: "text", text: "fix" },
        initiator: "v4",
        sessionId: "missing-session",
      }),
    ).toMatchObject({
      ok: false,
      status: "failed",
      message: expect.stringContaining("Session workspace is unavailable"),
    });
  });

  it("CuaPort 反向调用失败返回 cua_unavailable；steer broker 映射 accepted/staleTask/duplicate", async () => {
    const requestClient = vi.fn(async () => {
      throw new Error("host offline");
    });
    const port = createProtocolCuaBroker({ requestClient } as never);
    expect(await port.apps({ includeWindows: true, includeDoctor: false })).toMatchObject({
      ok: false,
      error: { code: "cua_unavailable" },
    });
    expect(await port.task({ action: "run", goal: "x" })).toMatchObject({
      ok: false,
      action: "run",
      error: { code: "cua_unavailable" },
    });

    const steerRequest = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, action: "steer", taskId: "task-1", status: "running", summary: "steer accepted" })
      .mockResolvedValueOnce({ ok: true, action: "steer", taskId: "task-1", summary: "duplicate" })
      .mockResolvedValueOnce({
        ok: false,
        action: "steer",
        taskId: "task-1",
        error: { code: "stale_task", message: "not active" },
      })
      .mockResolvedValueOnce({ ok: true, action: "status", queue: { active: null, queued: [], queuedCount: 0 } });
    const steer = createProtocolCuaSteerBroker({ requestClient: steerRequest } as never);
    expect(
      await steer.steer({
        taskId: "task-1",
        input: { commandId: "c1", source: "text", text: "fix" },
        initiator: "v4",
        sessionId: "sess-1",
      }),
    ).toMatchObject({ ok: true, status: "accepted", taskId: "task-1" });
    expect(steerRequest).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        request: expect.objectContaining({
          action: "steer",
          taskId: "task-1",
          steer: expect.objectContaining({ commandId: "c1", text: "fix" }),
        }),
      }),
      expect.anything(),
    );
    expect(await steer.steer({ taskId: "task-1", input: { source: "text", text: "x" } })).toMatchObject({
      ok: true,
      status: "duplicate",
    });
    expect(await steer.steer({ taskId: "task-1", input: { source: "text", text: "x" } })).toMatchObject({
      ok: false,
      status: "staleTask",
    });
    expect(await steer.getQueueStatus()).toEqual({ active: null, queued: [], queuedCount: 0 });
    expect(await steer.softPause("task-1")).toMatchObject({ ok: false, status: "failed" });
    expect(CUA_MODEL_DISABLED_RESULT).toMatchObject({
      ok: false,
      error: { code: "CUA_DISABLED" },
    });
  });
});
