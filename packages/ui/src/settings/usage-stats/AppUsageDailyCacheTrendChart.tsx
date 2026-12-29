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
import { APP_USAGE_TREND_CHART_MARGIN } from "@/settings/usage-stats/AppUsageDailyModelTrendChart.js";

const CACHE_TREND_CHART_MARGIN = {
  ...APP_USAGE_TREND_CHART_MARGIN,
  left: 8,
} as const;

type DailyCacheRow = {
  label: string;
  tooltipLabel: string;
  dailyAvgRate: number | null;
  detailByKey: Record<string, { cacheReadTokens: number; inputTokens: number }>;
} & Record<
  string,
  number | null | string | Record<string, { cacheReadTokens: number; inputTokens: number }>
>;

type CacheSeriesKey = {
  identityKey: string;
  providerLabel: string | null;
  modelLabel: string;
  key: string;
  color: string;
  label: string;
};

type UsageIntl = ReturnType<typeof useZCodeIntl>["intl"];
type ChartTooltipContentProps = ComponentProps<typeof ChartTooltipContent>;

function formatHitRatePercent(locale: string, value: number): string {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(Math.min(1, Math.max(0, value)));
}

function resolveItemHitRate(model: {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheHitRate?: number | null;
}): number | null {
  if (typeof model.cacheHitRate === "number" && Number.isFinite(model.cacheHitRate)) {
    return Math.min(1, Math.max(0, model.cacheHitRate));
  }
  const inputTokens = model.inputTokens ?? 0;
  const cacheReadTokens = model.cacheReadTokens ?? 0;
  const cacheCreationTokens = model.cacheCreationTokens ?? 0;
  const denom = inputTokens > 0 ? inputTokens : cacheCreationTokens + cacheReadTokens;
  if (denom <= 0) return null;
  return Math.min(1, Math.max(0, cacheReadTokens / denom));
}

export function buildAppUsageDailyCacheChartViewModel({
  intl,
  locale,
  snapshot,
}: {
  intl: UsageIntl;
  locale: string;
  snapshot: AppUsageSnapshot;
}) {
  const topModels = snapshot.models.slice(0, 6);
  const seriesKeys: CacheSeriesKey[] = topModels.map((model, index) => ({
    identityKey: resolveProviderModelKey(model),
    providerLabel: resolveProviderDisplayLabel(model),
    modelLabel: model.modelId?.trim() || intl.formatMessage({ id: "settings.usage.unknownModel" }),
    key: `cache${index}`,
    color: getAppUsageModelChartColor(index),
    label: resolveProviderModelLabel(intl, model),
  }));
  const seriesKeyByIdentity = new Map(seriesKeys.map((item) => [item.identityKey, item.key]));
  const chartConfig = seriesKeys.reduce<ChartConfig>((config, item) => {
    config[item.key] = {
      label: item.label,
      color: item.color,
    };
    return config;
  }, {});

  let hasAnyData = false;
  const chartData: DailyCacheRow[] = [...snapshot.dailyModelUsage]
    .sort((left, right) => left.date.localeCompare(right.date))
    .map((day) => {
      const label = formatDay(locale, day.date);
      const detailByKey: Record<string, { cacheReadTokens: number; inputTokens: number }> = {};
      const row: DailyCacheRow = {
        label,
        tooltipLabel: label,
        dailyAvgRate: null,
        detailByKey,
      };
      for (const series of seriesKeys) {
        row[series.key] = null;
      }
      let totalInput = 0;
      let totalCacheRead = 0;
      for (const model of day.models) {
        const inputTokens = model.inputTokens ?? 0;
        const cacheReadTokens = model.cacheReadTokens ?? 0;
        const cacheCreationTokens = model.cacheCreationTokens ?? 0;
        const denom = inputTokens > 0 ? inputTokens : cacheCreationTokens + cacheReadTokens;
        if (denom > 0) {
          totalInput += denom;
          totalCacheRead += cacheReadTokens;
        }
        const seriesKey = seriesKeyByIdentity.get(resolveProviderModelKey(model));
        if (!seriesKey) continue;
        const rate = resolveItemHitRate(model);
        if (rate !== null) {
          row[seriesKey] = rate;
          detailByKey[seriesKey] = { cacheReadTokens, inputTokens: denom };
          hasAnyData = true;
        }
      }
      if (totalInput > 0) {
        row.dailyAvgRate = Math.min(1, Math.max(0, totalCacheRead / totalInput));
      }
      return row;
    });

  return {
    seriesKeys,
    chartConfig,
    chartData,
    hasAnyData,
  };
}

function DailyCacheChartTooltipContent(props: ChartTooltipContentProps) {
  const filteredPayload = useMemo(
    () =>
      (props.payload ?? []).filter((item) => {
        const value = typeof item.value === "number" ? item.value : Number(item.value);
        return item.value !== null && item.value !== undefined && Number.isFinite(value);
      }),
    [props.payload],
  );

  if (!props.active || filteredPayload.length === 0) {
    return null;
  }

  return <ChartTooltipContent {...props} payload={filteredPayload} />;
}

