import { type ComponentProps, useCallback, useMemo, useState } from "react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import type { AppUsageSnapshot } from "@zcode/shared";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  UsageEmptyState,
  formatCompactTokenUsage,
  formatDay,
  resolveProviderDisplayLabel,
  resolveProviderModelKey,
  resolveProviderModelLabel,
} from "@/settings/usage-stats/usageStatsUiParts.js";
import { getAppUsageModelChartColor } from "@/settings/usage-stats/appUsageChartPalette.js";

// XAxis 首尾刻度以绘图区边界为中心向两侧延伸，原 8px margin 小于日期文本半宽，
// SVG 会裁掉首尾文字；左右保留 24px 安全区，让桌面端与手机 Web 端都能完整显示短日期。
export const APP_USAGE_TREND_CHART_MARGIN = {
  top: 8,
  right: 24,
  left: 24,
} as const;

const DAY_MS = 86_400_000;

type DailyModelChartRow = {
  bucketStart?: number;
  label?: string;
  tooltipLabel?: string;
  total: number;
} & Record<string, number | string | undefined>;

type ModelChartKey = {
  identityKey: string;
  providerLabel: string | null;
  modelLabel: string;
  key: string;
  color: string;
  label: string;
};
type UsageIntl = ReturnType<typeof useZCodeIntl>["intl"];
type ChartTooltipContentProps = ComponentProps<typeof ChartTooltipContent>;

export function filterDailyModelTooltipPayload<T extends { value?: unknown }>(
  payload: readonly T[] | undefined,
): T[] {
  // Recharts 的多序列 tooltip payload 会包含当天所有模型；
  // 0 用量模型没有可见趋势点，继续展示会误导用户以为 hover 到了有效用量。
  return (payload ?? []).filter((item) => {
    const value = typeof item.value === "number" ? item.value : Number(item.value);
    return Number.isFinite(value) && value > 0;
  });
}

export function resolveDailyModelTooltipTokenParts(
  locale: string,
  value: unknown,
  tokenUnit: string,
): { number: string; unit: string } {
  const numericValue = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numericValue)) {
    return { number: String(value), unit: "" };
  }
  return {
    number: formatCompactTokenUsage(locale, numericValue),
    unit: tokenUnit,
  };
}

function createEmptyChartRow(label: string, tooltipLabel: string, modelKeys: ModelChartKey[]) {
  const row: DailyModelChartRow = {
    label,
    tooltipLabel,
    total: 0,
  };

  for (const model of modelKeys) {
    row[model.key] = 0;
  }

  return row;
}

function isSameCalendarDay(startMs: number, endMs: number): boolean {
  const s = new Date(startMs);
  const e = new Date(endMs);
  return (
    s.getFullYear() === e.getFullYear() &&
    s.getMonth() === e.getMonth() &&
    s.getDate() === e.getDate()
  );
}

