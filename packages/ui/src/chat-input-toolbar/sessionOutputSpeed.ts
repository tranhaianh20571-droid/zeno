import type { ConversationRow, TurnHeaderRow } from "@zcode/shared/zcode-protocol-v4";

export interface SessionOutputSpeed {
  /** 最近一轮（或当前正在生成轮）的输出速度，单位 tokens/s。 */
  tps: number;
  /** true 表示流式字符估算或缺少 modelDurationMs 退回总时长；UI 加 `~` 前缀区分。 */
  estimated: boolean;
  /** 当前轮是否仍在生成中。 */
  streaming: boolean;
  /** 当前会话窗口内已完成轮的加权平均速度（tokens/s）。 */
  avgTps: number | null;
  /** 最近一轮输出 token 数（生成中为估算值）。 */
  outputTokens: number;
  /** 最近一轮计算速度所用时长（ms）。 */
  durationMs: number;
}

const MIN_DURATION_MS = 250;
const CJK_CHAR_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/gu;

function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_PATTERN);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return cjkCount / 1.5 + otherCount / 4;
}

function resolveCompletedDuration(header: TurnHeaderRow): {
  durationMs: number;
  exact: boolean;
} | null {
  if (header.modelDurationMs !== undefined && header.modelDurationMs >= MIN_DURATION_MS) {
    return { durationMs: header.modelDurationMs, exact: true };
  }
  const fallback =
    header.activeMs !== undefined && header.activeMs >= MIN_DURATION_MS
      ? header.activeMs
      : header.endedAt !== undefined
        ? header.endedAt - header.startedAt
        : 0;
  if (fallback < MIN_DURATION_MS) return null;
  return { durationMs: fallback, exact: false };
}

/**
 * 基于 V4 `snapshot.rows.window` 计算当前会话的输出速度（零协议改动、纯函数）。
 * - 已完成轮：优先使用 CLI 聚合的 `modelDurationMs`（剔除工具耗时）得到精确 decode TPS；
 * - 生成中轮：按当前轮 `assistantText` + `reasoning` 流式字符数做轻量估算，每 500ms 节流调用。
 */
export function computeSessionOutputSpeed(
  rows: readonly ConversationRow[] | undefined,
  nowMs = Date.now(),
): SessionOutputSpeed | null {
  if (!rows || rows.length === 0) return null;

  let totalCompletedTokens = 0;
  let totalCompletedDurationMs = 0;
  let lastCompleted: {
    tps: number;
    estimated: boolean;
    outputTokens: number;
    durationMs: number;
  } | null = null;
  let latestRunningHeader: TurnHeaderRow | null = null;
  let latestRunningHeaderIndex = -1;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind !== "turnHeader") continue;
    if (row.state === "running") {
      latestRunningHeader = row;
      latestRunningHeaderIndex = i;
      continue;
    }
    if (row.outputTokens === undefined || row.outputTokens <= 0) continue;
    const duration = resolveCompletedDuration(row);
    if (!duration) continue;
    totalCompletedTokens += row.outputTokens;
    totalCompletedDurationMs += duration.durationMs;
    lastCompleted = {
      tps: row.outputTokens / (duration.durationMs / 1000),
      estimated: !duration.exact,
      outputTokens: row.outputTokens,
      durationMs: duration.durationMs,
    };
  }

  const avgTps =
    totalCompletedTokens > 0 && totalCompletedDurationMs >= MIN_DURATION_MS
      ? totalCompletedTokens / (totalCompletedDurationMs / 1000)
      : null;

  if (latestRunningHeader && latestRunningHeaderIndex >= 0) {
    let estimatedTokens = 0;
    let firstOutputAt: number | null = null;
    for (let i = latestRunningHeaderIndex + 1; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.kind === "turnHeader") break;
      if (row.kind === "assistantText" || row.kind === "reasoning") {
        const text = row.text ?? "";
        if (!text) continue;
        estimatedTokens += estimateTokensFromText(text);
        if (firstOutputAt === null || row.createdAt < firstOutputAt) {
          firstOutputAt = row.createdAt;
        }
      }
    }
    if (estimatedTokens >= 4) {
      const startAt = firstOutputAt ?? latestRunningHeader.startedAt;
      const elapsedMs = Math.max(MIN_DURATION_MS, nowMs - startAt);
      const tps = estimatedTokens / (elapsedMs / 1000);
      if (Number.isFinite(tps) && tps > 0) {
        return {
          tps,
          estimated: true,
          streaming: true,
          avgTps,
          outputTokens: Math.round(estimatedTokens),
          durationMs: elapsedMs,
        };
      }
    }
  }

  if (lastCompleted) {
    return {
      ...lastCompleted,
      streaming: false,
      avgTps,
    };
  }

  return null;
}

export function isSessionTurnRunning(rows: readonly ConversationRow[] | undefined): boolean {
  if (!rows) return false;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.kind === "turnHeader") return row.state === "running";
  }
  return false;
}
