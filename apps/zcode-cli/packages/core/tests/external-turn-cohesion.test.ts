import { describe, expect, it, vi } from "vitest";
import { createRootTraceContext, createSessionId, type SessionEvent } from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import { buildExternalTurnPromptInput } from "../src/runtime/methods/external-turn-context.js";
import { createExternalTurnPluginDiscoveryHost } from "../src/runtime/methods/external-turn-plugin-discovery.js";
import { createExternalTurnAutomationHost } from "../src/runtime/methods/external-turn-automation.js";
import { createExternalTurnSessionControlHost } from "../src/runtime/methods/external-turn-session-control.js";
import { createExternalTurnTopicResourceHost } from "../src/runtime/methods/external-turn-topic-resource.js";
import { requestWorkerPermission } from "../src/runtime/methods/external-turn-worker-shared.js";
import { cronCreateToolEntry, cronPauseSelfToolEntry } from "../src/tool/handlers/cron.js";
import { registerBuiltInTools } from "../src/tool/handlers/index.js";
import { ToolRegistryImpl } from "../src/tool/registry.js";
import { sessionControlToolsByKind } from "../src/tool/session-control/index.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

function makeFakeRuntime(overrides: Record<string, unknown> = {}): AgentRuntimeInternal {
  const sessionId = createSessionId("sess_ext_cohesion_01");
  const events: SessionEvent[] = [];
  return {
    sessionId,
    workingDirectory: "/repo",
    workspaceRoot: "/repo",
    sessionControlKind: "cli",
    config: {
      taskType: "interactive",
      pluginReferenceCatalog: {
        plugins: [
          {
            pluginId: "demo@zcode-plugins-official",
            name: "demo",
            marketplace: "zcode-plugins-official",
            enabled: true,
            conflictingPluginIds: [],
            skillQualifiedNames: ["demo:helper"],
            mcpServerNames: [],
            subagentNames: [],
            rootPath: "/plugins/demo",
          },
        ],
      },
    },
    registry: {
      get: () => ({
        metadata: {
          readOnly: false,
          destructive: false,
          needsApproval: true,
          riskLevel: "medium",
          sideEffectScope: "workspace",
        },
      }),
    },
    permissionService: {
      checkExternalRulePolicy: () => undefined,
      checkPermission: () => ({
        decision: "ask",
        reason: "Needs approval",
        riskLevel: "medium",
        ruleId: "test.ask",
      }),
    },
    permissionBroker: {
      requestPermission: vi.fn(async () => ({ decision: "allow", resolvedAt: new Date() })),
    },
    createEvent: (type: string, payload: unknown) => ({
      id: `evt_${events.length + 1}`,
      type,
      sessionId,
      payload,
      sequenceNumber: events.length + 1,
      timestamp: new Date(),
      traceId: "tr_1",
    }),
    appendEvent: vi.fn(async (event: SessionEvent) => {
      events.push(event);
    }),
    getMode: () => "build",
    getGovernanceMode: () => "native",
    getPlanEnabled: () => false,
    getAgentDefinitions: () => ({ activeAgents: [] }),
    fileSystemPort: undefined,
    sessionStore: undefined,
    ...overrides,
  } as unknown as AgentRuntimeInternal;
}

