import { describe, expect, it } from "vitest";
import {
  createSessionId,
  type ExternalTurnExecutorPort,
  type ModelCatalogEntry,
  type ModelSelection,
} from "@zcode/contracts";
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
      ...(options.browserAmbientContext ? { browserAmbientContext: options.browserAmbientContext } : {}),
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
      input: '<task-notification><task-id>w1</task-id><status>completed</status><summary>ok</summary><result>done</result></task-notification>',
      browserAmbientContext: { tabCount: 1, currentUrl: "http://localhost:5173/" },
      inputOrigin: "desktop",
      inputSource: "background_task",
    });
    expect(wake.executorInputs[0]).not.toContain("<in-app-browser-context");
    expect(wake.executorInputs[0]).toContain("[Subagent hand-back]");
  });
});
