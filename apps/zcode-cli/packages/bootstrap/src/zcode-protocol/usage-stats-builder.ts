import type { AppUsageQueryResult } from "@zcode/contracts";
import type {
  AppUsageCacheTrendBucket,
  AppUsageHeatmap,
  AppUsageHeatmapCell,
  AppUsageHeatmapWeek,
  AppUsageOutputSpeedTrendBucket,
  AppUsageRange,
  AppUsageSnapshot,
  AppUsageTokenTrendBucket,
} from "@zcode/shared";

const DAY_MS = 86_400_000;

export interface BuildAppUsageOptions {
  range: AppUsageRange;
  timeZone: string;
  tzOffsetMs: number;
  generatedAt: number;
  since: number;
  until: number;
  cacheBucketMs?: number;
  speedBucketMs?: number;
  tokenBucketMs?: number;
  resolveProviderName?: (providerId: string) => string | undefined;
}

function providerModelKey(providerId: string | null, modelId: string | null): string {
  return `${providerId ?? ""}\0${modelId ?? ""}`;
}

function resolveProviderName(
  providerId: string | null,
  lookup: BuildAppUsageOptions["resolveProviderName"],
): string | null {
  if (!providerId) return null;
  const resolved = lookup?.(providerId)?.trim();
  return resolved && resolved.length > 0 ? resolved : null;
}

function computeCacheHitRate(
  inputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
): number | null {
  // 用量库的 inputTokens 已是 total input，cache 字段只是 breakdown。
  // 命中率分母不能再加 cacheRead/cacheCreation，否则会把命中率压低。
  const denom = inputTokens > 0 ? inputTokens : cacheCreationTokens + cacheReadTokens;
  if (denom <= 0) return null;
  return Math.min(1, Math.max(0, cacheReadTokens / denom));
}

/** 用 Intl 计算 timeZone 在 atMs 时刻相对 UTC 的偏移（ms）。无法解析时回退 0。 */
export function resolveTzOffsetMs(timeZone: string, atMs: number): number {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts = dtf.formatToParts(new Date(atMs));
    const lookup = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const asUtc = Date.UTC(
      lookup("year"),
      lookup("month") - 1,
      lookup("day"),
      lookup("hour"),
      lookup("minute"),
      lookup("second"),
    );
    return asUtc - Math.trunc(atMs / 1000) * 1000;
  } catch {
    return 0;
  }
}

function dayIndexToDate(dayIndex: number): string {
  // dayIndex*DAY 是「本地午夜当作 UTC」的时刻，取其 UTC 日历分量即本地日期。
  return new Date(dayIndex * DAY_MS).toISOString().slice(0, 10);
}

function levelFor(tokens: number, max: number): AppUsageHeatmapCell["level"] {
  if (tokens <= 0 || max <= 0) return 0;
  const ratio = tokens / max;
  if (ratio > 0.75) return 4;
  if (ratio > 0.5) return 3;
  if (ratio > 0.25) return 2;
  return 1;
}

function resolveUsageStartDayIndex(
  result: AppUsageQueryResult,
  opts: BuildAppUsageOptions,
  endDayIndex: number,
): number {
  if (opts.range !== "all") {
    return Math.floor((opts.since + opts.tzOffsetMs) / DAY_MS);
  }

  const dayIndexes = [
    ...result.days.map((day) => day.dayIndex),
    ...result.dayModels.map((dayModel) => dayModel.dayIndex),
  ];
  if (dayIndexes.length === 0) {
    return endDayIndex;
  }
  return Math.min(...dayIndexes);
}

