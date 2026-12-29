import {
  appendAssistantMessagePart,
  type BotActor,
  type BotConfig,
  type BotContextState,
  type BotOutboundMessage,
  normalizeBotReplyGranularity,
  type SelectionPrompt,
  type TaskStreamMirrorableEvent,
  type ZCodeStreamEvent,
} from "@zcode/shared";
import { findBot } from "./botConfigHelpers.js";
import { getBotStateKey } from "./groupSessions.js";
import {
  createAssistantReplyBlocks,
  createOutbound,
  formatBotPermissionOptionDescription,
  formatBotPermissionOptionLabel,
  groupCardFor,
  isBotPermissionRejectOption,
  msg,
  sortBotPermissionOptions,
} from "./botsServiceHelpers.js";
import { createHash } from "node:crypto";
import {
  formatBotAssistantReplyBlocks,
  formatBotPermissionRequestSummary,
  formatBotToolCallReply,
  isBotToolCallReplyTerminal,
  updateBotReplyToolCalls,
} from "./replyFormatter.js";
import { getActorContextKey } from "./botsServiceDomainHelpers.js";
import { createCompletedElicitationOutbound } from "./botsServiceElicitationHelpers.js";
import { readLatestAssistantTurnChangeSummary } from "./statusFormatting.js";
import type { BotsServiceRuntime } from "./botsServiceRuntime.js";
import type { StreamingCardController, TaskStreamSession } from "./botsServiceTypes.js";
import type { IZCodeTaskService } from "../session/zcodeTaskService.js";

export interface TaskStreamEventHandlerParams {
  ctx: BotsServiceRuntime;
  session: TaskStreamSession;
  streamingCard: StreamingCardController;
  bot: BotConfig;
  context: BotContextState;
  streamSubscriptionKey: string;
  automation: boolean | string | undefined;
  persistentPrivate: boolean;
  zcodeTaskService: IZCodeTaskService;
  isPrivateAuthorized: () => Promise<boolean>;
  onMirrorEvent: (
    event: ZCodeStreamEvent | TaskStreamMirrorableEvent,
    shouldBroadcast?: boolean,
  ) => Promise<void>;
  sendTaskOutbound: (
    targetBot: BotConfig,
    message: BotOutboundMessage,
  ) => Promise<void>;
}

