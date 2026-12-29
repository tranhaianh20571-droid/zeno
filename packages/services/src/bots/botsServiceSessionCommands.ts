import { createOutbound, getReplyGranularityOptions, msg, resolveReplyGranularityByValue } from "./botsServiceHelpers.js";
import { formatReplyGranularityLabel, getActorContextKey } from "./botsServiceDomainHelpers.js";
import {
  type BotCommand,
  type BotContextState,
  type BotInboundMessage,
  type BotOutboundMessage,
  normalizeBotReplyGranularity,
} from "@zcode/shared";
import { getBotStateKey } from "./groupSessions.js";
import { botsLogger } from "./botsServiceTypes.js";
import { buildBotElicitationContent } from "./botsServiceElicitationHelpers.js";
import type { BotsServiceRuntime } from "./botsServiceRuntime.js";

export async function handleBotSessionCommand(
  ctx: BotsServiceRuntime,
  message: BotInboundMessage,
  command: Extract<
    BotCommand,
    | { type: "task.list" }
    | { type: "task.set" }
    | { type: "reply.list" }
    | { type: "reply.set" }
    | { type: "topic.leave" }
    | { type: "stop" }
    | { type: "permission.respond" }
    | { type: "elicitation.respond" }
    | { type: "elicitation.submit" }
    | { type: "approve" }
    | { type: "deny" }
    | { type: "unknown" }
  >,
): Promise<BotOutboundMessage[]> {
  const { repo } = ctx;
  switch (command.type) {
    case "task.list":
      return ctx.handleTaskList(message);
    case "task.set": {
      const auth = await ctx.withAuthorizedContext(message, "task");
      if (!auth.ok) return auth.reply;
      if (message.actor.threadId)
        return ctx.createStatusReply(message.actor, auth.context, auth.locale);
      const taskEntry = await ctx.resolveTaskSelectionEntry(
        message,
        auth.context,
        auth.user,
        command.value,
      );
      if (!taskEntry) return [createOutbound(message.actor, msg(auth.locale, "taskMissing"))];
      const { task } = taskEntry;
      const blockReason =
        auth.context.activeTaskId !== task.taskId
          ? await ctx.getContextTaskBlockReason(auth.context)
          : null;
      if (blockReason) {
        // Bugfix: 运行中的旧 task 已经建立了第三方 stream 订阅。
        // 如果此时允许 /task 改写 activeTaskId，后续输入会落到新 task，
        // 但旧 task 输出仍会继续回到同一 bot 会话，用户会误以为消息串线。
        return [createOutbound(message.actor, msg(auth.locale, blockReason))];
      }
      const nextContext = {
        ...auth.context,
        mode: "task",
        activeTaskId: task.taskId,
      } satisfies BotContextState;
      await ctx.writeContext(nextContext);
      if (auth.context.activeTaskId !== nextContext.activeTaskId)
        ctx.stopGroupSynchronization(auth.context);
      await ctx.restoreGroupSynchronization(nextContext);
      ctx.state.pendingTaskSelectionsByContext.delete(getActorContextKey(message.actor));
      return ctx.createStatusReply(message.actor, nextContext, auth.locale);
    }
    case "reply.list": {
      const auth = await ctx.withAuthorizedContext(message, "reply");
      if (!auth.ok) return auth.reply;
      return ctx.createSelectionReply(
        message.actor,
        {
          id: `reply-${Date.now()}`,
          title: msg(auth.locale, "replySelectTitle", {
            mode: formatReplyGranularityLabel(
              auth.bot.replyMode,
              auth.locale,
              auth.bot.provider,
            ),
          }),
          currentId: normalizeBotReplyGranularity(auth.bot.provider, auth.bot.replyMode),
          action: "reply.set",
          options: getReplyGranularityOptions(auth.locale, auth.bot.provider),
        },
        auth.locale,
      );
    }
    case "reply.set": {
      const auth = await ctx.withAuthorizedContext(message, "reply");
      if (!auth.ok) return auth.reply;
      const replyGranularity = resolveReplyGranularityByValue(
        command.value,
        auth.locale,
        auth.bot.provider,
      );
      if (!replyGranularity)
        return [createOutbound(message.actor, msg(auth.locale, "replyMissing"))];
      await ctx.saveBot({
        bot: {
          ...auth.bot,
          replyMode: replyGranularity.id,
        },
      });
      return ctx.createStatusReply(message.actor, auth.context, auth.locale);
    }
    case "topic.leave": {
      const auth = await ctx.withAuthorizedContext(message, "workspace");
      if (!auth.ok) return auth.reply;
      if (!auth.context.group?.threadId)
        return [
          createOutbound(
            message.actor,
            auth.locale === "en-US"
              ? "Use /leave inside a topic."
              : "请在话题中使用 /leave。",
          ),
        ];
      await ctx.cancelTopicInputs(message.actor);
      await ctx.serializeStateWrite(async () => {
        const state = await repo.readState();
        const current = state.bots[getBotStateKey(auth.context)];
        if (current?.group) current.group.topicActive = false;
        await repo.writeState(state);
      });
      if (auth.context.activeTaskId) {
        const service = await ctx.resolveZCodeTaskServiceForContext(auth.context);
        const target = {
          taskId: auth.context.activeTaskId,
          workspacePath: auth.context.workspacePath,
          workspaceIdentity: auth.context.workspaceIdentity,
        };
        if (!service.readBotTopicExecution || !service.stopBotTopicExecution)
          throw new Error("Topic runtime control is unavailable");
        const executionId = await service.readBotTopicExecution(target);
        if (executionId) await ctx.stopTopicRun(auth.context, executionId.executionId);
      }
      return [
        createOutbound(
          message.actor,
          auth.locale === "en-US"
            ? "Left this topic. Mention me to resume the same task."
            : "已退出话题。再次 @我可继续原任务。",
        ),
      ];
    }
    case "stop": {
      const auth = await ctx.withAuthorizedContext(message, "stop");
      if (!auth.ok) return auth.reply;
      if (auth.context.group?.threadId) await ctx.cancelTopicInputs(message.actor);
      if (!auth.context.activeTaskId) {
        return [createOutbound(message.actor, msg(auth.locale, "noActiveTask"))];
      }
      try {
        const zcodeTaskService = await ctx.resolveZCodeTaskServiceForContext(auth.context);
        if (auth.context.group?.threadId) {
          if (!zcodeTaskService.readBotTopicExecution)
            throw new Error("Topic runtime control is unavailable");
          const executionId = await zcodeTaskService.readBotTopicExecution({
            taskId: auth.context.activeTaskId,
            workspacePath: auth.context.workspacePath,
            workspaceIdentity: auth.context.workspaceIdentity,
          });
          if (executionId) await ctx.stopTopicRun(auth.context, executionId.executionId);
        } else await zcodeTaskService.stopGeneration({ taskId: auth.context.activeTaskId });
      } catch (error) {
        const messageText = error instanceof Error ? error.message : String(error);
        return [
          createOutbound(
            message.actor,
            msg(auth.locale, "taskFailed", { message: messageText }),
          ),
        ];
      }
      ctx.state.runningTasks.delete(auth.context.activeTaskId);
      ctx.stopTyping(auth.context.activeTaskId);
      await ctx.broadcastTaskListChange(auth.context, auth.context.activeTaskId, "updated");
      // 群聊成功停止只更新状态，避免状态卡再次触发机器人互答。
      return auth.context.group
        ? []
        : ctx.createStatusReply(message.actor, auth.context, auth.locale);
    }
    case "permission.respond": {
      const auth = await ctx.withAuthorizedContext(message, "approve");
      if (!auth.ok) return auth.reply;
      if (!auth.context.activeTaskId)
        return [createOutbound(message.actor, msg(auth.locale, "noActiveTask"))];
      const optionIndex = Number.parseInt(command.value, 10) - 1;
      const option = Number.isFinite(optionIndex)
        ? auth.context.pendingPermissionOptions?.[optionIndex]
        : undefined;
      botsLogger.info(
        undefined,
        `permission callback task=${auth.context.activeTaskId} user=${message.actor.providerUserId} optionIndex=${optionIndex + 1} pending=${auth.context.pendingPermissionOptions?.length ?? 0} option=${option ? `${option.command}:${option.optionId}` : "missing"} handled=${option?.handledAt ? "yes" : "no"}`,
      );
      if (!option)
        return [createOutbound(message.actor, msg(auth.locale, "permissionExpired"))];
      if (option.handledAt)
        return [createOutbound(message.actor, msg(auth.locale, "permissionHandled"))];
      const zcodeTaskService = await ctx.resolveZCodeTaskServiceForContext(auth.context);
      const submitted = await zcodeTaskService.respondPermission({
        taskId: auth.context.activeTaskId,
        requestId: option.requestId,
        optionId: option.optionId,
        response: option.response,
      });
      // 修复原因：权限和问答必须以同一个 v4 ACK 为提交点。ACK 失败前不能持久化
      // handledAt，否则 Telegram/文本序号按钮无法重试，runtime 仍会继续等待权限。
      const handledAt = Date.now();
      const nextPermissionOptions = auth.context.pendingPermissionOptions?.map((item) =>
        item.requestId === option.requestId ? { ...item, handledAt } : item,
      );
      botsLogger.info(
        undefined,
        `permission callback respond task=${auth.context.activeTaskId} requestId=${option.requestId} optionId=${option.optionId} submitted=${submitted}`,
      );
      if (!submitted) {
        return [createOutbound(message.actor, msg(auth.locale, "permissionHandled"))];
      }
      await ctx.writeContext({
        ...auth.context,
        pendingPermissionOptions: nextPermissionOptions,
      });
      await ctx.broadcastTaskListChange(
        auth.context,
        auth.context.activeTaskId,
        "permission_resolved",
        {
          requestId: option.requestId,
        },
      );
      ctx.startTyping(auth.bot, message.actor, auth.context.activeTaskId);
      return [
        createOutbound(
          message.actor,
          msg(
            auth.locale,
            option.command === "deny" ? "permissionDenied" : "permissionSubmitted",
          ),
        ),
      ];
    }
    case "elicitation.respond": {
      const auth = await ctx.withAuthorizedContext(message, "message");
      if (!auth.ok) return auth.reply;
      return ctx.handlePendingElicitationValue(auth, message.actor, command.value);
    }
    case "elicitation.submit": {
      const auth = await ctx.withAuthorizedContext(message, "message");
      if (!auth.ok) return auth.reply;
      const pending = auth.context.pendingElicitation;
      if (!pending) {
        return [createOutbound(message.actor, msg(auth.locale, "elicitationExpired"))];
      }
      if (message.actor.provider !== "weixin") {
        // Bugfix: 非微信通道的“完成”应从带 token 的按钮进入 elicitation.respond。
        // 直接 /elicitation submit 没有轮次标识，可能误提交上一轮 AskUserQuestion。
        return [createOutbound(message.actor, msg(auth.locale, "elicitationExpired"))];
      }
      return ctx.submitPendingElicitation(
        auth,
        message.actor,
        pending,
        "accept",
        buildBotElicitationContent(pending),
      );
    }
    case "approve": {
      const auth = await ctx.withAuthorizedContext(message, "approve");
      if (!auth.ok) return auth.reply;
      if (!auth.context.activeTaskId)
        return [createOutbound(message.actor, msg(auth.locale, "noActiveTask"))];
      const pendingOption = auth.context.pendingPermissionOptions?.find(
        (option) =>
          option.requestId === command.requestId && option.optionId === command.optionId,
      );
      if (!pendingOption) {
        return [createOutbound(message.actor, msg(auth.locale, "permissionHandled"))];
      }
      const zcodeTaskService = await ctx.resolveZCodeTaskServiceForContext(auth.context);
      const submitted = await zcodeTaskService.respondPermission({
        taskId: auth.context.activeTaskId,
        requestId: command.requestId,
        optionId: command.optionId,
        response: pendingOption.response,
      });
      if (!submitted)
        return [createOutbound(message.actor, msg(auth.locale, "permissionHandled"))];
      await ctx.broadcastTaskListChange(
        auth.context,
        auth.context.activeTaskId,
        "permission_resolved",
        {
          requestId: command.requestId,
        },
      );
      ctx.startTyping(auth.bot, message.actor, auth.context.activeTaskId);
      return [createOutbound(message.actor, msg(auth.locale, "permissionSubmitted"))];
    }
    case "deny": {
      const auth = await ctx.withAuthorizedContext(message, "approve");
      if (!auth.ok) return auth.reply;
      if (!auth.context.activeTaskId)
        return [createOutbound(message.actor, msg(auth.locale, "noActiveTask"))];
      const pendingOption = auth.context.pendingPermissionOptions?.find(
        (option) => option.requestId === command.requestId && option.command === "deny",
      );
      const zcodeTaskService = await ctx.resolveZCodeTaskServiceForContext(auth.context);
      const submitted = await zcodeTaskService.respondPermission({
        taskId: auth.context.activeTaskId,
        requestId: command.requestId,
        optionId: "deny",
        response: pendingOption?.response ?? {
          decision: "deny",
          reason: "Denied by bot command",
        },
      });
      if (!submitted)
        return [createOutbound(message.actor, msg(auth.locale, "permissionHandled"))];
      await ctx.broadcastTaskListChange(
        auth.context,
        auth.context.activeTaskId,
        "permission_resolved",
        {
          requestId: command.requestId,
        },
      );
      ctx.startTyping(auth.bot, message.actor, auth.context.activeTaskId);
      return [createOutbound(message.actor, msg(auth.locale, "permissionDenied"))];
    }
    case "unknown":
      return [
        createOutbound(
          message.actor,
          msg(await ctx.readMessageLocale(), "unknownCommand", {
            command: command.name,
          }),
        ),
      ];
  }
}
