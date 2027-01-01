import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createRootTraceContext,
  type ExternalTurnExecutionRequest,
  type SessionEvent,
  createSessionId,
  type ExternalTurnExecutorPort,
  type ModelCatalogEntry,
  type ModelSelection,
} from "@zcode/contracts";
import { createNodeFileSystemAdapter } from "../../adapters/src/fs/index.js";
import { createManualPermissionBroker } from "../src/permission/broker.js";
import {
  addRuntimePendingContinuationDocEditGrant,
  consumeRuntimePendingContinuationDocEditGrants,
  isRuntimeIntentTaskDocEditContinuationAuthorized,
} from "../src/runtime/execution-state.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createExternalTurnDocEditHost } from "../src/runtime/methods/doc-edit.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";

const AGY_SELECTION: ModelSelection = {
  providerId: "antigravity-test-acct",
  modelId: "gemini-3-pro",
};

function agyCatalogEntry(): ModelCatalogEntry {
  return {
    providerId: AGY_SELECTION.providerId,
    modelId: AGY_SELECTION.modelId,
    providerApiType: "antigravity-acp",
    reasoningLevels: ["low", "high"],
    defaultReasoningLevel: "high",
    contextWindow: 1_000_000,
    current: true,
  } as ModelCatalogEntry;
}

async function runWithExecutor(options: {
  input: string;
  browserAmbientContext?: { tabCount: number; currentUrl?: string };
  inputOrigin?: "desktop" | "mobile";
  inputSource?: "background_task";
  clientId?: string;
}) {
  const sessionId = createSessionId("external-turn-ambient");
  const inputs: string[] = [];
  const executor: ExternalTurnExecutorPort = {
    supportsSelection: (selection: ModelSelection) =>
      selection.providerId === AGY_SELECTION.providerId,
    executeTurn: async (request) => {
      inputs.push(request.input);
      return {
        response: "I see the page at localhost:5173.",
        stopReason: "end_turn",
        toolCallCount: 0,
      };
    },
  } as unknown as ExternalTurnExecutorPort;

  const store = createRecordingMessageStore();
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      modelSelection: AGY_SELECTION,
      titleGeneration: { enabled: false },
      compact: { enabled: false },
      mode: "build",
      systemPrompt: "You are a test agent.",
      workingDirectory: "/tmp/zcode-external-ambient-test",
    },
    {
      eventStore: createTestSessionEventStore(),
      sessionStore: store as never,
      externalTurnExecutor: executor,
      modelCatalogPort: {
        listModels: () => [agyCatalogEntry()],
      } as never,
      permissionBroker: {
        requestPermission: async () => ({ decision: "allow" as const }),
      },
    },
  );

  try {
    await runtime.executeTurn(options.input, undefined, {
      displayInput: options.input,
      ...(options.browserAmbientContext
        ? { browserAmbientContext: options.browserAmbientContext }
        : {}),
      ...(options.inputSource ? { inputSource: options.inputSource } : {}),
      intent: {
        ...(options.inputOrigin ? { inputOrigin: options.inputOrigin } : {}),
        ...(options.clientId ? { clientId: options.clientId } : {}),
      } as never,
    });
  } finally {
    runtime.beginShutdown();
  }

  const persistedUserTexts = store.savedParts
    .filter((part) => part.type === "text")
    .map((part) => String(part.text));
  return { executorInputs: inputs, persistedUserTexts };
}

