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
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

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
          update: { tokens?: unknown } | undefined,
        ) => {
          if (update?.tokens) savedTokens.push(update.tokens);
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
      sessionStore: undefined,
      artifactStore: undefined,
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
        return {
          response: "done",
          stopReason: "end_turn",
          toolCallCount: 6,
          contextWindowSize: 1_048_576,
          contextUsed: 190_891,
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