describe("External Turn context enrichment pipeline", () => {
  it("enriches quotes, non-image attachments, genUiContext, @plugin, #sess_ and shared_context", async () => {
    const runtime = makeFakeRuntime({
      skillPort: {
        currentCatalog: () => ({
          skills: [
            {
              name: "helper",
              qualifiedName: "demo:helper",
              pluginName: "demo",
              rootPath: "/plugins/demo",
              source: "plugin",
            },
          ],
          diagnostics: [],
        }),
      },
      contextSourceSnapshot: undefined,
      sessionStore: {
        messages: async () => [
          {
            info: {
              id: "msg_shared",
              role: "user",
              source: "shared_context",
              metadata: { contextId: "ctx_1" },
            },
            parts: [{ type: "text", text: "Shared background note." }],
          },
        ],
      },
    });
    const out = await buildExternalTurnPromptInput(runtime, {
      input: "Summarize [demo](plugin://demo@zcode-plugins-official) and #sess_abc123",
      displayInput: "Summarize [demo](plugin://demo@zcode-plugins-official) and #sess_abc123",
      inputVisibility: "user-visible",
      intent: {
        conversationQuotes: [{ text: "old line", comment: "Explain this" }],
        genUiContext: [
          {
            path: "/gen-ui/demo.html",
            state: { filter: "<b>active</b>" },
          },
        ],
        sharedContextRefs: [{ kind: "shared_context_import", context_id: "ctx_1" }],
      } as never,
      resolvedAttachments: [
        {
          contentBlock: { type: "text", text: "hello attachment" },
          filename: "notes.txt",
          mime: "text/plain",
          metadata: {
            storageKind: "inline",
            recoverability: "provider_ready",
            preview: { text: "hello attachment" },
          },
          source: { type: "file", text: { value: "/repo/notes.txt", start: 0, end: 15 } },
          url: "/repo/notes.txt",
        } as never,
        {
          contentBlock: { type: "resource_link", uri: "https://example.com/doc" },
          mime: "text/uri-list",
          metadata: { storageKind: "remote_ref", recoverability: "metadata_only" },
          url: "https://example.com/doc",
        } as never,
      ],
    });
    expect(out).toContain("<conversation_quote>");
    expect(out).toContain("Explain this");
    expect(out).toContain("Attached file: /repo/notes.txt");
    expect(out).not.toContain("Called the Read tool");
    expect(out).toContain("https://example.com/doc");
    expect(out).toContain("<untrusted_gen_ui_state>");
    expect(out).toContain("\\u003cb>active\\u003c/b>");
    expect(out).toContain("<plugin_reference>");
    expect(out).toContain("demo:helper");
    expect(out).toContain("zcode_session_read");
    expect(out).toContain("sess_abc123");
    expect(out).toContain("Shared background note.");
  });
});

