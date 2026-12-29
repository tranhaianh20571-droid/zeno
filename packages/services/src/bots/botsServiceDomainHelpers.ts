import { createWorkspaceRef, getWorkspaceKey } from "./workspaceHelpers.js";
import { getBotConversationKey } from "./groupSessions.js";
import { createHash } from "node:crypto";
import {
  type BotActor,
  type BotConfig,
  type BotContextState,
  type BotDraftOptions,
  type BotInboundAttachment,
  type BotInboundMessage,
  type BotProvider,
  type BotReplyGranularity,
  type BotWorkspaceRef,
  buildRemoteHostWorkspaceIdentity,
  encodeCustomModelValue,
  generateTraceId,
  type Locale,
  normalizeAgentProviderToZCodeAgent,
  normalizeBotReplyGranularity,
  type SelectionPrompt,
  type ZCodeConfigOption,
  type ZCodeProvider,
  type ZCodeTaskMeta,
} from "@zcode/shared";
import { getDefaultBotReplyGranularity } from "./config.js";
import { getReplyGranularityOptions, isRecord, msg } from "./botsServiceHelpers.js";
import { resolveProviderModeIdFromConfigOptions } from "#src/session/sessionModeOptions.js";
import { type ProjectCatalogSnapshot, projectSelectionId } from "#src/project-catalog/index.js";
import { BOT_MENU_COMMAND_ORDER } from "./commandOrder.js";
import {
  type BotAuthorizedCommand,
  type BotModelOption,
  type BotModelProviderOption,
  helpMessageByCommand,
} from "./botsServiceTypes.js";
import { join } from "node:path";
import { getAppConfigDir } from "../paths.js";
import type { BotMessageId } from "./messages.js";
import type { ModelSelectionView } from "../model-provider/providerFacadeServices.js";

export function privateSyncSupported(bot: BotConfig): boolean {
  return ["feishu", "lark", "telegram", "weixin"].includes(bot.provider);
}

export function taskStreamKey(context: BotContextState, actor: BotActor): string {
  return [
    getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
    context.activeTaskId,
    getBotConversationKey(actor),
  ].join("::");
}

export function weixinContextKey(bot: BotConfig, userId: string): string {
  // 凭证按账号和接收人隔离；不进入普通 Bot 状态或日志。
  return `bot-weixin-context-${createHash("sha256")
    .update(JSON.stringify([bot.id, bot.providerUserId, bot.credentialRef, userId]))
    .digest("hex")}`;
}

export function getActorContextKey(actor: BotActor): string {
  return [
    actor.botId,
    actor.provider,
    actor.chatId?.trim() || actor.providerUserId,
    ...(actor.threadId ? [actor.threadId] : []),
    ...(actor.chatType === "group" ? [actor.providerUserId] : []),
  ].join("::");
}

export function buildInboundDeliveryKey(message: BotInboundMessage): string | null {
  const providerMessageId = message.actor.providerMessageId?.trim();
  if (!providerMessageId) {
    return null;
  }
  return [
    message.actor.botId,
    message.actor.provider,
    message.actor.chatId ?? message.actor.providerUserId,
    providerMessageId,
  ].join("::");
}

export function createInputTraceId(
  message: BotInboundMessage,
  taskId: string,
  hasAttachments: boolean,
): string {
  // 附件输入走旧 session/send，不按 inputId 去重：固定 ID 没有保护，还会让两轮共用一个 inputId。
  const deliveryKey = hasAttachments ? null : buildInboundDeliveryKey(message);
  // Bugfix：私聊 traceId 即 v4 sendText 的 commandId，原来每次随机生成。微信游标未提交时，
  // getupdates 会重投同一条消息，内存去重 2 分钟后过期，每次重投都以新 commandId 入队，
  // 线上同一句话每 2 分钟入队一次、持续约 23 小时。按 provider 消息身份固定 commandId，
  // 由 CLI 命令账本返回 duplicate；没有消息 ID 时无法识别重投，保留随机 ID。
  // 群聊输入另用 botGroupCommandId 提交，这里的 ID 在群聊里只用于配置日志。
  return deliveryKey
    ? `bot-input-${createHash("sha256").update(deliveryKey).digest("hex")}`
    : generateTraceId(taskId);
}

export function requiresRemoteWorkspaceRuntime(requestedCommand: BotAuthorizedCommand): boolean {
  return (
    requestedCommand !== "help" &&
    requestedCommand !== "status" &&
    requestedCommand !== "workspace" &&
    requestedCommand !== "reconnect" &&
    requestedCommand !== "reply"
  );
}

