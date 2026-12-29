import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  createTraceId,
  createTurnId,
  SESSION_ENTRY_ANTIGRAVITY_BINDINGS,
  type ExternalTurnHost,
  type SessionEntryInfo,
} from "@zcode/contracts";
import { parseUsage, parseUsageUpdate } from "../src/antigravity/acp-event-translator-utils.js";
import { createAntigravityAcpEventTranslator } from "../src/antigravity/acp-event-translator.js";
import { AntigravityAcpTurnExecutor } from "../src/antigravity/acp-turn-executor.js";
import type { AntigravityAcpProcessManager } from "../src/antigravity/acp-process-manager.js";

describe("Antigravity ACP usage parsing", () => {
  it("normalizes live agy.exe v1.6.4 cachedReadTokens & thoughtTokens into total inputTokens", () => {
    const parsed = parseUsageUpdate({
      sessionUpdate: "usage_update",
      used: 21428,
      size: 1048576,
      _meta: {
        antigravity: {
          turnUsage: {
            inputTokens: 2288,
            outputTokens: 22,
            cachedReadTokens: 19118,
            cachedWriteTokens: 0,
            thoughtTokens: 19,
            totalTokens: 21428,
          },
        },
      },
    });

    expect(parsed.contextWindowSize).toBe(1048576);
    expect(parsed.contextUsed).toBe(21428);
    expect(parsed.usage).toEqual({
      inputTokens: 21406,
      outputTokens: 22,
      cacheReadTokens: 19118,
      cacheWriteTokens: 0,
      reasoningTokens: 19,
      totalTokens: 21428,
    });
    expect(parsed.usage!.cacheReadTokens! / parsed.usage!.inputTokens!).toBeCloseTo(
      19118 / 21406,
      5,
    );
  });

  it("parses direct promptResult.usage payload without double-counting when input already includes cache", () => {
    expect(
      parseUsage({
        inputTokens: 21406,
        outputTokens: 22,
        cachedReadTokens: 19118,
        cachedWriteTokens: 0,
        thoughtTokens: 19,
        totalTokens: 21428,
      }),
    ).toEqual({
      inputTokens: 21406,
      outputTokens: 22,
      cacheReadTokens: 19118,
      cacheWriteTokens: 0,
      reasoningTokens: 19,
      totalTokens: 21428,
    });
  });

  it("keeps missing usage undefined instead of fabricating zero token usage", () => {
    const parsed = parseUsageUpdate({
      sessionUpdate: "usage_update",
      used: 0,
      size: 1048576,
    });

    expect(parsed.usage).toBeUndefined();
    expect(parsed.contextUsed).toBeUndefined();
    expect(parsed.contextWindowSize).toBe(1048576);
  });

  it("propagates contextWindowSize and contextUsed through the ACP event translator", async () => {
    const host = {
      ensureAssistantMessage: vi.fn(async () => "msg_1"),
      upsertPart: vi.fn(async () => undefined),
      emitEvent: vi.fn(async () => undefined),
      updateTodos: vi.fn(async () => undefined),
      requestPermission: vi.fn(async () => ({ decision: "allow" as const })),
    } as unknown as ExternalTurnHost;

    const translator = createAntigravityAcpEventTranslator({
      host,
      modelId: "gemini-helium",
      modelProviderId: "antigravity-profile-ag-test",
    });

    await translator.handleNotification("session/update", {
      update: {
        sessionUpdate: "usage_update",
        used: 21428,
        size: 1048576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 2288,
              outputTokens: 22,
              cachedReadTokens: 19118,
              cachedWriteTokens: 0,
              thoughtTokens: 19,
              totalTokens: 21428,
            },
          },
        },
      },
    });

    const finalized = await translator.finalize();
    expect(finalized.contextWindowSize).toBe(1048576);
    expect(finalized.contextUsed).toBe(21428);
    expect(finalized.usage).toEqual({
      inputTokens: 21406,
      outputTokens: 22,
      cacheReadTokens: 19118,
      cacheWriteTokens: 0,
      reasoningTokens: 19,
      totalTokens: 21428,
    });
  });
});

