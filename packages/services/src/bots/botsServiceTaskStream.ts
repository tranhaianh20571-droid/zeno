import { privateSyncSupported, taskStreamKey, weixinContextKey } from "./botsServiceDomainHelpers.js";
import { BOT_AUTOMATION_DELIVERY_WARNING_TTL_MS, botsLogger, type TaskStreamSession } from "./botsServiceTypes.js";
import { findBot } from "./botConfigHelpers.js";
import { getWorkspaceKey, isWorkspaceAllowed } from "./workspaceHelpers.js";
import { getBotConversationKey } from "./groupSessions.js";
import { createAssistantReplyBlocks, createOutbound, groupCardFor, msg } from "./botsServiceHelpers.js";
import { createHash, randomUUID } from "node:crypto";
import { type BotReplyToolCallState, formatBotAssistantReplyBlocks } from "./replyFormatter.js";
import type { BotsServiceRuntime } from "./botsServiceRuntime.js";
import type {
  BotActor,
  BotConfig,
  BotContextState,
  BotOutboundMessage,
  TaskStreamMirrorableEvent,
  ZCodeAutomationBotDeliveryTarget,
  ZCodeStreamEvent,
} from "@zcode/shared";
import type { IZCodeTaskService } from "../session/zcodeTaskService.js";
import type { BotAutomationRunWatchParams } from "./bots.js";
import { createStreamingCardController } from "./botsServiceStreamingCard.js";
import { createTaskStreamEventHandler } from "./botsServiceTaskStreamEvents.js";

