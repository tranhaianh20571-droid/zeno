import {
  type BotConfig,
  type BotContextState,
  type BotOutboundMessage,
  isFeishuBotProvider,
  type Locale,
  normalizeBotReplyGranularity,
} from "@zcode/shared";
import { createOutbound, isRecord, msg } from "./botsServiceHelpers.js";
import {
  type BotReplyToolCallState,
  extractBotAssistantResponseMessages,
  formatBotToolCallSummaryLine,
} from "./replyFormatter.js";
import {
  botsLogger,
  FEISHU_STREAMING_CARD_FAILURE_BACKOFF_BASE_MS,
  FEISHU_STREAMING_CARD_FAILURE_CIRCUIT_THRESHOLD,
  FEISHU_STREAMING_CARD_MIN_UPDATE_INTERVAL_MS,
  FEISHU_STREAMING_CARD_REQUEST_TIMEOUT_MS,
  type StreamingCardController,
  type StreamingCardTimelineBlock,
  type TaskStreamSession,
} from "./botsServiceTypes.js";
import type { BotsServiceRuntime } from "./botsServiceRuntime.js";
import type { BotStreamingReplyCardBlock, BotStreamingReplyCardHandle } from "./providers/types.js";

export interface StreamingCardControllerParams {
  ctx: BotsServiceRuntime;
  session: TaskStreamSession;
  bot: BotConfig;
  context: BotContextState;
  persistentPrivate: boolean;
  isPrivateAuthorized: () => Promise<boolean>;
  sendTaskOutbound: (
    targetBot: BotConfig,
    message: BotOutboundMessage,
  ) => Promise<void>;
}

