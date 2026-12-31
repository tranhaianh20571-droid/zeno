import { structuredPatch } from "diff";
import {
  SessionEventType,
  createModelId,
  createModelProviderId,
  parseImageDataUrl,
  type ExternalTurnAssistantMessageCompletion,
  type ExternalTurnExecutionResult,
  type ExternalTurnExecutorPort,
  type ExternalTurnFileCheckpointRequest,
  type ExternalTurnHost,
  type ExternalTurnImageAttachment,
  type ExternalTurnPermissionDecision,
  type ExternalTurnPermissionRequest,
  type ExternalTurnUserInputRequest,
  type ExternalTurnUserInputResult,
  type MessageId,
  type MessageWithParts,
  type ModelSelection,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type SessionEntryInfo,
  type SessionEvent,
  type TodoItem,
  type ToolCallId,
} from "@zcode/contracts";
import {
  activeSessionMessages,
  createMessageId,
  hydrateMessageHistoryFromSession,
  traceContextToLogContext,
} from "../deps.js";
import type { HookRunResult, TraceContext, TurnState } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ResolvedTurnAttachment } from "../types.js";
import { isIntentFileMutationToolName } from "../../permission/plan-mode-policy.js";
import { recordTurnFileChange } from "../helpers/turn-file-changes.js";
import { buildTurnFileChangeSummary } from "../helpers/turn-file-changes.js";
import {
  evaluateExternalPermission,
  loadExternalProjectRules,
  normalizeExternalToolInput,
  resolveExternalZCodeToolName,
  runExternalPermissionRequestHooks,
  shouldGrantExternalIntentCommandRun,
} from "../helpers/external-permission.js";
import {
  isPathWithinGenUiOutputDirectory,
  normalizeGenUiExternalTurnPartForRuntime,
  normalizeGenUiReferencesForRuntime,
  normalizeLeadingWindowsDriveSlash,
  resolveGenUiOutputDirectory,
} from "../helpers/gen-ui-output.js";
import {
  cancelRuntimeDeferredApprovals,
  clearRuntimeIntentTurnGrants,
  clearRuntimePendingContinuationDocEditGrants,
  consumeRuntimePendingContinuationDocEditGrants,
  getRuntimeIntentApprovedDocPaths,
  grantRuntimeIntentCommandRun,
  isRuntimeIntentCommandRunAuthorized,
  readRuntimeExecutionState,
} from "../execution-state.js";
import { toTokenUsageInfo } from "../helpers/tool-result.js";
import type { ToolExecutionResult } from "../deps.js";
import {
  createExternalTurnChildSessionHost,
  mapExternalPart,
} from "./external-turn-child-sessions.js";
import {
  startExternalTurnSteeringPump,
  type ExternalTurnSteeringPump,
} from "./external-turn-steering.js";
import { createExternalTurnWorkerHost } from "./external-turn-workers.js";
import { createExternalTurnDocEditHost } from "./doc-edit.js";
import { createExternalTurnPluginDiscoveryHost } from "./external-turn-plugin-discovery.js";
import { createExternalTurnAutomationHost } from "./external-turn-automation.js";
import { createExternalTurnSessionControlHost } from "./external-turn-session-control.js";
import { createExternalTurnTopicResourceHost } from "./external-turn-topic-resource.js";
import { buildExternalTurnPromptInput } from "./external-turn-context.js";
import { readCurrentReplyLanguage } from "./context-refresh.js";
import { readCatalogModelContextWindow } from "../model-selection.js";
import { recordMainTurnCacheHitUsage } from "./turn-model-step-usage.js";
import { recordModelUsageFact } from "./usage-observability.js";

interface ExternalTurnHostOptions {
  abortSignal?: AbortSignal;
  events: SessionEvent[];
  selection: ModelSelection;
  traceContext: TraceContext;
  userMessageId: MessageId;
  pluginDiscoveryUi: boolean;
  automationId?: string;
  isAutomationTurn: boolean;
}

/** 从 resolveTurnAttachments 产物中提取合法 base64 图片附件（剥离 data URL 前缀供 ACP image 块使用）。 */
export function extractExternalTurnImages(
  resolvedAttachments: readonly ResolvedTurnAttachment[] | undefined,
): ExternalTurnImageAttachment[] {
  if (!resolvedAttachments || resolvedAttachments.length === 0) return [];
  const images: ExternalTurnImageAttachment[] = [];
  for (const item of resolvedAttachments) {
    const block = item.contentBlock;
    if (block.type !== "image" || !block.dataUrl) continue;
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(block.dataUrl);
    if (!match) continue;
    const mimeType = (block.mediaType || match[1] || "image/png").trim().toLowerCase();
    const dataBase64 = match[2]!.replace(/[\r\n]/g, "");
    if (!mimeType.startsWith("image/") || !dataBase64) continue;
    images.push({
      mimeType,
      dataBase64,
      ...(item.filename ? { fileName: item.filename } : {}),
    });
  }
  return images;
}

export async function runExternalTurn(
  this: AgentRuntimeInternal,
  options: Parameters<typeof executeExternalTurn>[0],
): Promise<ExternalTurnExecutionResult> {
  // 续跑只能领走已批准的单次文档授权；普通新任务撤销上一轮所有待审与未领取授权。
  clearRuntimeIntentTurnGrants(this);
  if (options.inputSource === "background_task") {
    consumeRuntimePendingContinuationDocEditGrants(this);
  } else {
    cancelRuntimeDeferredApprovals(this, "User started a new turn");
    clearRuntimePendingContinuationDocEditGrants(this);
  }
  try {
    return await executeExternalTurn.call(this, options);
  } finally {
    // 续跑授权也必须覆盖持久化、hook 或尾部结算报错的路径，不能只在模型成功返回时收回。
    clearRuntimeIntentTurnGrants(this);
  }
}

