import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import type { HighspeedCardSnapshot } from "@zcode/shared";
import type { CommandAck, CommandType, ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { browserGlobalNoticeStore } from "@/global-notice/globalNoticeStore.js";
import {
  findTurnHeaderBySourceCommandId,
  findUserInputBySourceCommandId,
  listHighspeedInputRows,
} from "@/highspeed/highspeedConversationRows.js";
import { calculateHighspeedSavedDurationFromMetrics } from "@/highspeed/highspeedSavedTime.js";
import { buildHighspeedShareNotice } from "@/highspeed/highspeedShare.js";
import {
  collectHighspeedCardShareBlockers,
  listHighspeedCardsAwaitingAutoShare,
} from "@/highspeed/highspeedShareDiagnostics.js";
import {
  claimHighspeedCardInvalidation,
  releaseHighspeedCardInvalidation,
} from "@/highspeed/highspeedToastClaims.js";
import {
  claimHighspeedCardAutoShare,
  claimHighspeedHealthyAttempt,
  completeHighspeedTurn,
  discardHighspeedTurn,
  getHighspeedCardTps,
  getHighspeedSessionDependencies,
  hydrateHighspeedTurnsFromTranscript,
  listExpiredHighspeedCardsAwaitingTps,
  listHighspeedCardAutoShareCandidates,
  listHighspeedTurnsAwaitingMetricsPersistence,
  listPendingHighspeedTurns,
  markHighspeedCardAutoShared,
  markHighspeedTurnMetricsPersisted,
  releaseHighspeedHealthyAttempt,
  resetHighspeedHealthyAttempts,
  resolveNextHighspeedAutoShareAt,
  setHighspeedCardTps,
  subscribeHighspeedTurns,
} from "@/highspeed/highspeedTurnStore.js";
import type { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { getConversationRowsPartition } from "@/v4/conversationProjectionStore.js";

export type SessionPaneDispatchCommandRef = MutableRefObject<
  | ((
      type: CommandType,
      payload: Record<string, unknown>,
      targetSessionId: string | null,
      baseRevision?: number,
      baseLogEpoch?: string,
    ) => Promise<CommandAck>)
  | null
>;

export interface UseSessionHighspeedOptions {
  sessionId: string | null;
  snapshot: ConversationSnapshot | null;
  highspeedCardService: ReturnType<typeof useServices>["highspeedCardService"];
  oauthService: ReturnType<typeof useServices>["oauthService"];
  dispatchCommandRef: SessionPaneDispatchCommandRef;
}

export function useSessionHighspeed({
  sessionId,
  snapshot,
  highspeedCardService,
  oauthService,
  dispatchCommandRef,
}: UseSessionHighspeedOptions) {
  const [highspeedOwner, setHighspeedOwner] = useState<{ key: string | null; generation: number }>({
    key: null,
    generation: 0,
  });
  useEffect(() => {
    let generation = 0;
    let disposed = false;
    const refresh = (changed = false) => {
      const current = ++generation;
      if (changed) resetHighspeedHealthyAttempts();
      void highspeedCardService
        .getCurrentOwnerKey()
        .then((key) => {
          if (!disposed && current === generation) setHighspeedOwner({ key, generation: current });
        })
        .catch(() => {
          if (!disposed && current === generation)
            setHighspeedOwner({ key: null, generation: current });
        });
    };
    const subscription = oauthService.onDidChangeSession(() => refresh(true));
    refresh();
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [highspeedCardService, oauthService]);
  const [activeHighspeedCard, setActiveHighspeedCard] = useState<HighspeedCardSnapshot | null>(
    null,
  );
  const invalidateActiveHighspeedCard = useCallback(
    (cardId: string, failureKey: string) => {
      if (!claimHighspeedCardInvalidation(failureKey)) return;
      void highspeedCardService
        .invalidateCard(cardId)
        .then(() => {
          // Bug 根因：Highspeed 失败后若卡仍留在服务里，Composer 会继续显示加速态并锁死模型选择。
          // Service 按 cardId 作废唯一真相，再清同一张卡的展示投影；旧失败不能清掉后来抽中的新卡。
          setActiveHighspeedCard((current) => (current?.cardId === cardId ? null : current));
        })
        .catch((error) => {
          releaseHighspeedCardInvalidation(failureKey);
          logger.warn("[highspeed] 作废失败的加速卡失败", {
            cardId,
            error: error instanceof Error ? error.message : String(error),
            sessionId,
          });
        });
    },
    [highspeedCardService, sessionId],
  );
  // 激活动效的一次性请求：只由发送路径 draw 新命中登记，composer 锁定入场方式后消费。
  const [highspeedActivationCardId, setHighspeedActivationCardId] = useState<string | null>(null);
  // 本 pane 最近呈现过的卡片身份：恢复与复用同一张卡的发送据此判定不是新命中。
  const presentedHighspeedCardIdRef = useRef<string | null>(null);
  const highspeedMetricsInFlightRef = useRef(new Set<string>());
  const selectHighspeed = useShallow(getHighspeedSessionDependencies);
  const highspeedState = useSyncExternalStore(
    subscribeHighspeedTurns,
    () => selectHighspeed(sessionId),
    () => selectHighspeed(sessionId),
  );
  const [highspeedAutoShareClock, refreshHighspeedAutoShareClock] = useState(0);

  useEffect(() => {
    let disposed = false;
    if (!sessionId) {
      setActiveHighspeedCard(null);
      return () => undefined;
    }
    void highspeedCardService
      .getSnapshot()
      .then((serviceSnapshot) => {
        if (disposed) return;
        const card = serviceSnapshot.card;
        const now = Date.now();
        if (!card || card.taskId !== sessionId || card.expiresAt <= now) {
          setActiveHighspeedCard(null);
          return;
        }
        presentedHighspeedCardIdRef.current = card.cardId;
        setActiveHighspeedCard(card);
      })
      .catch((error) => {
        if (disposed) return;
        setActiveHighspeedCard(null);
        logger.warn("[highspeed] 读取卡片状态失败，输入框按普通状态展示", {
          error: error instanceof Error ? error.message : String(error),
          sessionId,
        });
      });
    return () => {
      disposed = true;
    };
  }, [highspeedCardService, sessionId]);
  useEffect(() => {
    if (!activeHighspeedCard) return;
    const cardId = activeHighspeedCard.cardId;
    const expiresAt = activeHighspeedCard.expiresAt;
    // Bug 根因：清卡曾只依赖一次性 setTimeout；窗口隐藏/息屏时页面被 Chromium 冻结、
    // 定时器停摆，唤醒后积压的 timeout 迟迟不触发，而 composer 倒计时是每秒读 Date.now()
    // 的 interval、唤醒即自愈——出现「倒计时已到 00:00:00 但输入框加速态不退出」的僵尸卡，
    // 只能等下一条消息的 prepareTurn 救活。回到窗口时按真实时钟重估：已过期立即清卡，
    // 未过期重挂剩余时长（与下方分享时钟补偿同口径，spec §9.2/§9.3）。
    const clearIfExpired = () => {
      if (Date.now() < expiresAt) return false;
      setActiveHighspeedCard((current) => (current?.cardId === cardId ? null : current));
      return true;
    };
    if (clearIfExpired()) return;
    let timer: number | undefined;
    const arm = () => {
      window.clearTimeout(timer);
      // Bug 根因：setTimeout 按单调时钟计时，到期判定读墙钟 Date.now()；两者的毫秒级偏差或
      // NTP 回拨会让 timer 在墙钟到期前触发。只判定不重挂时，窗口常驻前台的加速态永不退出。
      timer = window.setTimeout(() => {
        if (!clearIfExpired()) arm();
      }, expiresAt - Date.now());
    };
    arm();
    const refreshFromWindowWake = () => {
      if (document.visibilityState === "hidden") return;
      if (!clearIfExpired()) arm();
    };
    document.addEventListener("visibilitychange", refreshFromWindowWake);
    window.addEventListener("focus", refreshFromWindowWake);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshFromWindowWake);
      window.removeEventListener("focus", refreshFromWindowWake);
    };
  }, [activeHighspeedCard]);
  useEffect(() => {
    if (!sessionId) return;
    const nextAutoShareAt = resolveNextHighspeedAutoShareAt(sessionId);
    if (nextAutoShareAt === null) return;
    const delayMs = Math.max(0, nextAutoShareAt - Date.now()) + 20;
    // Bug 根因：旧逻辑以 Turn 完成为分享时钟，第一轮结束就发布卡片；这里改由整张卡
    // 的 expiresAt 唤醒聚合流程，卡到期时若仍有 Turn 运行，则等待其完成事件再次触发。
    const timer = window.setTimeout(
      () => refreshHighspeedAutoShareClock((revision) => revision + 1),
      delayMs,
    );
    return () => window.clearTimeout(timer);
  }, [highspeedState, sessionId]);
  useEffect(() => {
    if (!sessionId) return;
    // Bug 根因（2026-08-31）：到期唤醒依赖 renderer setTimeout；窗口隐藏/被遮挡时页面被
    // Chromium 冻结，定时器停摆，卡级 TPS 采样与完成态持久化停在原地，footer 查看按钮
    // 一直置灰，直到用户再发一条消息才被 store 版本号变化救活（违反 spec 9.3「到期边界
    // 由会话时间时钟触发重渲染，不要求用户再发送一条消息」）。回到窗口时立即补一次
    // 时钟；聚合链路各入口均有 claim/幂等保护，重复触发无副作用。
    const refreshFromWindowWake = () => {
      if (document.visibilityState === "hidden") return;
      refreshHighspeedAutoShareClock((revision) => revision + 1);
    };
    document.addEventListener("visibilitychange", refreshFromWindowWake);
    window.addEventListener("focus", refreshFromWindowWake);
    return () => {
      document.removeEventListener("visibilitychange", refreshFromWindowWake);
      window.removeEventListener("focus", refreshFromWindowWake);
    };
  }, [refreshHighspeedAutoShareClock, sessionId]);
  useEffect(() => {
    if (!sessionId || snapshot?.sessionId !== sessionId) return;
    const terminalStates = new Set(["completedSuccess", "completedInterrupted", "failed"]);
    const partition = getConversationRowsPartition(snapshot.rows.window);
    // 只有带 highspeed 元数据与 sourceCommandId 的行会被 hydration 采用；历史段索引按引用缓存。
    hydrateHighspeedTurnsFromTranscript(
      sessionId,
      listHighspeedInputRows(partition).map((row) => ({
        sourceCommandId: row.sourceCommandId,
        createdAt: row.createdAt,
        highspeed: row.highspeed,
      })),
    );
    const pendingTurns = listPendingHighspeedTurns(sessionId);
    for (const record of pendingTurns) {
      const userRow = findUserInputBySourceCommandId(partition, record.sourceCommandId);
      if (userRow && !userRow.highspeed) {
        // Bug 根因：Highspeed queue 在 admission ACK 时先登记统计；若真正提升时卡已过期，
        // CLI 会移除 Highspeed intent 并走原模型。以权威 user row 撤销预登记，避免普通
        // 输出被错误计入 Highspeed 分享。
        discardHighspeedTurn(record.sourceCommandId);
        continue;
      }
      const header = findTurnHeaderBySourceCommandId(partition, record.sourceCommandId);
      // 诊断（debug，随 snapshot 高频触发）：完成态统计迟迟收不了口时，日志直接点名卡在哪。
      if (!header) {
        logger.debug("[highspeed] turn 统计未完成：rows.window 中缺少 turnHeader", {
          sourceCommandId: record.sourceCommandId,
        });
        continue;
      }
      if (!terminalStates.has(header.state) || header.outputTokens === undefined) {
        logger.debug("[highspeed] turn 统计未完成：turnHeader 非终态或无 outputTokens", {
          sourceCommandId: record.sourceCommandId,
          state: header.state,
          hasOutputTokens: header.outputTokens !== undefined,
        });
        continue;
      }
      const durationMs = Math.max(
        0,
        header.activeMs ?? (header.endedAt !== undefined ? header.endedAt - header.startedAt : 0),
      );
      completeHighspeedTurn({
        sourceCommandId: record.sourceCommandId,
        outputTokens: header.outputTokens,
        durationMs,
        ...(header.modelDurationMs !== undefined
          ? { modelDurationMs: header.modelDurationMs }
          : {}),
        ...(header.toolDurationMs !== undefined ? { toolDurationMs: header.toolDurationMs } : {}),
        ...(header.otherDurationMs !== undefined
          ? { otherDurationMs: header.otherDurationMs }
          : {}),
      });
    }

    const autoShareNow = Date.now();
    for (const card of listExpiredHighspeedCardsAwaitingTps(sessionId, autoShareNow)) {
      if (card.ownerKey !== highspeedOwner.key) continue;
      const attempt = claimHighspeedHealthyAttempt(card.cardId, card.allTurnsCompleted);
      if (!attempt) {
        // 诊断（debug）：每卡到期一次 + 完成后补查一次，机会用尽仍无 TPS 时分享链路必然停摆。
        logger.debug("[highspeed] 卡级 healthy 查询机会已用尽，仍无有效 TPS", {
          cardId: card.cardId,
          allTurnsCompleted: card.allTurnsCompleted,
        });
        continue;
      }
      void highspeedCardService
        .healthy(card.cardId, card.ownerKey)
        .then((usage) => {
          if (!usage) {
            releaseHighspeedHealthyAttempt(attempt);
            return;
          }
          if (usage.completionTokens <= 0 || usage.durationSeconds <= 0) {
            logger.warn("[highspeed] 卡级 healthy 未返回有效 TPS，本轮完成后再补查", {
              cardId: card.cardId,
              completionTokens: usage.completionTokens,
              durationSeconds: usage.durationSeconds,
            });
            return;
          }
          setHighspeedCardTps(card.cardId, usage.completionTokens / usage.durationSeconds);
        })
        .catch((error) => {
          logger.warn("[highspeed] 卡级 healthy 查询失败，本轮完成后再补查", {
            cardId: card.cardId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }

    const dispatch = dispatchCommandRef.current;
    if (dispatch) {
      for (const record of listHighspeedTurnsAwaitingMetricsPersistence(sessionId)) {
        if (!record.metrics || highspeedMetricsInFlightRef.current.has(record.sourceCommandId)) {
          continue;
        }
        const userRow = findUserInputBySourceCommandId(partition, record.sourceCommandId);
        const regularTps = record.card.regularTps ?? userRow?.highspeed?.regularTps;
        const highspeedTps = getHighspeedCardTps(record.card.cardId);
        // 诊断（debug）：持久化前置条件缺失会让该轮永远停在等待队列里，静默跳过无法定位。
        if (!userRow || !userRow.entityId || !regularTps || !highspeedTps) {
          logger.debug("[highspeed] 完成态持久化前置缺失，本轮暂不派发", {
            sourceCommandId: record.sourceCommandId,
            userRowInWindow: userRow !== undefined && userRow !== null,
            hasEntityId: Boolean(userRow?.entityId),
            hasRegularTps: Boolean(regularTps),
            hasCardTps: Boolean(highspeedTps),
          });
          continue;
        }
        const savedDurationMs = calculateHighspeedSavedDurationFromMetrics(
          record.metrics,
          regularTps,
          highspeedTps,
        );
        highspeedMetricsInFlightRef.current.add(record.sourceCommandId);
        let metricsPersisted = false;
        void dispatch(
          "setHighspeedMetrics",
          {
            target: { rowId: userRow.rowId, entityId: userRow.entityId },
            regularTps,
            outputTokens: record.metrics.outputTokens,
            durationMs: record.metrics.durationMs,
            highspeedTps,
            savedDurationMs,
            ...(record.metrics.modelDurationMs !== undefined
              ? { modelDurationMs: record.metrics.modelDurationMs }
              : {}),
            ...(record.metrics.toolDurationMs !== undefined
              ? { toolDurationMs: record.metrics.toolDurationMs }
              : {}),
            ...(record.metrics.otherDurationMs !== undefined
              ? { otherDurationMs: record.metrics.otherDurationMs }
              : {}),
          },
          sessionId,
          snapshot.revision,
          snapshot.logEpoch,
        )
          .then((ack) => {
            if (ack.status !== "accepted" && ack.status !== "duplicate") {
              logger.warn("[highspeed] 完成态统计持久化被拒绝", {
                reasonCode: ack.reasonCode,
                sourceCommandId: record.sourceCommandId,
                status: ack.status,
              });
              return;
            }
            markHighspeedTurnMetricsPersisted(record.sourceCommandId, savedDurationMs);
            metricsPersisted = true;
          })
          .catch((error) => {
            logger.warn("[highspeed] 完成态统计持久化失败", {
              error: error instanceof Error ? error.message : String(error),
              sourceCommandId: record.sourceCommandId,
            });
          })
          .finally(() => {
            highspeedMetricsInFlightRef.current.delete(record.sourceCommandId);
            // Bug 根因：持久化 ACK 触发的 store 更新可能先于 in-flight 清理被 React 消费，
            // 导致本轮重算被跳过；ACK 成功后显式唤醒一次，避免必须发送下一条 prompt。
            if (metricsPersisted) {
              refreshHighspeedAutoShareClock((revision) => revision + 1);
            }
          });
      }
    }

    for (const candidate of listHighspeedCardAutoShareCandidates(sessionId)) {
      if (candidate.expiresAt > autoShareNow) continue;
      // Bug 根因：失败后只清理 in-flight 会让后续 snapshot 重复触发自动分享，最终打到 429。
      if (!claimHighspeedCardAutoShare(candidate.cardId, autoShareNow)) continue;
      // 分享卡片改为客户端生成，不再请求后端 share 接口；到期后直接把本地统计发布到左下角。
      browserGlobalNoticeStore?.publish(
        buildHighspeedShareNotice({ cardId: candidate.cardId, metrics: candidate.metrics }),
      );
      markHighspeedCardAutoShared(candidate.cardId);
    }

    // 诊断（debug，随 snapshot 高频触发）：卡已到期、从未尝试分享、但也没进候选时，
    // 直接输出阻塞原因。2026-08-31 左下角分享卡停留在旧卡 36 分钟无任何日志可查，
    // 根因就是这些门禁此前全部静默跳过。
    for (const cardId of listHighspeedCardsAwaitingAutoShare(sessionId, autoShareNow)) {
      const blockers = collectHighspeedCardShareBlockers(cardId);
      if (blockers.length > 0) {
        logger.debug("[highspeed] 卡已到期但未进入自动分享，阻塞原因", {
          cardId,
          blockers,
        });
      }
    }
  }, [
    dispatchCommandRef,
    highspeedAutoShareClock,
    highspeedCardService,
    highspeedOwner,
    highspeedState,
    sessionId,
    snapshot,
  ]);

  const handleHighspeedActivationApplied = useCallback((cardId: string) => {
    // 按 cardId 消费：迟到的旧卡回调不能清掉新卡的激活请求。
    setHighspeedActivationCardId((current) => (current === cardId ? null : current));
  }, []);

  return {
    activeHighspeedCard,
    setActiveHighspeedCard,
    invalidateActiveHighspeedCard,
    highspeedActivationCardId,
    setHighspeedActivationCardId,
    presentedHighspeedCardIdRef,
    handleHighspeedActivationApplied,
  };
}
