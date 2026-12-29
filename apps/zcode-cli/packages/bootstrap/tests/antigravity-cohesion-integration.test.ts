import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravityProfileAccessConfig,
  ModelConfig,
  ModelOptionSpecsConfig,
  ModelPropertiesConfig,
  ProviderApiConfig,
  ProviderConfig,
  ProviderRegistry,
} from "@zcode/provider";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  SessionEventType,
  createSessionEvent,
  createSessionId,
  type ModelSelection,
  type SessionEvent,
} from "@zcode/contracts";
import { createZCodeApp } from "../src/app/create-app.js";
import {
  ConversationTelemetryFactNormalizer,
  PluginDiscoveryFactNormalizer,
} from "../src/zcode-protocol-v4/conversation-telemetry-facts.js";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpLogEntry,
} from "./helpers/mock-acp-agent.js";

const MODEL_ID = "gemini-3-pro";
const PROFILE_ID = "acct-cohesion-01";
const PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const SELECTION: ModelSelection = {
  providerId: PROVIDER_ID,
  modelId: MODEL_ID,
  options: { reasoningLevel: "high" },
};

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createAntigravityRegistry(): ProviderRegistry {
  const provider = {
    config: new ProviderConfig({
      access: new AntigravityProfileAccessConfig({
        authMethod: "oauth-personal",
        profileId: PROFILE_ID,
      }),
      api: new ProviderApiConfig({
        baseUrl: "https://antigravity.google/acp",
        type: "antigravity-acp",
      }),
      builtinModelIds: [MODEL_ID],
      enabled: true,
      label: "Antigravity",
      personalModelIds: [],
      visibility: "visible",
    }),
    models: [
      {
        modelId: MODEL_ID,
        config: new ModelConfig({
          enabled: true,
          optionSpecs: new ModelOptionSpecsConfig({
            maxOutputTokens: { map: '{"max_tokens":maxOutputTokens}', max: 65_536 },
            reasoningLevel: {
              map: '{"output_config":{"effort":reasoningLevel}}',
              values: ["low", "medium", "high"],
            },
          }),
          properties: new ModelPropertiesConfig({
            contextWindow: 1_000_000,
            inputFormat: {
              supportsAudio: false,
              supportsImage: true,
              supportsPdf: true,
              supportsText: true,
              supportsVideo: false,
            },
            outputFormat: { supportsText: true },
            requiresMfjsToolSchema: false,
            supportsJsonSchemaOutput: true,
            supportsMidConversationSystem: true,
            supportsNativeWebSearch: true,
            supportsToolCall: true,
          }),
          visibility: "visible",
        }),
      },
    ],
    providerId: PROVIDER_ID,
    providerName: "Antigravity",
  } as never;
  return new ProviderRegistry([provider]);
}

function logEntries(log: readonly MockAcpLogEntry[], type: string): MockAcpLogEntry[] {
  return log.filter((entry) => entry.type === type);
}

