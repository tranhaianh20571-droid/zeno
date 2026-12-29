import { getBotConversationKey } from "./groupSessions.js";
import { findBot } from "./botConfigHelpers.js";
import { authorizeTopicResource, readAuthorizedTopicResource } from "#src/bots/topicResource.js";
import { botsLogger } from "./botsServiceTypes.js";
import { Buffer } from "node:buffer";
import { getWorkspaceKey } from "./workspaceHelpers.js";
import type { BotsServiceRuntime } from "./botsServiceRuntime.js";
import type { IBotsService } from "./bots.js";

export function createBotsServiceTopicAdmin(
  ctx: BotsServiceRuntime,
): Pick<
  IBotsService,
  | "getGroupMemberNames"
  | "validateTopicResource"
  | "readTopicResource"
  | "getTopicDetails"
  | "retryTopicPreparation"
> {
  const { repo, providers } = ctx;
  return {
async getGroupMemberNames(params: { botId: string; chatId: string }) {
  const key = getBotConversationKey({ ...params, chatType: "group" });
  const authorize = async () => {
    const bot = findBot(await repo.readConfig(), params.botId);
    const group = (await repo.readState()).bots[key]?.group;
    if (
      !bot?.enabled ||
      !bot.providerUserId ||
      !group?.enabled ||
      group.ownerId !== bot.providerUserId
    )
      throw new Error("Group member names are unavailable for this group");
    return { bot, group };
  };
  const before = await authorize();
  const names =
    (await providers[before.bot.provider]?.getGroupMemberNames?.(before.bot, params.chatId)) ??
    {};
  const after = await authorize();
  // 查询期间停用、重新授权或切换凭据后，旧请求不得将姓名带回新会话。
  if (
    before.group.authorizationId !== after.group.authorizationId ||
    before.bot.providerUserId !== after.bot.providerUserId ||
    before.bot.credentialRef !== after.bot.credentialRef ||
    before.bot.feishuAppId !== after.bot.feishuAppId ||
    before.bot.provider !== after.bot.provider
  )
    throw new Error("Group authorization changed while resolving names");
  return names;
},
async validateTopicResource(params) {
  await authorizeTopicResource(params, {
    readState: () => repo.readState(),
    readConfig: () => repo.readConfig(),
  });
},
async readTopicResource(params) {
  botsLogger.debug(
    `topic resource read task=${params.taskId} message=${params.messageId} trace=${params.trace?.traceId ?? "none"}`,
  );
  const result = await readAuthorizedTopicResource(params, {
    readState: () => repo.readState(),
    readConfig: () => repo.readConfig(),
    readMessage: async (bot, target, signal) => {
      const reader = providers[bot.provider]?.readTopicResourceMessage;
      if (!reader) throw new Error("Topic resource provider unavailable");
      return reader(bot, target, signal);
    },
    download: async (bot, attachment, target, signal) => {
      const result = await providers[bot.provider]?.downloadAttachment?.(
        bot,
        attachment,
        {
          botId: bot.id,
          provider: bot.provider,
          chatType: "group",
          chatId: target.chatId,
          threadId: target.threadId,
          providerUserId: bot.providerUserId!,
          providerMessageId: target.messageId,
        },
        signal,
      );
      if (!result) throw new Error("Topic resource download unavailable");
      return result;
    },
  });
  if (result.attachment.kind !== "file" && result.attachment.kind !== "image")
    throw new Error("Topic resource format unsupported");
  return {
    kind: result.attachment.kind,
    filename: result.attachment.filename,
    mimeType: result.attachment.mimeType || "application/octet-stream",
    sizeBytes: result.data.byteLength,
    dataBase64: Buffer.from(result.data).toString("base64"),
  };
},
async getTopicDetails(params) {
  const state = await repo.readState();
  const context =
    state.bots[
      getBotConversationKey({
        botId: params.botId,
        chatId: params.chatId,
        chatType: "group",
        threadId: params.threadId,
      })
    ];
  const workspace = context?.group?.taskWorkspaces?.[params.taskId] ?? context;
  if (
    !context?.group?.taskIds.includes(params.taskId) ||
    !workspace ||
    (workspace.workspaceIdentity?.trim() || workspace.workspacePath) !==
      (params.workspaceIdentity?.trim() || params.workspacePath)
  )
    throw new Error("Topic task scope mismatch");
  const bot = findBot(await repo.readConfig(), params.botId);
  if (!bot || context.group.ownerId !== bot.providerUserId)
    throw new Error("Topic owner scope mismatch");
  const batches = Object.values(context.group.inputs ?? {})
    .filter((input) => input.taskId === params.taskId && input.admission === "accepted")
    .flatMap((input) => (input.source.topicContext ? [input.source.topicContext] : []));
  const parent =
    state.bots[
      getBotConversationKey({ botId: params.botId, chatId: params.chatId, chatType: "group" })
    ];
  const service = await ctx.resolveZCodeTaskServiceForContext({ ...context, ...workspace });
  const summaries =
    (await service.readBotTopicSummaries?.({
      taskId: params.taskId,
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
    })) ?? [];
  return {
    messageCount: new Set(batches.flatMap((batch) => batch.messages.map((record) => record.id)))
      .size,
    hasGap: batches.some((batch) => batch.hasGap),
    historyEnabled: parent?.group?.historyEnabled !== false,
    summaries,
  };
},
async retryTopicPreparation(params) {
  const key = getBotConversationKey({ ...params, chatType: "group" });
  const context = (await repo.readState()).bots[key];
  const bot = findBot(await repo.readConfig(), params.botId);
  if (!bot?.enabled || !context?.group?.enabled || context.group.ownerId !== bot.providerUserId)
    throw new Error("Topic preparation target is no longer authorized");
  if (context.activeTaskId !== params.taskId) throw new Error("Topic preparation task changed");
  if (
    getWorkspaceKey(context.workspacePath, context.workspaceIdentity) !==
    getWorkspaceKey(params.workspacePath, params.workspaceIdentity)
  )
    throw new Error("Topic preparation workspace changed");
  await ctx.state.topicContinuations.get(key)?.settled();
  // 已提交命令只能查询原接收结果；材料重试不能绕过去重，留下永久准备状态。
  const latest = (await repo.readState()).bots[key];
  if (
    Object.values(latest?.group?.inputs ?? {}).some(
      (input) =>
        input.source.messageId === params.messageId ||
        input.source.messages?.some((original) => original.messageId === params.messageId),
    )
  )
    throw new Error("Topic input was already submitted; preparation cannot be retried");
  const message = ctx.state.topicPreparation.retry(key, params.messageId);
  if (!message) throw new Error("Topic preparation is no longer retryable");
  ctx.state.topicPreparation.update(key, [params.messageId], "preparing");
  await ctx.publishTopicPreparation();
  const replies = await ctx.handleInboundMessage(message);
  for (const reply of replies) await ctx.sendOutbound(bot, reply);
},
  };
}