export function AppUsageDailyCacheTrendChart({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { intl, locale } = useZCodeIntl();
  const [hiddenKeys, setHiddenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const { seriesKeys, chartConfig, chartData, hasAnyData } = useMemo(
    () => buildAppUsageDailyCacheChartViewModel({ intl, locale, snapshot }),
    [intl, locale, snapshot],
  );
  const toggleSeries = useCallback((identityKey: string) => {
    setHiddenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(identityKey)) next.delete(identityKey);
      else next.add(identityKey);
      return next;
    });
  }, []);
  const avgLabel = intl.formatMessage({ id: "settings.usage.dailyCacheChart.avg" });
  const formatTooltipLabel = useCallback(
    (_: unknown, payload: readonly { payload?: unknown }[]) => {
      const row = payload[0]?.payload as DailyCacheRow | undefined;
      if (!row) return "";
      if (row.dailyAvgRate === null) return row.tooltipLabel;
      return `${row.tooltipLabel} - ${avgLabel} ${formatHitRatePercent(locale, row.dailyAvgRate)}`;
    },
    [avgLabel, locale],
  );
  const formatTooltipItem = useCallback(
    (value: unknown, name: unknown, item: { color?: string; payload?: unknown }) => {
      const itemName = String(name);
      const label = chartConfig[itemName]?.label ?? itemName;
      const color = item.color ?? `var(--color-${itemName})`;
      const rate = typeof value === "number" ? value : Number(value);
      const row = item.payload as DailyCacheRow | undefined;
      const detail = row?.detailByKey?.[itemName];
      return (
        <>
          <span
            className="size-2 shrink-0 self-center rounded-full"
            style={{ backgroundColor: color }}
          />
          <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
            <span className="truncate text-foreground-subtle">{label}</span>
            <span className="flex shrink-0 items-baseline gap-1.5 text-foreground">
              <span className="font-mono font-medium tabular-nums">
                {Number.isFinite(rate) ? formatHitRatePercent(locale, rate) : "--"}
              </span>
              {detail && detail.inputTokens > 0 ? (
                <span className="font-mono text-ui-xs text-foreground-subtlest tabular-nums">
                  {formatCompactTokenUsage(locale, detail.cacheReadTokens)}/
                  {formatCompactTokenUsage(locale, detail.inputTokens)}
                </span>
              ) : null}
            </span>
          </div>
        </>
      );
    },
    [chartConfig, locale],
  );
  const tooltipContent = useMemo(
    () => (
      <DailyCacheChartTooltipContent
        indicator="line"
        labelFormatter={formatTooltipLabel}
        formatter={formatTooltipItem}
      />
    ),
    [formatTooltipItem, formatTooltipLabel],
  );
  const formatYAxisTick = useCallback((value: number) => `${Math.round(value * 100)}%`, []);

  return (
    <section className="space-y-3 rounded-xl bg-surface p-4">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "settings.usage.dailyCacheChartTitle" })}
        </h3>
        <span className="text-ui-xs text-foreground-subtlest">
          {intl.formatMessage({ id: "settings.usage.dailyCacheChartSubtitle" })}
        </span>
      </div>
      {!hasAnyData ? (
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
          description={intl.formatMessage({
            id: "settings.usage.emptyDescription",
          })}
        />
      ) : (
        <div className="space-y-3 pt-1">
          <div className="flex flex-wrap items-center gap-1.5" role="list">
            {seriesKeys.map((series) => {
              const hidden = hiddenKeys.has(series.identityKey);
              return (
                <button
                  key={series.identityKey}
                  type="button"
                  role="listitem"
                  aria-pressed={!hidden}
                  title={series.label}
                  onClick={() => toggleSeries(series.identityKey)}
                  className={cn(
                    "inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/60 bg-background/60 px-2.5 py-0.5 text-ui-xs transition-opacity hover:bg-hover",
                    hidden && "opacity-40",
                  )}
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: series.color }}
                  />
                  {series.providerLabel ? (
                    <span className="shrink-0 text-foreground-subtlest">
                      {series.providerLabel}
                    </span>
                  ) : null}
                  {series.providerLabel ? (
                    <span className="shrink-0 text-foreground-subtlest">·</span>
                  ) : null}
                  <span className="min-w-0 truncate font-mono text-foreground-subtle">
                    {series.modelLabel}
                  </span>
                </button>
              );
            })}
          </div>
          <ChartContainer config={chartConfig} className="h-60 w-full">
            <LineChart accessibilityLayer data={chartData} margin={CACHE_TREND_CHART_MARGIN}>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis
                dataKey="label"
                tickLine={false}
                axisLine={false}
                interval="preserveStartEnd"
                minTickGap={8}
                tickMargin={8}
              />
              <YAxis
                domain={[0, 1]}
                ticks={[0, 0.5, 1]}
                tickFormatter={formatYAxisTick}
                tickLine={false}
                axisLine={false}
                width={40}
              />
              <ChartTooltip cursor={false} content={tooltipContent} />
              {seriesKeys.map((series) =>
                hiddenKeys.has(series.identityKey) ? null : (
                  <Line
                    key={series.key}
                    dataKey={series.key}
                    type="monotone"
                    connectNulls={false}
                    stroke={`var(--color-${series.key})`}
                    strokeWidth={2}
                    dot={{ r: 2.5 }}
                    activeDot={{ r: 4 }}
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