export function currentOptionSuffix(locale: Locale | undefined): string {
  return locale === "en-US" ? "current" : "当前";
}

export function formatReplyGranularityLabel(
  id: BotReplyGranularity | undefined,
  locale: Locale | undefined,
  provider?: BotProvider,
): string {
  const currentId = provider
    ? normalizeBotReplyGranularity(provider, id)
    : (id ?? getDefaultBotReplyGranularity());
  return (
    getReplyGranularityOptions(locale, provider).find((option) => option.id === currentId)
      ?.label ?? currentId
  );
}

export function markCurrentSelection(
  selection: SelectionPrompt,
  locale: Locale | undefined,
): SelectionPrompt {
  const cancelLabel = msg(locale, "selectionCancelOption");
  if (!selection.currentId) {
    return { ...selection, cancelLabel };
  }
  const suffix = currentOptionSuffix(locale);
  return {
    ...selection,
    cancelLabel,
    options: selection.options.map((option) =>
      option.id === selection.currentId
        ? { ...option, label: `${option.label} · ${suffix}` }
        : option,
    ),
  };
}

export function findSelectConfigOption(
  options: readonly ZCodeConfigOption[],
  configId: "model" | "mode" | "thoughtLevel",
): (ZCodeConfigOption & { type: "select" }) | undefined {
  const category = configId === "thoughtLevel" ? "thought_level" : configId;
  return options.find(
    (item): item is ZCodeConfigOption & { type: "select" } =>
      item.type === "select" && (item.category === category || item.id === category),
  );
}

export function listConfigSelectOptions(
  options: readonly ZCodeConfigOption[],
  configId: "model" | "mode" | "thoughtLevel",
  context: { locale?: Locale; provider?: ZCodeProvider } = {},
): BotModelOption[] {
  const option = findSelectConfigOption(options, configId);
  return (option?.options ?? []).map((item) => {
    const baseOption = {
      id: item.value,
      label: item.name,
      description: item.description,
    };
    return {
      ...baseOption,
      // 保持 Bot 与工具栏的模式展示一致。
      label: formatConfigOptionLabel(baseOption, {
        configId,
        locale: context.locale,
        provider: context.provider,
      }),
    };
  });
}

export function getConfigCommandMissingMessageId(configId: "mode" | "thoughtLevel"): BotMessageId {
  return configId === "mode" ? "modeMissing" : "thoughtLevelMissing";
}

export function getModeDisplayLabel(
  locale: Locale | undefined,
  provider: ZCodeProvider | undefined,
  option: Pick<BotModelOption, "id" | "label">,
): string {
  if (!provider) {
    return option.label;
  }
  const isEnglish = locale === "en-US";
  const labels: Partial<Record<ZCodeProvider, Record<string, string>>> = {
    glm: {
      default: isEnglish ? "Default" : "默认",
      yolo: "Yolo",
      plan: isEnglish ? "Plan" : "计划",
    },
  };
  return labels[provider]?.[option.id] ?? option.label;
}

export function formatConfigOptionLabel(
  option: BotModelOption,
  context: {
    configId: "model" | "mode" | "thoughtLevel";
    locale?: Locale;
    provider?: ZCodeProvider;
  },
): string {
  if (context.configId !== "mode") {
    return option.label;
  }
  return getModeDisplayLabel(context.locale, context.provider, option);
}

export function createModelSelectionProviderOption(
  provider: ModelSelectionView["providers"][number],
): BotModelProviderOption {
  return {
    id: provider.providerId,
    label: provider.providerName?.trim() || provider.providerId,
    models: provider.models.map((model) => ({
      id: encodeCustomModelValue(provider.providerId, model.modelId),
      label: model.modelId,
    })),
  };
}

export function readModelProviderSelectionModels(provider: unknown): BotModelOption[] {
  const models = isRecord(provider) ? provider.models : undefined;
  if (!Array.isArray(models)) {
    return [];
  }
  return models.filter(
    (model): model is BotModelOption =>
      isRecord(model) && typeof model.id === "string" && typeof model.label === "string",
  );
}

export function readCurrentActiveTaskModel(
  task: Pick<ZCodeTaskMeta, "model">,
  options: readonly ZCodeConfigOption[],
): string | undefined {
  return readConfigSelectCurrentValue(options, "model") ?? task.model;
}