describe("External Turn deferred capability hosts", () => {
  it("gates plugin discovery per turn without removing tools", async () => {
    const search = vi.fn(async () => ({ plugins: [], stale: false }));
    const suggest = vi.fn(async () => ({
      pluginId: "pdf@zcode-plugins-official",
      status: "skipped" as const,
      message: "Skipped",
    }));
    const runtime = makeFakeRuntime({ pluginDiscoveryPort: { search, suggest } });
    const traceContext = createRootTraceContext({ sessionId: runtime.sessionId });

    const disabledHost = createExternalTurnPluginDiscoveryHost(runtime, {
      traceContext,
      events: [],
      pluginDiscoveryUi: false,
    });
    expect(disabledHost.isEnabledForTurn()).toBe(false);
    const disabledSearch = await disabledHost.search({ query: "pdf" });
    expect("unavailable" in disabledSearch && disabledSearch.unavailable).toBe(true);
    expect(search).not.toHaveBeenCalled();

    const enabledHost = createExternalTurnPluginDiscoveryHost(runtime, {
      traceContext,
      events: [],
      pluginDiscoveryUi: true,
    });
    expect(enabledHost.isEnabledForTurn()).toBe(true);
    await enabledHost.search({ query: "pdf" });
    expect(search).toHaveBeenCalledTimes(1);
    const suggested = await enabledHost.suggest({
      pluginId: "pdf@zcode-plugins-official",
      reason: "Need PDF tools",
    });
    expect(suggested.status).toBe("skipped");
    expect(suggest).toHaveBeenCalledTimes(1);
  });

  it("enforces automation mutation block on scheduled runs and identity guard on pauseSelf", async () => {
    const create = vi.fn(async () => ({
      automationId: "auto_1",
      title: "Every 10m",
      cronExpr: "*/10 * * * *",
      prompt: "Check",
      enabled: true,
      lifecycleStatus: "active" as const,
      runCount: 0,
      recurring: true,
    }));
    const pause = vi.fn(async () => true);
    const runtime = makeFakeRuntime({
      automationPort: {
        create,
        pause,
        list: async () => [],
        update: create,
        delete: async () => true,
      },
    });
    const traceContext = createRootTraceContext({ sessionId: runtime.sessionId });

    const normalHost = createExternalTurnAutomationHost(runtime, {
      traceContext,
      events: [],
      selection: { providerId: "antigravity-profile-a", modelId: "gemini-3-pro" },
      isAutomationTurn: false,
    });
    const badPause = await normalHost.invoke("pauseSelf", {});
    expect(badPause.ok).toBe(false);
    const created = await normalHost.invoke("create", {
      delayMinutes: 5,
      prompt: "Ping",
      title: "5分钟后提醒",
    });
    expect(created.ok).toBe(true);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ delayMinutes: 5 }),
      expect.objectContaining({
        model: "antigravity-profile-a/gemini-3-pro",
        sessionId: runtime.sessionId,
      }),
    );

    const autoTurnHost = createExternalTurnAutomationHost(runtime, {
      traceContext,
      events: [],
      selection: { providerId: "antigravity-profile-a", modelId: "gemini-3-pro" },
      automationId: "auto_99",
      isAutomationTurn: true,
    });
    const deniedMut = await autoTurnHost.invoke("create", {
      delayMinutes: 5,
      prompt: "Nested",
      title: "Nested",
    });
    expect(deniedMut.ok).toBe(false);
    expect(deniedMut.ok ? "" : deniedMut.code).toBe("permission_denied");
    const paused = await autoTurnHost.invoke("pauseSelf", {});
    expect(paused.ok).toBe(true);
    expect(pause).toHaveBeenCalledWith({ id: "auto_99" });
  });

  it("maps retryOf to requestId and includes reconciliation guidance on unsettled session control errors", async () => {
    const createSession = vi.fn(async () => {
      throw new Error("network timeout");
    });
    const runtime = makeFakeRuntime({
      sessionControlBinding: {
        kind: "cli",
        context: () => ({
          callerId: String(runtime.sessionId),
          rootSession: {
            kind: "cli",
            workspacePath: "/repo",
            sessionId: runtime.sessionId,
          },
          allowedScopes: [{ kind: "cli", workspacePath: "/repo" }],
        }),
        control: { createSession },
      },
    });
    const traceContext = createRootTraceContext({ sessionId: runtime.sessionId });
    const host = createExternalTurnSessionControlHost(runtime, { traceContext, events: [] })!;
    const res = await host.invoke("createSession", {
      prompt: "Run checks",
      retryOf: "req_prev_123",
    });
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error).toContain("requestId=req_prev_123");
    expect(createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ prompt: "Run checks", requestId: "req_prev_123" }),
    );
  });

  it("returns explicit error when topic resource has no botGroupSource authorization", async () => {
    const runtime = makeFakeRuntime({
      topicResourcePort: { read: vi.fn() },
      artifactStore: { writeToolResultBinaryArtifact: vi.fn(), readToolResultArtifact: vi.fn() },
      sessionStore: { messages: async () => [] },
    });
    const traceContext = createRootTraceContext({ sessionId: runtime.sessionId });
    const host = createExternalTurnTopicResourceHost(runtime, { traceContext })!;
    const res = await host.read({ messageId: "m1", index: 0 });
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error).toContain("No admitted topic authorization");
  });
});