describe("Antigravity cohesion integration", () => {
  it("appends mode and reply-language delta reminders without starting a second session/new", { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-agy-cohesion-"));
    tempDirs.push(root);
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const zcodeHome = join(root, "zcode-home");
    const storageDir = join(root, "storage");
    for (const dir of [home, workspace, zcodeHome, storageDir]) {
      await mkdir(dir, { recursive: true });
    }
    const mock: MockAcpAgent = await createMockAcpAgent({
      rootDir: join(root, "mock"),
      config: {
        serverVersion: "1.5.30",
        workspaceDir: workspace,
        turns: [
          { steps: [{ type: "text", text: "Turn 1 ok." }], stopReason: "end_turn" },
          { steps: [{ type: "text", text: "Turn 2 ok." }], stopReason: "end_turn" },
          { steps: [{ type: "text", text: "Turn 3 ok." }], stopReason: "end_turn" },
        ],
      },
    });
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      [pathKey]: `${mock.binDir}${delimiter}${process.env[pathKey] ?? ""}`,
      ...mock.env,
      ZCODE_HOME: zcodeHome,
      ZCODE_STORAGE_DIR: storageDir,
    } as NodeJS.ProcessEnv;

    let replyLanguage: string | null = "中文";
    const store = await createSqliteSessionStore({ dbPath: join(root, "sessions.sqlite") });
    const events: SessionEvent[] = [];
    const sessionId = createSessionId("agy-cohesion-01");
    const app = await createZCodeApp({
      env,
      sessionId,
      sessionStore: store,
      providerRegistry: createAntigravityRegistry(),
      readReplyLanguage: async () => replyLanguage,
      eventSink: {
        onSessionEvent(event) {
          events.push(event);
        },
      },
      runtimeConfig: {
        mode: "build",
        governanceMode: "native",
        modelSelection: SELECTION,
        workingDirectory: workspace,
      },
    });
    closers.push(async () => {
      await app.close?.();
      await store.close();
    });

    // Turn 1: Native/build + 中文
    await app.runtime.executeTurn("First question");
    // Turn 2: Switch to Intent + change language to English (no new session/new!)
    app.runtime.updateConfig({ governanceMode: "intent" });
    replyLanguage = "English";
    await app.runtime.executeTurn("Second question");
    // Turn 3: Unchanged mode + unchanged language -> zero duplicate delta reminders!
    await app.runtime.executeTurn("Third question");

    const log = await mock.readLog();
    expect(logEntries(log, "session_new")).toHaveLength(1);
    const prompts = logEntries(log, "prompt").map((entry) =>
      JSON.stringify((entry.params as { prompt?: unknown } | undefined)?.prompt ?? ""),
    );
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain("Always respond in 中文.");
    expect(prompts[0]).not.toContain("Zeno mode updated for this turn");
    expect(prompts[1]).toContain("Zeno mode updated for this turn: governanceMode=intent");
    expect(prompts[1]).toContain("Always respond in English.");
    expect(prompts[2]).not.toContain("Zeno mode updated for this turn");
    expect(prompts[2]).not.toContain("Always respond in English.");
  });

  it("does not expand /workflow into CreateWorkflow for Antigravity selections", { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-agy-workflow-"));
    tempDirs.push(root);
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const zcodeHome = join(root, "zcode-home");
    const storageDir = join(root, "storage");
    for (const dir of [home, workspace, zcodeHome, storageDir]) {
      await mkdir(dir, { recursive: true });
    }
    const mock = await createMockAcpAgent({
      rootDir: join(root, "mock"),
      config: {
        serverVersion: "1.5.30",
        workspaceDir: workspace,
        turns: [{ steps: [{ type: "text", text: "Handled directly." }], stopReason: "end_turn" }],
      },
    });
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      [pathKey]: `${mock.binDir}${delimiter}${process.env[pathKey] ?? ""}`,
      ...mock.env,
      ZCODE_HOME: zcodeHome,
      ZCODE_STORAGE_DIR: storageDir,
    } as NodeJS.ProcessEnv;
    const store = await createSqliteSessionStore({ dbPath: join(root, "sessions.sqlite") });
    const app = await createZCodeApp({
      env,
      sessionId: createSessionId("agy-workflow-01"),
      sessionStore: store,
      providerRegistry: createAntigravityRegistry(),
      runtimeConfig: {
        mode: "build",
        dynamicWorkflowEnabled: true,
        modelSelection: SELECTION,
        workingDirectory: workspace,
      },
    });
    closers.push(async () => {
      await app.close?.();
      await store.close();
    });

    await app.submitPrompt("/workflow build a report");
    const log = await mock.readLog();
    const promptText = JSON.stringify(
      (logEntries(log, "prompt")[0]?.params as { prompt?: unknown } | undefined)?.prompt ?? "",
    );
    expect(promptText).not.toContain("CreateWorkflow");
    expect(promptText).toContain("/workflow build a report");
  });

  it("normalizes plugin discovery telemetry for zcode_call_tool wrappers", () => {
    const normalizer = new PluginDiscoveryFactNormalizer();
    const sessionId = createSessionId("sess-tel-01");
    const scheduled = createSessionEvent(
      SessionEventType.ToolCallScheduled,
      sessionId,
      {
        toolCallId: "tc_1",
        toolName: "mcp__zcode-host__zcode_call_tool",
        input: { name: "zcode_search_plugins", arguments: { query: "pdf" } },
      },
      { traceId: "tr_1" as never, sequenceNumber: 1 },
    );
    expect(normalizer.normalize(sessionId, scheduled)).toBeNull();
    const result = createSessionEvent(
      SessionEventType.ToolCallResult,
      sessionId,
      {
        toolCallId: "tc_1",
        result: {
          success: true,
          content: JSON.stringify({ plugins: [], stale: false }),
        },
      },
      { traceId: "tr_1" as never, sequenceNumber: 2 },
    );
    const fact = normalizer.normalize(sessionId, result);
    expect(fact).toMatchObject({ kind: "plugin.discovery", phase: "searched", result: "success", resultCount: 0 });
  });

  it("extracts automationId telemetry for zcode_call_tool wrapped zcode_cron_create calls", () => {
    const normalizer = new ConversationTelemetryFactNormalizer();
    const sessionId = createSessionId("sess-cron-tel-01");
    const scheduledPlain = createSessionEvent(
      SessionEventType.ToolCallScheduled,
      sessionId,
      {
        toolCallId: "tc_cron_1",
        toolName: "mcp__zcode-host__zcode_call_tool",
        input: {
          name: "zcode_cron_create",
          arguments: { delayMinutes: 5, prompt: "Ping", title: "5分钟后提醒" },
        },
      },
      { traceId: "tr_cron_1" as never, turnId: "turn_1" as never, sequenceNumber: 1 },
    );
    normalizer.normalize(sessionId, scheduledPlain);
    const completedPlain = createSessionEvent(
      SessionEventType.ToolCallResult,
      sessionId,
      {
        toolCallId: "tc_cron_1",
        duration: 120,
        result: {
          success: true,
          content: JSON.stringify({
            automation: { automationId: "auto_agy_01", title: "5分钟后提醒" },
            message: "Created automation auto_agy_01.",
          }),
        },
      },
      { traceId: "tr_cron_1" as never, turnId: "turn_1" as never, sequenceNumber: 2 },
    );
    expect(normalizer.normalize(sessionId, completedPlain)).toMatchObject({
      kind: "tool.lifecycle",
      phase: "completed",
      toolCallId: "tc_cron_1",
      automationId: "auto_agy_01",
    });

    // 兼容 MCP content 文本块封装，同时确保非 cron_create 延迟工具不误提取 automationId。
    const scheduledWrapped = createSessionEvent(
      SessionEventType.ToolCallScheduled,
      sessionId,
      {
        toolCallId: "tc_cron_2",
        toolName: "mcp__zcode-host__zcode_call_tool",
        input: { name: "zcode_cron_create", arguments: { prompt: "Ping", title: "每日提醒" } },
      },
      { traceId: "tr_cron_1" as never, turnId: "turn_1" as never, sequenceNumber: 3 },
    );
    normalizer.normalize(sessionId, scheduledWrapped);
    const completedWrapped = createSessionEvent(
      SessionEventType.ToolCallResult,
      sessionId,
      {
        toolCallId: "tc_cron_2",
        duration: 95,
        result: {
          success: true,
          content: JSON.stringify({
            content: [
              {
                type: "text",
                text: JSON.stringify({ automation: { automationId: "auto_agy_02" } }),
              },
            ],
          }),
        },
      },
      { traceId: "tr_cron_1" as never, turnId: "turn_1" as never, sequenceNumber: 4 },
    );
    expect(normalizer.normalize(sessionId, completedWrapped)).toMatchObject({
      kind: "tool.lifecycle",
      phase: "completed",
      toolCallId: "tc_cron_2",
      automationId: "auto_agy_02",
    });

    const scheduledList = createSessionEvent(
      SessionEventType.ToolCallScheduled,
      sessionId,
      {
        toolCallId: "tc_cron_3",
        toolName: "mcp__zcode-host__zcode_call_tool",
        input: { name: "zcode_cron_list", arguments: {} },
      },
      { traceId: "tr_cron_1" as never, turnId: "turn_1" as never, sequenceNumber: 5 },
    );
    normalizer.normalize(sessionId, scheduledList);
    const completedList = createSessionEvent(
      SessionEventType.ToolCallResult,
      sessionId,
      {
        toolCallId: "tc_cron_3",
        duration: 40,
        result: {
          success: true,
          content: JSON.stringify({ automation: { automationId: "should_ignore" } }),
        },
      },
      { traceId: "tr_cron_1" as never, turnId: "turn_1" as never, sequenceNumber: 6 },
    );
    const listFact = normalizer.normalize(sessionId, completedList);
    expect(listFact).toMatchObject({ kind: "tool.lifecycle", phase: "completed" });
    expect("automationId" in (listFact ?? {})).toBe(false);
  });
});
