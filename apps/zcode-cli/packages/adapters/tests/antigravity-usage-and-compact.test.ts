import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  createMessageId,
  createPartId,
  createSessionId,
  createTraceId,
  createTurnId,
  SESSION_ENTRY_ANTIGRAVITY_BINDINGS,
  type ExternalTurnExecutionRequest,
  type ExternalTurnHost,
  type MessageWithParts,
  type SessionEntryInfo,
} from "@zcode/contracts";
import { createUnavailableClaudeMemRuntimePort } from "@zcode/contracts/claude-mem";
import { parseUsage, parseUsageUpdate } from "../src/antigravity/acp-event-translator-utils.js";
import { createAntigravityAcpEventTranslator } from "../src/antigravity/acp-event-translator.js";
import {
  readAntigravityLatestStepContextUsed,
  readAntigravitySessionGenMetadataWatermark,
} from "../src/antigravity/acp-sqlite-inspector.js";
import { AntigravityAcpTurnExecutor } from "../src/antigravity/acp-turn-executor.js";
import type { AntigravityAcpProcessManager } from "../src/antigravity/acp-process-manager.js";
import { AntigravitySessionBindingsStore } from "../src/antigravity/acp-session-bindings.js";
import { readAntigravitySystemPromptAppend } from "../src/antigravity/system-prompt-append.js";

function createCompactProfileManager(profileId: string) {
  const initialize = {
    raw: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
    capabilities: { supportsPromptSteering: false, supportsEagerMcpServers: true },
  };
  let onNotification: ((method: string, params: unknown) => void) | undefined;
  return {
    alive: true,
    initialized: initialize,
    initialize: vi.fn(async () => initialize),
    newSession: vi.fn(async (_params: Record<string, unknown>) => ({
      sessionId: `${profileId}-new`,
      configOptions: [{ id: "model", currentValue: "gemini-helium", options: [] }],
    })),
    resumeSession: vi.fn<AntigravityAcpProcessManager["resumeSession"]>(async () => {
      throw new Error("ACP session missing on disk");
    }),
    setConfigOption: vi.fn(),
    setHandlersForTurn: vi.fn((handlers: { onNotification?: typeof onNotification }) => {
      onNotification = handlers.onNotification;
    }),
    clearHandlersForTurn: vi.fn(() => {
      onNotification = undefined;
    }),
    prompt: vi.fn(
      async (params: { sessionId: string; prompt: { type: string; text?: string }[] }) => {
        onNotification?.("session/update", {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } },
        });
        return { stopReason: "end_turn" };
      },
    ),
    terminate: vi.fn(async () => undefined),
  };
}

function getCompactTestZcodeHost(params: Record<string, unknown>) {
  const entries = params.mcpServers as {
    name: string;
    url: string;
    headers: { name: string; value: string }[];
  }[];
  const entry = entries.find(({ name }) => name === "zcode-host");
  expect(entry).toBeDefined();
  return entry!;
}