export function buildAppUsageSnapshot(
  result: AppUsageQueryResult,
  opts: BuildAppUsageOptions,
): AppUsageSnapshot {
  const { totals, turnTotals, toolTotals } = result;

  // 用量库的 inputTokens 已是 total input，cache 字段只是 breakdown。
  // 命中率分母不能再加 cacheRead/cacheCreation，否则会把命中率压低。
  const cacheDenom =
    totals.inputTokens > 0
      ? totals.inputTokens
      : totals.cacheCreationTokens + totals.cacheReadTokens;
  const cacheHitRate = cacheDenom > 0 ? totals.cacheReadTokens / cacheDenom : 0;
  const modelErrorRate =
    totals.modelRequestCount > 0 ? totals.modelErrorCount / totals.modelRequestCount : 0;
  const toolErrorRate =
    toolTotals.toolCallCount > 0 ? toolTotals.toolErrorCount / toolTotals.toolCallCount : 0;

  // 按日 token 映射，用于 activeDays / streak / heatmap
  const dayTokenMap = new Map<
    number,
    { totalTokens: number; turnCount: number; toolCallCount: number }
  >();
  for (const d of result.days) {
    dayTokenMap.set(d.dayIndex, {
      totalTokens: d.totalTokens,
      turnCount: d.turnCount,
      toolCallCount: d.toolCallCount,
    });
  }

  const endDayIndex = Math.floor((opts.until + opts.tzOffsetMs) / DAY_MS);
  const startDayIndex = resolveUsageStartDayIndex(result, opts, endDayIndex);

  let activeDays = 0;
  let currentStreakDays = 0;
  let longestStreakDays = 0;
  let runningStreakDays = 0;
  let streakBroken = false;
  for (let di = endDayIndex; di >= startDayIndex; di--) {
    const tokens = dayTokenMap.get(di)?.totalTokens ?? 0;
    if (tokens > 0) {
      activeDays++;
      runningStreakDays++;
      longestStreakDays = Math.max(longestStreakDays, runningStreakDays);
      if (!streakBroken) currentStreakDays++;
    } else if (!streakBroken) {
      streakBroken = true;
      runningStreakDays = 0;
    } else {
      runningStreakDays = 0;
    }
  }

  const maxTokens = result.days.reduce((m, d) => Math.max(m, d.totalTokens), 0);

  // heatmap：从 startDayIndex 到 endDayIndex，按 7 天一周切片（与现有 GitHub 式一致）
  const weeks: AppUsageHeatmapWeek[] = [];
  let week: Array<AppUsageHeatmapCell | null> = [];
  for (let di = startDayIndex; di <= endDayIndex; di++) {
    const day = dayTokenMap.get(di);
    week.push({
      date: dayIndexToDate(di),
      level: levelFor(day?.totalTokens ?? 0, maxTokens),
      totalTokens: day?.totalTokens ?? 0,
      turnCount: day?.turnCount ?? 0,
      toolCallCount: day?.toolCallCount ?? 0,
    });
    if (week.length === 7) {
      weeks.push({ weekIndex: weeks.length, days: week });
      week = [];
    }
  }
  if (week.length > 0) {
    while (week.length < 7) week.push(null);
    weeks.push({ weekIndex: weeks.length, days: week });
  }

  const heatmap: AppUsageHeatmap = {
    startDate: dayIndexToDate(startDayIndex),
    endDate: dayIndexToDate(endDayIndex),
    maxTokens,
    weeks,
  };

  // trend：严格按 (providerId, modelId) 组合聚合 dayModels，绝不按 URL 或裸 modelId 合并。
  interface DailyModelBucket {
    providerId: string | null;
    providerName: string | null;
    modelId: string | null;
    totalTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  }
  const dailyMap = new Map<number, Map<string, DailyModelBucket>>();
  for (const dm of result.dayModels) {
    const providerId = dm.providerId ?? null;
    const modelId = dm.modelId ?? null;
    const key = providerModelKey(providerId, modelId);
    const inner = dailyMap.get(dm.dayIndex) ?? new Map<string, DailyModelBucket>();
    const existing = inner.get(key) ?? {
      providerId,
      providerName: resolveProviderName(providerId, opts.resolveProviderName),
      modelId,
      totalTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
    existing.totalTokens += dm.totalTokens;
    existing.inputTokens += dm.inputTokens ?? 0;
    existing.cacheReadTokens += dm.cacheReadTokens ?? 0;
    existing.cacheCreationTokens += dm.cacheCreationTokens ?? 0;
    inner.set(key, existing);
    dailyMap.set(dm.dayIndex, inner);
  }
  const dailyModelUsage: AppUsageSnapshot["dailyModelUsage"] = [];
  for (let di = startDayIndex; di <= endDayIndex; di++) {
    const inner = dailyMap.get(di);
    dailyModelUsage.push({
      date: dayIndexToDate(di),
      models: inner
        ? [...inner.values()].map((entry) => ({
            providerId: entry.providerId,
            providerName: entry.providerName,
            modelId: entry.modelId,
            totalTokens: entry.totalTokens,
            inputTokens: entry.inputTokens,
            cacheReadTokens: entry.cacheReadTokens,
            cacheCreationTokens: entry.cacheCreationTokens,
            cacheHitRate: computeCacheHitRate(
              entry.inputTokens,
              entry.cacheCreationTokens,
              entry.cacheReadTokens,
            ),
          }))
        : [],
    });
  }

  // 供应商 + 模型排行 + favorite
  const totalModelTokens = result.models.reduce((s, m) => s + m.totalTokens, 0);
  const models = result.models.map((m) => {
    const providerId = m.providerId ?? null;
    const cacheReadTokens = m.cacheReadTokens ?? 0;
    const cacheCreationTokens = m.cacheCreationTokens ?? 0;
    return {
      providerId,
      providerName: resolveProviderName(providerId, opts.resolveProviderName),
      modelId: m.modelId,
      totalTokens: m.totalTokens,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cacheHitRate: computeCacheHitRate(m.inputTokens, cacheCreationTokens, cacheReadTokens),
      requestCount: m.requestCount,
      share: totalModelTokens > 0 ? m.totalTokens / totalModelTokens : 0,
    };
  });
  const favoriteModel =
    models.length > 0
      ? {
          providerId: models[0].providerId,
          providerName: models[0].providerName,
          modelId: models[0].modelId,
          totalTokens: models[0].totalTokens,
          share: models[0].share,
        }
      : null;

  const tools = result.tools.map((t) => ({
    toolName: t.toolName,
    callCount: t.callCount,
    errorCount: t.errorCount,
    errorRate: t.callCount > 0 ? t.errorCount / t.callCount : 0,
    avgDurationMs: t.avgDurationMs,
  }));

  let cacheTrendBuckets: AppUsageCacheTrendBucket[] | undefined;
  if (opts.cacheBucketMs && opts.cacheBucketMs >= 60_000) {
    const bucketMs = opts.cacheBucketMs;
    interface CacheModelAgg {
      providerId: string | null;
      providerName: string | null;
      modelId: string | null;
      inputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      requestCount: number;
    }
    const bucketMap = new Map<number, Map<string, CacheModelAgg>>();
    for (const row of result.cacheBucketModels ?? []) {
      const providerId = row.providerId ?? null;
      const modelId = row.modelId ?? null;
      const key = providerModelKey(providerId, modelId);
      const inner = bucketMap.get(row.bucketIndex) ?? new Map<string, CacheModelAgg>();
      const existing = inner.get(key) ?? {
        providerId,
        providerName: resolveProviderName(providerId, opts.resolveProviderName),
        modelId,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        requestCount: 0,
      };
      existing.inputTokens += row.inputTokens ?? 0;
      existing.cacheReadTokens += row.cacheReadTokens ?? 0;
      existing.cacheCreationTokens += row.cacheCreationTokens ?? 0;
      existing.requestCount += row.requestCount ?? 0;
      inner.set(key, existing);
      bucketMap.set(row.bucketIndex, inner);
    }
    cacheTrendBuckets = [...bucketMap.entries()]
      .sort(([a], [b]) => a - b)
      .map(([bucketIndex, inner]) => ({
        bucketStart: bucketIndex * bucketMs - opts.tzOffsetMs,
        bucketMs,
        models: [...inner.values()].map((entry) => ({
          providerId: entry.providerId,
          providerName: entry.providerName,
          modelId: entry.modelId,
          inputTokens: entry.inputTokens,
          cacheReadTokens: entry.cacheReadTokens,
          cacheCreationTokens: entry.cacheCreationTokens,
          requestCount: entry.requestCount,
          cacheHitRate: computeCacheHitRate(
            entry.inputTokens,
            entry.cacheCreationTokens,
            entry.cacheReadTokens,
          ),
        })),
      }));
  }

  let tokenTrendBuckets: AppUsageTokenTrendBucket[] | undefined;
  const { tokenBucketMs } = opts;
  if (tokenBucketMs !== undefined && result.tokenBucketModels !== undefined) {
    const bucketMap = new Map<number, AppUsageTokenTrendBucket>();
    for (const { bucketIndex, ...model } of result.tokenBucketModels) {
      const bucket = bucketMap.get(bucketIndex) ?? {
        bucketStart: bucketIndex * tokenBucketMs - opts.tzOffsetMs,
        bucketMs: tokenBucketMs,
        models: [],
      };
      bucket.models.push({
        ...model,
        providerName: resolveProviderName(model.providerId, opts.resolveProviderName),
      });
      bucketMap.set(bucketIndex, bucket);
    }
    tokenTrendBuckets = [...bucketMap.values()].sort((a, b) => a.bucketStart - b.bucketStart);
  }

  let outputSpeedTrendBuckets: AppUsageOutputSpeedTrendBucket[] | undefined;
  if (opts.speedBucketMs !== undefined && result.speedBucketModels !== undefined) {
    const bucketMs = opts.speedBucketMs;
    const bucketMap = new Map<number, AppUsageOutputSpeedTrendBucket>();
    for (const row of result.speedBucketModels) {
      const bucket = bucketMap.get(row.bucketIndex) ?? {
        bucketStart: row.bucketIndex * bucketMs - opts.tzOffsetMs,
        bucketMs,
        models: [],
      };
      const { providerId, modelId, requestCount, outputTokens, decodeDurationMs } = row;
      bucket.models.push({
        providerId,
        modelId,
        requestCount,
        outputTokens,
        decodeDurationMs,
        outputTps: decodeDurationMs > 0 ? outputTokens / (decodeDurationMs / 1000) : null,
        avgTtftMs: row.ttftSampleCount > 0 ? row.ttftSumMs / row.ttftSampleCount : null,
      });
      bucketMap.set(row.bucketIndex, bucket);
    }
    outputSpeedTrendBuckets = [...bucketMap.values()].sort((a, b) => a.bucketStart - b.bucketStart);
  }

  return {
    range: opts.range,
    ...(opts.range !== "all" ? { startTime: opts.since, endTime: opts.until } : {}),
    generatedAt: opts.generatedAt,
    timeZone: opts.timeZone,
    source: "agent-db",
    summary: {
      totalTokens: totals.totalTokens,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      reasoningTokens: totals.reasoningTokens,
      cacheCreationTokens: totals.cacheCreationTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheHitRate,
      totalSessions: turnTotals.totalSessions,
      totalTurns: turnTotals.totalTurns,
      toolCallCount: toolTotals.toolCallCount,
      toolErrorRate,
      modelErrorRate,
      avgTimeToFirstTokenMs: totals.avgTimeToFirstTokenMs,
      avgTurnDurationMs: turnTotals.avgTurnDurationMs,
      activeDays,
      currentStreakDays,
      longestSessionMs: turnTotals.longestSessionMs,
      longestStreakDays,
      peakDayTokens: maxTokens,
      favoriteModel,
    },
    heatmap,
    dailyModelUsage,
    ...(cacheTrendBuckets !== undefined ? { cacheTrendBuckets } : {}),
    ...(outputSpeedTrendBuckets !== undefined ? { outputSpeedTrendBuckets } : {}),
    ...(tokenBucketMs !== undefined && tokenTrendBuckets !== undefined
      ? { tokenBucketMs, tokenTrendBuckets }
      : {}),
    models,
    tools,
  };
}