async function executeExternalTurn(
  this: AgentRuntimeInternal,
  options: {
    abortSignal: AbortSignal;
    attachments?: TurnState["attachments"];
    resolvedAttachments?: readonly ResolvedTurnAttachment[];
    displayInput?: string;
    inputSource?: string;
    inputVisibility?: "user-visible" | "model-only";
    inputOrigin?: "desktop" | "mobile";
    isBotClient?: boolean;
    intent?: import("@zcode/contracts").TurnInputIntentMetadata;
    browserAmbientContext?: { tabCount: number; currentUrl?: string };
    sharedContextRefs?: import("@zcode/contracts").TurnInputIntentMetadata["sharedContextRefs"];
    pluginDiscoveryUi?: boolean;
    automationId?: string;
    isAutomationTurn?: boolean;
    outputStyle?: { readonly name: string; readonly prompt: string };
    events: SessionEvent[];
    executor: ExternalTurnExecutorPort;
    input: string;
    selection: ModelSelection;
    traceContext: TraceContext;
    turnId: string;
    userMessageId: MessageId;
  },
): Promise<ExternalTurnExecutionResult> {
  const pluginDiscoveryUi = options.pluginDiscoveryUi === true;
  const isAutomationTurn = options.isAutomationTurn === true;
  const hostState = createExternalTurnHost(this, {
    abortSignal: options.abortSignal,
    events: options.events,
    selection: options.selection,
    traceContext: options.traceContext,
    userMessageId: options.userMessageId,
    pluginDiscoveryUi,
    automationId: options.automationId,
    isAutomationTurn,
  });
  const replyLanguage = await readCurrentReplyLanguage(
    this,
    options.traceContext,
    options.abortSignal,
  );
  const effectiveOutputStyle = options.outputStyle?.prompt.trim()
    ? { name: options.outputStyle.name, prompt: options.outputStyle.prompt }
    : null;
  const steeringPump: ExternalTurnSteeringPump = startExternalTurnSteeringPump(
    this,
    options.executor,
    {
      abortSignal: options.abortSignal,
      events: options.events,
      sessionId: this.sessionId,
      traceContext: options.traceContext,
      turnId: options.turnId,
    },
  );
  this.externalTurnSteering = steeringPump;
  const baseTurnRequest = {
    sessionId: this.sessionId,
    turnId: options.turnId as never,
    userMessageId: options.userMessageId,
    traceContext: options.traceContext,
    selection: options.selection,
    workspaceRoot: this.workspaceRoot,
    workingDirectory: this.workingDirectory,
    mode: this.getMode(),
    planEnabled: this.getPlanEnabled(),
    governanceMode: this.getGovernanceMode(),
    taskType: this.config.taskType,
    memoryPromptMode: this.config.memory?.memoryPromptMode,
    ...(this.config.additionalDirectories?.length
      ? { additionalDirectories: this.config.additionalDirectories }
      : {}),
    ...(replyLanguage !== undefined ? { replyLanguage } : {}),
    outputStyle: effectiveOutputStyle,
    pluginDiscoveryUi,
    ...(options.automationId ? { automationId: options.automationId } : {}),
    isAutomationTurn,
    abortSignal: options.abortSignal,
    host: hostState.host,
  };
  let result: ExternalTurnExecutionResult;
  const turnStartedAt = Date.now();
  const networkEventStartIndex = options.events.length;
  try {
    // Outer lifecycle hooks run directly in ZCode's native HookRunner (Workspace
    // Hook Trust + UI HookRun* events are enforced by the runner itself).
    const sessionStartHookResult = await this.runSessionStartHooks(
      "startup",
      options.traceContext,
      options.abortSignal,
    );
    const userPromptHookResult = await this.runUserPromptSubmitHooks(
      options.input,
      options.attachments,
      options.traceContext,
      options.abortSignal,
    );
    if (userPromptHookResult.preventContinuation) {
      const blockedResponse =
        userPromptHookResult.stopReason ?? "Prompt blocked by UserPromptSubmit hook.";
      result = {
        response: blockedResponse,
        stopReason: "end_turn",
        toolCallCount: 0,
      };
    } else {
      const enrichedInput = await buildExternalTurnPromptInput(this, {
        input: options.input,
        displayInput: options.displayInput,
        inputSource: options.inputSource,
        inputVisibility: options.inputVisibility,
        inputOrigin: options.inputOrigin,
        isBotClient: options.isBotClient,
        intent: options.intent,
        browserAmbientContext: options.browserAmbientContext,
        resolvedAttachments: options.resolvedAttachments,
        sharedContextRefs: options.sharedContextRefs,
      });
      const initialPrompt = appendLifecycleHookContexts(enrichedInput, [
        ...sessionStartHookResult.additionalContexts,
        ...userPromptHookResult.additionalContexts,
      ]);
      // 仅首轮透传解析后的图片附件；stop hook 续跑不再重复附带图像数据。
      const images = extractExternalTurnImages(options.resolvedAttachments);
      result = await options.executor.executeTurn({
        ...baseTurnRequest,
        input: initialPrompt,
        ...(images.length > 0 ? { images } : {}),
      });
      let stopContinuationCount = 0;
      while (true) {
        const stopHookResult = await this.runStopHooks(
          result.response,
          result.toolCallCount,
          options.traceContext,
          options.abortSignal,
          stopContinuationCount > 0,
        );
        if (!shouldContinueExternalStopHooks(stopHookResult, stopContinuationCount)) break;
        stopContinuationCount += 1;
        const continuationInput = buildStopContinuationPrompt(stopHookResult);
        await hostState.host.beginAssistantMessageSegment?.();
        const continuationResult = await options.executor.executeTurn({
          ...baseTurnRequest,
          input: continuationInput,
        });
        result = {
          ...continuationResult,
          toolCallCount: result.toolCallCount + continuationResult.toolCallCount,
          modelTiming: combineExternalModelTiming(
            result.modelTiming,
            continuationResult.modelTiming,
          ),
        };
      }
    }
  } catch (error) {
    await steeringPump.stop();
    if (this.externalTurnSteering === steeringPump) this.externalTurnSteering = undefined;
    await hostState.completeAssistantMessage({
      completed: Date.now(),
      error: {
        data: options.abortSignal.aborted
          ? { message: "Antigravity turn was cancelled.", turnResult: "cancelled" }
          : { message: error instanceof Error ? error.message : String(error) },
        name: error instanceof Error ? error.name : "Error",
      },
    });
    throw error;
  }
  await steeringPump.stop();
  if (this.externalTurnSteering === steeringPump) this.externalTurnSteering = undefined;

  const hasRealUsage =
    result.usage !== undefined &&
    ((result.usage.inputTokens ?? 0) > 0 ||
      (result.usage.outputTokens ?? 0) > 0 ||
      (result.usage.cacheReadTokens ?? 0) > 0 ||
      (result.usage.cacheWriteTokens ?? 0) > 0 ||
      (result.usage.totalTokens ?? 0) > 0);
  const normalizedContextUsed =
    typeof result.contextUsed === "number" &&
    Number.isFinite(result.contextUsed) &&
    result.contextUsed > 0
      ? Math.floor(result.contextUsed)
      : undefined;
  await hostState.completeAssistantMessage({
    completed: Date.now(),
    finish: result.stopReason === "cancelled" ? "cancelled" : "stop",
    ...(hasRealUsage && result.usage ? { usage: result.usage } : {}),
    ...(normalizedContextUsed !== undefined ? { contextUsed: normalizedContextUsed } : {}),
    ...(result.modelTiming ? { modelTiming: result.modelTiming } : {}),
  });
  const response = await normalizeGenUiReferencesForRuntime(this, result.response);
  if (response !== result.response) result = { ...result, response };
  // 外部引擎回复同样要进入当前 runtime 的 provider-visible 历史：切回原生模型时
  // 规范历史里的 Antigravity reasoning 由统一投影层自动剥离，而正文继续参与续聊。
  if (this.sessionStore) {
    const persisted = await this.sessionStore.messages({ sessionID: this.sessionId });
    const assistantMessages = persisted.filter(
      (message) =>
        message.info.role === "assistant" &&
        message.info.parentID === options.userMessageId &&
        !message.info.error,
    );
    if (assistantMessages.length > 0) {
      await hydrateMessageHistoryFromSession({
        history: this.messageHistory,
        messages: assistantMessages,
        ...(this.artifactStore ? { artifactStore: this.artifactStore } : {}),
        ...(this.logger ? { logger: this.logger } : {}),
      });
    }
  }

  const fileChanges = buildTurnFileChangeSummary(
    this.currentTurnFileChanges,
    String(options.userMessageId),
  );
  const rawContextWindow =
    result.contextWindowSize ?? readCatalogModelContextWindow(this, options.selection);
  const contextWindow =
    typeof rawContextWindow === "number" &&
    Number.isFinite(rawContextWindow) &&
    rawContextWindow > 0
      ? Math.floor(rawContextWindow)
      : undefined;
  const cacheHit =
    hasRealUsage && result.usage ? recordMainTurnCacheHitUsage(this, result.usage) : undefined;
  const modelCompleteEvent = this.createEvent(
    SessionEventType.ModelComplete,
    {
      content: result.response,
      ...(normalizedContextUsed !== undefined ? { contextUsed: normalizedContextUsed } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      stopReason: result.stopReason ?? "end_turn",
      querySource: "main_turn",
      toolCallCount: result.toolCallCount,
      ...(result.modelTiming ? { modelTiming: result.modelTiming } : {}),
      usage: hasRealUsage && result.usage ? result.usage : {},
      ...(cacheHit ? { cacheHit } : {}),
      ...(fileChanges ? { fileChanges } : {}),
    },
    options.traceContext,
  );
  await this.appendEvent(modelCompleteEvent, options.traceContext);
  options.events.push(modelCompleteEvent);
  if (hasRealUsage && result.usage) {
    await recordModelUsageFact(this, {
      assistantMessageId: hostState.getAssistantMessageId(),
      events: options.events,
      model: {
        providerId: createModelProviderId(options.selection.providerId),
        modelId: createModelId(options.selection.modelId),
        options: {
          ...(options.selection.options?.reasoningLevel
            ? { reasoningLevel: options.selection.options.reasoningLevel }
            : {}),
        },
      },
      networkEventStartIndex,
      parentUserMessageId: options.userMessageId,
      querySource: "main_turn",
      result: {
        finishReason: result.stopReason ?? "end_turn",
        usage: result.usage,
      },
      startedAt: result.modelTiming?.startedAt ?? turnStartedAt,
      timing: result.modelTiming,
      status: result.stopReason === "cancelled" ? "cancelled" : "completed",
      toolCallCount: result.toolCallCount,
      traceContext: options.traceContext,
    });
  }
  this.lastAssistantCompletedAtMs = Date.now();
  return result;
}

function combineExternalModelTiming(
  previous: ExternalTurnExecutionResult["modelTiming"],
  next: ExternalTurnExecutionResult["modelTiming"],
): ExternalTurnExecutionResult["modelTiming"] {
  if (!previous || !next) return next ?? previous;
  const ttftSamplesMs = [...(previous.ttftSamplesMs ?? []), ...(next.ttftSamplesMs ?? [])];
  return {
    startedAt: previous.startedAt,
    firstTokenAt: previous.firstTokenAt ?? next.firstTokenAt,
    modelDurationMs: (previous.modelDurationMs ?? 0) + (next.modelDurationMs ?? 0),
    modelStepCount: (previous.modelStepCount ?? 0) + (next.modelStepCount ?? 0),
    ...(ttftSamplesMs.length > 0 ? { ttftSamplesMs } : {}),
  };
}

function createExternalTurnHost(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnHostOptions,
): {
  host: ExternalTurnHost;
  completeAssistantMessage: (update?: ExternalTurnAssistantMessageCompletion) => Promise<void>;
  getAssistantMessageId: () => MessageId | undefined;
} {
  const traceContext = options.traceContext;
  let assistantMessageId: MessageId | undefined;
  let assistantCreatedAt: number | undefined;
  let assistantReady: Promise<unknown> | undefined;
  const childSessions = createExternalTurnChildSessionHost(runtime, traceContext);

  const ensureAssistantMessage = async (): Promise<MessageId> => {
    if (!assistantMessageId) {
      assistantMessageId = createMessageId();
      assistantCreatedAt = Date.now();
      assistantReady = runtime.persistAssistantMessage(
        assistantMessageId,
        options.userMessageId,
        assistantCreatedAt,
        undefined,
        traceContext,
      );
    }
    const messageId = assistantMessageId;
    // 并行派发必须等同一个父消息落库后再写各自的 Agent part。
    await assistantReady;
    return messageId;
  };

  const completeAssistantMessage = async (
    update?: ExternalTurnAssistantMessageCompletion,
  ): Promise<void> => {
    if (!assistantMessageId) {
      if (!update?.error) return;
      await ensureAssistantMessage();
    }
    const messageId = await ensureAssistantMessage();
    await runtime.persistAssistantMessage(
      messageId,
      options.userMessageId,
      assistantCreatedAt ?? Date.now(),
      {
        completed: update?.completed ?? Date.now(),
        ...(update?.finish ? { finish: update.finish } : {}),
        ...(update?.modelTiming ? { modelTiming: update.modelTiming } : {}),
        ...(update?.error ? { error: update.error } : {}),
        ...(update?.usage
          ? {
              tokens: {
                ...toTokenUsageInfo(update.usage),
                ...(update.contextUsed !== undefined && update.contextUsed > 0
                  ? { contextUsed: Math.floor(update.contextUsed) }
                  : {}),
              },
            }
          : {}),
      },
      traceContext,
    );
  };

  let activeStreamText = "";
  const emitEvent: ExternalTurnHost["emitEvent"] = async (type, payload) => {
    let nextPayload = payload;
    if (type === SessionEventType.ModelStreaming && payload && typeof payload === "object") {
      const stream = payload as { kind?: unknown; delta?: unknown; finalText?: unknown };
      if (stream.kind === "text_start") {
        activeStreamText = "";
      } else if (stream.kind === "text_delta" && typeof stream.delta === "string") {
        activeStreamText += stream.delta;
      } else if (stream.kind === "text_end") {
        // 修复原因：外部执行器（Antigravity）同样按 text_delta 流式推正文；在 text_end 附带
        // 规范化后的 finalText，确保 desktop-continuous 实时行与 upsertPart 持久化完全一致。
        if (activeStreamText.includes("::visualize")) {
          const normalized = await normalizeGenUiReferencesForRuntime(runtime, activeStreamText);
          if (normalized !== activeStreamText) {
            nextPayload = { ...payload, finalText: normalized };
          }
        }
        activeStreamText = "";
      }
    }
    const event = runtime.createEvent(type, nextPayload, traceContext);
    await runtime.appendEvent(event, traceContext);
    options.events.push(event);
  };

  const beginAssistantMessageSegment: NonNullable<
    ExternalTurnHost["beginAssistantMessageSegment"]
  > = async () => {
    const completedAt = Date.now();
    if (assistantMessageId) {
      await runtime.persistAssistantMessage(
        assistantMessageId,
        options.userMessageId,
        assistantCreatedAt ?? completedAt,
        { completed: completedAt, finish: "stop" },
        traceContext,
      );
    }
    const existingMessages = await runtime.sessionStore?.messages({
      sessionID: runtime.sessionId,
    });
    const latestCreated = existingMessages?.at(-1)?.info.time.created ?? 0;
    const nextId = createMessageId();
    const nextCreated = Math.max(Date.now(), latestCreated + 1);
    await runtime.persistAssistantMessage(
      nextId,
      options.userMessageId,
      nextCreated,
      undefined,
      traceContext,
    );
    assistantMessageId = nextId;
    assistantCreatedAt = nextCreated;
    assistantReady = undefined;
    return nextId;
  };

  const upsertPart: ExternalTurnHost["upsertPart"] = async (part) => {
    const messageID = await ensureAssistantMessage();
    const normalizedPart = await normalizeGenUiExternalTurnPartForRuntime(runtime, part);
    const mapped = mapExternalPart(runtime.sessionId, messageID, normalizedPart);
    await runtime.persistPart(mapped, traceContext);
  };

  const updateTodos: ExternalTurnHost["updateTodos"] = async (todos: TodoItem[]) => {
    if (!runtime.sessionStore?.updateTodos) return;
    await runtime.sessionStore.updateTodos({ sessionID: runtime.sessionId, todos });
  };

  const reportContextUsage: NonNullable<ExternalTurnHost["reportContextUsage"]> = async (
    update,
  ) => {
    const contextWindow =
      typeof update.contextWindowSize === "number" &&
      Number.isFinite(update.contextWindowSize) &&
      update.contextWindowSize > 0
        ? Math.floor(update.contextWindowSize)
        : undefined;
    const contextUsed =
      typeof update.contextUsed === "number" &&
      Number.isFinite(update.contextUsed) &&
      update.contextUsed > 0
        ? Math.floor(update.contextUsed)
        : undefined;
    if (contextWindow === undefined && contextUsed === undefined) return;
    // 只发实时水位事件更新 UI 上下文圆环；不写入 model_usage 或 cumulative 账单计数。
    await emitEvent(SessionEventType.ContextUsageUpdated, {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(contextUsed !== undefined ? { contextUsed } : {}),
    });
  };

  const requestPermission = async (
    input: ExternalTurnPermissionRequest,
  ): Promise<ExternalTurnPermissionDecision> => {
    const requestId = input.requestId ?? `perm_${crypto.randomUUID()}`;
    const toolCallId = input.toolCallId as ToolCallId;
    const riskLevel = input.riskLevel ?? "medium";
    // 使用 runtime 当前执行策略（Settings 修改后实时生效），而不是 turn 开始时的快照。
    const mode = runtime.getMode();
    const governanceMode = readRuntimeExecutionState(runtime).governanceMode;
    const shellDialect = runtime.getSessionShellSelection?.()?.dialect;
    const zcodeToolName = resolveExternalZCodeToolName(input.toolName, input.kind);
    const normalizedInput = normalizeExternalToolInput(input.input, zcodeToolName);
    let projectRules: Awaited<ReturnType<typeof loadExternalProjectRules>>;
    try {
      projectRules = await loadExternalProjectRules(runtime, {
        failClosed: isIntentFileMutationToolName(zcodeToolName),
      });
    } catch {
      return { decision: "deny", reason: "Project deny rules could not be checked." };
    }
    const alwaysAsk = runtime.registry.get(zcodeToolName)?.permission?.alwaysAsk === true;
    const ruleDecision = runtime.permissionService.checkExternalRulePolicy(
      {
        toolName: zcodeToolName,
        input: normalizedInput,
        riskLevel,
        mode,
        governanceMode,
        workingDirectory: runtime.workingDirectory,
        workspaceRoot: runtime.workspaceRoot,
      },
      projectRules,
      { alwaysAsk },
    );
    if (ruleDecision?.decision === "deny") {
      return { decision: "deny", reason: ruleDecision.reason };
    }
    // 统一权限仲裁：复用原生同一套规则（matchDangerousCommand / 实验目录 realpath / 严格 Intent / Guarded）。
    let evaluation = evaluateExternalPermission({
      mode,
      governanceMode,
      toolName: input.toolName,
      input: input.input,
      reason: input.reason,
      ...(input.kind ? { kind: input.kind } : {}),
      ...(shellDialect ? { bashDialect: shellDialect } : {}),
      // 执行器声明的 commandShell 优先于 Zeno 会话 shellDialect（agy Windows = PowerShell）。
      ...(input.commandShell ? { commandShell: input.commandShell } : {}),
      workingDirectory: runtime.workingDirectory,
      workspaceRoot: runtime.workspaceRoot,
      genUiOutputDirectory: resolveGenUiOutputDirectory(runtime),
      intentCommandRunAuthorized: isRuntimeIntentCommandRunAuthorized(runtime),
      intentApprovedDocPaths: getRuntimeIntentApprovedDocPaths(runtime),
      zcodeHostSafe: input.zcodeHostSafe === true,
      ...(input.zcodeHostToolName ? { zcodeHostToolName: input.zcodeHostToolName } : {}),
      ...(input.childSessionId ? { runtimeScope: "subagent" as const } : {}),
    });
    if (
      ruleDecision?.decision === "ask" &&
      evaluation.ruleId !== "mode.intent.docEditApprovalRequired" &&
      evaluation.ruleId !== "mode.intent.directProjectMutationDenied"
    ) {
      // 项目 ask 仍适用于获批文件和其他工具，但不能把未获总卡批准的直写变成单文件弹窗。
      evaluation = {
        ...evaluation,
        outcome: "ask",
        ruleId: ruleDecision.ruleId,
        reasonCode: ruleDecision.reasonCode ?? evaluation.reasonCode,
        reason: ruleDecision.reason ?? evaluation.reason,
        ...(evaluation.approvalMode
          ? {
              approvalMode: evaluation.approvalMode,
              ...(evaluation.skipHooks ? { skipHooks: true } : {}),
              ...(evaluation.optionsPolicy ? { optionsPolicy: evaluation.optionsPolicy } : {}),
            }
          : {}),
      };
    }
    if (evaluation.outcome === "allow") {
      return { decision: "allow", reason: evaluation.reason };
    }
    if (evaluation.outcome === "deny") {
      return { decision: "deny", reason: evaluation.reason };
    }
    const origin = input.childSessionId
      ? {
          kind: "subagent" as const,
          agentId: String(input.childSessionId),
          agentType: input.subagentRole ?? "subagent",
          childSessionId: input.childSessionId,
          parentSessionId: runtime.sessionId,
          parentToolCallId: input.toolCallId,
          ...(traceContext.turnId ? { parentTurnId: traceContext.turnId } : {}),
        }
      : undefined;
    // 权限请求载荷：ZCode 侧统一用映射后的工具名与归一化入参，便于 UI 展示与规则匹配。
    const optionsPolicy = evaluation.optionsPolicy ?? input.optionsPolicy;
    const request: PermissionBrokerRequest = {
      ...(input.suggestedPermissionUpdates
        ? { suggestedPermissionUpdates: input.suggestedPermissionUpdates }
        : {}),
      ...(optionsPolicy ? { optionsPolicy } : {}),
      ...(evaluation.approvalMode ? { approvalMode: evaluation.approvalMode } : {}),
      ...(evaluation.reasonCode ? { reasonCode: evaluation.reasonCode } : {}),
      ...(evaluation.intentCommandRun ? { intentCommandRun: evaluation.intentCommandRun } : {}),
      ...(input.childSessionId ? { childSessionId: input.childSessionId } : {}),
      ...(input.subagentRole ? { subagentRole: input.subagentRole } : {}),
      ...(origin ? { origin } : {}),
      input: normalizedInput,
      mode,
      requestId,
      requestedAt: new Date(),
      reason: evaluation.reason || input.reason,
      riskLevel,
      ruleId: evaluation.ruleId || `acp:${input.toolName}:${input.toolCallId}`,
      sessionId: runtime.sessionId,
      toolCallId,
      // Bugfix：此处原先传未映射的 input.toolName（Antigravity 下可能是 "run_command" 或命令文本），
      // 导致 UI 工具身份与原生 Bash（"Bash"）不一致；统一用映射后的 zcodeToolName（见上方注释契约）。
      toolName: zcodeToolName,
      traceId: traceContext.traceId,
      ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
    };
    const emitPermissionRequestedEvent = async () => {
      await emitEvent(SessionEventType.PermissionRequested, {
        requestId,
        toolCallId: input.toolCallId,
        // 与上方 PermissionBrokerRequest 同源：事件与 broker 的工具名保持一致（命令统一为 "Bash"）。
        toolName: zcodeToolName,
        riskLevel,
        reason: request.reason,
        input: normalizedInput,
        ...(input.childSessionId ? { childSessionId: input.childSessionId } : {}),
        ...(input.subagentRole ? { subagentRole: input.subagentRole } : {}),
        ...(origin ? { origin } : {}),
        ...(input.suggestedPermissionUpdates
          ? { suggestedPermissionUpdates: input.suggestedPermissionUpdates }
          : {}),
        ...(optionsPolicy ? { optionsPolicy } : {}),
        ...(evaluation.approvalMode ? { approvalMode: evaluation.approvalMode } : {}),
        ruleId: request.ruleId,
        ...(evaluation.reasonCode ? { reasonCode: evaluation.reasonCode } : {}),
        ...(evaluation.intentCommandRun ? { intentCommandRun: evaluation.intentCommandRun } : {}),
      });
    };
    // 危险命令（user-once）跳过 PermissionRequest Hook 自动代批，禁止 Hook 悄悄放行危险命令。
    const hookDecision =
      evaluation.skipHooks === true
        ? undefined
        : await runExternalPermissionRequestHooks({
            abortSignal: options.abortSignal,
            input,
            mode,
            requestId,
            riskLevel,
            runtime,
            traceContext,
          });
    if (hookDecision) {
      await emitPermissionRequestedEvent();
      await emitEvent(SessionEventType.PermissionResolved, {
        requestId,
        toolCallId: input.toolCallId,
        decision: hookDecision.decision,
        ...(hookDecision.reason ? { reason: hookDecision.reason } : {}),
        ...(hookDecision.modifiedInput !== undefined
          ? { modifiedInput: hookDecision.modifiedInput }
          : {}),
      });
      return hookDecision;
    }
    const resultPromise = callPermissionBroker(runtime, request, options.abortSignal);
    const registered = resultPromise.registered;
    if (registered) await registered;
    await emitPermissionRequestedEvent();
    let result: PermissionBrokerResult;
    try {
      result = await resultPromise;
    } catch (error) {
      await emitEvent(SessionEventType.PermissionResolved, {
        requestId,
        toolCallId: input.toolCallId,
        decision: "deny",
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    await emitEvent(SessionEventType.PermissionResolved, {
      requestId,
      toolCallId: input.toolCallId,
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.modifiedInput !== undefined ? { modifiedInput: result.modifiedInput } : {}),
    });
    // 仅用户明确选「允许本轮运行命令」（allowTurn → grantTurnCommandRun）才授整轮；allowOnce 只放行本条。
    if (shouldGrantExternalIntentCommandRun(evaluation, result)) {
      grantRuntimeIntentCommandRun(runtime);
    }
    return {
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.modifiedInput !== undefined ? { modifiedInput: result.modifiedInput } : {}),
      ...(result.permissionUpdates ? { permissionUpdates: result.permissionUpdates } : {}),
    };
  };

  const requestUserInput = async (
    input: ExternalTurnUserInputRequest,
  ): Promise<ExternalTurnUserInputResult> => {
    const interactionId = input.interactionId ?? `ask_${crypto.randomUUID()}`;
    const rawToolCallId = input.toolCallId ?? interactionId;
    const toolCallId = rawToolCallId as ToolCallId;
    const questions = normalizeAskQuestions(input.questions);
    const askInput = normalizeUserInputPayload(input.input, questions);
    const prompt = input.prompt;
    const mode = input.mode ?? runtime.getMode();
    const request: PermissionBrokerRequest = {
      input: askInput,
      mode,
      requestId: interactionId,
      requestedAt: new Date(),
      reason: prompt,
      riskLevel: "low",
      ruleId: `user_input:${rawToolCallId}`,
      sessionId: runtime.sessionId,
      toolCallId,
      toolName: "AskUserQuestion",
      traceId: traceContext.traceId,
      ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
    };
    const resultPromise = callPermissionBroker(runtime, request, options.abortSignal);
    const registered = resultPromise.registered;
    if (registered) await registered;
    await emitEvent(SessionEventType.PermissionRequested, {
      requestId: interactionId,
      toolCallId: rawToolCallId,
      toolName: "AskUserQuestion",
      riskLevel: "low",
      reason: prompt,
      input: askInput,
    });
    let result: PermissionBrokerResult;
    try {
      result = await resultPromise;
    } catch (error) {
      await emitEvent(SessionEventType.PermissionResolved, {
        requestId: interactionId,
        toolCallId: rawToolCallId,
        decision: "deny",
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    await emitEvent(SessionEventType.PermissionResolved, {
      requestId: interactionId,
      toolCallId: rawToolCallId,
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.modifiedInput !== undefined ? { modifiedInput: result.modifiedInput } : {}),
    });
    if (result.decision === "deny") {
      const reason = result.reason ?? "";
      return {
        action: /cancel/i.test(reason) ? "cancel" : "decline",
        ...(reason ? { reason } : {}),
      };
    }
    const answers = extractUserInputAnswers(result.modifiedInput);
    return {
      action: "accept",
      ...(answers ? { answers } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    };
  };

  const recordFileCheckpoint = async (input: ExternalTurnFileCheckpointRequest) => {
    const messageId = options.userMessageId;
    const genUiDir = resolveGenUiOutputDirectory(runtime);
    const files = input.files
      .map((file) => ({ ...file, path: normalizeLeadingWindowsDriveSlash(file.path) }))
      // 会话私有 Gen UI 目录产物不记入工作区文件变更与撤销 checkpoint（避免误显“1 个文件变更”或撤销时删坏视图）。
      .filter((file) => !isPathWithinGenUiOutputDirectory(file.path, genUiDir))
      .map((file) => {
        const before = file.beforeContent ?? null;
        const after = file.afterContent ?? null;
        const existedBefore = file.existedBefore ?? before !== null;
        const patch = structuredPatch(file.path, file.path, before ?? "", after ?? "");
        const structured = patch.hunks.map((hunk) => ({
          oldStart: hunk.oldStart,
          oldLines: hunk.oldLines,
          newStart: hunk.newStart,
          newLines: hunk.newLines,
          lines: hunk.lines,
        }));
        recordTurnFileChange(runtime.currentTurnFileChanges, {
          afterContent: after,
          beforeContent: before,
          messageId: String(messageId),
          path: file.path,
          structuredPatch: structured,
          toolName: input.toolName,
        });
        return {
          afterContent: after,
          beforeContent: before,
          existedBefore,
          path: file.path,
          structuredPatch: structured,
        };
      });
    if (files.length === 0) return;
    const now = Date.now();
    const result: ToolExecutionResult = {
      completedAt: new Date(now),
      durationMs: 0,
      fileMutations: files,
      output: "",
      startedAt: new Date(now),
      success: true,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
    };
    try {
      await runtime.emitFileMutationCheckpoint({
        abortSignal: options.abortSignal,
        events: options.events,
        messageId,
        result,
        ...(input.assistantMessageId
          ? { toolMessageId: input.assistantMessageId as MessageId }
          : {}),
        traceContext: traceContext,
      });
    } catch (error) {
      runtime.logger?.warn("External turn checkpoint failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const readCanonicalMessages = async (): Promise<MessageWithParts[]> => {
    if (!runtime.sessionStore) return [];
    const session = await runtime.sessionStore.getSession(runtime.sessionId);
    const persisted = await runtime.sessionStore.messages({ sessionID: runtime.sessionId });
    return activeSessionMessages(persisted, {
      branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
      rewindCreatedMessageId: session?.revert?.createdMessageID,
      rewindKeptMessageIds: session?.revert?.keptMessageIDs,
      rewindTargetMessageId: session?.revert?.targetMessageID,
    });
  };

  const readImageAttachment: NonNullable<ExternalTurnHost["readImageAttachment"]> = async (ref) => {
    if (options.abortSignal?.aborted) return undefined;
    try {
      let dataUrl: string;
      if (ref.startsWith("inline:")) {
        const partId = ref.slice("inline:".length);
        const messages = await readCanonicalMessages();
        const part = messages
          .filter(
            ({ info }) => info.role === "user" && info.semantics?.providerVisibility !== "hidden",
          )
          .flatMap(({ parts }) => parts)
          .find((part) => part.type === "file" && part.id === partId);
        if (part?.type !== "file" || !part.mime.startsWith("image/")) return undefined;
        dataUrl = part.url;
      } else {
        if (!ref.startsWith("zcode-artifact://") || !runtime.artifactStore) return undefined;
        const uri = new URL(ref);
        if (
          decodeURIComponent(uri.hostname) !== String(runtime.sessionId) ||
          uri.username ||
          uri.password ||
          uri.port ||
          uri.search ||
          uri.hash ||
          !/^\/[\w-]+$/.test(decodeURIComponent(uri.pathname))
        )
          return undefined;
        const artifact = await runtime.artifactStore.readToolResultArtifact(
          { uri: ref, trace: traceContext },
          { signal: options.abortSignal },
        );
        dataUrl =
          artifact.contentType.startsWith("image/") && !artifact.content.startsWith("data:")
            ? `data:${artifact.contentType};base64,${artifact.content}`
            : artifact.content;
      }
      const image = parseImageDataUrl(dataUrl, { allowWhitespace: true });
      if (!image || options.abortSignal?.aborted) return undefined;
      return { dataBase64: image.base64, mimeType: image.mediaType, bytes: image.data.byteLength };
    } catch {
      // 缺失、失效或无权读取的附件保留交接占位；不记录可能含图片内容的错误。
      return undefined;
    }
  };

  const listSessionEntries = async (input: { type?: string }): Promise<SessionEntryInfo[]> => {
    if (!runtime.sessionStore?.sessionEntries) return [];
    return await runtime.sessionStore.sessionEntries({
      sessionID: runtime.sessionId,
      ...(input.type ? { type: input.type } : {}),
    });
  };

  const saveSessionEntry = async (entry: SessionEntryInfo): Promise<void> => {
    if (!runtime.sessionStore?.saveSessionEntry) return;
    await runtime.sessionStore.saveSessionEntry({
      ...entry,
      sessionID: runtime.sessionId,
    });
  };

  const workers = createExternalTurnWorkerHost(runtime, {
    traceContext,
    ensureAssistantMessage,
    events: options.events,
    abortSignal: options.abortSignal,
  });
  const docEdit = createExternalTurnDocEditHost(runtime, {
    traceContext,
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
  });
  const pluginDiscovery = createExternalTurnPluginDiscoveryHost(runtime, {
    traceContext,
    events: options.events,
    abortSignal: options.abortSignal,
    pluginDiscoveryUi: options.pluginDiscoveryUi,
  });
  const automation = createExternalTurnAutomationHost(runtime, {
    traceContext,
    events: options.events,
    abortSignal: options.abortSignal,
    selection: options.selection,
    automationId: options.automationId,
    isAutomationTurn: options.isAutomationTurn,
  });
  const sessionControl = createExternalTurnSessionControlHost(runtime, {
    traceContext,
    events: options.events,
    abortSignal: options.abortSignal,
  });
  const topicResource = createExternalTurnTopicResourceHost(runtime, {
    traceContext,
    abortSignal: options.abortSignal,
  });
  // 工单 02：Antigravity zcode-host 的 zcode_cua_* 3 工具经此调用 Host CUA 门面，
  // 与原生 Core CuaApps/CuaOverlay/CuaTask 共用同一 cuaPort 实现/权限；origin 归因由 Core 注入。
  const cua = runtime.cuaPort
    ? {
        apps: (request: Parameters<NonNullable<typeof runtime.cuaPort>["apps"]>[0]) =>
          runtime.cuaPort!.apps(request),
        overlay: (command: Parameters<NonNullable<typeof runtime.cuaPort>["overlay"]>[0]) =>
          runtime.cuaPort!.overlay(command),
        task: (request: Parameters<NonNullable<typeof runtime.cuaPort>["task"]>[0]) =>
          runtime.cuaPort!.task({
            ...request,
            origin: {
              sessionId: String(runtime.sessionId),
              ...(traceContext.turnId ? { turnId: String(traceContext.turnId) } : {}),
              workspaceKey: runtime.workspaceRoot,
              ...(request.origin?.childSessionId
                ? { childSessionId: request.origin.childSessionId }
                : {}),
              ...(request.origin?.subagentRole
                ? { subagentRole: request.origin.subagentRole }
                : {}),
            },
          }),
        isEnabled: () => runtime.config.cuaEnabled === true,
      }
    : undefined;
  const host: ExternalTurnHost = {
    beginAssistantMessageSegment,
    childSessions,
    completeAssistantMessage,
    docEdit,
    pluginDiscovery,
    automation,
    ...(sessionControl ? { sessionControl } : {}),
    ...(topicResource ? { topicResource } : {}),
    ...(cua ? { cua } : {}),
    emitEvent,
    ensureAssistantMessage,
    listSessionEntries,
    readCanonicalMessages,
    ...(runtime.artifactStore || runtime.sessionStore ? { readImageAttachment } : {}),
    recordFileCheckpoint,
    reportContextUsage,
    requestPermission,
    requestUserInput,
    saveSessionEntry,
    updateTodos,
    upsertPart,
    workers,
  };
  return {
    completeAssistantMessage,
    getAssistantMessageId: () => assistantMessageId,
    host,
  };
}

function callPermissionBroker(
  runtime: AgentRuntimeInternal,
  request: PermissionBrokerRequest,
  signal?: AbortSignal,
): Promise<PermissionBrokerResult> & { readonly registered?: Promise<void> } {
  const controller = new AbortController();
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  const timeoutMs = runtime.config.permissionTimeoutMs;
  return runtime.permissionBroker.requestPermission(request, {
    signal: controller.signal,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

const MAX_EXTERNAL_STOP_CONTINUATIONS = 3;

function appendLifecycleHookContexts(input: string, additionalContexts: readonly string[]): string {
  const usable = additionalContexts.map((context) => context.trim()).filter(Boolean);
  if (usable.length === 0) return input;
  return [input, ...usable.map((context) => `<hook_context>\n${context}\n</hook_context>`)].join(
    "\n\n",
  );
}

function shouldContinueExternalStopHooks(
  result: HookRunResult,
  continuationCount: number,
): boolean {
  if (continuationCount >= MAX_EXTERNAL_STOP_CONTINUATIONS) return false;
  if (result.stopShouldContinue !== true) return false;
  return result.additionalContexts.length > 0 || Boolean(result.stopReason);
}

function buildStopContinuationPrompt(result: HookRunResult): string {
  const contexts = result.additionalContexts.map((context) => context.trim()).filter(Boolean);
  const reason = result.stopReason?.trim() || contexts[0] || "Stop hook requested continuation.";
  const sections = [
    "Stop hook blocked stopping this turn and requested continuation.",
    `Block reason: ${reason}`,
  ];
  const extraContexts = contexts.filter((context) => context !== reason);
  if (extraContexts.length > 0) sections.push(...extraContexts);
  return sections.join("\n\n");
}

function normalizeAskQuestions(
  questions: ExternalTurnUserInputRequest["questions"],
): ExternalTurnUserInputRequest["questions"] {
  return questions.map((question) => {
    const seen = new Set<string>();
    const options: ExternalTurnUserInputRequest["questions"][number]["options"] = [];
    for (const option of question.options) {
      const label = option.label.trim() || option.value;
      if (!label || seen.has(label.toLowerCase())) continue;
      seen.add(label.toLowerCase());
      options.push({ ...option, label });
      if (options.length >= 4) break;
    }
    if (options.length < 2) {
      for (const fallback of ["Provide answer", "Cancel"]) {
        if (seen.has(fallback.toLowerCase())) continue;
        options.push({
          description: fallback === "Cancel" ? "Cancel this request" : "Enter a response",
          label: fallback,
          value: fallback === "Cancel" ? "__cancel__" : "__answer__",
        });
        if (options.length >= 2) break;
      }
    }
    return {
      ...question,
      header: (question.header.trim() || "Question").slice(0, 12),
      options,
      question: question.question.trim() || "Please choose",
    };
  });
}

function normalizeUserInputPayload(
  rawInput: unknown,
  questions: ExternalTurnUserInputRequest["questions"],
): unknown {
  if (
    rawInput &&
    typeof rawInput === "object" &&
    !Array.isArray(rawInput) &&
    Array.isArray((rawInput as { questions?: unknown }).questions)
  ) {
    return rawInput;
  }
  return {
    questions: questions.map((question) => ({
      header: question.header,
      multiSelect: question.multiSelect === true,
      options: question.options.map((option) => ({
        description: option.description ?? option.label,
        label: option.label,
        ...(option.preview ? { preview: option.preview } : {}),
      })),
      question: question.question,
    })),
  };
}

function extractUserInputAnswers(modifiedInput: unknown): Record<string, string> | undefined {
  if (!modifiedInput || typeof modifiedInput !== "object" || Array.isArray(modifiedInput)) {
    return undefined;
  }
  const answers = (modifiedInput as { answers?: unknown }).answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(answers)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}