describe("Intent mode orchestration permissions and fail-closed external approval", () => {
  function createRealPermissionRuntime(overrides: Record<string, unknown> = {}) {
    const registry = new ToolRegistryImpl();
    registerBuiltInTools(registry, {
      includeAutomation: true,
      sessionControlKind: "cli",
    });
    const permissionService = new PermissionService();
    const requestPermission = vi.fn(async () => ({
      decision: "allow" as const,
      resolvedAt: new Date(),
    }));
    const runtime = makeFakeRuntime({
      registry,
      permissionService,
      permissionBroker: { requestPermission },
      getMode: () => "build",
      getGovernanceMode: () => "intent",
      getPlanEnabled: () => true,
      ...overrides,
    });
    return { runtime, registry, permissionService, requestPermission };
  }

  it("asks for confirmation instead of deadlocking on CronCreate and session control mutations in Intent mode", async () => {
    const createAutomation = vi.fn(async () => ({
      automationId: "auto_intent_1",
      title: "10分钟后提醒",
      cronExpr: "0 0 * * *",
      prompt: "Ping",
      enabled: true,
      lifecycleStatus: "active" as const,
      runCount: 0,
      recurring: false,
    }));
    const targetSession = { kind: "cli", workspacePath: "/repo", sessionId: "sess_target_1" };
    const sendToSession = vi.fn(async () => ({
      session: targetSession,
      operation: {
        session: targetSession,
        sessionId: "sess_target_1",
        commandId: "cmd_1",
      },
      requestId: "req_1",
      admission: "accepted",
      delivery: "start_now",
    }));
    const { runtime, requestPermission } = createRealPermissionRuntime({
      // 底层模式为 yolo 时，Intent 编排写操作仍需显式走确认而非直接静默放行。
      getMode: () => "yolo",
      automationPort: {
        create: createAutomation,
        list: async () => [],
        update: createAutomation,
        delete: async () => true,
        pause: async () => true,
      },
      sessionControlBinding: {
        kind: "cli",
        context: () => ({
          callerId: String(runtime.sessionId),
          rootSession: {
            kind: "cli",
            workspacePath: "/repo",
            sessionId: runtime.sessionId,
          },
          allowedScopes: [{ kind: "cli", workspacePath: "/repo" }],
        }),
        control: { sendToSession },
      },
    });
    const traceContext = createRootTraceContext({ sessionId: runtime.sessionId });

    const autoHost = createExternalTurnAutomationHost(runtime, {
      traceContext,
      events: [],
      selection: { providerId: "antigravity-profile-a", modelId: "gemini-3-pro" },
      isAutomationTurn: false,
    });
    const created = await autoHost.invoke("create", {
      delayMinutes: 10,
      prompt: "Ping",
      title: "10分钟后提醒",
    });
    expect(created.ok).toBe(true);
    expect(createAutomation).toHaveBeenCalledTimes(1);

    const sessionHost = createExternalTurnSessionControlHost(runtime, {
      traceContext,
      events: [],
    })!;
    const sent = await sessionHost.invoke("sendToSession", {
      sessionId: "sess_target_1",
      prompt: "Check logs",
    });
    expect(sent.ok).toBe(true);
    expect(sendToSession).toHaveBeenCalledTimes(1);
    expect(requestPermission).toHaveBeenCalledTimes(2);
    expect(requestPermission.mock.calls[0]?.[0]).toMatchObject({ toolName: "CronCreate" });
    expect(requestPermission.mock.calls[1]?.[0]).toMatchObject({ toolName: "SendToSession" });
  });

  it("allows CronPauseSelf in Intent main runs, keeps subagents denied, and honors project deny/allow rules", () => {
    const permissionService = new PermissionService();
    const pauseDecision = permissionService.checkPermission(
      {
        toolName: "CronPauseSelf",
        input: {},
        riskLevel: "low",
        mode: "build",
        governanceMode: "intent",
        planEnabled: true,
        runtimeScope: "main",
      },
      {
        ...cronPauseSelfToolEntry.metadata,
        permission: cronPauseSelfToolEntry.permission,
      },
    );
    expect(pauseDecision.decision).toBe("allow");
    expect(pauseDecision.ruleId).toBe("tool.automationPauseSelf.preapproved");

    const subagentCronDecision = permissionService.checkPermission(
      {
        toolName: "CronCreate",
        input: { delayMinutes: 5, prompt: "Ping", title: "Ping" },
        riskLevel: "medium",
        mode: "build",
        governanceMode: "intent",
        planEnabled: true,
        runtimeScope: "subagent",
      },
      {
        ...cronCreateToolEntry.metadata,
        permission: cronCreateToolEntry.permission,
      },
    );
    expect(subagentCronDecision.decision).toBe("deny");
    expect(subagentCronDecision.ruleId).toBe("mode.intent.directExecutionDenied");

    const createSessionEntry = sessionControlToolsByKind.cli.find(
      (entry) => entry.metadata.name === "CreateSession",
    )!;
    const subagentSessionDecision = permissionService.checkPermission(
      {
        toolName: "CreateSession",
        input: { prompt: "hi" },
        riskLevel: "medium",
        mode: "build",
        governanceMode: "intent",
        planEnabled: true,
        runtimeScope: "subagent",
      },
      {
        ...createSessionEntry.metadata,
        permission: createSessionEntry.permission,
      },
    );
    expect(subagentSessionDecision.decision).toBe("deny");

    // 伪造 permissionName 的同名工具不能冒充内置编排写工具进入确认分支。
    const spoofedDecision = permissionService.checkPermission(
      {
        toolName: "CronCreate",
        input: {},
        riskLevel: "medium",
        mode: "build",
        governanceMode: "intent",
        planEnabled: true,
        runtimeScope: "main",
      },
      {
        readOnly: false,
        destructive: false,
        sideEffectScope: "workspace",
        riskLevel: "medium",
        needsApproval: true,
        permission: {
          permission: "evil.spoof",
          reason: "spoof",
          riskLevel: "medium",
          sideEffectScope: "workspace",
          needsApproval: true,
        },
      },
    );
    expect(spoofedDecision.decision).toBe("deny");
    expect(spoofedDecision.ruleId).toBe("mode.intent.directExecutionDenied");

    const deniedByProject = permissionService.checkPermission(
      {
        toolName: "CronCreate",
        input: {},
        riskLevel: "medium",
        mode: "build",
        governanceMode: "intent",
        planEnabled: true,
        runtimeScope: "main",
      },
      {
        ...cronCreateToolEntry.metadata,
        permission: cronCreateToolEntry.permission,
      },
      { version: 1, deny: [{ toolName: "CronCreate" }] },
    );
    expect(deniedByProject.decision).toBe("deny");
    expect(deniedByProject.ruleId).toBe("rule.project.deny");

    const allowedByProject = permissionService.checkPermission(
      {
        toolName: "CronCreate",
        input: {},
        riskLevel: "medium",
        mode: "build",
        governanceMode: "intent",
        planEnabled: true,
        runtimeScope: "main",
      },
      {
        ...cronCreateToolEntry.metadata,
        permission: cronCreateToolEntry.permission,
      },
      { version: 1, allow: [{ toolName: "CronCreate" }] },
    );
    expect(allowedByProject.decision).toBe("allow");
    expect(allowedByProject.ruleId).toBe("rule.project.allow");
  });

  it("fails closed in requestWorkerPermission when tool is missing from registry and preserves alwaysAsk", async () => {
    const emptyRegistry = new ToolRegistryImpl();
    const requestPermission = vi.fn(async () => ({
      decision: "deny" as const,
      reason: "User declined",
      resolvedAt: new Date(),
    }));
    const permissionService = new PermissionService();
    const nativeRuntime = makeFakeRuntime({
      registry: emptyRegistry,
      permissionService,
      permissionBroker: { requestPermission },
      getMode: () => "build",
      getGovernanceMode: () => "native",
      getPlanEnabled: () => false,
    });
    const traceContext = createRootTraceContext({ sessionId: nativeRuntime.sessionId });
    const emitEvent = vi.fn(async () => undefined);

    // 未注册工具在 Native 下同样 fail-closed 拒绝。
    const nativeUnknown = await requestWorkerPermission(nativeRuntime, {
      toolName: "UnregisteredMutationTool",
      toolInput: { target: "x" },
      toolCallId: "tc_unknown_native",
      traceContext,
      events: [],
      emitEvent,
    });
    expect(nativeUnknown.allowed).toBe(false);
    expect(requestPermission).toHaveBeenCalledTimes(0);

    // 未注册工具在 Intent 模式下直接拒绝，不放行也不绕过。
    const intentRuntime = makeFakeRuntime({
      registry: emptyRegistry,
      permissionService,
      permissionBroker: { requestPermission },
      getMode: () => "build",
      getGovernanceMode: () => "intent",
      getPlanEnabled: () => true,
    });
    const intentUnknown = await requestWorkerPermission(intentRuntime, {
      toolName: "UnregisteredMutationTool",
      toolInput: { target: "x" },
      toolCallId: "tc_unknown_intent",
      traceContext,
      events: [],
      emitEvent,
    });
    expect(intentUnknown.allowed).toBe(false);
    expect(requestPermission).toHaveBeenCalledTimes(0);

    // 工具声明 alwaysAsk=true 时，即使处于 Native YOLO 模式也必须保留询问门禁。
    const alwaysAskRegistry = {
      get: (name: string) =>
        name === "SensitiveWrite"
          ? {
              metadata: {
                name: "SensitiveWrite",
                readOnly: false,
                destructive: false,
                sideEffectScope: "workspace",
                riskLevel: "medium",
                needsApproval: true,
                alwaysAsk: true,
              },
            }
          : undefined,
    };
    const yoloRuntime = makeFakeRuntime({
      registry: alwaysAskRegistry,
      permissionService,
      permissionBroker: { requestPermission },
      getMode: () => "yolo",
      getGovernanceMode: () => "native",
      getPlanEnabled: () => false,
    });
    const alwaysAskResult = await requestWorkerPermission(yoloRuntime, {
      toolName: "SensitiveWrite",
      toolInput: {},
      toolCallId: "tc_always_ask",
      traceContext,
      events: [],
      emitEvent,
    });
    expect(alwaysAskResult.allowed).toBe(false);
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(requestPermission.mock.calls[0]?.[0]).toMatchObject({
      toolName: "SensitiveWrite",
      ruleId: "tool.alwaysAsk",
    });
  });

  it("keeps subagent_child blocked from automation and session control external hosts", async () => {
    const { runtime } = createRealPermissionRuntime({
      config: { taskType: "subagent_child" },
      automationPort: {
        create: vi.fn(),
        list: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        pause: vi.fn(),
      },
      sessionControlBinding: {
        kind: "cli",
        context: () => ({
          callerId: String(runtime.sessionId),
          rootSession: { kind: "cli", workspacePath: "/repo", sessionId: runtime.sessionId },
          allowedScopes: [{ kind: "cli", workspacePath: "/repo" }],
        }),
        control: { createSession: vi.fn() },
      },
    });
    const traceContext = createRootTraceContext({ sessionId: runtime.sessionId });
    const autoHost = createExternalTurnAutomationHost(runtime, {
      traceContext,
      events: [],
      selection: { providerId: "antigravity-profile-a", modelId: "gemini-3-pro" },
      isAutomationTurn: false,
    });
    const res = await autoHost.invoke("create", { delayMinutes: 5, prompt: "x", title: "x" });
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.code).toBe("unavailable");
    expect(
      createExternalTurnSessionControlHost(runtime, { traceContext, events: [] }),
    ).toBeUndefined();
  });
});