export function createStreamingCardController(
  params: StreamingCardControllerParams,
): StreamingCardController {
  const {
    ctx,
    session,
    bot,
    context,
    persistentPrivate,
    isPrivateAuthorized,
    sendTaskOutbound,
  } = params;
  const { providers } = ctx;
  const getMode = () =>
    context.group || session.automationRun
      ? "summary_changes"
      : normalizeBotReplyGranularity(bot.provider, session.user.replyMode);
  let streamingCardHandle: BotStreamingReplyCardHandle | null = null;
  let streamingCardSegmentIndex = 0;
  const streamingCardBlocks: StreamingCardTimelineBlock[] = [];
  let streamingCardStatus: "running" | "sealed" | "completed" | "error" = "running";
  let streamingCardLastUpdateAt = 0;
  let streamingCardConsecutiveFailures = 0;
  let streamingCardNextAttemptAt = 0;
  let streamingCardCircuitOpen = false;
  let streamingCardQueue: Promise<void> = Promise.resolve();
  const supportsStreamingCardReply = () => {
    const adapter = providers[bot.provider];
    return (
      getMode() === "streaming_card" &&
      isFeishuBotProvider(bot.provider) &&
      Boolean(adapter?.createStreamingReplyCard) &&
      Boolean(adapter?.updateStreamingReplyCard)
    );
  };
  const buildStreamingToolSummaryTitle = (locale: Locale | undefined): string =>
    msg(locale, "streamingToolSummaries");
  const appendStreamingCardMessageChunk = (content: string): void => {
    if (!content) {
      return;
    }
    const lastBlock = streamingCardBlocks.at(-1);
    if (lastBlock?.type === "message") {
      lastBlock.text += content;
      return;
    }
    streamingCardBlocks.push({ type: "message", text: content });
  };
  const appendStreamingCardMessages = (messages: readonly string[]): void => {
    for (const message of messages.map((item) => item.trim()).filter(Boolean)) {
      const lastBlock = streamingCardBlocks.at(-1);
      if (lastBlock?.type === "message" && lastBlock.text.trim()) {
        lastBlock.text = `${lastBlock.text.trim()}\n\n${message}`;
      } else {
        streamingCardBlocks.push({ type: "message", text: message });
      }
    }
  };
  const hasStreamingCardMessageText = (): boolean =>
    streamingCardBlocks.some((block) => block.type === "message" && block.text.trim().length > 0);
  const appendStreamingCardTool = (toolId: string): void => {
    const existingBlock = streamingCardBlocks.find(
      (block) => block.type === "tools" && block.toolIds.includes(toolId),
    );
    if (existingBlock) {
      return;
    }
    const lastBlock = streamingCardBlocks.at(-1);
    if (lastBlock?.type === "tools") {
      lastBlock.toolIds.push(toolId);
      return;
    }
    streamingCardBlocks.push({ type: "tools", toolIds: [toolId] });
  };
  const buildStreamingCardBlocks = (locale: Locale | undefined): BotStreamingReplyCardBlock[] => {
    const toolSummaryTitle = buildStreamingToolSummaryTitle(locale);
    const latestToolBlockIndex = streamingCardBlocks.reduce(
      (latestIndex, block, index) => (block.type === "tools" ? index : latestIndex),
      -1,
    );
    const blocks: BotStreamingReplyCardBlock[] = [];
    for (const [index, block] of streamingCardBlocks.entries()) {
      if (block.type === "message") {
        const text = block.text.trim();
        if (text) {
          blocks.push({ type: "message", text });
        }
        continue;
      }
      const summaries = block.toolIds
        .map((toolId) => session.toolCalls.get(toolId))
        .filter((toolCall): toolCall is BotReplyToolCallState => Boolean(toolCall))
        .map((toolCall) =>
          formatBotToolCallSummaryLine(toolCall, {
            workspacePath: context.workspacePath,
            locale,
          }),
        );
      if (summaries.length === 0) {
        continue;
      }
      blocks.push({
        type: "tools",
        title: toolSummaryTitle,
        summaries,
        expanded: streamingCardStatus === "running" && index === latestToolBlockIndex,
      });
    }
    if (blocks.length === 0) {
      blocks.push({
        type: "message",
        text: msg(locale, "streamingWorking"),
      });
    }
    return blocks;
  };
  const syncStreamingCardReply = async (trigger: string, force = false): Promise<void> => {
    if (!supportsStreamingCardReply() || (persistentPrivate && session.privateCardDeliveryUnknown)) {
      return;
    }
    const now = Date.now();
    // Bugfix：旧实现只在成功后更新时间基准，Feishu 失败时每个 stream event 都会真实发请求；
    // force 路径还会绕过普通节流。失败退避和熔断必须先于 force 判断，避免单次 400 被放大成风暴。
    if (streamingCardCircuitOpen || now < streamingCardNextAttemptAt) {
      return;
    }
    if (
      streamingCardHandle &&
      !force &&
      now - streamingCardLastUpdateAt < FEISHU_STREAMING_CARD_MIN_UPDATE_INTERVAL_MS
    ) {
      return;
    }
    const adapter = providers[bot.provider];
    const locale = await ctx.readMessageLocale();
    const state = {
      providerUserId: session.actor.providerUserId,
      locale,
      blocks: buildStreamingCardBlocks(locale),
      status: streamingCardStatus,
    };
    const states = adapter?.splitStreamingReplyCardStates?.(state) ?? [state];
    streamingCardQueue = streamingCardQueue
      .catch(() => undefined)
      .then(async () => {
        if (session.disposed || !(await isPrivateAuthorized())) return;
        let operation = streamingCardHandle ? "update" : "create";
        const requestController = new AbortController();
        ctx.state.streamingCardRequestControllers.add(requestController);
        const timeoutId = setTimeout(() => {
          requestController.abort(new Error("Feishu streaming card request timed out."));
        }, FEISHU_STREAMING_CARD_REQUEST_TIMEOUT_MS);
        try {
          for (
            let index = Math.min(streamingCardSegmentIndex, states.length - 1);
            index < states.length;
            index += 1
          ) {
            if (session.disposed || !(await isPrivateAuthorized())) return;
            const segmentState = states[index]!;
            operation = streamingCardHandle ? "update" : "create";
            const request = !streamingCardHandle
              ? adapter?.createStreamingReplyCard?.(bot, segmentState, requestController.signal)
              : adapter?.updateStreamingReplyCard?.(
                  bot,
                  streamingCardHandle,
                  segmentState,
                  requestController.signal,
                );
            const result = await Promise.race([
              request,
              new Promise<never>((_, reject) => {
                requestController.signal.addEventListener(
                  "abort",
                  () => reject(requestController.signal.reason),
                  { once: true },
                );
              }),
            ]);
            if (!streamingCardHandle) {
              streamingCardHandle = result ?? null;
              if (!streamingCardHandle) {
                // Bug 根因：飞书创建接口可能 code=0 却不返回 message_id。若把这种静默失败
                // 当成成功推进 segmentIndex，未投递的中间段会被永久跳过；必须统一进入退避重试。
                throw new Error("Feishu create streaming card returned no message_id.");
              }
            }
            if (index < states.length - 1) {
              // 修复原因：当前卡片达到飞书元素预算后必须保留为 sealed 历史段，
              // 后续 block 只写入新卡片，不能把已展示内容再次发送或继续更新旧 message_id。
              streamingCardSegmentIndex = index + 1;
              streamingCardHandle = null;
            }
          }
          if (persistentPrivate) session.privateDeliveryFailed = false;
          streamingCardLastUpdateAt = Date.now();
          streamingCardConsecutiveFailures = 0;
          streamingCardNextAttemptAt = 0;
        } catch (error) {
          // Bugfix: 第三方卡片只是 best-effort 展示，超时/失败不能阻塞 task_complete、
          // task_error 或 typing 清理等生命周期事件。
          if (persistentPrivate) {
            session.privateDeliveryFailed = true;
            session.privateCardDeliveryUnknown = !isRecord(error) || error.deliveryRejected !== true;
          }
          streamingCardConsecutiveFailures += 1;
          const errorMessage = error instanceof Error ? error.message : String(error);
          ctx.onDeliveryResult(bot, errorMessage);
          if (
            streamingCardConsecutiveFailures >= FEISHU_STREAMING_CARD_FAILURE_CIRCUIT_THRESHOLD
          ) {
            streamingCardCircuitOpen = true;
            botsLogger.warn(
              undefined,
              `Feishu streaming card circuit opened task=${context.activeTaskId} trigger=${trigger} operation=${operation} failures=${streamingCardConsecutiveFailures}: ${errorMessage}`,
            );
          } else {
            const retryDelayMs =
              FEISHU_STREAMING_CARD_FAILURE_BACKOFF_BASE_MS *
              2 ** (streamingCardConsecutiveFailures - 1);
            streamingCardNextAttemptAt = Date.now() + retryDelayMs;
            botsLogger.warn(
              undefined,
              `Feishu streaming card sync failed task=${context.activeTaskId} trigger=${trigger} operation=${operation} failures=${streamingCardConsecutiveFailures} retryDelayMs=${retryDelayMs}: ${errorMessage}`,
            );
          }
        } finally {
          clearTimeout(timeoutId);
          ctx.state.streamingCardRequestControllers.delete(requestController);
        }
      });
    await streamingCardQueue;
  };
  const sealStreamingCardReply = async (): Promise<void> => {
    if (!streamingCardHandle) {
      return;
    }
    // 修复原因：阻塞交互前的 Agent 输出与交互后的 continuation 属于两个可读段落。
    // 旧实现继续复用同一 message_id，导致问题/Plan 卡夹在中间但后续正文回写到旧卡。
    streamingCardStatus = "sealed";
    await syncStreamingCardReply("seal", true);
    streamingCardHandle = null;
    streamingCardSegmentIndex = 0;
    streamingCardBlocks.length = 0;
    streamingCardStatus = "running";
    streamingCardLastUpdateAt = 0;
  };
  const flushAssistantReplyBuffer = async (force = false) => {
    if (
      getMode() === "summary_changes" ||
      supportsStreamingCardReply() ||
      !session.assistantReplyBuffer
    ) {
      return;
    }
    const extracted = extractBotAssistantResponseMessages(session.assistantReplyBuffer, force);
    session.assistantReplyBuffer = extracted.rest;
    for (const text of extracted.messages) {
      session.sentAnyAssistantReply = true;
      await sendTaskOutbound(bot, createOutbound(session.actor, text));
    }
  };

  return {
    supportsStreamingCardReply,
    appendStreamingCardMessageChunk,
    appendStreamingCardMessages,
    hasStreamingCardMessageText,
    appendStreamingCardTool,
    setStatus(status) {
      streamingCardStatus = status;
    },
    reset() {
      streamingCardHandle = null;
      streamingCardBlocks.length = 0;
      streamingCardSegmentIndex = 0;
      streamingCardStatus = "running";
      streamingCardLastUpdateAt = 0;
      streamingCardConsecutiveFailures = 0;
      streamingCardNextAttemptAt = 0;
      streamingCardCircuitOpen = false;
    },
    syncStreamingCardReply,
    sealStreamingCardReply,
    flushAssistantReplyBuffer,
  };
}