async function compactTestHostRpc(
  entry: ReturnType<typeof getCompactTestZcodeHost>,
  method: string,
  params?: Record<string, unknown>,
) {
  const response = await fetch(entry.url, {
    method: "POST",
    headers: {
      ...Object.fromEntries(entry.headers.map(({ name, value }) => [name, value])),
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(response.status).toBe(200);
  return await response.json();
}

async function listCompactTestHostTools(entry: ReturnType<typeof getCompactTestZcodeHost>) {
  const body = (await compactTestHostRpc(entry, "tools/list")) as {
    result: { tools: { name: string }[] };
  };
  return body.result.tools.map(({ name }) => name);
}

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

  it.each(["unbound", "broken", "failed resume"] as const)(
    "skips compact on a %s target profile and starts the next ordinary turn with full history and host tools",
    async (targetBinding) => {
      const zcodeHome = mkdtempSync(join(tmpdir(), "zeno-ag-compact-profile-"));
      const sessionId = createSessionId("sess_compact_profile");
      const entries = new Map<string, SessionEntryInfo>();
      const storage = {
        sessionEntries: async ({ type }: { type?: string }) =>
          [...entries.values()].filter((entry) => entry.type === type),
        saveSessionEntry: async (entry: SessionEntryInfo) => {
          entries.set(entry.id, entry);
        },
      };
      const bindings = new AntigravitySessionBindingsStore(storage);
      const managerA = createCompactProfileManager("acct-a");
      const managerB = createCompactProfileManager("acct-b");
      const createProcessManager = vi.fn(
        ({ profileId }: { profileId?: string }) =>
          (profileId === "acct-a" ? managerA : managerB) as unknown as AntigravityAcpProcessManager,
      );
      const memoryPort = createUnavailableClaudeMemRuntimePort();
      const timeline = "Startup timeline: cross-account context";
      const getContextInject = vi.fn(async () => timeline);
      const executor = new AntigravityAcpTurnExecutor({
        zcodeHome,
        baseEnv: {},
        executablePath: "fake-agy",
        childWorkDiscoveryGraceMs: 0,
        sessionEntryStore: storage,
        createProcessManager,
        providerRegistry: {
          getProvider: (providerId) => ({
            config: {
              api: { type: "antigravity-acp" },
              access: {
                type: "antigravity-profile",
                profileId: providerId.slice("antigravity-profile-".length),
                authMethod: "oauth-personal",
              },
            },
          }),
        },
        claudeMemClient: {
          ...memoryPort,
          resolveSettings: async () => ({ ...(await memoryPort.resolveSettings()), enabled: true }),
          getContextInject,
        },
      });
      const requestFor = (profileId: string) => ({
        sessionId,
        turnId: createTurnId(),
        traceContext: { traceId: createTraceId(), spanId: "compact-profile" },
        selection: { providerId: `antigravity-profile-${profileId}`, modelId: "gemini-helium" },
        workspaceRoot: zcodeHome,
        workingDirectory: zcodeHome,
        mode: "build" as const,
        abortSignal: new AbortController().signal,
      });
      const addCanonicalUserMessage = (text: string): MessageWithParts => {
        const id = createMessageId();
        return {
          info: { id, sessionID: sessionId, role: "user", agent: "build", time: { created: 1 } },
          parts: [{ id: createPartId(), sessionID: sessionId, messageID: id, type: "text", text }],
        };
      };
      const firstMessage = addCanonicalUserMessage("First account history");
      const secondMessage = addCanonicalUserMessage("More canonical history");
      const nextMessage = addCanonicalUserMessage("Continue on the target account");
      let canonicalMessages = [firstMessage];
      const host: ExternalTurnHost = {
        emitEvent: async () => {},
        ensureAssistantMessage: async () => createMessageId(),
        upsertPart: async () => {},
        updateTodos: async () => {},
        requestPermission: async () => ({ decision: "allow" }),
        requestUserInput: async () => ({ action: "cancel" }),
        recordFileCheckpoint: async () => {},
        completeAssistantMessage: async () => {},
        readCanonicalMessages: async () => canonicalMessages,
      };

      try {
        await executor.executeTurn({
          ...requestFor("acct-a"),
          userMessageId: firstMessage.info.id,
          input: "First account history",
          host,
        });
        const bindingA = await bindings.get(sessionId, "acct-a");
        expect(bindingA?.acpSessionId).toBe("acct-a-new");
        const hostA = getCompactTestZcodeHost(managerA.newSession.mock.calls[0]![0]);
        const hostToolsA = await listCompactTestHostTools(hostA);
        expect(hostToolsA).toContain("zcode_handoff_read_history");
        if (targetBinding !== "unbound") {
          await bindings.upsert(sessionId, "acct-b", {
            acpSessionId: "acct-b-old",
            lastSyncedMessageId: String(firstMessage.info.id),
            broken: targetBinding === "broken",
            lastUpdatedAt: 1,
          });
        }
        const bindingBBefore = await bindings.get(sessionId, "acct-b");

        expect(await executor.compactSession(requestFor("acct-b"))).toEqual({
          compacted: false,
          reason: "nothing_to_compact",
        });
        expect(managerB.newSession).not.toHaveBeenCalled();
        expect(managerB.prompt).not.toHaveBeenCalled();
        expect(getContextInject).not.toHaveBeenCalled();
        expect(await bindings.get(sessionId, "acct-a")).toEqual(bindingA);
        if (targetBinding === "failed resume") {
          expect(managerB.resumeSession).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ sessionId: "acct-b-old" }),
          );
          expect(await bindings.get(sessionId, "acct-b")).toMatchObject({ broken: true });
          expect((await bindings.get(sessionId, "acct-b"))?.acpSessionId).toBeUndefined();
          expect(await executor.compactSession(requestFor("acct-b"))).toEqual({
            compacted: false,
            reason: "nothing_to_compact",
          });
        } else {
          expect(createProcessManager).toHaveBeenCalledTimes(1);
          expect(managerA.terminate).not.toHaveBeenCalled();
          expect(await listCompactTestHostTools(hostA)).toEqual(hostToolsA);
          expect(await bindings.get(sessionId, "acct-b")).toEqual(bindingBBefore);
        }

        canonicalMessages = [firstMessage, secondMessage, nextMessage];
        await executor.executeTurn({
          ...requestFor("acct-b"),
          userMessageId: nextMessage.info.id,
          input: "Continue on the target account",
          taskType: "interactive",
          memoryPromptMode: "claude-mem",
          host,
        });
        expect(managerB.resumeSession).toHaveBeenCalledTimes(
          targetBinding === "failed resume" ? 1 : 0,
        );
        expect(managerB.newSession).toHaveBeenCalledTimes(1);
        expect(managerB.prompt).toHaveBeenCalledTimes(1);
        const [{ sessionId: promptedSession, prompt }] = managerB.prompt.mock.calls[0]!;
        expect(promptedSession).toBe("acct-b-new");
        const promptText = prompt.map((part) => part.text).join("\n");
        expect(promptText).toContain("[Historical handoff context]");
        expect(promptText).toContain("First account history");
        expect(promptText).toContain("More canonical history");
        expect(promptText).toContain("User message:\nContinue on the target account");
        expect(await bindings.get(sessionId, "acct-b")).toMatchObject({
          acpSessionId: "acct-b-new",
          broken: false,
        });
        const [newSessionParams] = managerB.newSession.mock.calls[0]!;
        const append = readAntigravitySystemPromptAppend(newSessionParams);
        expect(getContextInject).toHaveBeenCalledTimes(1);
        expect(append).toContain("# Memory");
        expect(append).toContain(timeline);
        expect(await listCompactTestHostTools(getCompactTestZcodeHost(newSessionParams))).toEqual(
          expect.arrayContaining([
            ...hostToolsA,
            "memory_search",
            "memory_timeline",
            "memory_get_observations",
            "memory_transcript_segment",
            "memory_save",
          ]),
        );
      } finally {
        await executor.close();
        rmSync(zcodeHome, { recursive: true, force: true });
      }
    },
  );

  const compactMemoryCases: {
    name: string;
    enabled: boolean;
    taskType?: ExternalTurnExecutionRequest["taskType"];
    memoryPromptMode?: ExternalTurnExecutionRequest["memoryPromptMode"];
    before?: "other profile" | "idle eviction" | "ungated live session";
    wantMemory: boolean;
  }[] = [
    {
      name: "restart",
      enabled: true,
      taskType: "interactive",
      memoryPromptMode: "claude-mem",
      wantMemory: true,
    },
    {
      name: "account switch",
      enabled: true,
      taskType: "interactive",
      memoryPromptMode: "claude-mem",
      before: "other profile",
      wantMemory: true,
    },
    {
      name: "idle eviction",
      enabled: true,
      taskType: "interactive",
      memoryPromptMode: "claude-mem",
      before: "idle eviction",
      wantMemory: true,
    },
    {
      name: "live process with an ungated host",
      enabled: true,
      taskType: "interactive",
      memoryPromptMode: "claude-mem",
      before: "ungated live session",
      wantMemory: true,
    },
    {
      name: "subagent",
      enabled: true,
      taskType: "subagent_child",
      memoryPromptMode: "claude-mem",
      wantMemory: false,
    },
    {
      name: "workflow child",
      enabled: true,
      taskType: "workflow_child",
      memoryPromptMode: "claude-mem",
      wantMemory: false,
    },
    {
      name: "disabled memory",
      enabled: false,
      taskType: "interactive",
      memoryPromptMode: "claude-mem",
      wantMemory: false,
    },
    { name: "legacy caller", enabled: true, wantMemory: false },
  ];
  it.each(compactMemoryCases)(
    "mounts the gated host before session/resume and reuses it on the next turn ($name)",
    async ({ enabled, taskType, memoryPromptMode, before, wantMemory }) => {
      const zcodeHome = mkdtempSync(join(tmpdir(), "zeno-ag-compact-host-"));
      const sessionId = createSessionId("sess_compact_host");
      const acpSessionId = "acct-target-existing";
      const entries = new Map<string, SessionEntryInfo>();
      const storage = {
        sessionEntries: async () => [...entries.values()],
        saveSessionEntry: async (entry: SessionEntryInfo) => {
          entries.set(entry.id, entry);
        },
      };
      const priorManager = createCompactProfileManager("prior");
      const manager = createCompactProfileManager("acct-target");
      const createProcessManager = vi.fn(() => manager as unknown as AntigravityAcpProcessManager);
      const reusesProcess = before === "ungated live session";
      if (before && !reusesProcess)
        createProcessManager.mockReturnValueOnce(
          priorManager as unknown as AntigravityAcpProcessManager,
        );
      const memoryPort = createUnavailableClaudeMemRuntimePort();
      const memorySearch = vi.fn(async () => "Found prior API decision");
      const captureSessionInit = vi.fn();
      const captureSummarize = vi.fn();
      const captureSessionEnd = vi.fn();
      const getContextInject = vi.fn(async () => null);
      let now = 0;
      const executor = new AntigravityAcpTurnExecutor({
        zcodeHome,
        baseEnv: {},
        executablePath: "fake-agy",
        childWorkDiscoveryGraceMs: 0,
        sessionEntryStore: storage,
        createProcessManager,
        processPool: { now: () => now, idleTtlMs: 1000 },
        providerRegistry: {
          getProvider: (providerId) => ({
            config: {
              api: { type: "antigravity-acp" },
              access: {
                type: "antigravity-profile",
                profileId: providerId.slice("antigravity-profile-".length),
                authMethod: "oauth-personal",
              },
            },
          }),
        },
        claudeMemClient: {
          ...memoryPort,
          resolveSettings: async () => ({ ...(await memoryPort.resolveSettings()), enabled }),
          getContextInject,
          captureSessionInit,
          captureSummarize,
          captureSessionEnd,
          memorySearch,
        },
      });
      const requestFor = (profileId: string) => ({
        sessionId,
        turnId: createTurnId(),
        traceContext: { traceId: createTraceId(), spanId: "compact-host" },
        selection: { providerId: `antigravity-profile-${profileId}`, modelId: "gemini-helium" },
        workspaceRoot: zcodeHome,
        workingDirectory: zcodeHome,
        mode: "build" as const,
        abortSignal: new AbortController().signal,
        ...(taskType ? { taskType } : {}),
        ...(memoryPromptMode ? { memoryPromptMode } : {}),
      });
      const host: ExternalTurnHost = {
        emitEvent: async () => {},
        ensureAssistantMessage: async () => createMessageId(),
        upsertPart: async () => {},
        updateTodos: async () => {},
        requestPermission: async () => ({ decision: "allow" }),
        requestUserInput: async () => ({ action: "cancel" }),
        recordFileCheckpoint: async () => {},
        completeAssistantMessage: async () => {},
      };
      const restored = { sessionId: acpSessionId, configOptions: [] };
      let resumedHost: ReturnType<typeof getCompactTestZcodeHost> | undefined;
      manager.resumeSession.mockImplementation(async (params) => {
        resumedHost = getCompactTestZcodeHost(params);
        const toolNames = await listCompactTestHostTools(resumedHost);
        expect(toolNames).toEqual(
          expect.arrayContaining([
            "zcode_handoff_read_history",
            "zcode_worker_dispatch",
            "zcode_request_doc_edit",
          ]),
        );
        expect(toolNames.filter((name) => name.startsWith("memory_")).sort()).toEqual(
          wantMemory
            ? [
                "memory_get_observations",
                "memory_save",
                "memory_search",
                "memory_timeline",
                "memory_transcript_segment",
              ]
            : [],
        );
        return restored;
      });

      try {
        await new AntigravitySessionBindingsStore(storage).upsert(sessionId, "acct-target", {
          acpSessionId,
          lastSyncedMessageId: "msg_synced",
          broken: false,
          lastUpdatedAt: 1,
        });
        if (before === "other profile") {
          await executor.executeTurn({
            ...requestFor("acct-other"),
            memoryPromptMode: undefined,
            input: "Other account",
            host,
          });
        } else if (before === "idle eviction") {
          priorManager.resumeSession.mockResolvedValue(restored);
          executor.setFocusedSession(sessionId);
          await executor.executeTurn({
            ...requestFor("acct-target"),
            input: "Before idle eviction",
            host,
          });
          executor.setFocusedSession(undefined);
          now = 1001;
          await executor.runProcessPoolMaintenance();
          expect(priorManager.terminate).toHaveBeenCalledTimes(1);
        } else if (reusesProcess) {
          manager.resumeSession.mockResolvedValueOnce(restored);
          await executor.executeTurn({
            ...requestFor("acct-target"),
            memoryPromptMode: undefined,
            input: "Before enabling memory",
            host,
          });
          const initialHost = getCompactTestZcodeHost(manager.resumeSession.mock.calls[0]![0]);
          expect(
            (await listCompactTestHostTools(initialHost)).some((name) =>
              name.startsWith("memory_"),
            ),
          ).toBe(false);
          manager.resumeSession.mockClear();
          manager.prompt.mockClear();
        }
        captureSessionInit.mockClear();
        captureSummarize.mockClear();
        expect(await executor.compactSession(requestFor("acct-target"))).toMatchObject({
          compacted: true,
        });
        expect(manager.resumeSession).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionId: acpSessionId }),
        );
        expect(captureSessionInit).not.toHaveBeenCalled();
        expect(captureSummarize).not.toHaveBeenCalled();
        expect(getContextInject).not.toHaveBeenCalled();
        expect(manager.prompt).toHaveBeenCalledExactlyOnceWith({
          sessionId: acpSessionId,
          prompt: [{ type: "text", text: "/compact" }],
        });

        if (wantMemory) {
          const workerArgs = { role: "Reviewer", description: "Review", prompt: "Check links" };
          const docArgs = {
            reason: "Fix links",
            files: [{ path: "guide.md", summary: "Fix links", operation: "upsert" }],
          };
          const dispatch = vi.fn(async () => ({
            status: "awaiting_user_approval" as const,
            requestId: "perm_worker",
            role: workerArgs.role,
            message: "Approve worker",
          }));
          const requestDocEdit = vi.fn(async () => ({
            status: "approved" as const,
            message: "Approved doc changes",
          }));
          const originalPrompt = manager.prompt.getMockImplementation()!;
          manager.prompt.mockImplementationOnce(async (params) => {
            for (const [name, args, text] of [
              ["zcode_worker_dispatch", workerArgs, "perm_worker"],
              ["zcode_request_doc_edit", docArgs, "Approved doc changes"],
              ["memory_search", { query: "API decision" }, "Found prior API decision"],
            ] as const) {
              const reply = await compactTestHostRpc(resumedHost!, "tools/call", {
                name,
                arguments: args,
              });
              expect(reply.result?.isError).not.toBe(true);
              expect(JSON.stringify(reply.result?.content)).toContain(text);
            }
            return await originalPrompt(params);
          });
          const result = await executor.executeTurn({
            ...requestFor("acct-target"),
            governanceMode: "intent",
            input: "Review the API guide",
            host: {
              ...host,
              docEdit: { requestDocEdit },
              workers: {
                dispatch,
                listModels: async () => [],
                message: async () => {
                  throw new Error("Unexpected worker message");
                },
                status: async () => ({ workers: [], total: 0, truncated: false }),
              },
            },
          });
          expect(result.response).toBe("Done");
          expect(manager.prompt.mock.calls.map(([params]) => params.sessionId)).toEqual([
            acpSessionId,
            acpSessionId,
          ]);
          const callOptions = { signal: expect.any(AbortSignal) };
          expect(dispatch).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining(workerArgs),
            callOptions,
          );
          expect(requestDocEdit).toHaveBeenCalledExactlyOnceWith(docArgs, callOptions);
          expect(memorySearch).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ query: "API decision", cwd: zcodeHome }),
          );
        }
        expect(createProcessManager).toHaveBeenCalledTimes(before && !reusesProcess ? 2 : 1);
        expect(manager.resumeSession).toHaveBeenCalledTimes(1);
        expect(manager.newSession).not.toHaveBeenCalled();
      } finally {
        await executor.close();
        rmSync(zcodeHome, { recursive: true, force: true });
      }
      if (!wantMemory) expect(captureSessionEnd).not.toHaveBeenCalled();
    },
  );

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
