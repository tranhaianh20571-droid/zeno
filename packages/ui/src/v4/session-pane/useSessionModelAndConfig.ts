import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import { completeNewModelSelection } from "@zcode/provider";
import {
  buildCustomSupplierKey,
  ZCODE_AGENT_PROVIDER,
  type HighspeedCardSnapshot,
  type ZCodeProvider,
} from "@zcode/shared";
import type { ModelSelectionView } from "@zcode/services";
import type {
  CommandAck,
  CommandType,
  ConversationSnapshot,
  SessionModelTransition,
} from "@zcode/shared/zcode-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import type { useServices } from "@/hooks/useServices.js";
import { prepareWorkspaceWithZCodeSessionService } from "@/hooks/useWorkspacePrepare.js";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import { resolveProviderLabel } from "@/lib/registryProviderView.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { parseModelPickerValue } from "@/lib/zcodeSessionProjection.js";
import { logger } from "@/logger.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { recordV4CommandAck } from "@/v4/commandAckObservability.js";
import { formatModelChangeLabel } from "@/v4/composer/modelTriggerDisplay.js";
import type { resolveAppFollowupMode } from "@/v4/composer/followupModeSettings.js";
import {
  buildDraftCreateConfigPayload,
  useDraftConfigControl,
} from "@/v4/composer/useDraftConfigControl.js";
import type { useDraftSessionPrewarm } from "@/v4/composer/useDraftSessionPrewarm.js";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";
import type { createConfigCommandBarrier } from "@/v4/configCommandBarrier.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import type { SessionPaneCommandDispatch, SessionPaneIntl } from "./helpers.js";

export interface UseModelChangeNoticeOptions {
  sessionId: string | null;
  effectiveSessionId: string | null;
  focused: boolean;
  provider?: ZCodeProvider;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  modelSelectionView: ModelSelectionView | null;
  intl: SessionPaneIntl;
}