// 与 AppUsageDailyCacheTrendChart 的 formatBucketLabel 保持同一套规则：
// 短桶只看 bucketMs 会让跨日范围的「昨天 14:00」与「今天 14:00」都显示成裸 HH:mm 无法区分，
// 因此 < 1 天的桶再按查询范围是否跨自然日决定是否带月日；≥ 1 天的桶显示短日期。
function formatTokenBucketAxisLabel(
  locale: string,
  timestamp: number,
  bucketMs: number,
  sameLocalDay: boolean,
): string {
  const date = new Date(timestamp);
  if (bucketMs >= DAY_MS) {
    // zh 下用 long 月份 + numeric 日得到自然的「12月31日」；day: "2-digit" 会产出不完整的「12月31」。
    // 其它语言保持数字短日期（12/31），与缓存趋势图一致，避免轴上出现 December 这类长月份名。
    const chineseLocale = locale.toLowerCase().startsWith("zh");
    return new Intl.DateTimeFormat(locale, {
      month: chineseLocale ? "long" : "numeric",
      day: "numeric",
    }).format(date);
  }
  if (sameLocalDay) {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  }
  return new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

// Tooltip 始终带完整月日时分，hover 时无需依赖轴标签也能定位到具体日期。
function formatTokenBucketTooltipLabel(
  locale: string,
  timestamp: number,
  bucketMs: number,
): string {
  const date = new Date(timestamp);
  if (bucketMs >= DAY_MS) {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).format(date);
  }
  return new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function buildDailyModelChartData({
  snapshot,
  locale,
  modelKeys,
  modelKeyByIdentity,
}: {
  snapshot: AppUsageSnapshot;
  locale: string;
  modelKeys: ModelChartKey[];
  modelKeyByIdentity: Map<string, string>;
}): DailyModelChartRow[] {
  if (snapshot.tokenTrendBuckets !== undefined) {
    const buckets = [...snapshot.tokenTrendBuckets].sort((a, b) => a.bucketStart - b.bucketStart);
    const rows: DailyModelChartRow[] = [];
    for (const [index, bucket] of buckets.entries()) {
      const previous = buckets[index - 1]?.bucketStart;
      const bucketMs = snapshot.tokenBucketMs ?? bucket.bucketMs;
      // 数值时间轴保留真实间距；用一个无值标记断线，不补造零用量桶。
      if (previous !== undefined && bucket.bucketStart - previous > bucketMs) {
        rows.push({ bucketStart: previous + bucketMs, total: 0 });
      }
      const row: DailyModelChartRow = {
        bucketStart: bucket.bucketStart,
        total: 0,
      };
      for (const model of bucket.models) {
        const key = modelKeyByIdentity.get(resolveProviderModelKey(model));
        if (key) row[key] = Number(row[key] ?? 0) + model.totalTokens;
        row.total += model.totalTokens;
      }
      rows.push(row);
    }
    return rows;
  }

  const rows = new Map<string, DailyModelChartRow>();

  for (const day of snapshot.dailyModelUsage) {
    const label = formatDay(locale, day.date);
    const row = rows.get(day.date) ?? createEmptyChartRow(label, label, modelKeys);

    for (const model of day.models) {
      const key = modelKeyByIdentity.get(resolveProviderModelKey(model));
      if (key) {
        row[key] = Number(row[key] ?? 0) + model.totalTokens;
      }
      row.total += model.totalTokens;
    }

    rows.set(day.date, row);
  }

  return [...rows.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, row]) => row);
}

export function buildAppUsageDailyModelChartViewModel({
  intl,
  locale,
  snapshot,
}: {
  intl: UsageIntl;
  locale: string;
  snapshot: AppUsageSnapshot;
}) {
  const topModels = snapshot.models.slice(0, 6);
  const modelKeys = topModels.map((model, index) => ({
    identityKey: resolveProviderModelKey(model),
    providerLabel: resolveProviderDisplayLabel(model),
    modelLabel: model.modelId?.trim() || intl.formatMessage({ id: "settings.usage.unknownModel" }),
    key: `model${index}`,
    color: getAppUsageModelChartColor(index),
    label: resolveProviderModelLabel(intl, model),
  }));
  const modelKeyByIdentity = new Map(modelKeys.map((model) => [model.identityKey, model.key]));
  const chartConfig = modelKeys.reduce<ChartConfig>((config, model) => {
    config[model.key] = {
      label: model.label,
      color: model.color,
    };
    return config;
  }, {});
  const chartData = buildDailyModelChartData({
    snapshot,
    locale,
    modelKeys,
    modelKeyByIdentity,
  });
  let maxTokens = 0;
  for (const row of chartData) {
    for (const model of modelKeys) {
      maxTokens = Math.max(maxTokens, Number(row[model.key] ?? 0));
    }
  }

  return {
    topModels,
    modelKeys,
    chartConfig,
    chartData,
    maxTokens,
  };
}

function DailyModelChartTooltipContent(props: ChartTooltipContentProps) {
  const filteredPayload = useMemo(
    () => filterDailyModelTooltipPayload(props.payload),
    [props.payload],
  );

  if (!props.active || filteredPayload.length === 0) {
    return null;
  }

  return <ChartTooltipContent {...props} payload={filteredPayload} />;
}

