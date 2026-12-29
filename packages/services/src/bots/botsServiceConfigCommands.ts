import {
  createOutbound,
  formatBotModelSelectionValue,
  formatWorkspaceOptionLabel,
  msg,
  parseBotModelOptionValue,
  resolveOptionByValue,
} from "./botsServiceHelpers.js";
import {
  createCurrentWorkspaceRef,
  findSelectConfigOption,
  getActorContextKey,
  getConfigCommandMissingMessageId,
  listConfigSelectOptions,
  readConfigSelectCurrentLabel,
  readConfigSelectCurrentValue,
  readConfigSelectLabelForValue,
  readCurrentActiveTaskMode,
  readCurrentActiveTaskModel,
  readModelProviderSelectionModels,
  resolveCustomModelRuntimeModelId,
} from "./botsServiceDomainHelpers.js";
import { filterAllowedWorkspaces, isWorkspaceAllowed, resolveWorkspaceByValue } from "./workspaceHelpers.js";
import {
  type BotCommand,
  type BotInboundMessage,
  type BotOutboundMessage,
  decodeCustomModelValue,
  generateTraceId,
  normalizeAgentProviderToZCodeAgent,
  type SelectionPrompt,
} from "@zcode/shared";
import { completeNewModelSelection } from "@zcode/provider";
import type { BotsServiceRuntime } from "./botsServiceRuntime.js";

