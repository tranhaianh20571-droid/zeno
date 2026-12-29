import {
  generateTraceId,
  resolveWorkspaceKey,
  type TraceId,
  type ZCodeAutomationBotDeliveryTarget,
  type ZCodeBackgroundTurnAttribution,
  type ZCodePromptAttachment,
  type ZCodeTaskClientMode,
  type ZCodeTaskRuntimeCommand,
} from "@zcode/shared";
import type { CommandAck, CommandPayloadMap } from "@zcode/shared/zcode-protocol-v4";
import { assertV4CommandAckOk, createHostCommandEnvelope } from "../zcodeV4HostCommand.js";
import { clearLiveToolProjection } from "./liveToolProjection.js";
import { clearStreamingToolInputCache, emitTaskEvent, notifySyncerSession } from "./stateHelpers.js";
import {
  logger,
  type TaskAdapterContext,
  type TaskTarget,
  type ZCodeSendPromptRuntimeCommand,
  type ZCodeTerminalStreamEvent,
} from "./types.js";
import {
  resolvePromptToolDenylist,
  taskKey,
  turnAttributionOf,
  workspaceKey,
} from "./valueHelpers.js";

export async function sendPromptToAgent(
  ctx: TaskAdapterContext,
  target: TaskTarget,
  params: {
    traceId: TraceId;
    queryId?: string;
    messageId?: string;
    content: string;
    attachments?: ZCodePromptAttachment[];
    toolDenylist?: string[];
    botDeliveryTarget?: ZCodeAutomationBotDeliveryTarget;
    clientId?: string;
    clientMode?: ZCodeTaskClientMode;
    logReason?: string;
    modelSelection?: CommandPayloadMap["sendText"]["modelSelection"];
    modelSelectionBasis?: CommandPayloadMap["sendText"]["modelSelectionBasis"];
    modelExecution?: CommandPayloadMap["sendText"]["modelExecution"];
  } & ZCodeBackgroundTurnAttribution,
): Promise<CommandAck | undefined> {
  const startedAt = Date.now();
  notifySyncerSession(ctx, target);
  // live tool projection 只用于当前运行的终态收口。
  // 新输入开始时必须清掉上一轮 live-only 子工具，避免后续 snapshot 把旧工具补到新回复尾部。
  clearLiveToolProjection(ctx.state, target);
  clearStreamingToolInputCache(ctx, target);
  // ZCode task wrapper 的字段仍叫 traceId，但这里语义已经是单次输入 inputId。
  // 先记录 inputId，后续 ZCode session 事件回投 ZCode Agent 时才能让 UI 终态按输入轮次收口。
  ctx.state.activePromptInputIds.set(taskKey(target), params.traceId);
  logger.info(params.traceId, "ZCode task facade sendPrompt 开始", {
    attachmentCount: params.attachments?.length ?? 0,
    queryId: params.queryId ?? null,
    reason: params.logReason ?? "direct",
    taskId: target.taskId,
    textLength: params.content.length,
    workspaceIdentity: target.workspaceIdentity ?? null,
    workspaceKey: resolveWorkspaceKey(target),
    workspacePath: target.workspacePath,
  });
  try {
    const promptToolDenylist = resolvePromptToolDenylist(params);
    // 附件旧路径没有 v4 ACK，保持 undefined。
    let ack: CommandAck | undefined;
    if (params.attachments?.length) {
      // 遗留（附件命令面）：v4 sendText 的 attachments 是 attachmentRef 引用模型，
      // 上传/寄存命令面尚未建模（CLI 侧 fork-edit-retry.ts 同款裁决“附件命令面后续”）。
      // 带附件输入保留旧 session/send，避免手机 replayable 图片/文件输入回归；
      // 过渡归宿 = v4 附件命令面（届时由 v4 sendText 承接）。
      await ctx.options.zcodeAgentService.sendPrompt({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
        sessionId: target.taskId,
        inputId: params.traceId,
        queryId: params.queryId,
        messageId: params.messageId,
        content: params.content,
        attachments: params.attachments.map((attachment) => ({
          ...attachment,
        })),
        // 附件回退只改变载荷传输，不得丢掉本次已解析的模型或执行范围。
        modelSelection: params.modelSelection,
        modelSelectionBasis: params.modelSelectionBasis,
        modelExecution: params.modelExecution,
        ...turnAttributionOf(params),
        toolDenylist: promptToolDenylist,
        botDeliveryTarget: params.botDeliveryTarget,
        ...(params.clientMode ? { clientMode: params.clientMode } : {}),
      });
    } else {
      // send 主路径收敛 v4 sendText。幂等键 inputId→commandId 对齐：
      // CLI 侧以 commandId 为 inputId 起 turn，终态事件 inputId 才能与 host command
      // queue 的 traceId 对账（completeRuntimeCommandByInputId 语义不变）。
      // heldQueueDisposition=keepQueueAndSend：旧 session/send 没有 held choice 闸门，
      // replayable 无人机交互路径按“立即发送、不动队列”等价老语义。
      const sendAck = await ctx.options.zcodeAgentService.sendConversationCommandV4({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
        ...(params.clientMode ? { clientMode: params.clientMode } : {}),
        envelope: createHostCommandEnvelope({
          type: "sendText",
          payload: {
            text: params.content,
            heldQueueDisposition: "keepQueueAndSend",
            ...(params.modelSelection ? { modelSelection: params.modelSelection } : {}),
            ...(params.modelSelectionBasis
              ? { modelSelectionBasis: params.modelSelectionBasis }
              : {}),
            ...(params.modelExecution ? { modelExecution: params.modelExecution } : {}),
            ...turnAttributionOf(params),
            ...(params.botDeliveryTarget ? { botDeliveryTarget: params.botDeliveryTarget } : {}),
            ...(promptToolDenylist ? { toolDisallowlist: promptToolDenylist } : {}),
          },
          sessionId: target.taskId,
          commandId: params.traceId,
          clientId: params.clientId,
        }),
      });
      // 调用方需要区分 accepted 与 duplicate：duplicate 不会开新一轮，也没有终态事件。
      ack = assertV4CommandAckOk("sendText", sendAck, `session=${target.taskId}`);
    }
    logger.info(params.traceId, "ZCode task facade sendPrompt ACK", {
      ackStatus: ack?.status ?? null,
      durationMs: Date.now() - startedAt,
      queryId: params.queryId ?? null,
      reason: params.logReason ?? "direct",
      taskId: target.taskId,
      workspaceIdentity: target.workspaceIdentity ?? null,
      workspaceKey: resolveWorkspaceKey(target),
      workspacePath: target.workspacePath,
    });
    return ack;
  } catch (error) {
    ctx.state.activePromptInputIds.delete(taskKey(target));
    logger.warn(params.traceId, "ZCode task facade sendPrompt 失败", {
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      queryId: params.queryId ?? null,
      reason: params.logReason ?? "direct",
      taskId: target.taskId,
      workspaceIdentity: target.workspaceIdentity ?? null,
      workspaceKey: resolveWorkspaceKey(target),
      workspacePath: target.workspacePath,
    });
    throw error;
  }
}