export function createBotsServiceTaskStream(ctx: BotsServiceRuntime) {
  const { deps, repo } = ctx;

  async function watchTaskStream(
    bot: BotConfig,
    actor: BotActor,
    context: BotContextState,
    user: BotConfig,
    automation: boolean | string = false,
  ): Promise<void> {
    const generation = ctx.state.storageGeneration;
    const key = taskStreamKey(context, actor);
    const previous = ctx.state.watchStarts.get(key) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(() => {
        if (generation !== ctx.state.storageGeneration || ctx.state.storageRecoveryPromise) return;
        return startTaskStream(bot, actor, context, user, automation);
      });
    ctx.state.watchStarts.set(key, pending);
    try {
      await pending;
    } finally {
      if (ctx.state.watchStarts.get(key) === pending) ctx.state.watchStarts.delete(key);
    }
  }

  async function startTaskStream(
    bot: BotConfig,
    actor: BotActor,
    context: BotContextState,
    user: BotConfig,
    automation: boolean | string = false,
  ): Promise<void> {
    const generation = ctx.state.storageGeneration;
    if (!context.activeTaskId) {
      return;
    }
    for (const [inputId, input] of Object.entries(context.group?.inputs ?? {})) {
      if (
        input.taskId !== context.activeTaskId ||
        !input.progress?.cardMessageId ||
        input.progress.cardStatus === input.progress.status
      )
        continue;
      await ctx.state.queueCards
        .update(
          JSON.stringify([
            bot.id,
            context.group!.chatId,
            context.activeTaskId,
            context.group!.authorizationId,
            inputId,
            context.group!.threadId,
          ]),
          input.progress.status,
        )
        .catch((error) => {
          botsLogger.warn(
            undefined,
            `restore queue card state failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
    const streamSubscriptionKey = taskStreamKey(context, actor);
    const existingSubscription = ctx.state.streamSubscriptions.get(streamSubscriptionKey);
    if (existingSubscription) {
      if (automation)
        existingSubscription.automation(typeof automation === "string" ? automation : undefined);
      return;
    }
    const persistentPrivate = !context.group && !automation && privateSyncSupported(bot);
    const bindingId = context.privateBindingId;
    const session: TaskStreamSession = {
      disposed: false,
      actor,
      user,
      automationPending: automation === true,
      automationRun: Boolean(automation),
      automationRuns: new Set<string>(typeof automation === "string" ? [automation] : []),
      imInteractionRun: !persistentPrivate,
      privateDeliveryFailed: false,
      privateCardDeliveryUnknown: false,
      resultRunId: "",
      resultSourceCommandId: undefined,
      resultInputOrigin: "desktop",
      resultPart: 0,
      resultMentionedUserIds: undefined,
      terminalRuns: new Set<string>(),
      assistantParts: [],
      assistantReplyBuffer: "",
      sentAnyAssistantReply: false,
      assistantPartToolIds: new Set<string>(),
      toolCalls: new Map<string, BotReplyToolCallState>(),
      sentToolCallReplyIds: new Set<string>(),
    };
    const isPrivateAuthorized = async (): Promise<boolean> => {
      if (!persistentPrivate) {
        if (context.group) return true;
        const currentBot = findBot(await repo.readConfig(), bot.id);
        return Boolean(
          currentBot?.enabled &&
          currentBot.provider === bot.provider &&
          currentBot.providerUserId === bot.providerUserId &&
          currentBot.credentialRef === bot.credentialRef,
        );
      }
      const currentBot = findBot(await repo.readConfig(), bot.id);
      const latest = (await repo.readState()).bots[bot.id];
      const recipient =
        currentBot?.provider === "weixin" ? latest?.privateRecipientId : currentBot?.providerUserId;
      return Boolean(
        currentBot?.enabled &&
        currentBot.provider === bot.provider &&
        recipient === session.actor.providerUserId &&
        latest &&
        latest.privateBindingId === bindingId &&
        isWorkspaceAllowed(
          latest.workspaceId ?? getWorkspaceKey(latest.workspacePath, latest.workspaceIdentity),
          currentBot.allowedWorkspaces,
        ) &&
        latest?.activeTaskId === context.activeTaskId &&
        getWorkspaceKey(latest.workspacePath, latest.workspaceIdentity) ===
          getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
      );
    };
    const zcodeTaskService = await ctx.resolveZCodeTaskServiceForContext(context);
    if (context.group) {
      // Bug 原因：旧会话尚未冷恢复时建立结果订阅会耗尽重试；先读取权威状态，
      // 再监听未来事件，避免新请求执行结束后无人消费结果。这里不提交历史输入。
      await zcodeTaskService.getBotGroupTaskBlockReason?.({
        taskId: context.activeTaskId,
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      });
      // 启动恢复与首条输入可能并发，等待期间另一路已建立订阅时直接复用。
      if (ctx.state.streamSubscriptions.has(streamSubscriptionKey)) return;
    }
    const automationGroupKey =
      session.actor.chatType === "group" && !context.group ? getBotConversationKey(session.actor) : null;
    const automationAuthorizationId = automationGroupKey
      ? (await repo.readState()).bots[automationGroupKey]?.group?.authorizationId
      : undefined;
    const sendTaskOutbound = async (
      targetBot: BotConfig,
      message: BotOutboundMessage,
    ): Promise<void> => {
      if (session.disposed && (context.group || persistentPrivate)) return;
      if (!(await isPrivateAuthorized())) return;
      if (session.privateDeliveryFailed) return;
      if (
        persistentPrivate &&
        bot.provider === "weixin" &&
        !session.imInteractionRun &&
        !(await deps.credentialService.load(weixinContextKey(bot, session.actor.providerUserId)))
      ) {
        session.privateDeliveryFailed = true;
        const locale = await ctx.readMessageLocale();
        ctx.onDeliveryResult(
          bot,
          locale === "en-US"
            ? "Send a message to the bot in Weixin, then retry."
            : "请在微信给机器人发一条消息后重试。",
        );
        return;
      }
      if (automationGroupKey) {
        const current = (await repo.readState()).bots[automationGroupKey]?.group;
        const currentBot = findBot(await repo.readConfig(), bot.id);
        if (
          !current?.enabled ||
          !currentBot?.enabled ||
          current.ownerId !== currentBot.providerUserId ||
          current.authorizationId !== automationAuthorizationId
        )
          return;
      }
      try {
        await ctx.sendOutbound(
          targetBot,
          context.group
            ? {
                ...message,
                groupTaskId: context.activeTaskId!,
                threadId: session.actor.threadId ?? context.group.threadId,
                rootMessageId: session.actor.rootMessageId ?? context.group.rootMessageId,
                conversationThreadId: session.actor.conversationThreadId,
                groupSourceCommandId: session.resultSourceCommandId,
                groupCard: groupCardFor(session.actor, context),
                replyToMessageId: session.actor.providerMessageId,
                mentionedUserIds:
                  message.mentionedUserIds ??
                  (message.selection || session.resultPart === 0 ? session.resultMentionedUserIds : undefined),
                ...(!message.selection && session.resultRunId
                  ? {
                      deliveryId: createHash("sha256")
                        .update(
                          JSON.stringify([
                            bot.id,
                            context.group.chatId,
                            context.activeTaskId,
                            session.resultRunId,
                            session.resultPart++,
                          ]),
                        )
                        .digest("hex"),
                    }
                  : {}),
                // 来源保留在关联元数据中；拼进正文会产生多余的 Desktop／Mobile Web 标签。
                text: message.text,
              }
            : message,
          automationGroupKey
            ? async () => {
                const current = (await repo.readState()).bots[automationGroupKey]?.group;
                const currentBot = findBot(await repo.readConfig(), bot.id);
                return Boolean(
                  current?.enabled &&
                  currentBot?.enabled &&
                  current.ownerId === currentBot.providerUserId &&
                  current.authorizationId === automationAuthorizationId,
                );
              }
            : undefined,
        );
      } catch (error) {
        if (!persistentPrivate) throw error;
        session.privateDeliveryFailed = true;
      }
    };
    const streamingCard = createStreamingCardController({
      ctx,
      session,
      bot,
      context,
      persistentPrivate,
      isPrivateAuthorized,
      sendTaskOutbound,
    });
    const handleStreamEventImpl = createTaskStreamEventHandler({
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
      onMirrorEvent: (event) => handleStreamEvent(event, false),
      sendTaskOutbound,
    });
    const handleStreamEvent = async (
      event: ZCodeStreamEvent | TaskStreamMirrorableEvent,
      shouldBroadcast = true,
    ): Promise<void> => {
      try {
        await handleStreamEventImpl(event, shouldBroadcast);
      } finally {
        if (
          persistentPrivate &&
          session.privateDeliveryFailed &&
          (event.type === "task_complete" || event.type === "task_error") &&
          (await isPrivateAuthorized())
        ) {
          const locale = await ctx.readMessageLocale();
          const texts = formatBotAssistantReplyBlocks(
            createAssistantReplyBlocks(session.assistantParts, session.toolCalls, "assistant_changes", undefined),
            { workspacePath: context.workspacePath, locale },
          );
          const text =
            texts.join("\n\n") ||
            (event.type === "task_error" ? event.error : msg(locale, "received"));
          const id = randomUUID();
          session.privateDeliveryFailed = false;
          ctx.state.failedPrivateDeliveries.set(bot.id, {
            id,
            bindingId,
            taskId: context.activeTaskId!,
            message: createOutbound(session.actor, text),
            sending: false,
          });
          const runtime = ctx.state.runtimeByBotId.get(bot.id);
          ctx.setRuntimeStatus({
            botId: bot.id,
            provider: bot.provider,
            status: runtime?.status ?? "idle",
            deliveryRetryId: id,
          });
        }
      }
    };
    let streamEventQueue: Promise<void> = Promise.resolve();
    const enqueueStreamEvent = (
      event: ZCodeStreamEvent | TaskStreamMirrorableEvent,
    ): Promise<void> => {
      const shouldBroadcast = !ctx.state.forwardedTaskEvents.has(event);
      ctx.state.forwardedTaskEvents.add(event);
      const nextStreamEvent = streamEventQueue.then(() =>
        handleStreamEvent(event, shouldBroadcast),
      );
      // Bugfix: ZCode Agent 事件分发不保证等待 async listener。微信这类离散消息如果并发发送，
      // task_complete 的 Change summary 可能抢在前面正文 flush 之前到达客户端，所以这里按任务串行消费。
      streamEventQueue = nextStreamEvent.catch((error: unknown) => {
        botsLogger.warn(
          event.traceId,
          `bot task stream event failed task=${event.taskId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      return streamEventQueue;
    };
    const dynamicTaskEvent = (
      zcodeTaskService as Partial<Pick<IZCodeTaskService, "onDynamicTaskEvent">>
    ).onDynamicTaskEvent;
    // Bugfix: 远控/共享 host 场景会通过 workspace+task mirror 分发流事件。
    // 这里优先订阅 workspace 级事件，避免只监听本地 taskId relay 时漏掉 channel 回复。
    // 恢复可能发生在远端任务准备期间；旧 continuation 不能在状态重建后重新挂上订阅。
    if (generation !== ctx.state.storageGeneration || ctx.state.storageRecoveryPromise || ctx.state.shutdownPromise) return;
    const streamDisposable = ctx.state.taskStreamHub.add(
      JSON.stringify([
        getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
        context.activeTaskId,
      ]),
      streamSubscriptionKey,
      (receive) =>
        dynamicTaskEvent
          ? dynamicTaskEvent({
              workspacePath: context.workspacePath,
              workspaceIdentity: context.workspaceIdentity,
              taskId: context.activeTaskId!,
              // Bugfix: Bot channel 使用 direct stream 语义。
              // 手机远控 replayable 的 mirror replay / snapshot gap recovery 会改变 bot 回复边界，
              // 这里使用 bot 专属 continuous 订阅，避免远控恢复逻辑影响飞书/微信等 channel。
              deliveryKind: "bot-channel-continuous",
            })(receive)
          : zcodeTaskService.onDynamicStreamEvent(context.activeTaskId!)(receive),
      enqueueStreamEvent,
    );
    ctx.state.streamSubscriptions.set(streamSubscriptionKey, {
      imInput() {
        if (!session.resultRunId) session.imInteractionRun = true;
      },
      automation(runId) {
        if (runId) session.automationRuns.add(runId);
        else {
          session.automationPending = true;
          if (!session.resultRunId) session.automationRun = true;
        }
      },
      dispose() {
        session.disposed = true;
        streamDisposable.dispose();
      },
    });
    if (!context.group && !persistentPrivate) ctx.startTyping(bot, session.actor, context.activeTaskId);
  }

  function warnAutomationDeliveryOnce(params: {
    target: ZCodeAutomationBotDeliveryTarget;
    reason: string;
  }): void {
    const key = `${params.target.provider}:${params.target.botId}:${params.reason}`;
    const now = Date.now();
    const previousAt = ctx.state.automationDeliveryWarningAtByKey.get(key) ?? 0;
    if (now - previousAt < BOT_AUTOMATION_DELIVERY_WARNING_TTL_MS) return;
    ctx.state.automationDeliveryWarningAtByKey.set(key, now);
    botsLogger.warn(
      undefined,
      `automation Bot delivery skipped provider=${params.target.provider} bot=${params.target.botId} reason=${params.reason}`,
    );
  }

  async function watchAutomationRun(params: BotAutomationRunWatchParams): Promise<void> {
    const config = await repo.readConfig();
    const bot = findBot(config, params.target.botId);
    if (!bot) {
      warnAutomationDeliveryOnce({ target: params.target, reason: "bot_missing" });
      return;
    }
    if (!bot.enabled) {
      warnAutomationDeliveryOnce({ target: params.target, reason: "bot_disabled" });
      return;
    }
    if (bot.provider !== params.target.provider) {
      warnAutomationDeliveryOnce({ target: params.target, reason: "provider_mismatch" });
      return;
    }
    if (params.target.chatType === "private") await ctx.reconcilePrivateSynchronization(bot.id);
    let conversationThreadId: string | null | undefined;
    if (params.target.chatType === "group") {
      const states = (await repo.readState()).bots;
      const state =
        states[
          getBotConversationKey({
            botId: bot.id,
            chatType: "group",
            chatId: params.target.providerUserId,
            threadId: params.target.threadId,
          })
        ];
      if (!state?.group?.enabled || state.group.ownerId !== bot.providerUserId) {
        warnAutomationDeliveryOnce({ target: params.target, reason: "group_not_authorized" });
        return;
      }
      // 旧 alias 不能继续回退到默认任务；话题投递必须存在独立的授权会话。
      conversationThreadId = state.group.threadId ?? null;
    }
    const actor: BotActor = {
      provider: params.target.provider,
      botId: params.target.botId,
      providerUserId: params.target.providerUserId,
      chatType: params.target.chatType,
      threadId: params.target.threadId,
      conversationThreadId,
      rootMessageId: params.target.rootMessageId,
      ...(params.target.chatType === "group" ? { chatId: params.target.providerUserId } : {}),
    };
    const context: BotContextState = {
      botId: bot.id,
      workspacePath: params.workspacePath,
      ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
      mode: "task",
      activeTaskId: params.taskId,
      updatedAt: Date.now(),
    };
    // Automation 回推固定为终态摘要；不能复用用户当前 replyMode，否则 streaming/card
    // 会在后台任务执行过程中向原会话持续发送中间过程。
    await watchTaskStream(
      bot,
      actor,
      context,
      {
        ...bot,
        replyMode: "summary_changes",
      },
      params.runId ?? true,
    );
  }

  return {
    watchTaskStream,
    startTaskStream,
    warnAutomationDeliveryOnce,
    watchAutomationRun,
  };
}
