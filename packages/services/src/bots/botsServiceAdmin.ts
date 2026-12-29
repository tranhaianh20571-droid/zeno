import { createTelegramChannelRuntime } from "./telegramChannelRuntime.js";
import { createWeixinChannelRuntime } from "./weixinChannelRuntime.js";
import { createFeishuChannelRuntime } from "./feishuChannelRuntime.js";
import { beginFeishuAppRegistration, pollFeishuAppRegistration } from "./providers/feishuAppRegistration.js";
import {
  beginWeixinRegistration as beginWeixinQrRegistration,
  pollWeixinRegistration as pollWeixinQrRegistration,
} from "./providers/weixinRegistration.js";
import { findBot, normalizeBotConfig, normalizeConfigBots } from "./botConfigHelpers.js";
import { normalizeAllowedWorkspaces } from "./workspaceHelpers.js";
import {
  BOT_BIND_CODE_TTL_MS,
  buildBotCredentialKey,
  buildBotWebhookSecretKey,
  normalizeBotCommandPolicy,
  normalizeBotCurrentOptions,
} from "./config.js";
import {
  ALL_BOT_WORKSPACES,
  type BotConfig,
  type BotGroupDelivery,
  isFeishuBotProvider,
  normalizeBotReplyGranularity,
} from "@zcode/shared";
import { createCode, delay, validateBotConfig } from "./botsServiceHelpers.js";
import { botsLogger } from "./botsServiceTypes.js";
import { replyToBotChannel } from "#src/bots/channelReply.js";
import { getBotConversationKey } from "./groupSessions.js";
import type { BotsServiceRuntime } from "./botsServiceRuntime.js";
import type {
  BotBindCodeResult,
  BotCreateBindCodeParams,
  BotSaveBotParams,
  BotTestResult,
  IBotsService,
} from "./bots.js";

export function createBotsServiceAdmin(
  ctx: BotsServiceRuntime,
  runtimes: {
    telegramRuntime: ReturnType<typeof createTelegramChannelRuntime>;
    weixinRuntime: ReturnType<typeof createWeixinChannelRuntime>;
    feishuRuntime: ReturnType<typeof createFeishuChannelRuntime>;
  },
): Pick<
  IBotsService,
  | "syncAppRuntimePreferences"
  | "getStatus"
  | "recoverStorage"
  | "beginFeishuRegistration"
  | "pollFeishuRegistration"
  | "beginWeixinRegistration"
  | "pollWeixinRegistration"
  | "saveConfig"
  | "listBots"
  | "saveBot"
  | "removeBotSecret"
  | "deleteBot"
  | "testBot"
  | "createBindCode"
  | "replyToChannel"
  | "getBotStates"
  | "reconcileGroupResult"
  | "resendGroupResult"
  | "setGroupEnabled"
  | "retryPrivateDelivery"
  | "resetBotState"
