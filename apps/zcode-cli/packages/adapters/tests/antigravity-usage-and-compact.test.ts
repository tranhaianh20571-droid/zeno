import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import {
  readAntigravityLatestStepContextUsed,
  readAntigravitySessionGenMetadataWatermark,
} from "../src/antigravity/acp-sqlite-inspector.js";
import { AntigravityAcpTurnExecutor } from "../src/antigravity/acp-turn-executor.js";
import type { AntigravityAcpProcessManager } from "../src/antigravity/acp-process-manager.js";

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let n = value;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

function encodeLengthDelimitedField(fieldNo: number, payload: Uint8Array): Uint8Array {
  const header = [...encodeVarint((fieldNo << 3) | 2), ...encodeVarint(payload.length)];
  const out = new Uint8Array(header.length + payload.length);
  out.set(header, 0);
  out.set(payload, header.length);
  return out;
}

function encodeGenMetadataStepUsage(fields: {
  modelTag?: number;
  uncachedInput?: number;
  output?: number;
  cachedRead?: number;
}): Uint8Array {
  const usageParts: number[] = [];
  if (fields.modelTag !== undefined)
    usageParts.push(...encodeVarint((1 << 3) | 0), ...encodeVarint(fields.modelTag));
  if (fields.uncachedInput !== undefined) {
    usageParts.push(...encodeVarint((2 << 3) | 0), ...encodeVarint(fields.uncachedInput));
  }
  if (fields.output !== undefined)
    usageParts.push(...encodeVarint((3 << 3) | 0), ...encodeVarint(fields.output));
  if (fields.cachedRead !== undefined)
    usageParts.push(...encodeVarint((5 << 3) | 0), ...encodeVarint(fields.cachedRead));
  const field4 = encodeLengthDelimitedField(4, Uint8Array.from(usageParts));
  return encodeLengthDelimitedField(1, field4);
}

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

  it.each([
    [20, 100, 5, 153],
    [125, 100, 5, 153],
    [20, 100, 5, 135],
  ])(
    "normalizes explicitly separate thought tokens without double-counting cache or thought",
    (inputTokens, cachedReadTokens, cachedWriteTokens, totalTokens) => {
      expect(
        parseUsage({
          inputTokens,
          outputTokens: 10,
          cachedReadTokens,
          cachedWriteTokens,
          thoughtTokens: 18,
          totalTokens,
        }),
      ).toMatchObject({
        inputTokens: 125,
        outputTokens: totalTokens === 153 ? 28 : 10,
        reasoningTokens: 18,
        totalTokens,
      });
    },
  );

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

  it("does not fall back to cumulative turnUsage.totalTokens when usage_update.used is zero or missing", () => {
    const parsed = parseUsageUpdate({
      sessionUpdate: "usage_update",
      used: 0,
      size: 1048576,
      _meta: {
        antigravity: {
          turnUsage: {
            inputTokens: 189909,
            outputTokens: 11292,
            cachedReadTokens: 720257,
            cachedWriteTokens: 0,
            thoughtTokens: 4982,
            totalTokens: 921458,
          },
        },
      },
    });

    expect(parsed.contextWindowSize).toBe(1048576);
    expect(parsed.contextUsed).toBeUndefined();
    expect(parsed.usage?.totalTokens).toBe(921458);
  });

  it("reads latest valid single-step contextUsed from gen_metadata after watermark and skips incomplete rows", () => {
    const profileDir = mkdtempSync(join(tmpdir(), "zeno-ag-genmeta-"));
    const acpSessionId = "acp-session-multi-step";
    const convDir = join(profileDir, "antigravity-acp", "conversations");
    mkdirSync(convDir, { recursive: true });
    const db = new DatabaseSync(join(convDir, `${acpSessionId}.db`));
    try {
      db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
      const insert = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
      // 上一轮记录（应被 watermark 跳过）
      insert.run(
        4,
        encodeGenMetadataStepUsage({
          modelTag: 1559,
          uncachedInput: 4236,
          cachedRead: 61818,
          output: 2693,
        }),
      );
      const watermark = readAntigravitySessionGenMetadataWatermark(profileDir, acpSessionId);
      expect(watermark).toBe(4);
      // 当前轮新增多步记录，最后一行为中断/无 input 的占位行
      insert.run(
        24,
        encodeGenMetadataStepUsage({ modelTag: 1559, uncachedInput: 173064, output: 1989 }),
      );
      insert.run(
        28,
        encodeGenMetadataStepUsage({
          modelTag: 1559,
          uncachedInput: 2482,
          cachedRead: 186602,
          output: 1807,
        }),
      );
      insert.run(29, encodeGenMetadataStepUsage({ modelTag: 1559 }));
      expect(readAntigravityLatestStepContextUsed(profileDir, acpSessionId, watermark)).toBe(
        190891,
      );
      // 若本轮无新增有效行，不复用旧轮水位
      expect(readAntigravityLatestStepContextUsed(profileDir, acpSessionId, 28)).toBeUndefined();
    } finally {
      db.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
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

  it("keeps compactSession contextUsed undefined when usage_update.used is missing instead of falling back to cumulative totalTokens", async () => {
    const zcodeHome = mkdtempSync(join(tmpdir(), "zeno-ag-compact-missing-used-"));
    const sessionId = createSessionId("sess_compact_no_used");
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
                acpSessionId: "acp-existing-2",
                lastSyncedMessageId: "msg_1",
                broken: false,
                lastUpdatedAt: 1,
              },
            },
          },
        },
      ],
    ]);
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
        sessionId: "acp-existing-2",
        configOptions: [{ id: "model", currentValue: "gemini-helium", options: [] }],
      })),
      newSession: vi.fn(async () => {
        throw new Error("should not create a new ACP session during compact");
      }),
      setConfigOption: vi.fn(async () => undefined),
      setHandlersForTurn: vi.fn(),
      clearHandlersForTurn: vi.fn(),
      prompt: vi.fn(async () => ({
        stopReason: "end_turn",
        usage: {
          inputTokens: 189909,
          outputTokens: 11292,
          cachedReadTokens: 720257,
          cachedWriteTokens: 0,
          thoughtTokens: 4982,
          totalTokens: 921458,
        },
      })),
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
        traceContext: { traceId: createTraceId(), spanId: "sp3" },
        selection: { providerId: "antigravity-profile-ag-test", modelId: "gemini-helium" },
        workspaceRoot: zcodeHome,
        workingDirectory: zcodeHome,
        mode: "build",
        abortSignal: new AbortController().signal,
      });

      expect(result.contextUsed).toBeUndefined();
      expect(result.usage?.totalTokens).toBe(921458);
      await executor.close();
    } finally {
      rmSync(zcodeHome, { recursive: true, force: true });
    }
  });
});