export function setRuntimeCommands(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  commands: ZCodeTaskRuntimeCommand[],
): void {
  const key = taskKey(params);
  if (commands.length === 0) {
    ctx.state.runtimeCommands.delete(key);
    return;
  }
  ctx.state.runtimeCommands.set(key, commands);
}

function markRuntimeCommandRunning(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  command: ZCodeSendPromptRuntimeCommand,
): ZCodeSendPromptRuntimeCommand {
  const key = taskKey(params);
  const runningCommand: ZCodeSendPromptRuntimeCommand = {
    ...command,
    status: "running",
    updatedAt: Date.now(),
  };
  ctx.state.runtimeCommands.set(
    key,
    (ctx.state.runtimeCommands.get(key) ?? []).map((item) =>
      item.commandId === command.commandId ? runningCommand : item,
    ),
  );
  return runningCommand;
}

function markRuntimeCommandFailed(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  command: ZCodeSendPromptRuntimeCommand,
  error: unknown,
): void {
  const key = taskKey(params);
  const failedCommand: ZCodeSendPromptRuntimeCommand = {
    ...command,
    status: "failed",
    updatedAt: Date.now(),
    error: error instanceof Error ? error.message : String(error),
  };
  ctx.state.runtimeCommands.set(
    key,
    (ctx.state.runtimeCommands.get(key) ?? []).map((item) =>
      item.commandId === command.commandId ? failedCommand : item,
    ),
  );
}

function removeRuntimeCommand(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  commandId: string,
): void {
  setRuntimeCommands(
    ctx,
    params,
    (ctx.state.runtimeCommands.get(taskKey(params)) ?? []).filter(
      (command) => command.commandId !== commandId,
    ),
  );
}

export function emitRuntimeCommandSnapshotUpdated(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  traceId?: TraceId,
): void {
  emitTaskEvent(ctx, params, {
    type: "task_snapshot_updated",
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity,
    workspaceKey: workspaceKey(params),
    taskId: params.taskId,
    traceId: traceId ?? generateTraceId(params.taskId),
    reason: "task_status_changed",
  });
}