export function resolveCustomModelRuntimeModelId(
  _activeProvider: ZCodeProvider,
  customModel: { providerId: string; modelName?: string },
): string | undefined {
  if (!customModel.modelName) {
    return undefined;
  }
  return customModel.modelName;
}

export function readConfigSelectCurrentValue(
  options: readonly ZCodeConfigOption[],
  configId: "model" | "mode" | "thoughtLevel",
): string | undefined {
  const currentValue = findSelectConfigOption(options, configId)?.currentValue;
  return typeof currentValue === "string" ? currentValue : undefined;
}

export function resolveSupportedDraftMode(
  options: readonly ZCodeConfigOption[],
  mode: string | undefined,
  provider: ZCodeProvider,
): string | undefined {
  if (!mode) {
    return undefined;
  }
  return resolveProviderModeIdFromConfigOptions({
    configOptions: options,
    modeId: mode,
    provider,
  })
    ? mode
    : undefined;
}

export function readConfigSelectCurrentLabel(
  options: readonly ZCodeConfigOption[],
  configId: "model" | "mode" | "thoughtLevel",
  context: { locale?: Locale; provider?: ZCodeProvider } = {},
): string | undefined {
  const currentValue = readConfigSelectCurrentValue(options, configId);
  if (!currentValue) {
    return undefined;
  }
  return (
    listConfigSelectOptions(options, configId, context).find(
      (option) => option.id === currentValue,
    )?.label ?? currentValue
  );
}

export function readConfigSelectLabelForValue(
  options: readonly ZCodeConfigOption[],
  configId: "model" | "mode" | "thoughtLevel",
  value: string | undefined,
  context: { locale?: Locale; provider?: ZCodeProvider } = {},
): string | undefined {
  if (!value) {
    return undefined;
  }
  return (
    listConfigSelectOptions(options, configId, context).find((option) => option.id === value)
      ?.label ?? value
  );
}

export function readCurrentActiveTaskMode(
  task: Pick<ZCodeTaskMeta, "mode">,
  options: readonly ZCodeConfigOption[],
): string | undefined {
  return readConfigSelectCurrentValue(options, "mode") ?? task.mode;
}

export function normalizeBotDraftOptions(draftOptions: BotDraftOptions): BotDraftOptions {
  // Bugfix: bot-state 里可能还残留旧三方 CLI 草稿 provider。
  // 如果直接复用，/new 后首条消息会重新创建第三方 runtime，绕过 ZCode Agent 单一事实源。
  return {
    ...draftOptions,
    provider: normalizeAgentProviderToZCodeAgent(draftOptions.provider),
  };
}

export function workspaceRefsFromCatalog(catalog: ProjectCatalogSnapshot): BotWorkspaceRef[] {
  const foreign = new Set(catalog.directory.hosts.map((host) => host.id));
  return catalog.projects.map((project) => {
    const workspacePath =
      project.roots.find((root) => root.isPrimary)?.rootPath ?? project.roots[0]?.rootPath ?? "";
    return {
      id: projectSelectionId(project),
      label: project.name,
      projectId: project.id,
      hostId: project.hostId,
      workspacePath,
      rootPaths: project.roots.map((root) => root.rootPath),
      ...(foreign.has(project.hostId) && workspacePath
        ? { workspaceIdentity: buildRemoteHostWorkspaceIdentity(project.hostId, workspacePath) }
        : {}),
    };
  });
}

export function createCurrentWorkspaceRef(context: BotContextState): BotWorkspaceRef {
  return {
    ...createWorkspaceRef(context.workspacePath, context.workspaceIdentity),
    id: context.workspaceId ?? getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
    projectId: context.projectId ?? undefined,
    hostId: context.hostId,
  };
}

export function isTerminalTaskMeta(
  task: ZCodeTaskMeta | null,
  eventType: "task_complete" | "task_error",
): boolean {
  if (!task) {
    return false;
  }
  if (eventType === "task_error") {
    return task.status === "error";
  }
  return task.status === "completed";
}

export function buildRemoteReconnectCommandKey(
  actor: BotActor,
  context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "hostId">,
): string {
  return [
    actor.botId,
    actor.provider,
    actor.chatId ?? actor.providerUserId,
    getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
  ].join("::");
}