export async function handleBotConfigCommand(
  ctx: BotsServiceRuntime,
  message: BotInboundMessage,
  command: Extract<
    BotCommand,
    | { type: "workspace.list" }
    | { type: "workspace.set" }
    | { type: "model.list" }
    | { type: "model.provider.set" }
    | { type: "model.set" }
    | { type: "mode.list" }
    | { type: "thoughtLevel.list" }
    | { type: "mode.set" }
    | { type: "thoughtLevel.set" }
  >,
): Promise<BotOutboundMessage[]> {
  switch (command.type) {
    case "workspace.list": {
      const auth = await ctx.withAuthorizedContext(message, "workspace");
      if (!auth.ok) return auth.reply;
      const blockReason = await ctx.getContextTaskBlockReason(auth.context);
      if (blockReason) {
        // Bugfix: task 运行中不展示 workspace 选择，避免用户误以为可以切换上下文。
        return [createOutbound(message.actor, msg(auth.locale, blockReason))];
      }
      const synced = await ctx.normalizeBotWorkspaceConfig(
        auth.config,
        auth.bot,
        createCurrentWorkspaceRef(auth.context),
      );
      const visibleWorkspaces = filterAllowedWorkspaces(
        synced.workspaces,
        synced.user.allowedWorkspaces,
      );
      const options = visibleWorkspaces.map((workspace) => ({
        id: workspace.id,
        // Bugfix: Telegram/飞书等按钮通道只展示 label，不展示 description。
        // 远端标识必须合进 label，避免 /workspace 列表看不出哪些项目来自远端。
        label: formatWorkspaceOptionLabel(workspace, auth.locale),
      }));
      if (options.length === 0) {
        ctx.state.pendingWorkspaceSelectionsByContext.delete(getActorContextKey(message.actor));
        return [createOutbound(message.actor, msg(auth.locale, "workspaceMissing"))];
      }
      // Bugfix: 远端 workspace 选项必须在展示时保留 workspaceIdentity。
      // Telegram/飞书按钮会把点击变成 /workspace 序号，切换阶段若重新从 settings 解析，
      // current remote context 可能不在候选列表里，最终表现成 /workspace 不支持远端。
      ctx.state.pendingWorkspaceSelectionsByContext.set(
        getActorContextKey(message.actor),
        new Map(visibleWorkspaces.map((workspace) => [workspace.id, { workspace }])),
      );
      return ctx.createSelectionReply(
        message.actor,
        {
          id: `workspace-${Date.now()}`,
          title: msg(auth.locale, "workspaceSelectTitle", {
            workspace:
              visibleWorkspaces.find((workspace) => workspace.id === auth.context.workspaceId)
                ?.label ?? auth.context.workspacePath,
          }),
          currentId: auth.context.workspaceId,
          action: "workspace.set",
          options,
        },
        auth.locale,
      );
    }
    case "workspace.set": {
      const auth = await ctx.withAuthorizedContext(message, "workspace");
      if (!auth.ok) return auth.reply;
      const blockReason = await ctx.getContextTaskBlockReason(auth.context);
      if (blockReason) {
        return [createOutbound(message.actor, msg(auth.locale, blockReason))];
      }
      const synced = await ctx.normalizeBotWorkspaceConfig(
        auth.config,
        auth.bot,
        createCurrentWorkspaceRef(auth.context),
      );
      const workspace =
        ctx.resolvePendingWorkspaceSelectionEntry(message.actor, command.value)?.workspace ??
        resolveWorkspaceByValue(
          synced.workspaces,
          command.value,
          synced.user.allowedWorkspaces,
        );
      if (!workspace)
        return [createOutbound(message.actor, msg(auth.locale, "workspaceMissing"))];
      if (!isWorkspaceAllowed(workspace.id, synced.user.allowedWorkspaces))
        return [createOutbound(message.actor, msg(auth.locale, "workspaceOutOfScope"))];
      const context = { ...auth.context, ...(await ctx.bindProject(workspace)) };
      const draftContext = await ctx.writeDraftContext(
        context,
        await ctx.buildInitializedDraftOptions(context),
      );
      ctx.state.pendingWorkspaceSelectionsByContext.delete(getActorContextKey(message.actor));
      return ctx.createStatusReply(message.actor, draftContext, auth.locale);
    }
    case "model.list": {
      const auth = await ctx.withAuthorizedContext(message, "model");
      if (!auth.ok) return auth.reply;
      const blockReason = await ctx.getContextTaskBlockReason(auth.context);
      if (blockReason) {
        // Bugfix: task 运行中不展示模型选择，避免产生运行中不可用的 pending selection。
        return [createOutbound(message.actor, msg(auth.locale, blockReason))];
      }
      if (auth.context.mode === "draft" || !auth.context.activeTaskId) {
        const draftOptions = await ctx.resolveDraftOptionsForDisplay(auth.context);
        const providers = await ctx.listModelProviderOptionsForActiveTask(
          {
            model: formatBotModelSelectionValue(draftOptions.modelSelection),
            workspacePath: auth.context.workspacePath,
            workspaceIdentity: auth.context.workspaceIdentity,
          },
          draftOptions.provider,
        );
        if (providers.length === 0) {
          return [createOutbound(message.actor, msg(auth.locale, "modelProviderMissing"))];
        }
        const currentProviderId = await ctx.readCurrentModelProviderId(
          {
            model: formatBotModelSelectionValue(draftOptions.modelSelection),
            workspacePath: auth.context.workspacePath,
            workspaceIdentity: auth.context.workspaceIdentity,
          },
          [],
          draftOptions.provider,
        );
        return ctx.createSelectionReply(
          message.actor,
          {
            id: `model-${Date.now()}`,
            title: msg(auth.locale, "modelProviderSelectTitle", {
              model: await ctx.formatStatusModelLabel(
                formatBotModelSelectionValue(draftOptions.modelSelection),
                auth.context,
              ),
            }),
            currentId: currentProviderId,
            action: "model.provider.set",
            options: providers,
          },
          auth.locale,
        );
      }
      const active = await ctx.requireActiveTask(message, auth);
      if (!active.ok) return active.reply;
      const activeProvider = normalizeAgentProviderToZCodeAgent(active.task.provider);
      if (!activeProvider) {
        return [createOutbound(message.actor, msg(auth.locale, "modelProviderMissing"))];
      }
      const providers = await ctx.listModelProviderOptionsForActiveTask(
        active.task,
        activeProvider,
      );
      if (providers.length === 0) {
        return [createOutbound(message.actor, msg(auth.locale, "modelProviderMissing"))];
      }
      const currentValue = readCurrentActiveTaskModel(active.task, active.configOptions);
      const currentProviderId = await ctx.readCurrentModelProviderId(
        active.task,
        active.configOptions,
        activeProvider,
      );
      return ctx.createSelectionReply(
        message.actor,
        {
          id: `model-${Date.now()}`,
          title: msg(auth.locale, "modelProviderSelectTitle", {
            model: await ctx.formatStatusModelLabel(currentValue, active.task),
          }),
          currentId: currentProviderId,
          action: "model.provider.set",
          options: providers,
        },
        auth.locale,
      );
    }
    case "model.provider.set": {
      const auth = await ctx.withAuthorizedContext(message, "model");
      if (!auth.ok) return auth.reply;
      const blockReason = await ctx.getContextTaskBlockReason(auth.context);
      if (blockReason) {
        return [createOutbound(message.actor, msg(auth.locale, blockReason))];
      }
      if (auth.context.mode === "draft" || !auth.context.activeTaskId) {
        const draftOptions = await ctx.resolveDraftOptionsForDisplay(auth.context);
        const draftTask = {
          model: formatBotModelSelectionValue(draftOptions.modelSelection),
          workspacePath: auth.context.workspacePath,
          workspaceIdentity: auth.context.workspaceIdentity,
        };
        const providers = await ctx.listModelProviderOptionsForActiveTask(
          draftTask,
          draftOptions.provider,
        );
        const provider =
          ctx.resolvePendingSelectionOption(message.actor, "model.provider.set", command.value) ??
          resolveOptionByValue(providers, command.value);
        const providerId = provider?.id;
        if (!providerId) {
          return [createOutbound(message.actor, msg(auth.locale, "modelProviderMissing"))];
        }
        const providerModels = readModelProviderSelectionModels(provider);
        const options =
          providerModels.length > 0
            ? providerModels
            : await ctx.listModelOptionsForProviderFromActiveTask(
                draftTask,
                draftOptions.provider,
                providerId,
              );
        if (options.length === 0) {
          return [createOutbound(message.actor, msg(auth.locale, "modelMissing"))];
        }
        return ctx.createSelectionReply(
          message.actor,
          {
            id: `model-${Date.now()}`,
            title: msg(auth.locale, "modelModelSelectTitle", {
              model: formatBotModelSelectionValue(draftOptions.modelSelection) ?? "-",
            }),
            currentId: options.some(
              (option) =>
                option.id === formatBotModelSelectionValue(draftOptions.modelSelection),
            )
              ? formatBotModelSelectionValue(draftOptions.modelSelection)
              : undefined,
            action: "model.set",
            options,
          },
          auth.locale,
        );
      }
      const active = await ctx.requireActiveTask(message, auth);
      if (!active.ok) return active.reply;
      const activeProvider = normalizeAgentProviderToZCodeAgent(active.task.provider);
      if (!activeProvider) {
        return [createOutbound(message.actor, msg(auth.locale, "modelProviderMissing"))];
      }
      const providers = await ctx.listModelProviderOptionsForActiveTask(
        active.task,
        activeProvider,
      );
      const provider =
        ctx.resolvePendingSelectionOption(message.actor, "model.provider.set", command.value) ??
        resolveOptionByValue(providers, command.value);
      const providerId = provider?.id;
      if (!providerId) {
        return [createOutbound(message.actor, msg(auth.locale, "modelProviderMissing"))];
      }
      const providerModels = readModelProviderSelectionModels(provider);
      const options =
        providerModels.length > 0
          ? providerModels
          : await ctx.listModelOptionsForProviderFromActiveTask(
              active.task,
              activeProvider,
              providerId,
            );
      if (options.length === 0) {
        return [createOutbound(message.actor, msg(auth.locale, "modelMissing"))];
      }
      const currentValue = readCurrentActiveTaskModel(active.task, active.configOptions);
      return ctx.createSelectionReply(
        message.actor,
        {
          id: `model-${Date.now()}`,
          title: msg(auth.locale, "modelModelSelectTitle", {
            model: currentValue ?? "-",
          }),
          currentId: options.some((option) => option.id === currentValue)
            ? currentValue
            : undefined,
          action: "model.set",
          options,
        },
        auth.locale,
      );
    }
    case "model.set": {
      const auth = await ctx.withAuthorizedContext(message, "model");
      if (!auth.ok) return auth.reply;
      const blockReason = await ctx.getContextTaskBlockReason(auth.context);
      if (blockReason) {
        return [createOutbound(message.actor, msg(auth.locale, blockReason))];
      }
      if (auth.context.mode === "draft" || !auth.context.activeTaskId) {
        const draftOptions = await ctx.ensureDraftOptions(auth.context);
        const model =
          ctx.resolvePendingSelectionOption(message.actor, "model.set", command.value) ??
          resolveOptionByValue(
            await ctx.listAllModelOptionsForActiveTask(
              {
                model: formatBotModelSelectionValue(draftOptions.modelSelection),
                workspacePath: auth.context.workspacePath,
                workspaceIdentity: auth.context.workspaceIdentity,
              },
              draftOptions.provider,
            ),
            command.value,
          );
        if (!model) {
          return [createOutbound(message.actor, msg(auth.locale, "modelMissing"))];
        }
        const identity = parseBotModelOptionValue(model.id);
        const view = await ctx.readModelSelectionView(auth.context);
        const selection =
          view && identity ? completeNewModelSelection(view, identity) : undefined;
        // Bot 的主动选模也须取目标最高档；旧菜单失效/读取失败不能清掉已保存选择。
        if (!selection)
          return [createOutbound(message.actor, msg(auth.locale, "modelMissing"))];
        const nextContext = await ctx.writeDraftOptions(auth.context, {
          ...draftOptions,
          // 模型身份切换必须构造全新的 Selection，不能把旧模型的显式 options 带过去。
          modelSelection: selection,
        });
        return ctx.createStatusReply(message.actor, nextContext, auth.locale);
      }
      const active = await ctx.requireActiveTask(message, auth);
      if (!active.ok) return active.reply;
      const activeProvider = normalizeAgentProviderToZCodeAgent(active.task.provider);
      if (!activeProvider) {
        return [createOutbound(message.actor, msg(auth.locale, "modelProviderMissing"))];
      }
      const model =
        ctx.resolvePendingSelectionOption(message.actor, "model.set", command.value) ??
        resolveOptionByValue(
          await ctx.listAllModelOptionsForActiveTask(active.task, activeProvider),
          command.value,
        );
      if (!model) return [createOutbound(message.actor, msg(auth.locale, "modelMissing"))];
      const nextModel = model.id;
      const customModel = decodeCustomModelValue(nextModel);
      const targetModel = customModel
        ? resolveCustomModelRuntimeModelId(activeProvider, customModel)
        : nextModel;
      if (!targetModel) {
        return [createOutbound(message.actor, msg(auth.locale, "modelMissing"))];
      }
      const targetIdentity = customModel?.modelName
        ? {
            // Bugfix: bot /model 选择 custom provider 时，targetModel 会被降成纯模型名。
            // legacy task facade 必须额外拿到原始 provider 身份，否则同名模型会退回 glm/native。
            providerId: customModel.providerId,
            modelId: customModel.modelName,
          }
        : { providerId: activeProvider, modelId: targetModel };
      const view = await ctx.readModelSelectionView(active.task);
      const targetModelSelection = view
        ? completeNewModelSelection(view, targetIdentity)
        : undefined;
      if (!targetModelSelection)
        return [createOutbound(message.actor, msg(auth.locale, "modelMissing"))];
      const traceId = generateTraceId(active.taskId);
      const zcodeTaskService = await ctx.resolveZCodeTaskServiceForContext(active.task);
      const configOptions = await zcodeTaskService.setModel({
        taskId: active.taskId,
        traceId,
        modelSelection: targetModelSelection,
      });
      await ctx.broadcastTaskConfigSync({
        context: auth.context,
        taskId: active.taskId,
        task: await ctx.readContextActiveTaskMeta(auth.context),
        provider: activeProvider,
        configOptions,
      });
      return ctx.createStatusReply(message.actor, auth.context, auth.locale);
    }
    case "mode.list":
    case "thoughtLevel.list": {
      const commandName = command.type === "mode.list" ? "mode" : "thoughtLevel";
      const auth = await ctx.withAuthorizedContext(message, commandName);
      if (!auth.ok) return auth.reply;
      if (command.type === "mode.list" && !auth.context.group) {
        // Bot 硬锁 yolo：不提供模式选择。
        return [createOutbound(message.actor, msg(auth.locale, "modeLocked"))];
      }
      const blockReason = await ctx.getContextTaskBlockReason(auth.context);
      if (blockReason) {
        // Bugfix: task 运行中不展示模式/思考级别选择，避免和正在执行的上下文配置混淆。
        return [createOutbound(message.actor, msg(auth.locale, blockReason))];
      }
      if (auth.context.mode === "draft" || !auth.context.activeTaskId) {
        const draftOptions = await ctx.ensureDraftOptions(auth.context);
        const optionSource = await ctx.listDraftConfigOptions(auth.context, draftOptions);
        const rawCurrentValue =
          commandName === "mode"
            ? draftOptions.mode
            : findSelectConfigOption(optionSource, commandName)?.currentValue;
        const currentValue =
          typeof rawCurrentValue === "string" ? rawCurrentValue : undefined;
        const currentLabel = readConfigSelectLabelForValue(
          optionSource,
          commandName,
          currentValue,
          { locale: auth.locale, provider: draftOptions.provider },
        );
        const selectOption = findSelectConfigOption(optionSource, commandName);
        const options = listConfigSelectOptions(optionSource, commandName, {
          locale: auth.locale,
          provider: draftOptions.provider,
        });
        if (options.length === 0) {
          return [
            createOutbound(
              message.actor,
              msg(auth.locale, getConfigCommandMissingMessageId(commandName)),
            ),
          ];
        }
        return ctx.createSelectionReply(
          message.actor,
          {
            id: `${selectOption?.id ?? commandName}-${Date.now()}`,
            title:
              commandName === "mode"
                ? msg(auth.locale, "modeSelectTitle", {
                    mode: currentLabel ?? "-",
                  })
                : msg(auth.locale, "thoughtLevelSelectTitle", {
                    level: currentLabel ?? "-",
                  }),
            currentId: currentValue,
            action: `${commandName}.set` as SelectionPrompt["action"],
            options,
          },
          auth.locale,
        );
      }
      const active = await ctx.requireActiveTask(message, auth);
      if (!active.ok) return active.reply;
      const optionSource =
        commandName === "mode" && active.task.provider
          ? await ctx.listProviderConfigOptionsForActiveTask(
              active.task,
              normalizeAgentProviderToZCodeAgent(active.task.provider),
            )
          : active.configOptions;
      const currentValue =
        commandName === "mode"
          ? readCurrentActiveTaskMode(active.task, active.configOptions)
          : readConfigSelectCurrentValue(active.configOptions, commandName);
      const currentLabel =
        commandName === "mode"
          ? readConfigSelectLabelForValue(optionSource, commandName, currentValue, {
              locale: auth.locale,
              provider: normalizeAgentProviderToZCodeAgent(active.task.provider),
            })
          : readConfigSelectCurrentLabel(active.configOptions, commandName, {
              locale: auth.locale,
              provider: normalizeAgentProviderToZCodeAgent(active.task.provider),
            });
      const selectOption = findSelectConfigOption(optionSource, commandName);
      const options = listConfigSelectOptions(optionSource, commandName, {
        locale: auth.locale,
        provider: normalizeAgentProviderToZCodeAgent(active.task.provider),
      });
      if (options.length === 0) {
        return [
          createOutbound(
            message.actor,
            msg(auth.locale, getConfigCommandMissingMessageId(commandName)),
          ),
        ];
      }
      return ctx.createSelectionReply(
        message.actor,
        {
          id: `${selectOption?.id ?? commandName}-${Date.now()}`,
          title:
            commandName === "mode"
              ? msg(auth.locale, "modeSelectTitle", {
                  mode: currentLabel ?? "-",
                })
              : msg(auth.locale, "thoughtLevelSelectTitle", {
                  level: currentLabel ?? "-",
                }),
          currentId: currentValue,
          action: `${commandName}.set` as SelectionPrompt["action"],
          options,
        },
        auth.locale,
      );
    }
    case "mode.set":
    case "thoughtLevel.set": {
      const commandName = command.type === "mode.set" ? "mode" : "thoughtLevel";
      const auth = await ctx.withAuthorizedContext(message, commandName);
      if (!auth.ok) return auth.reply;
      if (command.type === "mode.set" && !auth.context.group) {
        // Bot 硬锁 yolo：拒绝任何模式切换请求。
        return [createOutbound(message.actor, msg(auth.locale, "modeLocked"))];
      }
      const blockReason = await ctx.getContextTaskBlockReason(auth.context);
      if (blockReason) {
        return [createOutbound(message.actor, msg(auth.locale, blockReason))];
      }
      if (auth.context.mode === "draft" || !auth.context.activeTaskId) {
        const originalOptions = await ctx.ensureDraftOptions(auth.context);
        const view = await ctx.readModelSelectionView(
          auth.context,
          originalOptions.modelSelection,
        );
        const optionSource = await ctx.listDraftConfigOptions(
          auth.context,
          originalOptions,
          view,
        );
        // 同一个快照给出候选与当前模型；失效原意图不能因副本为空退回 preferred。
        const draftOptions = {
          ...originalOptions,
          modelSelection:
            (originalOptions.modelSelection
              ? view?.effectiveSelection
              : view?.preferredSelection) ?? undefined,
        };
        const displayOptions = listConfigSelectOptions(optionSource, commandName, {
          locale: auth.locale,
          provider: draftOptions.provider,
        });
        const option =
          ctx.resolvePendingSelectionOption(
            message.actor,
            `${commandName}.set` as SelectionPrompt["action"],
            command.value,
          ) ?? resolveOptionByValue(displayOptions, command.value);
        if (option && !displayOptions.some((candidate) => candidate.id === option.id)) {
          return [
            createOutbound(
              message.actor,
              msg(auth.locale, getConfigCommandMissingMessageId(commandName)),
            ),
          ];
        }
        if (!option) {
          return [
            createOutbound(
              message.actor,
              msg(auth.locale, getConfigCommandMissingMessageId(commandName)),
            ),
          ];
        }
        const nextContext = await ctx.writeDraftOptions(auth.context, {
          ...draftOptions,
          ...(commandName === "mode"
            ? { mode: option.id }
            : draftOptions.modelSelection
              ? {
                  modelSelection: {
                    ...draftOptions.modelSelection,
                    options: {
                      ...draftOptions.modelSelection.options,
                      reasoningLevel: option.id,
                    },
                  },
                }
              : {}),
        });
        return ctx.createStatusReply(message.actor, nextContext, auth.locale);
      }
      const active = await ctx.requireActiveTask(message, auth);
      if (!active.ok) return active.reply;
      const optionSource =
        commandName === "mode" && active.task.provider
          ? await ctx.listProviderConfigOptionsForActiveTask(active.task, active.task.provider)
          : active.configOptions;
      const selectOption = findSelectConfigOption(optionSource, commandName);
      const displayOptions = listConfigSelectOptions(optionSource, commandName, {
        locale: auth.locale,
        provider: active.task.provider,
      });
      const option =
        ctx.resolvePendingSelectionOption(
          message.actor,
          `${commandName}.set` as SelectionPrompt["action"],
          command.value,
        ) ?? resolveOptionByValue(displayOptions, command.value);
      if (!option) {
        return [
          createOutbound(
            message.actor,
            msg(auth.locale, getConfigCommandMissingMessageId(commandName)),
          ),
        ];
      }
      if (!selectOption?.id) {
        return [
          createOutbound(
            message.actor,
            msg(auth.locale, getConfigCommandMissingMessageId(commandName)),
          ),
        ];
      }
      const traceId = generateTraceId(active.taskId);
      const zcodeTaskService = await ctx.resolveZCodeTaskServiceForContext(auth.context);
      const configOptions = await zcodeTaskService.setConfigOption({
        taskId: active.taskId,
        traceId,
        configId: selectOption.id,
        value: option.id,
      });
      await ctx.broadcastTaskConfigSync({
        context: auth.context,
        taskId: active.taskId,
        task: await ctx.readContextActiveTaskMeta(auth.context),
        provider: active.task.provider,
        configOptions,
      });
      return ctx.createStatusReply(message.actor, auth.context, auth.locale);
    }
  }
}
