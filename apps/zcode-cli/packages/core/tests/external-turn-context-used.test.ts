import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createMessageId,
  createRootTraceContext,
  createSessionId,
  createTurnId,
  type ExternalTurnExecutorPort,
  type SessionEvent,
} from "@zcode/contracts";
import { persistedTokenUsageBaseline } from "../src/agent/message-history-usage.js";
import { createMessageHistory, invalidateRuntimeTokenUsage } from "../src/agent/message-history.js";
import { runExternalTurn } from "../src/runtime/methods/external-turn.js";
import {
  measureModelTiming,
  recordModelUsageFact,
} from "../src/runtime/methods/usage-observability.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

describe("Model timing usage facts", () => {
  it.each([
    ["tool_input_delta", "{"],
    ["tool_call", ""],
  ])("records TTFT on %s", async (kind, delta) => {
    const recordModelUsage = vi.fn();
    const traceContext = createRootTraceContext();
    const sessionId = createSessionId("tool-only-usage");
    const start = Date.now() - 1_000;
    const runtime = {
      sessionId,
      config: {},
      sessionStore: { recordModelUsage, upsertTurnUsage: vi.fn(), upsertToolUsage: vi.fn() },
    } as unknown as AgentRuntimeInternal;
    await recordModelUsageFact(runtime, {
      events: [
        {
          type: SessionEventType.ModelStreaming,
          timestamp: new Date(start + 75),
          payload: { kind, delta },
        } as SessionEvent,
      ],
      model: { providerId: "deepseek", modelId: "deepseek-chat", options: {} } as never,
      networkEventStartIndex: 0,
      querySource: "main_turn",
      startedAt: start,
      status: "completed",
      traceContext,
    });
    expect(recordModelUsage).toHaveBeenCalledWith(
      expect.objectContaining({ firstTokenAt: start + 75, timeToFirstTokenMs: 75 }),
    );
  });

  it("subtracts only native permission/tool overlap and excludes time after request completion", () => {
    const event = (type: SessionEvent["type"], ms: number, payload: unknown) =>
      ({ type, timestamp: new Date(ms), payload }) as SessionEvent;
    expect(
      measureModelTiming([
        event(SessionEventType.PermissionRequested, 250, { requestId: "doc" }),
        event(SessionEventType.ToolCallStarted, 450, { toolCallId: "read" }),
        event(SessionEventType.PermissionResolved, 650, { requestId: "doc" }),
        event(SessionEventType.ToolCallResult, 750, { toolCallId: "read" }),
        event(SessionEventType.ModelNetworkStatus, 1_000, {
          type: "model_request_completed",
          durationMs: 1_000,
          timeToFirstContentMs: 800,
        }),
        event(SessionEventType.PermissionRequested, 1_020, { requestId: "post-step-question" }),
        event(SessionEventType.PermissionResolved, 60_000, { requestId: "post-step-question" }),
      ]),
    ).toEqual({ modelDurationMs: 500, firstTokenAt: 800, modelStepCount: 1, ttftSamplesMs: [300] });
  });
});