export function AppUsageDailyModelTrendChart({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { intl, locale } = useZCodeIntl();
  const [hiddenKeys, setHiddenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const { modelKeys, chartConfig, chartData, maxTokens } = useMemo(
    // Recharts 3.8 会把 data / legend / graphical item props 写入内部 store。
    // 这里稳定派生数组和配置对象，避免父组件重渲染时因引用变化反复触发内部 dispatch。
    () => buildAppUsageDailyModelChartViewModel({ intl, locale, snapshot }),
    [intl, locale, snapshot],
  );
  const bucketMs = snapshot.tokenBucketMs ?? snapshot.tokenTrendBuckets?.[0]?.bucketMs;
  const tokenTrendBuckets = snapshot.tokenTrendBuckets;
  const bucketTicks = useMemo(
    () => tokenTrendBuckets?.map(({ bucketStart }) => bucketStart).sort((a, b) => a - b),
    [tokenTrendBuckets],
  );
  const firstBucketStart = bucketTicks?.[0];
  const lastBucketStart = bucketTicks?.at(-1);
  // 跨日判定以查询范围首尾为准，与缓存趋势图共用 isSameCalendarDay；只在 < 1 天的短桶下生效。
  const sameLocalDay =
    bucketMs !== undefined &&
    bucketMs < DAY_MS &&
    firstBucketStart !== undefined &&
    lastBucketStart !== undefined &&
    isSameCalendarDay(
      Math.min(snapshot.startTime ?? firstBucketStart, firstBucketStart),
      Math.max(snapshot.endTime ?? lastBucketStart, lastBucketStart),
    );
  const formatBucket = useCallback(
    (timestamp: number) =>
      bucketMs === undefined
        ? ""
        : formatTokenBucketAxisLabel(locale, timestamp, bucketMs, sameLocalDay === true),
    [bucketMs, locale, sameLocalDay],
  );
  const formatBucketTooltip = useCallback(
    (timestamp: number) =>
      bucketMs === undefined ? "" : formatTokenBucketTooltipLabel(locale, timestamp, bucketMs),
    [bucketMs, locale],
  );
  const domain: [number, number] | undefined =
    firstBucketStart !== undefined && lastBucketStart !== undefined
      ? [
          Math.min(snapshot.startTime ?? firstBucketStart, firstBucketStart),
          Math.max(snapshot.endTime ?? lastBucketStart, lastBucketStart),
        ]
      : undefined;
  const visibleMaxTokens = useMemo(() => {
    let max = 0;
    for (const row of chartData) {
      for (const model of modelKeys) {
        if (hiddenKeys.has(model.identityKey)) continue;
        max = Math.max(max, Number(row[model.key] ?? 0));
      }
    }
    return max > 0 ? max : maxTokens;
  }, [chartData, hiddenKeys, maxTokens, modelKeys]);
  const toggleSeries = useCallback((identityKey: string) => {
    setHiddenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(identityKey)) next.delete(identityKey);
      else next.add(identityKey);
      return next;
    });
  }, []);
  const formatTooltipLabel = useCallback(
    (_: unknown, payload: readonly { payload?: unknown }[]) => {
      const row = payload[0]?.payload as DailyModelChartRow | undefined;
      const total = typeof row?.total === "number" ? row.total : 0;
      const label =
        typeof row?.bucketStart === "number"
          ? formatBucketTooltip(row.bucketStart)
          : row?.tooltipLabel;
      return `${label ?? ""} - ${formatCompactTokenUsage(locale, total)} ${intl.formatMessage({
        id: "settings.usage.tokenUnit",
      })}`;
    },
    [formatBucketTooltip, intl, locale],
  );
  const tokenUnit = intl.formatMessage({ id: "settings.usage.tokenUnit" });
  const formatTooltipItem = useCallback(
    (value: unknown, name: unknown, item: { color?: string }) => {
      const itemName = String(name);
      const label = chartConfig[itemName]?.label ?? itemName;
      const color = item.color ?? `var(--color-${itemName})`;
      const tokenValue = resolveDailyModelTooltipTokenParts(locale, value, tokenUnit);
      return (
        <>
          <span
            className="size-2 shrink-0 self-center rounded-full"
            style={{ backgroundColor: color }}
          />
          <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
            <span className="truncate text-foreground-subtle">{label}</span>
            <span className="flex shrink-0 items-baseline gap-1 text-foreground">
              <span className="font-mono font-medium tabular-nums">{tokenValue.number}</span>
              {tokenValue.unit ? (
                <span className="text-foreground-subtle">{tokenValue.unit}</span>
              ) : null}
            </span>
          </div>
        </>
      );
    },
    [chartConfig, locale, tokenUnit],
  );
  const tooltipContent = useMemo(
    () => (
      <DailyModelChartTooltipContent
        indicator="line"
        labelFormatter={formatTooltipLabel}
        formatter={formatTooltipItem}
      />
    ),
    [formatTooltipItem, formatTooltipLabel],
  );

  return (
    <section
      className="space-y-3 rounded-xl bg-surface p-4"
      data-testid="app-usage-token-trend"
      data-bucket-ms={bucketTicks === undefined ? undefined : bucketMs}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "settings.usage.dailyChartTitle" })}
        </h3>
      </div>
      {maxTokens <= 0 ? (
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
          description={intl.formatMessage({
            id: "settings.usage.emptyDescription",
          })}
        />
      ) : (
        <div className="space-y-3 pt-1">
          <div className="flex flex-wrap items-center gap-1.5" role="list">
            {modelKeys.map((model) => {
              const hidden = hiddenKeys.has(model.identityKey);
              return (
                <button
                  key={model.identityKey}
                  type="button"
                  role="listitem"
                  aria-pressed={!hidden}
                  title={model.label}
                  onClick={() => toggleSeries(model.identityKey)}
                  className={cn(
                    "inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/60 bg-background/60 px-2.5 py-0.5 text-ui-xs transition-opacity hover:bg-hover",
                    hidden && "opacity-40",
                  )}
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: model.color }}
                  />
                  {model.providerLabel ? (
                    <span className="shrink-0 text-foreground-subtlest">{model.providerLabel}</span>
                  ) : null}
                  {model.providerLabel ? (
                    <span className="shrink-0 text-foreground-subtlest">·</span>
                  ) : null}
                  <span className="min-w-0 truncate font-mono text-foreground-subtle">
                    {model.modelLabel}
                  </span>
                </button>
              );
            })}
          </div>
          <ChartContainer config={chartConfig} className="h-60 w-full">
            <LineChart accessibilityLayer data={chartData} margin={APP_USAGE_TREND_CHART_MARGIN}>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis
                dataKey={bucketTicks === undefined ? "label" : "bucketStart"}
                type={bucketTicks === undefined ? "category" : "number"}
                domain={domain}
                ticks={bucketTicks}
                tickFormatter={bucketTicks === undefined ? undefined : formatBucket}
                tickLine={false}
                axisLine={false}
                interval="preserveStartEnd"
                minTickGap={8}
                tickMargin={8}
              />
              <YAxis hide domain={[0, visibleMaxTokens]} />
              <ChartTooltip cursor={false} content={tooltipContent} />
              {modelKeys.map((model) =>
                hiddenKeys.has(model.identityKey) ? null : (
                  <Line
                    key={model.key}
                    dataKey={model.key}
                    type="monotone"
                    stroke={`var(--color-${model.key})`}
                    strokeWidth={2}
                    connectNulls={false}
                    dot={bucketTicks !== undefined || chartData.length <= 2 ? { r: 3 } : false}
                    activeDot={{ r: 4 }}
                    isAnimationActive={bucketTicks === undefined}
                  />
                ),
              )}
            </LineChart>
          </ChartContainer>
        </div>
      )}
    </section>
  );
}