describe("Antigravity native compactSession", () => {
  it("returns nothing_to_compact when no ACP binding or live session exists", async () => {
    const zcodeHome = mkdtempSync(join(tmpdir(), "zeno-ag-compact-"));
    try {
      const executor = new AntigravityAcpTurnExecutor({
        zcodeHome,
        providerRegistry: {
          getProvider: () => ({
            config: {
              api: { type: "antigravity-acp" },
              access: {
                type: "antigravity-profile",
                profileId: "ag-test",
                authMethod: "oauth-personal",
              },
            },
          }),
        },
      });
      const result = await executor.compactSession({
        sessionId: createSessionId("sess_no_binding"),
        turnId: createTurnId(),
        traceContext: { traceId: createTraceId(), spanId: "sp1" },
        selection: { providerId: "antigravity-profile-ag-test", modelId: "gemini-helium" },
        workspaceRoot: zcodeHome,
        workingDirectory: zcodeHome,
        mode: "build",
        abortSignal: new AbortController().signal,
      });
      expect(result).toEqual({ compacted: false, reason: "nothing_to_compact" });
      await executor.close();
    } finally {
      rmSync(zcodeHome, { recursive: true, force: true });
    }
  });

  it("reuses existing ACP session binding, sends /compact without handoff, and returns normalized usage", async () => {
    const zcodeHome = mkdtempSync(join(tmpdir(), "zeno-ag-compact-"));
    const sessionId = createSessionId("sess_with_binding");
    const entries = new Map<string, SessionEntryInfo>([
      [
        `${String(sessionId)}:bindings`,
        {
          id: `${String(sessionId)}:bindings`,
          sessionID: sessionId,
          type: SESSION_ENTRY_ANTIGRAVITY_BINDINGS,
          time: { created: 1, updated: 1 },
          data: {
            version: 1,
            bindings: {
              "ag-test": {
                acpSessionId: "acp-existing-1",
                lastSyncedMessageId: "msg_1",
                broken: false,
                lastUpdatedAt: 1,
              },
            },
          },
        },
      ],
    ]);
    let notificationHandler: ((method: string, params: unknown) => void) | undefined;
    const promptMock = vi.fn(async () => {
      notificationHandler?.("session/update", {
        update: {
          sessionUpdate: "usage_update",
          used: 12000,
          size: 1048576,
        },
      });
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 1500,
          outputTokens: 500,
          cachedReadTokens: 10000,
          cachedWriteTokens: 0,
          thoughtTokens: 120,
          totalTokens: 12000,
        },
      };
    });
    const fakeManager = {
      alive: true,
      initialized: {
        capabilities: { supportsResume: true, supportsPromptSteering: false },
        agentInfo: { name: "Antigravity ACP Server", version: "1.6.4" },
      },
      start: vi.fn(async () => undefined),
      initialize: vi.fn(async () => ({
        capabilities: { supportsResume: true, supportsPromptSteering: false },
        agentInfo: { name: "Antigravity ACP Server", version: "1.6.4" },
      })),
      resumeSession: vi.fn(async () => ({
        sessionId: "acp-existing-1",
        configOptions: [{ id: "model", currentValue: "gemini-helium", options: [] }],
      })),
      newSession: vi.fn(async () => {
        throw new Error("should not create a new ACP session during compact");
      }),
      setConfigOption: vi.fn(async () => undefined),
      setHandlersForTurn: vi.fn((handlers: { onNotification?: typeof notificationHandler }) => {
        notificationHandler = handlers.onNotification;
      }),
      clearHandlersForTurn: vi.fn(() => {
        notificationHandler = undefined;
      }),
      prompt: promptMock,
      terminate: vi.fn(async () => undefined),
    } as unknown as AntigravityAcpProcessManager;

    try {
      const executor = new AntigravityAcpTurnExecutor({
        zcodeHome,
        executablePath: "fake-agy",
        sessionEntryStore: {
          sessionEntries: async () => [...entries.values()],
          saveSessionEntry: async (entry) => {
            entries.set(entry.id, entry);
          },
        },
        createProcessManager: () => fakeManager,
        providerRegistry: {
          getProvider: () => ({
            config: {
              api: { type: "antigravity-acp" },
              access: {
                type: "antigravity-profile",
                profileId: "ag-test",
                authMethod: "oauth-personal",
              },
            },
          }),
        },
      });
      const result = await executor.compactSession({
        sessionId,
        turnId: createTurnId(),
        traceContext: { traceId: createTraceId(), spanId: "sp2" },
        selection: { providerId: "antigravity-profile-ag-test", modelId: "gemini-helium" },
        workspaceRoot: zcodeHome,
        workingDirectory: zcodeHome,
        mode: "build",
        customInstructions: "keep API paths",
        abortSignal: new AbortController().signal,
      });

      expect(promptMock).toHaveBeenCalledWith({
        prompt: [{ type: "text", text: "/compact keep API paths" }],
        sessionId: "acp-existing-1",
      });
      expect(result).toEqual({
        compacted: true,
        stopReason: "end_turn",
        contextWindowSize: 1048576,
        contextUsed: 12000,
        usage: {
          inputTokens: 11500,
          outputTokens: 500,
          cacheReadTokens: 10000,
          cacheWriteTokens: 0,
          reasoningTokens: 120,
          totalTokens: 12000,
        },
      });
      await executor.close();
    } finally {
      rmSync(zcodeHome, { recursive: true, force: true });
    }
  });
});