describe("runExternalTurn ambient in-app-browser-context injection (Ticket 05 §2.1)", () => {
  it("injects <in-app-browser-context> with URL and design mode for desktop input while persisting only raw displayInput", async () => {
    const result = await runWithExecutor({
      input: "这个页面标题是什么",
      browserAmbientContext: { tabCount: 2, currentUrl: "http://localhost:5173/" },
      inputOrigin: "desktop",
    });

    expect(result.executorInputs).toHaveLength(1);
    const modelInput = result.executorInputs[0]!;
    expect(modelInput).toContain('<in-app-browser-context source="ambient-ui-state">');
    expect(modelInput).toContain("- The user has the in-app browser open with 2 tabs.");
    expect(modelInput).toContain("- Current URL: http://localhost:5173/");
    expect(modelInput).toContain("- Design mode: available.");
    expect(modelInput).toContain("## My request for ZCode:\n这个页面标题是什么");

    // 落库 UI 历史里绝不出现 ambient 块，只保留原话。
    expect(result.persistedUserTexts).toContain("这个页面标题是什么");
    for (const text of result.persistedUserTexts) {
      expect(text).not.toContain("<in-app-browser-context");
    }
  });

  it("omits design mode for mobile origin and skips ambient for background_task wake prompts", async () => {
    const mobile = await runWithExecutor({
      input: "看手机页面",
      browserAmbientContext: { tabCount: 1, currentUrl: "http://127.0.0.1:3000/" },
      inputOrigin: "mobile",
    });
    expect(mobile.executorInputs[0]).toContain("<in-app-browser-context");
    expect(mobile.executorInputs[0]).not.toContain("Design mode");

    const bot = await runWithExecutor({
      input: "bot 输入",
      browserAmbientContext: { tabCount: 1, currentUrl: "http://127.0.0.1:3000/" },
      inputOrigin: "desktop",
      clientId: "bot:feishu-bot-1:oc_group:ou_sender",
    });
    expect(bot.executorInputs[0]).toContain("<in-app-browser-context");
    expect(bot.executorInputs[0]).not.toContain("Design mode");

    const wake = await runWithExecutor({
      input:
        "<task-notification><task-id>w1</task-id><status>completed</status><summary>ok</summary><result>done</result></task-notification>",
      browserAmbientContext: { tabCount: 1, currentUrl: "http://localhost:5173/" },
      inputOrigin: "desktop",
      inputSource: "background_task",
    });
    expect(wake.executorInputs[0]).not.toContain("<in-app-browser-context");
    expect(wake.executorInputs[0]).toContain("[Subagent hand-back]");
  });
});

