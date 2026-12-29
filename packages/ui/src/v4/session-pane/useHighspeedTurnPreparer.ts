import { useCallback, useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { HighspeedCardSnapshot, HighspeedPrepareTurnResult, ModelSelection } from "@zcode/shared";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { listHighspeedInputRows } from "@/highspeed/highspeedConversationRows.js";
import { readHighspeedRegularTpsFromHealth } from "@/highspeed/highspeedSavedTime.js";
import {
  HIGHSPEED_SEND_WAIT_BUDGET_MS,
  readRegularTpsWithinSendBudget,
  resolveHighspeedPrepareSelection,
  type HighspeedTurnPreparer,
} from "@/highspeed/highspeedSend.js";
import { claimHighspeedFallbackToast } from "@/highspeed/highspeedToastClaims.js";
import type { useServices } from "@/hooks/useServices.js";
import { resolveEntitledAccountProviderAccess } from "@/lib/accountProviderAccess.js";
import { getProviderSettingsSnapshot } from "@/lib/providerSettingsSnapshot.js";
import { logger } from "@/logger.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import { getConversationRowsPartition } from "@/v4/conversationProjectionStore.js";
import type { HighspeedPaneOrigin, SessionPaneIntl } from "./helpers.js";

export interface UseHighspeedFallbackInvalidationOptions {
  sessionId: string | null;
  snapshot: ConversationSnapshot | null;
  activeHighspeedCard: HighspeedCardSnapshot | null;
  invalidateActiveHighspeedCard: (cardId: string, failureKey: string) => void;
  compactForRemoteControl: boolean;
  focused: boolean;
  intl: SessionPaneIntl;
}

export function useHighspeedFallbackInvalidation({
  sessionId,
  snapshot,
  activeHighspeedCard,
  invalidateActiveHighspeedCard,
  compactForRemoteControl,
  focused,
  intl,
}: UseHighspeedFallbackInvalidationOptions) {
  useEffect(() => {
    if (
      !sessionId ||
      snapshot?.sessionId !== sessionId ||
      snapshot.control.phase !== "error" ||
      !snapshot.control.lastError ||
      activeHighspeedCard?.taskId !== sessionId
    ) {
      return;
    }
    const lastError = snapshot.control.lastError;
    const attribution = lastError.attribution;
    if (attribution?.highspeedCardId !== undefined) {
      // 新 Agent 用 string/null 明确表达本轮是否使用 Highspeed，并在创建期或请求期失败命中退回声明、
      // 却没有任何退回目标可创建时发布 highspeedFallbackUnavailable（spec §2.2 失败即退卡）。
      // Bug 根因：这里曾只认 provider_not_found / model_not_found 两个目录错误码。请求期 3402 或网络
      // 失败无处可退时没有 fallback 事件，TurnError 的 code 是 provider 错误码 "3402"，白名单漏掉它，
      // 卡一直锁住模型选择器、下一轮继续复用已失效的卡。退卡只看 Core 发布的结构化事实，不再按错误码
      // 推断：超窗、本地 runtime 失败等不参与退回的错误不带该字段，不会误作废卡。
      if (
        attribution.highspeedCardId !== activeHighspeedCard.cardId ||
        attribution.highspeedFallbackUnavailable !== true
      ) {
        return;
      }
    } else if (
      !["provider_not_found", "model_not_found"].includes(lastError.code) ||
      lastError.at < activeHighspeedCard.issuedAt
    ) {
      // 兼容旧 Agent（无 highspeedCardId 字段）：只接受模型目录错误作为恢复边界，避免工具或本地运行时
      // 错误误作废卡；错误终态在下一轮开始前一直留在投影里，而抽卡发生在发送之前，时间下界保证上一轮的
      // 目录错误不清掉刚抽到的新卡（claim key 含新 cardId，去重防不住）。
      return;
    }
    // 仍由 Service owner 按 cardId 作废，保留 nextDrawAt 冷却。
    invalidateActiveHighspeedCard(
      activeHighspeedCard.cardId,
      `turn-error:${sessionId}:${lastError.at}:${activeHighspeedCard.cardId}`,
    );
  }, [activeHighspeedCard, invalidateActiveHighspeedCard, sessionId, snapshot]);

  useEffect(() => {
    if (!sessionId || snapshot?.sessionId !== sessionId) return;
    const now = Date.now();
    // 只有带 highspeed 元数据与 sourceCommandId 的 userInput 才可能有 fallbackAt；历史段按引用缓存。
    for (const row of listHighspeedInputRows(getConversationRowsPartition(snapshot.rows.window))) {
      if (row.highspeed.fallbackAt === undefined) continue;
      const sourceCommandId = row.sourceCommandId;
      if (
        !compactForRemoteControl &&
        activeHighspeedCard?.taskId === sessionId &&
        activeHighspeedCard.cardId === row.highspeed.cardId
      ) {
        // Bug 根因：历史 fallback 行曾无条件作废“当前卡”，旧卡事件会误清新卡，手机端还会调用
        // 未开放的写 RPC。权益写操作只接受 Service 当前卡的精确身份；Toast 仍独立展示历史事实。
        invalidateActiveHighspeedCard(
          row.highspeed.cardId,
          `fallback:${sourceCommandId}:${row.highspeed.cardId}`,
        );
      }
      if (
        focused &&
        now - row.highspeed.fallbackAt >= -5_000 &&
        now - row.highspeed.fallbackAt <= 15_000 &&
        claimHighspeedFallbackToast(sourceCommandId)
      ) {
        // 卡过期与加速服务不可用分别提示；旧数据没有 fallbackReason，按卡过期文案处理。
        toast(
          intl.formatMessage({
            id:
              row.highspeed.fallbackReason === "highspeed_card_expired" ||
              row.highspeed.fallbackReason === undefined
                ? "chat.highspeed.cardExpiredFallback"
                : "chat.highspeed.requestFailedFallback",
          }),
        );
      }
    }
  }, [
    activeHighspeedCard,
    compactForRemoteControl,
    focused,
    intl,
    invalidateActiveHighspeedCard,
    sessionId,
    snapshot,
  ]);
}

export interface UseHighspeedTurnPreparerOptions {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionIdRef: MutableRefObject<string | null>;
  snapshotRef: MutableRefObject<ConversationSnapshot | null>;
  paneBindingRef: MutableRefObject<{ key: string; generation: number }>;
  draftConfigRef: ReturnType<typeof useDraftConfigControl>["draftConfigRef"];
  resolveInitialDraftConfig: ReturnType<typeof useDraftConfigControl>["resolveInitialDraftConfig"];
  highspeedCardService: ReturnType<typeof useServices>["highspeedCardService"];
  usageStatsService: ReturnType<typeof useServices>["usageStatsService"];
  presentedHighspeedCardIdRef: MutableRefObject<string | null>;
  setHighspeedActivationCardId: Dispatch<SetStateAction<string | null>>;
  setActiveHighspeedCard: Dispatch<SetStateAction<HighspeedCardSnapshot | null>>;
}

export function useHighspeedTurnPreparer({
  workspacePath,
  workspaceIdentity,
  sessionIdRef,
  snapshotRef,
  paneBindingRef,
  draftConfigRef,
  resolveInitialDraftConfig,
  highspeedCardService,
  usageStatsService,
  presentedHighspeedCardIdRef,
  setHighspeedActivationCardId,
  setActiveHighspeedCard,
}: UseHighspeedTurnPreparerOptions) {
  const readGroupedDraftId = useCallback(
    () =>
      String(
        useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
          .draftFocusVersion,
      ),
    [workspacePath, workspaceIdentity],
  );
  /**
   * 冻结本次发送起点（spec §9.2）。必须在触发发送的同步阶段调用：早于配置屏障、草稿模型就绪、
   * Start 套餐推荐、空 session 创建等所有发送前 await，否则起点会被读成用户切换后的 Task。
   */
  const captureHighspeedPaneOrigin = useCallback((): HighspeedPaneOrigin => {
    const paneBinding = paneBindingRef.current;
    return {
      sessionId: sessionIdRef.current,
      paneBinding: paneBinding.generation,
      draftId: sessionIdRef.current === null ? readGroupedDraftId() : null,
    };
  }, [paneBindingRef, readGroupedDraftId, sessionIdRef]);

  const prepareHighspeedTurnFrom = useCallback(
    (origin: HighspeedPaneOrigin): HighspeedTurnPreparer =>
      async (
        taskId: string,
        submissionSelection?: ModelSelection,
      ): Promise<HighspeedPrepareTurnResult | null> => {
        // 规则 15：prepare 的选择与本次提交同源——用户刚切换的模型必须在首次发送就驱动
        // admission。曾按会话投影旧组合抽卡，抽中后把用户切到非 Coding Plan 模型的提交
        // 覆盖成卡模型，表现为"选了别的模型还是抽中加速"。
        const currentSnapshot = snapshotRef.current;
        const selection = resolveHighspeedPrepareSelection({
          submissionSelection,
          projectedConfig:
            currentSnapshot?.sessionId === taskId ? currentSnapshot.config : null,
          draftConfig: draftConfigRef.current,
          initialDraftConfig: resolveInitialDraftConfig(),
        });
        if (!selection) return null;
        // 加速卡沿用会话模型，必须带上会话生效的思考档位；缺档位时 CLI 会因 execution 选择
        // 不完整报 "Reasoning level is required" 让整轮发送失败。优先取提交选择的 options，
        // 再回落 thought（CLI 投影的生效档位）；空串表示该模型无档位，交给 service 省略 options。
        const { provider, model, reasoningLevel } = selection;
        try {
          const sendStartedAt = Date.now();
          const result = await highspeedCardService.prepareTurn({
            taskId,
            providerId: provider,
            model,
            ...(reasoningLevel ? { reasoningLevel } : {}),
            waitBudgetMs: HIGHSPEED_SEND_WAIT_BUDGET_MS,
          });
          if (result.kind === "accelerated") {
            // Bug 根因：该查询只决定节省时间展示，却曾在抽中后同步 await；monitor 侧 15s 超时把
            // 1s 发送承诺拉长到最多 16s（新会话首发尤其明显：空 session 已建、正文长期未发）。
            // 现在只在剩余发送预算内 best-effort 等待，超时/失败本轮不附加 regularTps，
            // 请求由 Service 层继续完成并缓存供下一轮（spec §3 规则 12、§9.4）。
            const regularTps = await readRegularTpsWithinSendBudget({
              read: async () => {
                // 节省时间的基准 TPS 来自 Coding Plan 用量健康接口，请求期鉴权只能由账号访问
                // 上下文解析。这里按当前选中的 Coding Plan Provider 现取快照，不订阅配置面
                // （SessionPane 不需要为此重渲染）；未连接或无权益时直接不展示节省时间。
                const providerSettingsState = getProviderSettingsSnapshot();
                const accountAccess =
                  providerSettingsState.status === "ready"
                    ? resolveEntitledAccountProviderAccess(providerSettingsState.view, provider)
                    : null;
                if (!accountAccess) return undefined;
                return readHighspeedRegularTpsFromHealth({
                  usageStatsService,
                  preferredProviderId: provider,
                  accountAccess: accountAccess.access,
                  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                });
              },
              elapsedMs: Date.now() - sendStartedAt,
              onError: (error) =>
                logger.warn("[highspeed] 读取普通 Decode TPS 失败，本轮不展示节省时间", {
                  error: error instanceof Error ? error.message : String(error),
                  provider,
                  taskId,
                }),
              onTimeout: (budgetMs) =>
                logger.info(
                  "[highspeed] 普通 Decode TPS 未在发送预算内返回，本轮不附加 regularTps",
                  {
                    budgetMs,
                    provider,
                    taskId,
                  },
                ),
            });
            const acceleratedResult: HighspeedPrepareTurnResult = regularTps
              ? { ...result, card: { ...result.card, regularTps } }
              : result;
            const cardId = acceleratedResult.card.cardId;
            // Bug 根因：SessionPane 跨 Task 复用同一实例，发送前的配置屏障、套餐推荐、建会话以及
            // prepare 与 TPS 读取 await 期间用户都可能切到其他 Task；此时写卡片状态会把旧 Task 的卡
            // 呈现到新 Task 的输入框并播放激活。起点曾在 prepare 入口才读取，切换发生在 prepare 之前时
            // 起点已是新 Task，判定失效；现由调用方在发送同步阶段冻结。只有 pane 正显示卡所属 Task，
            // 或草稿首发且 pane 从未离开该草稿（首发 session 尚未绑定回 pane）时才呈现。卡仍交给本轮
            // 发送继续加速，只跳过本 pane 的呈现；切回所属 Task 由快照恢复按 restore 呈现。
            const paneSessionId = sessionIdRef.current;
            const paneBinding = paneBindingRef.current;
            const paneShowsSendTarget =
              paneSessionId === taskId ||
              (origin.sessionId === null &&
                paneSessionId === null &&
                paneBinding.generation === origin.paneBinding &&
                readGroupedDraftId() === origin.draftId);
            if (!paneShowsSendTarget) {
              return acceleratedResult;
            }
            // Bug 根因：恢复链路与 draw 命中共用同一条卡片渲染路径，按“卡片出现”触发激活动效会在
            // 切回 Task 时重播；prepare 复用已有卡同样返回 accelerated。只有本 pane 首次呈现的卡才登记。
            if (presentedHighspeedCardIdRef.current !== cardId) {
              presentedHighspeedCardIdRef.current = cardId;
              setHighspeedActivationCardId(cardId);
            }
            setActiveHighspeedCard(acceleratedResult.card);
            return acceleratedResult;
          } else if (
            !result.card ||
            result.card.taskId !== taskId ||
            result.card.expiresAt <= Date.now()
          ) {
            setActiveHighspeedCard((current) => (current?.taskId === taskId ? null : current));
          }
          return result;
        } catch (error) {
          logger.warn("[highspeed] 抽卡失败，本轮按普通模型发送", {
            error: error instanceof Error ? error.message : String(error),
            taskId,
          });
          return null;
        }
      },
    [
      draftConfigRef,
      highspeedCardService,
      paneBindingRef,
      presentedHighspeedCardIdRef,
      readGroupedDraftId,
      resolveInitialDraftConfig,
      sessionIdRef,
      setActiveHighspeedCard,
      setHighspeedActivationCardId,
      snapshotRef,
      usageStatsService,
    ],
  );

  return {
    captureHighspeedPaneOrigin,
    prepareHighspeedTurnFrom,
  };
}