export function createTaskStreamEventHandler(params: TaskStreamEventHandlerParams) {
  const {
    ctx,
    session,
    streamingCard,
    bot,
    context,
    streamSubscriptionKey,
    automation,
    persistentPrivate,
    zcodeTaskService,
    isPrivateAuthorized,
    onMirrorEvent,
    sendTaskOutbound,
  } = params;
  const { repo } = ctx;
  const getMode = () =>
    context.group || session.automationRun
      ? "summary_changes"
      : normalizeBotReplyGranularity(bot.provider, session.user.replyMode);

  const handleStreamEventImpl = async (
    event: ZCodeStreamEvent | TaskStreamMirrorableEvent,
    shouldBroadcast = true,
  ): Promise<void> => {
    if (session.disposed) return;
    if (event.type === "task_stream_mirror_batch") {
      if (shouldBroadcast) {
        await ctx.broadcastTaskStreamEvent(context, event);
      }
      // Bugfix: 共享 host / 远控下 UI 收到的是 workspace 级 mirror batch。
      // 旧逻辑只识别裸 stream event，导致 UI 正常流式显示但 Bot channel 没有任何可发送回复。
      for (const op of event.ops) {
        if (op.kind === "stream_event") {
          await onMirrorEvent(op.event, false);
        }
      }
      return;
    }
    if (
      typeof automation === "string" &&
      !persistentPrivate &&
      event.traceId !== automation &&
      event.inputId !== automation
    )
      return;
    if (persistentPrivate) {
      if (!(await isPrivateAuthorized())) return;
      const runId = event.inputId ?? event.traceId;
      if (event.type === "task_run_started") {
        if (runId && (session.terminalRuns.has(runId) || session.resultRunId === runId)) return;
        session.resultRunId = runId ?? "";
        session.privateDeliveryFailed = false;
        session.privateCardDeliveryUnknown = false;
        session.user = findBot(await repo.readConfig(), bot.id) ?? session.user;
        session.resultSourceCommandId = event.inputId;
        session.automationRun =
          session.automationRuns.delete(runId ?? "") ||
          session.automationRuns.delete(event.traceId) ||
          session.automationPending;
        session.automationPending = false;
        // 桌面/手机轮次只能同步输出，不能凭常驻订阅增加 IM 审批入口。
        session.imInteractionRun = ctx.state.privateImTraces.has(
          JSON.stringify([streamSubscriptionKey, event.traceId]),
        );
        session.assistantParts = [];
        session.assistantReplyBuffer = "";
        session.sentAnyAssistantReply = false;
        session.assistantPartToolIds.clear();
        session.toolCalls.clear();
        session.sentToolCallReplyIds.clear();
        streamingCard.reset();
      } else {
        if (runId && session.terminalRuns.has(runId)) return;
        if (!session.resultRunId && runId) session.resultRunId = runId;
        if (session.resultSourceCommandId && event.inputId && session.resultSourceCommandId !== event.inputId)
          return;
      }
      if (event.type === "task_complete" || event.type === "task_error") {
        if (runId) session.terminalRuns.add(runId);
        // continuous 不重放旧轮；有界保留重复终态保护。
        if (session.terminalRuns.size > 128) session.terminalRuns.delete(session.terminalRuns.values().next().value!);
      }
      if (
        !session.imInteractionRun &&
        (event.type === "permission_request" || event.type === "elicitation_request")
      )
        return;
    }
    if (context.group) {
      const latest = (await repo.readState()).bots[getBotStateKey(context)];
      const currentBot = findBot(await repo.readConfig(), bot.id);
      if (
        !latest?.group?.enabled ||
        latest.activeTaskId !== context.activeTaskId ||
        latest.group.ownerId !== currentBot?.providerUserId ||
        !currentBot.enabled
      )
        return;
      // 停止续接后旧输入可能迟到；不能用它覆盖新轮的缓存、表情或投递目标。
      if (
        latest.group.threadId &&
        session.resultSourceCommandId &&
        event.inputId &&
        event.type !== "task_run_started" &&
        event.inputId !== session.resultSourceCommandId
      )
        return;
      if (event.type === "task_complete" || event.type === "task_error") {
        const terminalKey = event.inputId ?? event.traceId ?? session.resultRunId;
        if (terminalKey && session.terminalRuns.has(terminalKey)) return;
        if (terminalKey) session.terminalRuns.add(terminalKey);
      }
      if (event.type === "turn_steer_status" && event.status !== "drained") {
        for (const id of event.pendingInputIds ?? []) {
          const input = latest.group.inputs?.[id];
          if (!input || input.taskId !== context.activeTaskId) continue;
          await ctx.updateGroupInputReaction(
            bot,
            context,
            input.source.messageId,
            event.reason === "session_resumed" ? "discarded" : "cancelled",
          );
          // 话题不再提供排队/Steer 交互；旧运行丢弃事件只更新原输入状态与表情。
          if (latest.group.threadId) continue;
          const locale = await ctx.readMessageLocale();
          const text =
            event.reason === "session_resumed"
              ? locale === "en-US"
                ? "Queued input was discarded after runtime restart; it was not executed."
                : "排队输入已在运行时重启后丢弃，未执行。"
              : locale === "en-US"
                ? "Queued input was removed or rejected; it will not execute."
                : "排队输入已删除或被拒绝，不会执行。";
          const inputActor: BotActor = {
            ...session.actor,
            providerUserId: input.source.senderId,
            providerMessageId: input.source.messageId,
            mentionedBot: input.source.mentionedBot,
            threadId: input.source.threadId ?? context.group.threadId,
            rootMessageId: input.source.rootMessageId ?? context.group.rootMessageId,
            conversationThreadId: context.group.threadId ?? null,
          };
          await ctx.sendOutbound(bot, {
            ...createOutbound(inputActor, text),
            groupTaskId: context.activeTaskId!,
            groupCard: groupCardFor(inputActor, context),
            replyToMessageId: input.source.messageId,
            deliveryId: createHash("sha256")
              .update(`${id}:${event.status}:${event.reason}`)
              .digest("hex"),
          });
        }
        return;
      }
      if (event.type === "task_run_started") session.resultInputOrigin = event.inputOrigin ?? "desktop";
      if (event.type === "task_run_started" || event.inputId) {
        const source = event.inputId ? latest.group.inputs?.[event.inputId]?.source : undefined;
        // 按本轮可信输入解析，不能把无来源的桌面结果或重试归给群 owner/最近发言者。
        const isTopicReply = !!(source?.threadId ?? latest.group.threadId);
        session.resultMentionedUserIds = source
          ? [
              ...new Set(
                (source.messages ?? [source])
                  .filter((item) => !isTopicReply || item.mentionedBot === true)
                  .map((item) => item.senderId),
              ),
            ]
          : undefined;
        if (!session.resultMentionedUserIds?.length) session.resultMentionedUserIds = undefined;
        session.actor = {
          ...session.actor,
          providerUserId: source?.senderId ?? latest.group.ownerId,
          displayName:
            source?.senderName ?? (session.resultInputOrigin === "mobile" ? "Mobile Web" : "Desktop"),
          providerMessageId: source?.messageId,
          mentionedBot: source?.mentionedBot,
          threadId: source?.threadId ?? latest.group.threadId,
          rootMessageId: source?.rootMessageId ?? latest.group.rootMessageId,
          conversationThreadId:
            source?.threadId && source.threadId !== latest.group.threadId
              ? (latest.group.threadId ?? null)
              : undefined,
        };
        context.group = { ...latest.group, initiatorId: source?.senderId };
      }
      if (event.type === "task_run_started") {
        await ctx.updateGroupInputReaction(bot, context, session.actor.providerMessageId, "working");
        session.resultRunId = event.inputId ?? event.traceId;
        session.resultSourceCommandId = event.inputId;
        session.resultPart = 0;
        session.assistantParts = [];
        session.assistantReplyBuffer = "";
        session.sentAnyAssistantReply = false;
        session.assistantPartToolIds.clear();
        session.toolCalls.clear();
        session.sentToolCallReplyIds.clear();
        await ctx.writeContext(context, false, context.activeTaskId);
      }
    }
    if (context.group && !session.resultRunId) {
      session.resultRunId = event.inputId ?? event.traceId;
      session.resultSourceCommandId = event.inputId;
    }
    if (shouldBroadcast) {
      await ctx.broadcastTaskStreamEvent(context, event);
    }
    // Bugfix: 第三方默认回复需要随 AssistantMessageResponse 流式发送；
    // 但 /status Progress 仍然要独立缓存，避免受发送颗粒度影响。
    ctx.updateLiveStatusProgress(event);
    if (event.type === "agent_message_chunk") {
      session.assistantParts = appendAssistantMessagePart(session.assistantParts, {
        type: "content",
        content: event.content,
      });
      if (streamingCard.supportsStreamingCardReply()) {
        streamingCard.appendStreamingCardMessageChunk(event.content);
        await streamingCard.syncStreamingCardReply(event.type, false);
        return;
      }
      if (getMode() !== "summary_changes") {
        session.assistantReplyBuffer += event.content;
        // 第三方平台消息是离散气泡；formatter 负责把当前 buffer 按长度约束拆成可发送消息。
        await streamingCard.flushAssistantReplyBuffer(false);
      }
      return;
    }
    if (event.type === "agent_thought_chunk") {
      session.assistantParts = appendAssistantMessagePart(session.assistantParts, {
        type: "thought",
        content: event.content,
      });
    }
    if (event.type === "tool_call" || event.type === "tool_call_update") {
      if (streamingCard.supportsStreamingCardReply()) {
        streamingCard.appendStreamingCardTool(event.toolId);
      }
      if (!streamingCard.supportsStreamingCardReply()) {
        await streamingCard.flushAssistantReplyBuffer(true);
      }
      // Bugfix: summary_changes 完成消息需要参考 UI latestPart。
      // tool_call_update 可能在缺少 tool_call 首帧时先到，需像 UI 一样补一个 tool-call part 边界。
      if (!session.assistantPartToolIds.has(event.toolId)) {
        session.assistantPartToolIds.add(event.toolId);
        session.assistantParts = appendAssistantMessagePart(session.assistantParts, {
          type: "tool-call",
          toolId: event.toolId,
        });
      }
    }
    updateBotReplyToolCalls(session.toolCalls, event);
    if (event.type === "tool_call" && streamingCard.supportsStreamingCardReply()) {
      await streamingCard.syncStreamingCardReply(event.type, true);
    }
    if (event.type === "tool_call_update" && streamingCard.supportsStreamingCardReply()) {
      await streamingCard.syncStreamingCardReply(event.type, isBotToolCallReplyTerminal(event.status));
    }
    if (
      event.type === "tool_call_update" &&
      getMode() === "assistant_toolcalls_changes" &&
      isBotToolCallReplyTerminal(event.status) &&
      !session.sentToolCallReplyIds.has(event.toolId)
    ) {
      const toolCall = session.toolCalls.get(event.toolId);
      if (toolCall) {
        session.sentToolCallReplyIds.add(event.toolId);
        session.sentAnyAssistantReply = true;
        await sendTaskOutbound(
          bot,
          createOutbound(
            session.actor,
            formatBotToolCallReply(toolCall, {
              workspacePath: context.workspacePath,
              locale: await ctx.readMessageLocale(),
            }),
          ),
        );
      }
    }
    if (event.type === "permission_request") {
      const locale = await ctx.readMessageLocale();
      ctx.stopTyping(event.taskId);
      await streamingCard.sealStreamingCardReply();
      await ctx.broadcastTaskListChange(context, event.taskId, "permission_request", {
        permissionRequest: event,
      });
      // Bugfix: UI 会把 ZCode Agent 原始权限选项规整成“允许/始终允许/拒绝”的固定顺序和文案；
      // 机器人之前直接展示 provider 原始英文 name，还额外加取消按钮，导致同一个权限请求在飞书和 UI 看起来不一致。
      const permissionOptions = sortBotPermissionOptions(event.options);
      const permissionSelection: SelectionPrompt = {
        id: `permission-${event.requestId}`,
        title: formatBotPermissionRequestSummary(event, {
          locale,
          workspacePath: context.workspacePath,
        }),
        action: "permission.respond",
        showCancel: false,
        options: permissionOptions.map((option) => {
          const isDenyOption = isBotPermissionRejectOption(option);
          return {
            id: isDenyOption
              ? `/deny ${event.requestId}`
              : `/approve ${event.requestId} ${option.optionId}`,
            label: formatBotPermissionOptionLabel(option, locale),
            description: formatBotPermissionOptionDescription(option, event, locale),
          };
        }),
      };
      // Bugfix: Telegram callback_data 只有 64 字节，真实 toolCallId/requestId 可能过长。
      // 因此按钮只回传短序号，真实 requestId/optionId 暂存在当前 bot context 中再解析。
      const pendingPermissionOptions = permissionOptions.map((option) => {
        const isDenyCommand = isBotPermissionRejectOption(option);
        return {
          requestId: event.requestId,
          optionId: option.optionId,
          command: isDenyCommand ? ("deny" as const) : ("approve" as const),
          label: formatBotPermissionOptionLabel(option, locale),
          response: option.response,
        };
      });
      Object.assign(context, { pendingPermissionOptions });
      await ctx.writeContext({ ...context, pendingPermissionOptions }, false, context.activeTaskId);
      const [permissionReply] = await ctx.createSelectionReply(
        session.actor,
        permissionSelection,
        await ctx.readMessageLocale(),
      );
      if (permissionReply) {
        if (ctx.shouldUseTransientInteractionCard(bot, session.user)) {
          // 原因：Feishu 群配置归一化后也会走临时卡分支，不能因此跳过群卡授权字段。
          await ctx.upsertTransientInteractionCard(
            bot,
            session.actor,
            event.taskId,
            context.group
              ? {
                  ...permissionReply,
                  mentionedUserIds: ctx.state.adminAttention.mention(
                    session.actor,
                    bot.providerUserId,
                    `permission:${event.taskId}:${event.requestId}`,
                  ),
                  groupTaskId: context.activeTaskId!,
                  groupCard: groupCardFor(session.actor, context),
                }
              : permissionReply,
          );
        } else {
          await sendTaskOutbound(
            bot,
            context.group
              ? ctx.administratorReply(
                  session.actor,
                  bot,
                  `permission:${event.taskId}:${event.requestId}`,
                  permissionReply,
                )
              : permissionReply,
          );
        }
      }
      return;
    }
    if (event.type === "elicitation_request") {
      await streamingCard.sealStreamingCardReply();
      await ctx.handleElicitationRequest(bot, session.user, session.actor, context, event, session.resultMentionedUserIds);
      return;
    }
    if (event.type === "elicitation_response") {
      await ctx.clearPendingElicitationForRequest(context, event.requestId);
      await ctx.broadcastTaskListChange(context, event.taskId, "elicitation_resolved", {
        requestId: event.requestId,
      });
      return;
    }
    if (event.type === "task_complete" || event.type === "task_error") {
      if (context.group) {
        await ctx.updateGroupInputReaction(
          bot,
          context,
          session.actor.providerMessageId,
          event.type === "task_error"
            ? "failed"
            : /stop|cancel|interrupt|abort/iu.test(event.stopReason)
              ? "stopped"
              : "done",
        );
      }
      ctx.state.privateImTraces.delete(JSON.stringify([streamSubscriptionKey, event.traceId]));
      ctx.state.runningTasks.delete(event.taskId);
      ctx.state.liveStatusProgressByTaskId.delete(event.taskId);
      ctx.stopTyping(event.taskId);
      if (context.pendingElicitation?.taskId === event.taskId) {
        ctx.clearPendingElicitationSelection(context.pendingElicitation);
        await ctx.writeContext(
          { ...context, pendingElicitation: undefined },
          false,
          context.activeTaskId,
        );
      }
      const transientCard = ctx.state.transientInteractionCards.get(getActorContextKey(session.actor));
      if (transientCard?.taskId === event.taskId) {
        const pendingElicitation = context.pendingElicitation;
        await ctx.finalizeTransientInteractionCard(
          session.actor,
          pendingElicitation
            ? createCompletedElicitationOutbound(
                session.actor,
                pendingElicitation,
                await ctx.readMessageLocale(),
                "cancel",
              )
            : createOutbound(
                session.actor,
                event.type === "task_error"
                  ? msg(await ctx.readMessageLocale(), "taskFailed", {
                      message: event.error,
                    })
                  : msg(await ctx.readMessageLocale(), "received"),
              ),
        );
      }
      // Bugfix: ZCode Agent 终态事件可能先于 task index/meta 落盘广播到 Bots。
      // 如果这里立刻用旧 meta 更新 sidebar，随后列表再刷新到终态 meta，会出现状态/摘要跳一下。
      // 因此终态广播前短重试读取一次稳定 meta，尽量用同一帧完成 UI 增量更新。
      const completedTask = await ctx.readTerminalTaskMeta(context, event.taskId, event.type).catch(
        () => null,
      );
      await ctx.broadcastTaskListChange(
        context,
        event.taskId,
        event.type === "task_error" ? "error" : "completed",
        {
          ...(completedTask ? { task: completedTask } : {}),
          ...(event.type === "task_error" ? { error: event.error } : {}),
        },
      );
      if (!context.group && !persistentPrivate) {
        ctx.state.streamSubscriptions.get(streamSubscriptionKey)?.dispose();
        ctx.state.streamSubscriptions.delete(streamSubscriptionKey);
      }
      if (event.type === "task_error") {
        if (streamingCard.supportsStreamingCardReply()) {
          streamingCard.setStatus("error");
          if (!streamingCard.hasStreamingCardMessageText()) {
            streamingCard.appendStreamingCardMessages([
              msg(await ctx.readMessageLocale(), "taskFailed", {
                message: event.error,
              }),
            ]);
          }
          await streamingCard.syncStreamingCardReply(event.type, true);
          return;
        }
        await sendTaskOutbound(
          bot,
          createOutbound(
            session.actor,
            msg(await ctx.readMessageLocale(), "taskFailed", {
              message: event.error,
            }),
          ),
        );
        return;
      }

      if (context.group && /stop|cancel|interrupt|abort/iu.test(event.stopReason)) {
        // 停止通知会触发群内其他机器人继续回复；主聊天与话题统一静默，前面的状态清理仍保留。
        return;
      }
      const mode = getMode();
      const locale = await ctx.readMessageLocale();
      const completedSnapshot = await zcodeTaskService
        .getTaskSnapshot({
          taskId: event.taskId,
          workspacePath: context.workspacePath,
          workspaceIdentity: context.workspaceIdentity,
        })
        .catch(() => null);
      const latestTurnChangeSummary = readLatestAssistantTurnChangeSummary(completedSnapshot);
      if (streamingCard.supportsStreamingCardReply()) {
        const changeSummaryMessages = formatBotAssistantReplyBlocks(
          createAssistantReplyBlocks([], new Map(), mode, latestTurnChangeSummary),
          {
            workspacePath: context.workspacePath,
            locale,
          },
        );
        if (changeSummaryMessages.length > 0) {
          streamingCard.appendStreamingCardMessages(changeSummaryMessages);
        }
        streamingCard.setStatus("completed");
        await streamingCard.syncStreamingCardReply(event.type, true);
        session.sentAnyAssistantReply = true;
        return;
      }
      let replyMessages: string[] = [];
      if (mode === "summary_changes") {
        const replyBlocks = createAssistantReplyBlocks(
          session.assistantParts,
          session.toolCalls,
          mode,
          latestTurnChangeSummary,
        );
        replyMessages = formatBotAssistantReplyBlocks(replyBlocks, {
          workspacePath: context.workspacePath,
          locale,
        });
      } else {
        await streamingCard.flushAssistantReplyBuffer(true);
        const changeSummaryBlocks = createAssistantReplyBlocks(
          [],
          new Map(),
          mode,
          latestTurnChangeSummary,
        );
        replyMessages = formatBotAssistantReplyBlocks(changeSummaryBlocks, {
          workspacePath: context.workspacePath,
          locale,
        });
      }
      if (replyMessages.length === 0 && !session.sentAnyAssistantReply) {
        const source = session.resultSourceCommandId
          ? context.group?.inputs?.[session.resultSourceCommandId]?.source
          : undefined;
        // 无 @ 续聊允许模型不参与，空输出不能再被“任务已完成”兜底变成抢答。
        if (
          context.group?.threadId &&
          source?.botIdentity &&
          source.mentionedBot === false &&
          !source.messages?.some((message) => message.mentionedBot === true)
        )
          return;
        await sendTaskOutbound(
          bot,
          createOutbound(session.actor, locale === "en-US" ? "Task completed." : "任务已完成。"),
        );
        return;
      }
      for (const text of replyMessages) {
        session.sentAnyAssistantReply = true;
        await sendTaskOutbound(bot, createOutbound(session.actor, text));
      }
    }
  };

  return handleStreamEventImpl;
}