export function completeRuntimeCommandByInputId(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  terminalInputId: string | undefined,
  terminalType: string,
): void {
  if (!terminalInputId) {
    return;
  }
  const command = (ctx.state.runtimeCommands.get(taskKey(params)) ?? []).find(
    (candidate) =>
      candidate.type === "send_prompt" &&
      candidate.status === "running" &&
      candidate.traceId === terminalInputId,
  );
  if (!command) {
    return;
  }
  // 手机 host command 在 sendPrompt ACK 后仍要保持 running，
  // 否则手机刷新拿不到“已开始发送”的 pendingCommands。只有真实终态到达后才能从 host 队列移除。
  removeRuntimeCommand(ctx, params, command.commandId);
  logger.info(command.traceId, "ZCode task command 终态收口", {
    commandId: command.commandId,
    terminalType,
    taskId: params.taskId,
    workspaceIdentity: params.workspaceIdentity ?? null,
    workspaceKey: resolveWorkspaceKey(params),
    workspacePath: params.workspacePath,
  });
}

export function completeRuntimeCommandForTerminalEvent(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  event: ZCodeTerminalStreamEvent,
): void {
  completeRuntimeCommandByInputId(ctx, params, event.inputId ?? event.traceId, event.type);
}

async function drainRuntimeCommands(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  reason: string,
): Promise<void> {
  const key = taskKey(params);
  if (ctx.state.activePromptInputIds.has(key)) {
    return;
  }
  const commands = ctx.state.runtimeCommands.get(key) ?? [];
  if (commands.some((command) => command.status === "running")) {
    return;
  }
  const command = commands.find(
    (candidate): candidate is ZCodeSendPromptRuntimeCommand =>
      candidate.type === "send_prompt" && candidate.status === "accepted",
  );
  if (!command) {
    return;
  }

  const runningCommand = markRuntimeCommandRunning(ctx, params, command);
  logger.info(runningCommand.traceId, "ZCode task command drain 开始", {
    commandId: runningCommand.commandId,
    queryId: runningCommand.queryId ?? null,
    reason,
    taskId: params.taskId,
    workspaceIdentity: params.workspaceIdentity ?? null,
    workspaceKey: resolveWorkspaceKey(params),
    workspacePath: params.workspacePath,
  });
  try {
    await sendPromptToAgent(ctx, params, {
      traceId: runningCommand.traceId,
      queryId: runningCommand.queryId,
      messageId: runningCommand.commandId,
      content: runningCommand.content,
      attachments: runningCommand.attachments,
      ...turnAttributionOf(
        runningCommand.automationId ? { automationId: runningCommand.automationId } : {},
      ),
      // v4 sendText 信封保留手机提交端 clientId（pendingCommands 展示与幂等表按提交端区分）。
      clientId: runningCommand.clientId,
      logReason: "host-command-drain",
    });
  } catch (error) {
    markRuntimeCommandFailed(ctx, params, runningCommand, error);
    logger.warn(runningCommand.traceId, "ZCode task command drain 失败", {
      commandId: runningCommand.commandId,
      error: error instanceof Error ? error.message : String(error),
      reason,
      taskId: params.taskId,
      workspaceIdentity: params.workspaceIdentity ?? null,
      workspaceKey: resolveWorkspaceKey(params),
      workspacePath: params.workspacePath,
    });
  }
}

async function drainRuntimeCommandsSafely(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  reason: string,
): Promise<void> {
  try {
    await drainRuntimeCommands(ctx, params, reason);
  } catch (error) {
    logger.warn(undefined, "ZCode task command drain 调度失败", {
      error: error instanceof Error ? error.message : String(error),
      reason,
      taskId: params.taskId,
      workspaceIdentity: params.workspaceIdentity ?? null,
      workspaceKey: resolveWorkspaceKey(params),
      workspacePath: params.workspacePath,
    });
  }
}

export function scheduleRuntimeCommandDrain(
  ctx: TaskAdapterContext,
  params: TaskTarget,
  reason: string,
): void {
  const key = taskKey(params);
  const existingDrain = ctx.state.runtimeCommandDrains.get(key);
  if (existingDrain) {
    const nextDrainPromise = existingDrain
      .finally(() => drainRuntimeCommandsSafely(ctx, params, reason))
      .finally(() => {
        if (ctx.state.runtimeCommandDrains.get(key) === nextDrainPromise) {
          ctx.state.runtimeCommandDrains.delete(key);
        }
      });
    ctx.state.runtimeCommandDrains.set(key, nextDrainPromise);
    return;
  }
  const drainPromise = (async () => {
    await drainRuntimeCommandsSafely(ctx, params, reason);
  })().finally(() => {
    if (ctx.state.runtimeCommandDrains.get(key) === drainPromise) {
      ctx.state.runtimeCommandDrains.delete(key);
    }
  });
  ctx.state.runtimeCommandDrains.set(key, drainPromise);
}