export function useModelChangeNotice({
  sessionId,
  effectiveSessionId,
  focused,
  provider,
  workspacePath,
  workspaceIdentity,
  workspaceKey,
  modelSelectionView,
  intl,
}: UseModelChangeNoticeOptions) {
  const showModelChangeNotice = useCallback(
    (sourceModel: ModelSelectionSource | null, targetModel: ModelSelectionSource) => {
      // Bug 原因：草稿尚未形成实际会话，模型选择本身已经在 composer 中可见；
      // 若此时重复弹出切换结果，会把初始化或 prewarm fallback 误报成一次会话内切换。
      if (sessionId === null) {
        return;
      }

      const fromProviderId = sourceModel?.provider ?? "";
      const fromModelId = sourceModel?.model ?? "";
      const providerChanged = Boolean(
        fromProviderId && targetModel.provider && fromProviderId !== targetModel.provider,
      );
      if (
        !fromModelId ||
        !targetModel.model ||
        (fromModelId === targetModel.model && !providerChanged)
      ) {
        return;
      }

      const fromProvider = resolveProviderLabel(fromProviderId, modelSelectionView);
      const toProvider = resolveProviderLabel(targetModel.provider, modelSelectionView);
      const fromModel = formatModelChangeLabel(fromProviderId, fromProvider, fromModelId, intl);
      const toModel = formatModelChangeLabel(
        targetModel.provider,
        toProvider,
        targetModel.model,
        intl,
      );
      toast(intl.formatMessage({ id: "chat.modelChangeNotice.changed" }, { fromModel, toModel }));
    },
    [intl, modelSelectionView, sessionId],
  );

  const handleOnlineModelTransition = useCallback(
    (
      subscribedSessionId: string,
      _store: SessionLease["store"],
      transition: SessionModelTransition,
    ) => {
      if (!focused || subscribedSessionId !== effectiveSessionId) return;
      // Bug 原因：自动 fallback 的提示与偏好晋升过去分别由 online 事件和任意
      // snapshot 差异驱动，recovery/历史投影可能静默改写下一草稿。现在两者都只
      // 消费 store 已按 deliveryKind 去重后的同一 realtime online 事件。
      showModelChangeNotice(transition.from, transition.to);
    },
    [
      effectiveSessionId,
      focused,
      provider,
      sessionId,
      showModelChangeNotice,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );
  const onlineModelTransitionHandlerRef = useRef(handleOnlineModelTransition);
  useLayoutEffect(() => {
    onlineModelTransitionHandlerRef.current = handleOnlineModelTransition;
  }, [handleOnlineModelTransition]);

  return {
    showModelChangeNotice,
    onlineModelTransitionHandlerRef,
  };
}

export interface UseSessionModelAndConfigOptions {
  sessionId: string | null;
  prewarmSessionId: string | null;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  provider?: ZCodeProvider;
  appFollowupMode: ReturnType<typeof resolveAppFollowupMode>;
  snapshotSessionId: string | null;
  snapshotFollowupMode: string | null;
  snapshotRevision: number | null;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  prewarmBindingRef: MutableRefObject<ReturnType<typeof useDraftSessionPrewarm>["binding"]>;
  configCommandBarrier: ReturnType<typeof createConfigCommandBarrier>;
  dispatchCommand: SessionPaneCommandDispatch;
  draftConfigRef: ReturnType<typeof useDraftConfigControl>["draftConfigRef"];
  activeHighspeedCard: HighspeedCardSnapshot | null;
  handleDraftSelectModel: ReturnType<typeof useDraftConfigControl>["handleDraftSelectModel"];
  handleDraftSelectThought: ReturnType<typeof useDraftConfigControl>["handleDraftSelectThought"];
  handleDraftSwitchMode: ReturnType<typeof useDraftConfigControl>["handleDraftSwitchMode"];
  modelSelectionDisplayView: ModelSelectionView | null | undefined;
  modelSelectionView: ModelSelectionView | null;
  showModelChangeNotice: (
    sourceModel: ModelSelectionSource | null,
    targetModel: ModelSelectionSource,
  ) => void;
  zcodeSessionService: ReturnType<typeof useServices>["zcodeSessionService"];
  zcodeTaskService: ReturnType<typeof useServices>["zcodeTaskService"];
  onConfigError?: (message: string) => void;
  waitForDraftSession?: () => Promise<{ sessionId: string } | null>;
  intl: SessionPaneIntl;
}

export function useSessionModelAndConfig({
  sessionId,
  prewarmSessionId,
  workspaceKey,
  workspacePath,
  workspaceIdentity,
  provider,
  appFollowupMode,
  snapshotSessionId,
  snapshotFollowupMode,
  snapshotRevision,
  snapshotRef,
  prewarmBindingRef,
  configCommandBarrier,
  dispatchCommand,
  draftConfigRef,
  activeHighspeedCard,
  handleDraftSelectModel,
  handleDraftSelectThought,
  handleDraftSwitchMode,
  modelSelectionDisplayView,
  modelSelectionView,
  showModelChangeNotice,
  zcodeSessionService,
  zcodeTaskService,
  intl,
  onConfigError,
  waitForDraftSession,
}: UseSessionModelAndConfigOptions) {
  // 配置面 CAS 命令的 stale 重试。模型→思考深度→模式连续操作时，前一条命令的
  // revision bump 可能尚未回流到本地投影，直接用本地 revision 会被 CAS 判 stale。
  // stale ack 带 revisionAtDecision（CLI 当前 revision），用它重试即可收敛（有界 3 次）。
  // m5：目标 = effective session（已绑定会话或草稿预热会话）；投影必须与目标
  // 同源（snapshot.sessionId 校验），防止预热切换瞬间用错 revision。
  const dispatchConfigCas = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      options?: { initialBaseRevision?: number; targetSessionId?: string },
    ): Promise<CommandAck | null> => {
      const prewarmBinding = prewarmBindingRef.current;
      const targetSessionId =
        options?.targetSessionId ?? sessionId ?? prewarmBinding?.sessionId ?? null;
      const current = snapshotRef.current;
      if (!targetSessionId) {
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "skipped",
          reasonCode: "no-session",
          at: Date.now(),
        });
        return null;
      }
      // draft 预热会话已经创建、snapshot 尚未投影时，旧逻辑直接跳过
      // 配置 CAS；首发随后沿用 runtime 的 build 缺省。CAS 本身支持 stale revision
      // 回包重试，因此无 snapshot 时从 0 起步也能确定收敛，不能把“未投影”当成功。
      let baseRevision =
        options?.initialBaseRevision ??
        (current?.sessionId === targetSessionId ? current.revision : 0);
      let lastAck: CommandAck | null = null;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const ack = await dispatchCommand(type, payload, targetSessionId, baseRevision);
          lastAck = ack;
          if (ack.status === "stale") {
            baseRevision = ack.revisionAtDecision;
            continue;
          }
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] ${type} 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
          return ack;
        }
        logger.warn(`[v4-pane] ${type} 连续 stale，放弃重试`);
        return lastAck;
      } catch (error) {
        if (isProviderNotReadyError(error)) {
          // provider readiness 竞态被配置 CAS 吞成 null 后，首发会改写成
          // missing-ack，草稿页无法恢复成模型配置引导。确定性启动门禁必须原样上抛。
          throw error;
        }
        // 生产 renderer 日志关闭，异常也进 ack 调试缓冲，避免静默丢失。
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "dispatch-error",
          reasonCode: String(error),
          at: Date.now(),
        });
        logger.warn(`[v4-pane] ${type} 失败: ${String(error)}`);
        return null;
      }
    },
    [dispatchCommand, prewarmBindingRef, sessionId, snapshotRef],
  );
  const ensureDraftPrewarmConfigBeforeSend = useCallback(
    async (targetSessionId: string) => {
      // followupMode 仍是 Session 行为设置；模型与模式属于本次 Submission，随 sendText
      // 原子提交，不能在发送前通过 CAS 改写共享 Session。
      const desiredConfig = buildDraftCreateConfigPayload(
        draftConfigRef.current,
        appFollowupMode,
      ).config;
      if (!desiredConfig) return;
      const currentSnapshot = snapshotRef.current;
      const projectedConfig =
        currentSnapshot?.sessionId === targetSessionId ? currentSnapshot.config : null;

      const requireAcceptedConfigAck = (type: CommandType, ack: CommandAck | null) => {
        if (
          ack &&
          (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate")
        ) {
          return;
        }
        throw new Error(
          `${type} 未在首发前收敛: ${ack?.status ?? "missing-ack"} ${ack?.reasonCode ?? ""}`,
        );
      };

      if (
        desiredConfig.followupMode &&
        desiredConfig.followupMode !== projectedConfig?.followupMode
      ) {
        const ack = await dispatchConfigCas(
          "setFollowupMode",
          { mode: desiredConfig.followupMode },
          { targetSessionId },
        );
        requireAcceptedConfigAck("setFollowupMode", ack);
      }
    },
    [appFollowupMode, dispatchConfigCas, draftConfigRef, snapshotRef],
  );

  const followupModeSyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const targetSessionId = sessionId ?? prewarmSessionId;
    if (!targetSessionId || !appFollowupMode || snapshotRevision === null) return;
    if (snapshotSessionId !== targetSessionId) return;
    if (snapshotFollowupMode === appFollowupMode) {
      followupModeSyncKeyRef.current = `${targetSessionId}:${appFollowupMode}:synced`;
      return;
    }
    const syncKey = `${targetSessionId}:${appFollowupMode}:${snapshotRevision}`;
    if (followupModeSyncKeyRef.current === syncKey) return;
    followupModeSyncKeyRef.current = syncKey;
    // 交互行为的用户事实源是 app 设置页；v4 投影 followupMode 只是
    // CLI/runtime 同步结果。这里把设置变更补发成既有 setFollowupMode 命令，
    // 避免 composer 再暴露一个同义“追加模式”入口造成上下游分叉。
    void configCommandBarrier.enqueue(() =>
      dispatchConfigCas("setFollowupMode", { mode: appFollowupMode }),
    );
  }, [
    appFollowupMode,
    configCommandBarrier,
    dispatchConfigCas,
    prewarmSessionId,
    sessionId,
    snapshotFollowupMode,
    snapshotRevision,
    snapshotSessionId,
  ]);

  const modelSelectionFlightsRef = useRef(new Map<string, symbol>());
  const [, refreshModelSelectionPending] = useState(0);
  const modelSelectionOwnerKey = JSON.stringify([workspaceKey, sessionId]);
  const modelSelectionPending = modelSelectionFlightsRef.current.has(modelSelectionOwnerKey);
  const modelSelectionOwnerRef = useRef({
    key: modelSelectionOwnerKey,
    confirm: handleDraftSelectModel,
  });
  modelSelectionOwnerRef.current = { key: modelSelectionOwnerKey, confirm: handleDraftSelectModel };
  const handleSelectModel = useCallback(
    async (
      modelProvider: string,
      model: string,
      sourceModel: ModelSelectionSource | null,
      reasoningLevel?: string,
    ) => {
      const resolvedProvider =
        modelProvider || draftConfigRef.current.provider || sourceModel?.provider || "";
      // Bug 原因：Highspeed 的模型锁连同同模型调档一起拦截，导致控件操作没有命令。
      // 只允许当前模型的显式档位更新，仍复用配置 ACK 门禁，不放开 Provider/Model 切换。
      if (
        activeHighspeedCard &&
        (!reasoningLevel ||
          resolvedProvider !== draftConfigRef.current.provider ||
          model !== draftConfigRef.current.model)
      ) {
        toast(intl.formatMessage({ id: "chat.highspeed.modelLocked" }));
        return;
      }
      if (!sessionId && !onConfigError) {
        handleDraftSelectModel(resolvedProvider, model, reasoningLevel);
        return;
      }
      if (modelSelectionFlightsRef.current.has(modelSelectionOwnerKey)) return;
      const selection = reasoningLevel
        ? { providerId: resolvedProvider, modelId: model, options: { reasoningLevel } }
        : modelSelectionDisplayView
          ? completeNewModelSelection(modelSelectionDisplayView, {
              providerId: resolvedProvider,
              modelId: model,
            })
          : undefined;
      if (!selection?.options?.reasoningLevel) {
        (onConfigError ?? toast)(intl.formatMessage({ id: "chat.toolbar.connection.switchFailed" }));
        return;
      }
      // Bug 原因：面板共用 pending 会阻塞 B；按会话和请求归属，返回 A 仍保留门禁。
      const flight = Symbol();
      modelSelectionFlightsRef.current.set(modelSelectionOwnerKey, flight);
      refreshModelSelectionPending((value) => value + 1);
      try {
        const targetSessionId = sessionId ?? (await waitForDraftSession?.())?.sessionId;
        if (!targetSessionId) throw new Error("session_unavailable");
        // Bug 原因：只改 Composer 草稿，飞书仍读取旧 Session。配置命令与发送共用
        // 顺序屏障；成功才确认草稿，不能把 UI 展示变化当成会话已生效。
        const ack = await configCommandBarrier.enqueue(() =>
          dispatchConfigCas(
            "switchModelConfig",
            {
              provider: selection.providerId,
              model: selection.modelId,
              thought: selection.options!.reasoningLevel,
            },
            { targetSessionId },
          ),
        );
        if (ack?.status !== "accepted" && ack?.status !== "noop" && ack?.status !== "duplicate")
          throw new Error(ack?.reasonCode ?? ack?.status ?? "missing-ack");
        logger.debug("[v4-pane] 会话模型配置回执", {
          targetSessionId,
          status: ack.status,
          currentOwner: modelSelectionOwnerRef.current.key === modelSelectionOwnerKey,
          thought: selection.options.reasoningLevel,
        });
        if (modelSelectionOwnerRef.current.key !== modelSelectionOwnerKey) return;
        // 返回原会话后使用当前草稿入口；旧闭包绑定的页面 scope 已失效。
        modelSelectionOwnerRef.current.confirm(
          selection.providerId,
          selection.modelId,
          selection.options.reasoningLevel,
        );
        showModelChangeNotice(sourceModel, {
          provider: selection.providerId,
          model: selection.modelId,
        });
      } catch (error) {
        logger.warn("[v4-pane] 会话模型切换失败，保留旧选择", {
          targetSessionId: sessionId,
          error: String(error),
        });
        if (modelSelectionOwnerRef.current.key === modelSelectionOwnerKey) {
          const label = intl.formatMessage({ id: "chat.toolbar.connection.switchFailed" });
          if (onConfigError) onConfigError(`${label}: ${error instanceof Error ? error.message : String(error)}`);
          else toast(label);
        }
      } finally {
        // 旧回执只能释放自己的请求，不能解除另一个会话的 pending。
        if (modelSelectionFlightsRef.current.get(modelSelectionOwnerKey) === flight) {
          modelSelectionFlightsRef.current.delete(modelSelectionOwnerKey);
          refreshModelSelectionPending((value) => value + 1);
        }
      }
    },
    [
      activeHighspeedCard,
      configCommandBarrier,
      dispatchConfigCas,
      draftConfigRef,
      handleDraftSelectModel,
      onConfigError,
      waitForDraftSession,
      intl,
      modelSelectionDisplayView,
      modelSelectionOwnerKey,
      sessionId,
      showModelChangeNotice,
    ],
  );

  const handleSelectThought = useCallback(
    async (thought: string, modelContext: { provider: string; model: string }) => {
      if (!sessionId && !onConfigError) {
        handleDraftSelectThought(thought);
        return;
      }
      // 原因：仅改草稿会让飞书继续读取旧 Session 档位。复用完整选模命令，
      // ACK 成功才确认草稿；命令不改写运行轮或已接纳队列的冻结选择。
      await handleSelectModel(modelContext.provider, modelContext.model, modelContext, thought);
    },
    [handleDraftSelectThought, handleSelectModel, onConfigError, sessionId],
  );

  const handleRecoverCustomModelSelection = useCallback(
    async (value: string, sourceModel: ModelSelectionSource | null) => {
      const decoded = decodeCustomModelValue(value);
      if (!decoded?.providerId) {
        return;
      }
      const displayProvider = provider ?? ZCODE_AGENT_PROVIDER;
      let modelValue = value;
      if (!decoded.modelName) {
        const fallbackModel =
          modelSelectionView?.providers.find(
            (candidate) => candidate.providerId === decoded.providerId,
          )?.models[0]?.modelId ?? (modelSelectionView ? null : undefined);
        if (!fallbackModel) {
          logger.warn("[v4-pane] custom provider 恢复跳过：provider 没有可用模型", {
            customProviderId: decoded.providerId,
            workspacePath,
          });
          return;
        }
        modelValue = encodeCustomModelValue(decoded.providerId, fallbackModel);
      }
      const modelSelection = parseModelPickerValue(modelValue);
      // Bug 原因：configOptions error 的 custom provider 选择绕过普通 onSelectModel；
      // 已绑定任务仍复用同一提示入口，草稿态由入口统一静默。
      showModelChangeNotice(sourceModel, {
        provider: modelSelection.providerId,
        model: modelSelection.modelId,
      });
      const store = useZCodeSessionStore.getState();
      store.setModelSelectionResolution(
        workspacePath,
        {
          selectedSupplierKey: buildCustomSupplierKey(decoded.providerId),
          isGhostSupplier: false,
          supplierMismatchReason: null,
        },
        workspaceIdentity,
      );
      store.setConfigOptionsStatus(workspacePath, "loading", workspaceIdentity);
      logger.info("[v4-pane] configOptions error custom provider recovery start", {
        modelId: modelSelection.modelId,
        providerId: modelSelection.providerId,
        workspaceIdentity: workspaceIdentity ?? null,
        workspacePath,
      });

      try {
        await zcodeTaskService.restartWorkspaceProcess({
          workspacePath,
          workspaceIdentity,
          provider: displayProvider,
          bumpRuntimeEpoch: true,
        });

        const prepareResult = await prepareWorkspaceWithZCodeSessionService({
          workspacePath,
          workspaceIdentity,
          provider: displayProvider,
          zcodeSessionService,
        });
        handleDraftSelectModel(modelSelection.providerId, modelSelection.modelId);
        store.setConfigOptions(workspacePath, prepareResult.configOptions ?? [], workspaceIdentity);
        store.setConfigOptionsStatus(workspacePath, "ready", workspaceIdentity);
        store.setSlashCommands(workspacePath, prepareResult.slashCommands ?? [], workspaceIdentity);
        logger.info("[v4-pane] configOptions error custom provider recovery done", {
          configOptionsCount: prepareResult.configOptions?.length ?? 0,
          modelId: modelSelection.modelId,
          providerId: modelSelection.providerId,
          workspacePath,
        });
      } catch (error) {
        store.setConfigOptionsStatus(workspacePath, "error", workspaceIdentity);
        logger.warn("[v4-pane] configOptions error custom provider recovery failed", {
          error: error instanceof Error ? error.message : String(error),
          modelId: modelSelection.modelId,
          providerId: modelSelection.providerId,
          workspacePath,
        });
        throw error;
      }
    },
    [
      provider,
      handleDraftSelectModel,
      sessionId,
      showModelChangeNotice,
      workspaceIdentity,
      workspacePath,
      zcodeSessionService,
      zcodeTaskService,
    ],
  );

  // 模式与模型一样属于下一次 Submission；选择时只更新 Composer。
  const handleSwitchMode = useCallback(
    (mode: string) => {
      if (!onConfigError) { handleDraftSwitchMode(mode); return; }
      const owner = modelSelectionOwnerKey;
      void configCommandBarrier.enqueue(async () => {
        const targetSessionId = sessionId ?? (await waitForDraftSession?.())?.sessionId;
        if (!targetSessionId) throw new Error("session_unavailable");
        const ack = await dispatchConfigCas("switchCollaborationMode", { mode: mode === "plan" ? "plan" : "yolo" }, { targetSessionId });
        if (ack?.status !== "accepted" && ack?.status !== "noop" && ack?.status !== "duplicate") {
          throw new Error(ack?.reasonCode ?? ack?.status ?? "missing-ack");
        }
        if (modelSelectionOwnerRef.current.key === owner) handleDraftSwitchMode(mode);
      }).catch((error: unknown) => {
        if (modelSelectionOwnerRef.current.key === owner) onConfigError(String(error));
      });
    },
    [configCommandBarrier, dispatchConfigCas, handleDraftSwitchMode, modelSelectionOwnerKey, onConfigError, sessionId, waitForDraftSession],
  );

  return {
    ensureDraftPrewarmConfigBeforeSend,
    modelSelectionPending,
    handleSelectModel,
    handleSelectThought,
    handleRecoverCustomModelSelection,
    handleSwitchMode,
  };
}