> {
  const { deps, repo, providers } = ctx;
  const { telegramRuntime, weixinRuntime, feishuRuntime } = runtimes;
  return {
async syncAppRuntimePreferences(preferences) {
  await deps.remoteWorkspaceService?.syncAppRuntimePreferences?.(preferences);
},
async getStatus() {
  const config = await repo.readConfig();
  const state = await repo.readState();
  return {
    botsCount: config.bots.length,
    enabledBotsCount: config.bots.filter((bot) => bot.enabled).length,
    contextsCount: Object.keys(state.bots).length,
    botRuntime: config.bots.map((bot) => {
      const runtime = ctx.state.runtimeByBotId.get(bot.id);
      return (
        runtime ?? {
          botId: bot.id,
          provider: bot.provider,
          status: bot.enabled ? "idle" : "disabled",
          message: bot.enabled ? "Bot is configured." : "Bot is disabled.",
          offset: state.bots[bot.id]?.telegramOffset,
        }
      );
    }),
  };
},

recoverStorage(issues) {
  if (ctx.state.storageRecoveryPromise) return ctx.state.storageRecoveryPromise;
  const recovery = (async () => {
    // 先失效旧准备和订阅，再等待渠道收口；不能把 dispose 放进状态队列，避免回调等待同一队列死锁。
    const pendingInputs = [...ctx.state.inboundProcessingQueuesByContext.values()];
    ctx.invalidateBotActivity();
    await Promise.all([
      telegramRuntime.dispose(),
      weixinRuntime.dispose(),
      feishuRuntime.dispose(),
    ]);
    await Promise.allSettled([
      ...pendingInputs,
      ...ctx.state.watchStarts.values(),
      ...ctx.state.privateReconciliations.values(),
    ]);
    await ctx.serializeStateWrite(() => repo.recoverStorage(issues));
    ctx.state.botStorageMigrationPromise = null;
    ctx.state.bindCodes.clear();
    ctx.state.pendingSelectionsByContext.clear();
    ctx.state.pendingTaskSelectionsByContext.clear();
    ctx.state.pendingWorkspaceSelectionsByContext.clear();
    ctx.state.topicHistoryReady.clear();
    ctx.state.runtimeByBotId.clear();
  })();
  ctx.state.storageRecoveryPromise = recovery.finally(() => {
    ctx.state.storageRecoveryPromise = null;
    if (!ctx.state.shutdownPromise) {
      telegramRuntime.scheduleRefresh();
      weixinRuntime.scheduleRefresh();
      feishuRuntime.scheduleRefresh();
    }
  });
  return ctx.state.storageRecoveryPromise;
},

beginFeishuRegistration(params) {
  return beginFeishuAppRegistration(params?.domain);
},
pollFeishuRegistration(params) {
  return pollFeishuAppRegistration(params);
},
beginWeixinRegistration() {
  return beginWeixinQrRegistration();
},
pollWeixinRegistration(params) {
  return pollWeixinQrRegistration(params);
},
async saveConfig(config) {
  const savedConfig = await ctx.writeBotConfig(normalizeConfigBots(config));
  telegramRuntime.scheduleRefresh(savedConfig);
  weixinRuntime.scheduleRefresh(savedConfig);
  feishuRuntime.scheduleRefresh(savedConfig);
  return savedConfig;
},
async listBots() {
  return (await repo.readConfig()).bots;
},
async saveBot(params: BotSaveBotParams) {
  const config = await repo.readConfig();
  let bot: BotConfig = {
    ...params.bot,
    id: params.bot.id.trim(),
    name: params.bot.name.trim(),
    allowedWorkspaces: normalizeAllowedWorkspaces(params.bot.allowedWorkspaces),
    allowedCommands: normalizeBotCommandPolicy(params.bot.allowedCommands),
    currentOptions: normalizeBotCurrentOptions(params.bot.currentOptions),
    replyMode: normalizeBotReplyGranularity(params.bot.provider, params.bot.replyMode),
  };
  if (params.credentialValue?.trim()) {
    const key = buildBotCredentialKey(bot.id);
    await deps.credentialService.save(key, params.credentialValue.trim());
    bot = { ...bot, credentialRef: key };
  }
  if (params.webhookSecretValue?.trim()) {
    const key = buildBotWebhookSecretKey(bot.id);
    await deps.credentialService.save(key, params.webhookSecretValue.trim());
    bot = { ...bot, webhookSecretRef: key };
  }
  if (params.credentialValue?.trim() || !bot.name.trim()) {
    const adapter = providers[bot.provider];
    const resolveRetryDelaysMs = isFeishuBotProvider(bot.provider) ? [0, 800, 1_800] : [0];
    let resolvedName: string | null | undefined = null;
    let lastResolveNameError: unknown;
    for (const retryDelayMs of resolveRetryDelaysMs) {
      if (retryDelayMs > 0) {
        // Bugfix: 飞书 / Lark 扫码创建应用后，应用信息接口可能短暂不可读；重试后再回填 Bot 名称。
        await delay(retryDelayMs);
      }
      try {
        resolvedName = await adapter?.resolveName?.(bot);
        if (resolvedName?.trim()) {
          break;
        }
      } catch (error) {
        lastResolveNameError = error;
      }
    }
    if (resolvedName?.trim()) {
      bot = { ...bot, name: resolvedName.trim() };
    } else if (lastResolveNameError) {
      botsLogger.warn(
        undefined,
        `resolve bot name failed bot=${bot.id}: ${lastResolveNameError instanceof Error ? lastResolveNameError.message : String(lastResolveNameError)}`,
      );
    }
  }
  bot = normalizeBotConfig(bot);
  validateBotConfig(config, bot);
  const bots = config.bots.filter((item) => item.id !== bot.id);
  bots.push(bot);
  const savedConfig = await ctx.writeBotConfig({ ...config, bots });
  telegramRuntime.scheduleRefresh(savedConfig);
  weixinRuntime.scheduleRefresh(savedConfig);
  feishuRuntime.scheduleRefresh(savedConfig);
  return bot;
},
async removeBotSecret(botId: string) {
  const config = await repo.readConfig();
  const bot = findBot(config, botId);
  if (!bot) {
    throw new Error(`Bot not found: ${botId}`);
  }
  if (bot.provider === "telegram") {
    void telegramRuntime.syncCommands({ ...bot, enabled: false });
  }
  if (isFeishuBotProvider(bot.provider)) {
    feishuRuntime.stopWebSocket(bot.id);
  }
  if (bot.provider === "weixin") {
    weixinRuntime.stopPolling(bot.id);
  }
  // Bugfix: 只移除密钥时如果保留旧绑定身份，UI 会显示“已连通”，但运行时已经没有 token 可用。
  // 这里同步清理绑定状态，让 Bot token 行回到可重新添加的状态。
  const nextBot = normalizeBotConfig({
    ...bot,
    credentialRef: undefined,
    webhookSecretRef: undefined,
    providerUserId: undefined,
    displayName: undefined,
    feishuAppId: isFeishuBotProvider(bot.provider) ? undefined : bot.feishuAppId,
  });
  const savedConfig = await ctx.writeBotConfig({
    ...config,
    bots: config.bots.map((item) => (item.id === bot.id ? nextBot : item)),
  });
  await repo.updateContext(bot.id, () => undefined);
  telegramRuntime.scheduleRefresh(savedConfig);
  weixinRuntime.scheduleRefresh(savedConfig);
  feishuRuntime.scheduleRefresh(savedConfig);
  if (bot.credentialRef) {
    await deps.credentialService.delete(bot.credentialRef);
  }
  if (bot.webhookSecretRef) {
    await deps.credentialService.delete(bot.webhookSecretRef);
  }
  return nextBot;
},
async deleteBot(botId: string) {
  const config = await repo.readConfig();
  const bot = findBot(config, botId);
  if (bot?.provider === "telegram") {
    void telegramRuntime.syncCommands({ ...bot, enabled: false });
  }
  if (bot && isFeishuBotProvider(bot.provider)) {
    feishuRuntime.stopWebSocket(bot.id);
  }
  if (bot?.provider === "weixin") {
    weixinRuntime.stopPolling(bot.id);
  }
  await ctx.writeBotConfig({
    ...config,
    bots: config.bots.filter((item) => item.id !== botId),
  });
  telegramRuntime.scheduleRefresh();
  weixinRuntime.scheduleRefresh();
  await repo.updateContext(botId, () => undefined);
  if (bot?.credentialRef) {
    await deps.credentialService.delete(bot.credentialRef);
  }
  if (bot?.webhookSecretRef) {
    await deps.credentialService.delete(bot.webhookSecretRef);
  }
},
async testBot(botId: string): Promise<BotTestResult> {
  const config = await repo.readConfig();
  const bot = findBot(config, botId);
  if (!bot) {
    return { ok: false, message: "Bot not found." };
  }
  const adapter = providers[bot.provider];
  if (!adapter) {
    return {
      ok: false,
      message: `${bot.provider} is reserved for a future version.`,
      provider: bot.provider,
    };
  }
  return { ...(await adapter.test(bot)), provider: bot.provider };
},
async createBindCode(params: BotCreateBindCodeParams): Promise<BotBindCodeResult> {
  const config = await repo.readConfig();
  const botId = params.botId ?? params.botId;
  if (!botId) {
    throw new Error("Bot id is required.");
  }
  const bot = findBot(config, botId);
  if (!bot) {
    throw new Error(`Bot not found: ${botId}`);
  }
  const code = createCode();
  const expiresAt = Date.now() + (params.ttlMs ?? BOT_BIND_CODE_TTL_MS);
  const allowedWorkspaces = normalizeAllowedWorkspaces(
    params.allowedWorkspaces ?? [ALL_BOT_WORKSPACES],
  );
  ctx.state.bindCodes.set(code, {
    botId: botId,
    code,
    allowedWorkspaces,
    expiresAt,
  });
  return { code, expiresAt };
},
async replyToChannel(request) {
  return replyToBotChannel(request, {
    readState: () => repo.readState(),
    readConfig: () => repo.readConfig(),
    listMembers: async (bot, chatId) => {
      const read = providers[bot.provider]?.getGroupMemberNames;
      if (!read) throw new Error("Channel member lookup unavailable");
      return read(bot, chatId);
    },
    deliver: (bot, chatId, threadId, result) =>
      ctx.getGroupDeliverySender(bot, chatId, threadId)(result),
  });
},
async getBotStates() {
  return Object.entries((await repo.readState()).bots).map(([key, context]) => {
    if (context.group)
      context = {
        ...context,
        group: { ...context.group, preparation: ctx.state.topicPreparation.snapshot(key) },
      };
    const sender = ctx.state.groupDeliverySenders.get(key);
    if (!context.group || !sender) return context;
    return {
      ...context,
      group: {
        ...context.group,
        deliveries: Object.fromEntries(
          Object.entries(context.group.deliveries ?? {}).map(([id, result]) => [
            id,
            sender.project(result),
          ]),
        ),
      },
    };
  });
},
async reconcileGroupResult(params: {
  botId: string;
  chatId: string;
  deliveryId: string;
  threadId?: string;
  received: boolean;
}) {
  const key = getBotConversationKey({
    botId: params.botId,
    chatType: "group",
    chatId: params.chatId,
    threadId: params.threadId,
  });
  let reconciled: BotGroupDelivery | undefined;
  await ctx.serializeStateWrite(async () => {
    const bot = findBot(await repo.readConfig(), params.botId);
    const state = await repo.readState();
    const context = state.bots[key];
    const result = context?.group?.deliveries?.[params.deliveryId];
    if (
      !bot?.enabled ||
      !context?.group?.enabled ||
      context.group.ownerId !== bot.providerUserId ||
      !result ||
      result.taskId !== context.activeTaskId ||
      result.status !== "unknown" ||
      ctx.state.groupDeliverySenders.get(key)?.isInFlight(params.deliveryId)
    ) {
      throw new Error("Saved group result cannot be reconciled in the current state");
    }
    reconciled = {
      ...result,
      status: params.received ? "sent" : "failed",
      lastError: undefined,
      updatedAt: Date.now(),
    };
    context.group.deliveries = { ...context.group.deliveries, [result.id]: reconciled };
    await repo.writeState(state);
  });
  await deps.broadcastService
    ?.send({
      channel: "bots:group-state",
      payload: { botId: params.botId, chatId: params.chatId },
    })
    .catch(() => undefined);
  return reconciled!;
},
async resendGroupResult(params: {
  botId: string;
  chatId: string;
  threadId?: string;
  deliveryId: string;
}) {
  const bot = findBot(await repo.readConfig(), params.botId);
  if (!bot || !isFeishuBotProvider(bot.provider)) throw new Error("Group bot unavailable");
  const key = getBotConversationKey({
    botId: params.botId,
    chatType: "group",
    chatId: params.chatId,
    threadId: params.threadId,
  });
  const result = (await repo.readState()).bots[key]?.group?.deliveries?.[params.deliveryId];
  if (!result) throw new Error("Saved group result unavailable");
  await ctx.getGroupDeliverySender(bot, params.chatId, params.threadId)(result, true);
  return (await repo.readState()).bots[key]?.group?.deliveries?.[params.deliveryId] ?? result;
},
async setGroupEnabled(params: { botId: string; chatId: string; enabled: boolean }) {
  const bot = findBot(await repo.readConfig(), params.botId);
  if (!bot?.providerUserId) throw new Error("Bot owner unavailable");
  await ctx.handleGroupActivation(
    {
      botId: bot.id,
      actor: {
        provider: bot.provider,
        botId: bot.id,
        chatType: "group",
        chatId: params.chatId,
        providerUserId: bot.providerUserId,
      },
      text: params.enabled ? "/enable" : "/disable",
    },
    params.enabled,
  );
},
async retryPrivateDelivery({ botId, deliveryId }) {
  const failed = ctx.state.failedPrivateDeliveries.get(botId);
  const bot = findBot(await repo.readConfig(), botId);
  const context = (await repo.readState()).bots[botId];
  const recipient =
    bot?.provider === "weixin" ? context?.privateRecipientId : bot?.providerUserId;
  if (
    !failed ||
    failed.id !== deliveryId ||
    failed.sending ||
    !bot?.enabled ||
    context?.privateBindingId !== failed.bindingId ||
    context?.activeTaskId !== failed.taskId ||
    recipient !== failed.message.providerUserId
  )
    throw new Error("Private delivery is no longer available");
  failed.sending = true;
  try {
    await ctx.sendOutbound(bot, failed.message);
    if (ctx.state.failedPrivateDeliveries.get(botId) === failed) {
      ctx.state.failedPrivateDeliveries.delete(botId);
      const runtime = ctx.state.runtimeByBotId.get(botId);
      if (runtime)
        ctx.setRuntimeStatus({ ...runtime, deliveryRetryId: undefined, deliveryError: undefined });
    }
  } finally {
    failed.sending = false;
  }
},
async resetBotState(contextKey: string) {
  await repo.updateContext(contextKey, () => undefined);
  await ctx.reconcilePrivateSynchronization(contextKey);
},

  };
}