export function buildRemoteReconnectDeliveryKey(message: BotInboundMessage): string | null {
  const providerMessageId = message.actor.providerMessageId?.trim();
  if (!providerMessageId) {
    return null;
  }
  return [
    message.actor.botId,
    message.actor.provider,
    message.actor.chatId ?? message.actor.providerUserId,
    providerMessageId,
  ].join("::");
}

export function formatStatusLine(
  locale: Locale | undefined,
  labelId: BotMessageId,
  value: string,
): string {
  // Bugfix: /status 文案由服务层拼接，标签和值都要跟随 bot 当前 locale。
  return `${msg(locale, labelId)}: ${value}`;
}

export function formatStatusStateValue(locale: Locale | undefined, state: string): string {
  if (locale === "en-US") {
    return state;
  }
  switch (state) {
    case "draft":
      return msg(locale, "statusDraft");
    case "remote disconnected":
      return msg(locale, "statusRemoteDisconnected");
    case "running":
      return msg(locale, "streamingStatusRunning");
    case "completed":
      return msg(locale, "streamingStatusCompleted");
    case "error":
    case "failed":
      return msg(locale, "streamingStatusFailed");
    case "cancelled":
      return msg(locale, "statusCancelled");
    case "stopped":
      return msg(locale, "statusStopped");
    default:
      return state;
  }
}

export function buildHelpText(
  locale: Locale | undefined,
  bot: Pick<BotConfig, "allowedCommands">,
  groupRole?: "owner" | "member",
): string {
  const lines = [msg(locale, "helpTitle")];
  if (groupRole) {
    lines.push(
      locale === "en-US"
        ? "Mention this bot to submit a request. /answer answers your active question."
        : "@当前机器人提交需求；/answer 回答自己发起请求中的问题。",
    );
    if (groupRole === "owner") {
      lines.push("/enable · /disable · /task · /stop · /approve · /deny · /reconnect");
      if (bot.allowedCommands.workspace !== false) lines.push("/history on|off");
    }
  }
  for (const command of BOT_MENU_COMMAND_ORDER) {
    if (
      groupRole &&
      (command === "bind" ||
        command === "reply" ||
        (groupRole === "member" && command !== "help" && command !== "status"))
    )
      continue;
    if (command === "help" || command === "bind") {
      lines.push(msg(locale, helpMessageByCommand[command]));
      continue;
    }
    if (bot.allowedCommands[command] === false) {
      continue;
    }
    lines.push(msg(locale, helpMessageByCommand[command]));
  }
  return lines.join("\n");
}

export function sanitizeAttachmentFilename(filename: string): string {
  const normalized = Array.from(filename.trim())
    .map((char) => (char.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(char) ? "_" : char))
    .join("");
  return normalized.length > 0 ? normalized.slice(0, 160) : "attachment";
}

export function formatAttachmentSize(sizeBytes: number | undefined): string {
  if (!sizeBytes || sizeBytes <= 0) {
    return "unknown size";
  }
  if (sizeBytes >= 1024 * 1024) {
    return `${(sizeBytes / (1024 * 1024)).toFixed(1)}MB`;
  }
  if (sizeBytes >= 1024) {
    return `${Math.ceil(sizeBytes / 1024)}KB`;
  }
  return `${sizeBytes}B`;
}

export function formatAttachmentRejectedReason(error: unknown, locale: Locale | undefined): string {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /attachment download failed/i.test(message) ||
    /file download failed/i.test(message) ||
    /download .+ failed: HTTP/i.test(message) ||
    /file download timed out/i.test(message) ||
    /attachment download timed out/i.test(message) ||
    /download .+ timed out/i.test(message)
  ) {
    // Bugfix: provider 下载错误会包含 Feishu/Telegram/HTTP 等内部细节，直接回给用户既不友好也不可行动。
    return msg(locale, "attachmentDownloadUnavailable");
  }
  return message;
}

export function buildAttachmentCachePath(params: {
  botId: string;
  providerMessageId?: string;
  attachment: BotInboundAttachment;
}): string {
  const messageKey = params.providerMessageId?.trim() || `message-${Date.now()}`;
  const digest = createHash("sha256")
    .update(`${params.botId}:${messageKey}:${params.attachment.id}`)
    .digest("hex")
    .slice(0, 16);
  return join(
    getAppConfigDir(),
    "bot-attachments",
    sanitizeAttachmentFilename(params.botId),
    sanitizeAttachmentFilename(messageKey),
    `${digest}-${sanitizeAttachmentFilename(params.attachment.filename)}`,
  );
}