describe("External turn single-step contextUsed propagation", () => {
  it("prefers tokens.contextUsed over cumulative input/output/total in persistedTokenUsageBaseline", () => {
    const baseline = persistedTokenUsageBaseline({
      total: 921_458,
      input: 910_166,
      output: 11_292,
      reasoning: 4_982,
      contextUsed: 190_891,
      cache: { read: 720_257, write: 0 },
    });

    expect(baseline?.contextUsageTokens).toBe(190_891);
    expect(baseline?.inputTokens).toBe(910_166);
    expect(baseline?.cacheReadTokens).toBe(720_257);
  });

  it("clears contextUsed when compact invalidates runtime token usage", () => {
    expect(
      invalidateRuntimeTokenUsage({
        total: 921_458,
        input: 910_166,
        output: 11_292,
        reasoning: 4_982,
        contextUsed: 190_891,
        cache: { read: 720_257, write: 0 },
      }).contextUsed,
    ).toBe(0);
  });

  it("persists single-step contextUsed onto message.tokens and ModelComplete while keeping cumulative usage intact", async () => {
    const sessionId = createSessionId("sess_ext_context_used_01");
    const userMessageId = createMessageId("msg_user_1");
    const traceContext = createRootTraceContext();
    const events: SessionEvent[] = [];
    const savedTokens: unknown[] = [];
    const savedModelTiming: unknown[] = [];
    const recordModelUsage = vi.fn();
    const modelTiming = {
      startedAt: Date.now() - 121_000,
      modelDurationMs: 500,
      modelStepCount: 2,
      ttftSamplesMs: [75, 125],
    };
    const dataUrlRef = `zcode-artifact://${sessionId}/data-url`;
    const binaryRef = `zcode-artifact://${sessionId}/binary`;
    const readToolResultArtifact = vi.fn(async ({ uri }: { uri: string }) => {
      if (uri === dataUrlRef)
        return { content: "data:image/png;base64,YQ==", contentType: "text/plain" };
      if (uri === binaryRef) return { content: "YWI=", contentType: "image/jpeg" };
      return { content: "not an image", contentType: "text/plain" };
    });
    const runtime = {
      sessionId,
      workingDirectory: "/repo",
      workspaceRoot: "/repo",
      config: { taskType: "interactive", agentName: "zcode-agent", mode: "build" },
      messageHistory: createMessageHistory(),
      currentTurnFileChanges: [],
      persistAssistantMessage: vi.fn(
        async (
          _messageId: unknown,
          _parentId: unknown,
          _created: unknown,
          update: { tokens?: unknown; modelTiming?: unknown } | undefined,
        ) => {
          if (update?.tokens) savedTokens.push(update.tokens);
          if (update?.modelTiming) savedModelTiming.push(update.modelTiming);
        },
      ),
      appendEvent: vi.fn(async (event: SessionEvent) => {
        events.push(event);
      }),
      createEvent: (type: string, payload: unknown) => ({
        id: `evt_${events.length + 1}`,
        type,
        sessionId,
        payload,
        sequenceNumber: events.length + 1,
        timestamp: new Date(),
        traceId: traceContext.traceId,
      }),
      getMode: () => "build",
      getGovernanceMode: () => "native",
      getPlanEnabled: () => false,
      getSessionModelSelection: () => ({
        providerId: "antigravity-profile-ag-test",
        modelId: "gemini-helium",
      }),
      getToolRegistry: () => ({ list: () => [] }),
      runSessionStartHooks: vi.fn(async () => ({ additionalContexts: [] })),
      runUserPromptSubmitHooks: vi.fn(async () => ({
        preventContinuation: false,
        additionalContexts: [],
      })),
      runStopHooks: vi.fn(async () => ({ block: false, decision: undefined })),
      mainTurnCacheHitAggregate: {
        requestCount: 0,
        totalInputTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0,
      },
      logger: undefined,
      sessionStore: {
        recordModelUsage,
        upsertTurnUsage: vi.fn(),
        upsertToolUsage: vi.fn(),
        messages: async () => [],
      },
      artifactStore: { readToolResultArtifact },
      modelUsageService: undefined,
      externalTurnSteering: undefined,
      currentTurnIntentGrants: undefined,
      readSetting: vi.fn(async () => undefined),
      resolveSkillCatalog: () => ({ skills: [], diagnostics: [] }),
      providerRegistry: { getProvider: () => undefined },
      lastAssistantCompletedAtMs: 0,
    } as unknown as AgentRuntimeInternal;

    const executor: ExternalTurnExecutorPort = {
      supports: () => true,
      executeTurn: async (request) => {
        await request.host.ensureAssistantMessage();
        const read = request.host.readImageAttachment!;
        await expect(read(dataUrlRef)).resolves.toEqual({
          dataBase64: "YQ==",
          mimeType: "image/png",
          bytes: 1,
        });
        await expect(read(binaryRef)).resolves.toEqual({
          dataBase64: "YWI=",
          mimeType: "image/jpeg",
          bytes: 2,
        });
        await expect(read(`zcode-artifact://${sessionId}/non-image`)).resolves.toBeUndefined();
        await expect(read("zcode-artifact://another-session/binary")).resolves.toBeUndefined();
        await expect(read(`zcode-artifact://${sessionId}/%2Fother`)).resolves.toBeUndefined();
        await expect(read("data:image/png;base64,YQ==")).resolves.toBeUndefined();
        expect(readToolResultArtifact).toHaveBeenCalledTimes(3);
        return {
          response: "done",
          stopReason: "end_turn",
          toolCallCount: 6,
          contextWindowSize: 1_048_576,
          contextUsed: 190_891,
          modelTiming,
          usage: {
            inputTokens: 910_166,
            outputTokens: 11_292,
            cacheReadTokens: 720_257,
            cacheWriteTokens: 0,
            reasoningTokens: 4_982,
            totalTokens: 921_458,
          },
        };
      },
    };

    await runExternalTurn.call(runtime, {
      abortSignal: new AbortController().signal,
      events,
      executor,
      input: "test",
      selection: {
        providerId: "antigravity-profile-ag-test",
        modelId: "gemini-helium",
      },
      traceContext,
      turnId: createTurnId(),
      userMessageId,
    });

    expect(savedTokens).toHaveLength(1);
    expect(savedModelTiming).toEqual([modelTiming]);
    expect(recordModelUsage).toHaveBeenCalledWith(
      expect.objectContaining({ durationMs: 500, timeToFirstTokenMs: 75 }),
    );
    expect(savedTokens[0]).toMatchObject({
      total: 921_458,
      input: 910_166,
      output: 11_292,
      reasoning: 4_982,
      contextUsed: 190_891,
      cache: { read: 720_257, write: 0 },
    });

    const modelComplete = events.find((e) => e.type === SessionEventType.ModelComplete);
    expect(modelComplete?.payload).toMatchObject({
      modelTiming,
      contextWindow: 1_048_576,
      contextUsed: 190_891,
      usage: {
        inputTokens: 910_166,
        outputTokens: 11_292,
        cacheReadTokens: 720_257,
        totalTokens: 921_458,
      },
    });
  });
});