describe("external document approval and its background continuation", () => {
  const workspaces: string[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(
      workspaces.splice(0).map((workspace) => rm(workspace, { force: true, recursive: true })),
    );
  });

  async function setup() {
    const workspace = await mkdtemp(join(tmpdir(), "zcode-deferred-doc-"));
    workspaces.push(workspace);
    await writeFile(join(workspace, "old.md"), "old");
    const recordingStore = createRecordingMessageStore();
    const store = {
      ...recordingStore,
      // 修复原因：doc-edit 会在发卡前按 failClosed 读取项目 deny 规则；
      // 原测试桩缺失 getProjectPermission 会抛错并提前返回 rejected，导致 open() 永远等不到 PermissionRequested 事件而整组超时。
      getProjectPermission: async () => null,
      setRevert: ({ sessionID, revert }: { sessionID: string; revert: unknown }) =>
        recordingStore.updateSession({ id: sessionID, revert }),
    };
    const broker = createManualPermissionBroker();
    const sessionId = createSessionId("deferred-doc");
    const traceContext = createRootTraceContext({ sessionId });
    const grants: string[][] = [];
    const executeTurn = vi.fn(async (_request: ExternalTurnExecutionRequest) => {
      grants.push([...runtime.getIntentApprovedDocPaths()]);
      return { response: "done", stopReason: "end_turn" as const, toolCallCount: 0 };
    });
    const config = {
      modelSelection: AGY_SELECTION,
      governanceMode: "intent" as const,
      titleGeneration: { enabled: false },
      compact: { enabled: false },
      workingDirectory: workspace,
      externalApprovalSyncTimeoutMs: 10,
      permissionTimeoutMs: 20,
    };
    const runtime = createTestAgentRuntime(sessionId, config, {
      eventStore: createTestSessionEventStore(),
      sessionStore: store as never,
      permissionBroker: broker,
      fileSystemPort: createNodeFileSystemAdapter(),
      externalTurnExecutor: { supportsSelection: () => true, executeTurn },
      modelCatalogPort: { listModels: () => [agyCatalogEntry()] } as never,
    });
    const internal = runtime as unknown as AgentRuntimeInternal;
    const turn = new AbortController();
    const http = new AbortController();
    const host = createExternalTurnDocEditHost(internal, {
      traceContext,
      abortSignal: turn.signal,
    });
    const request = () =>
      host.requestDocEdit(
        {
          reason: "Refresh the documentation",
          files: [
            { path: "new.md", operation: "upsert", summary: "Write the replacement" },
            { path: "old.md", operation: "delete", summary: "Remove the old page" },
          ],
        },
        { signal: http.signal },
      );
    const seen = (eventType: SessionEventType) => {
      const ready = Promise.withResolvers<SessionEvent>();
      const off = runtime.subscribeEvents({
        onSessionEvent(event) {
          if (event.type === eventType) {
            off();
            ready.resolve(event);
          }
        },
      });
      return ready.promise;
    };
    const open = async () => {
      const knownRequests = new Set(
        broker.listPendingRequests().map((request) => request.requestId),
      );
      const requested = seen(SessionEventType.PermissionRequested);
      const result = request();
      await requested;
      const added = broker
        .listPendingRequests()
        .find((request) => !knownRequests.has(request.requestId));
      return { result, requestId: added!.requestId };
    };
    const handoff = async () => {
      const { result, requestId } = await open();
      await vi.advanceTimersByTimeAsync(10);
      expect(await Promise.race([result, Promise.resolve(null)])).toMatchObject({
        status: "awaiting_user_approval",
        requestId,
      });
      return requestId;
    };
    return {
      broker,
      executeTurn,
      grants,
      handoff,
      http,
      internal,
      open,
      request,
      runtime,
      seen,
      store,
      traceContext,
      turn,
      workspace,
    };
  }

  it.each(["http", "turn"] as const)(
    "withdraws the card on %s cancellation before handoff",
    async (source) => {
      const fixture = await setup();
      vi.useFakeTimers();
      const resolved = fixture.seen(SessionEventType.PermissionResolved);
      const { result, requestId } = await fixture.open();
      fixture[source].abort();
      expect(await result).toMatchObject({ status: "denied" });
      expect(await resolved).toMatchObject({ payload: { requestId, decision: "deny" } });
      expect(fixture.broker.resolvePermission(requestId, { decision: "allow" })).toBe(false);
      expect(await fixture.request()).toMatchObject({ status: "denied" });
      expect(fixture.broker.listPendingRequests()).toHaveLength(0);
    },
  );

  it.each(["allow", "deny"] as const)(
    "returns an in-window %s without a wake",
    async (decision) => {
      const fixture = await setup();
      vi.useFakeTimers();
      const { result, requestId } = await fixture.open();
      expect(fixture.broker.resolvePermission(requestId, { decision })).toBe(true);
      expect(await result).toMatchObject({ status: decision === "allow" ? "approved" : "denied" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fixture.executeTurn).not.toHaveBeenCalled();
    },
  );

  it("deletes selected documents and automatically wakes exactly one authorized background turn", async () => {
    const fixture = await setup();
    vi.useFakeTimers();
    const requestId = await fixture.handoff();
    const otherRequestId = await fixture.handoff();
    fixture.http.abort();
    fixture.turn.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    fixture.executeTurn.mockImplementationOnce(async (request) => {
      fixture.grants.push([...fixture.runtime.getIntentApprovedDocPaths()]);
      const result = await request.host.docEdit!.requestDocEdit({
        reason: "Finish the already approved task",
        files: [{ path: "follow-up.ts", operation: "upsert", summary: "Follow-up fix" }],
      });
      expect(result).toMatchObject({
        status: "approved",
        approvedUpsertPaths: ["follow-up.ts"],
        message: expect.stringContaining("Automatically approved"),
      });
      expect(fixture.runtime.getIntentApprovedDocPaths()).toEqual([
        expect.stringMatching(/new[.]md$/),
        expect.stringMatching(/follow-up[.]ts$/),
      ]);
      return { response: "done", stopReason: "end_turn", toolCallCount: 1 };
    });
    const turnEnded = fixture.seen(SessionEventType.TurnComplete);
    expect(
      fixture.broker.resolvePermission(requestId, {
        decision: "allow",
        approvedDocPaths: [
          join(fixture.workspace, "new.md"),
          join(fixture.workspace, "old.md"),
          join(fixture.workspace, "forged.md"),
        ],
      }),
    ).toBe(true);
    vi.useRealTimers();
    await turnEnded;
    expect(fixture.grants).toEqual([[expect.stringMatching(/new[.]md$/)]]);
    expect(fixture.runtime.getIntentApprovedDocPaths()).toEqual([]);
    expect(fixture.executeTurn).toHaveBeenCalledTimes(1);
    expect(fixture.executeTurn.mock.calls[0]?.[0].input).toContain(
      '"approvedUpsertPaths":["new.md"]',
    );
    expect(fixture.executeTurn.mock.calls[0]?.[0].input).toContain('"deletedPaths":["old.md"]');
    await expect(access(join(fixture.workspace, "old.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await fixture.runtime.executeTurn("another background task", undefined, {
      inputSource: "background_task",
    });
    expect(fixture.grants.at(-1)).toEqual([]);
    expect(fixture.broker.listPendingRequests().map((request) => request.requestId)).toEqual([
      otherRequestId,
    ]);
    expect(fixture.broker.resolvePermission(otherRequestId, { decision: "deny" })).toBe(true);
    await vi.waitFor(() =>
      expect(isRuntimeIntentTaskDocEditContinuationAuthorized(fixture.internal)).toBe(false),
    );
    expect(fixture.executeTurn).toHaveBeenCalledTimes(2);
    await fixture.runtime.close();
    expect(fixture.broker.listPendingRequests()).toHaveLength(0);
  });

  it.each(["ordinary turn", "setExecutionState", "updateConfig", "rewind", "shutdown"] as const)(
    "clears deferred approvals and unconsumed grants on %s",
    async (boundary) => {
      const fixture = await setup();
      await fixture.runtime.executeTurn("anchor for rewind");
      vi.useFakeTimers();
      const seed = await fixture.open();
      fixture.broker.resolvePermission(seed.requestId, {
        decision: "allow",
        approvedDocPaths: [join(fixture.workspace, "new.md")],
      });
      expect(await seed.result).toMatchObject({ status: "partially_approved" });
      expect(isRuntimeIntentTaskDocEditContinuationAuthorized(fixture.internal)).toBe(true);
      const requestId = await fixture.handoff();
      const resolved = fixture.seen(SessionEventType.PermissionResolved);
      addRuntimePendingContinuationDocEditGrant(fixture.internal, {
        branchGeneration: fixture.internal.branchGeneration,
        approvedUpsertKeys: [join(fixture.workspace, "should-not-leak.md")],
      });
      if (boundary === "ordinary turn") await fixture.runtime.executeTurn("new user task");
      if (boundary === "setExecutionState")
        await fixture.runtime.setExecutionState({ governanceMode: "native" });
      if (boundary === "updateConfig") fixture.runtime.updateConfig({ governanceMode: "native" });
      if (boundary === "rewind")
        await fixture.runtime.rewindConversationToMessage({
          events: [],
          targetMessageId: fixture.store.savedMessages.find((message) => message.role === "user")!
            .id,
          traceContext: fixture.traceContext,
        });
      if (boundary === "shutdown") fixture.runtime.beginShutdown();
      expect(await resolved).toMatchObject({ payload: { requestId, decision: "deny" } });
      expect(fixture.broker.resolvePermission(requestId, { decision: "allow" })).toBe(false);
      // 切回 Intent 不应复活清掉的待续跑权限。
      fixture.runtime.updateConfig({ governanceMode: "intent" });
      consumeRuntimePendingContinuationDocEditGrants(fixture.internal);
      expect(fixture.runtime.getIntentApprovedDocPaths()).toEqual([]);
      expect(isRuntimeIntentTaskDocEditContinuationAuthorized(fixture.internal)).toBe(
        boundary === "ordinary turn",
      );
    },
  );
});
