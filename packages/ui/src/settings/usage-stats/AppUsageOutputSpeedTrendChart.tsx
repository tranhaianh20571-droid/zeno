import { useEffect, useMemo, useRef, useState } from "react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import {
  resolveAutoCacheBucketMs,
  type AppUsageOutputSpeedTrendBucket,
  type AppUsageSnapshot,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart.js";
import { useAppUsageStats } from "@/hooks/useUsageStats.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { APP_USAGE_TREND_CHART_MARGIN } from "./AppUsageDailyModelTrendChart.js";
import { AppUsageDateRangePicker, resolveAppUsagePresetRange } from "./AppUsageDateRangePicker.js";
import { getAppUsageModelChartColor } from "./appUsageChartPalette.js";
import { UsageStatsErrorNotice } from "./UsageStatsErrorNotice.js";
import {
  UsageEmptyState,
  resolveProviderModelKey,
  resolveProviderModelLabel,
} from "./usageStatsUiParts.js";

const DAY_MS = 86_400_000;
type Model = AppUsageOutputSpeedTrendBucket["models"][number];
type Point = { bucketStart: number; details: Record<string, Model> };
type UsageIntl = ReturnType<typeof useZCodeIntl>["intl"];

function buildChartData(snapshot: AppUsageSnapshot | null, intl: UsageIntl) {
  const chartConfig: ChartConfig = {};
  const series = new Map<string, { key: string; label: string; color: string }>();
  const rankedModels = new Map(
    snapshot?.models.map((model) => [resolveProviderModelKey(model), model]),
  );
  const points: Point[] = [];
  for (const bucket of snapshot?.outputSpeedTrendBuckets ?? []) {
    const previous = points.at(-1);
    // 数值时间轴保留真实间距；只插入一个空标记来断线，不铺满整个空白区间。
    if (previous && bucket.bucketStart - previous.bucketStart > bucket.bucketMs) {
      points.push({ bucketStart: previous.bucketStart + bucket.bucketMs, details: {} });
    }
    const details: Point["details"] = {};
    for (const model of bucket.models) {
      if (model.outputTps === null) continue;
      const identity = resolveProviderModelKey(model);
      let entry = series.get(identity);
      if (!entry) {
        entry = {
          key: `speed${series.size}`,
          label: resolveProviderModelLabel(intl, rankedModels.get(identity) ?? model),
          color: getAppUsageModelChartColor(series.size),
        };
        series.set(identity, entry);
        chartConfig[entry.key] = { label: entry.label, color: entry.color };
      }
      details[entry.key] = model;
    }
    points.push({ bucketStart: bucket.bucketStart, details });
  }
  return { points, series, chartConfig };
}

export function AppUsageOutputSpeedTrendChart({ refreshToken }: { refreshToken: number }) {
  const { intl, locale } = useZCodeIntl();
  const [dateRange, setDateRange] = useState(() => resolveAppUsagePresetRange("7d"));
  const [hiddenKeys, setHiddenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const speedBucketMs = resolveAutoCacheBucketMs(dateRange.until - dateRange.since);
  const { snapshot, loading, error, refresh } = useAppUsageStats({
    range: "custom",
    since: dateRange.since,
    until: dateRange.until,
    speedBucketMs,
  });
  const lastRefreshToken = useRef(refreshToken);
  useEffect(() => {
    if (lastRefreshToken.current !== refreshToken) {
      lastRefreshToken.current = refreshToken;
      void refresh();
    }
  }, [refresh, refreshToken]);

  const { points, series, chartConfig } = useMemo(
    () => buildChartData(snapshot, intl),
    [snapshot, intl],
  );
  const timeZone = snapshot?.timeZone;
  const bucketMs = snapshot?.outputSpeedTrendBuckets?.[0]?.bucketMs ?? speedBucketMs;
  // 取数期间仍显示旧快照，时间轴也保留该快照的查询范围，避免图形先于数据跳变。
  const visibleSince = snapshot?.startTime ?? dateRange.since;
  const visibleUntil = snapshot?.endTime ?? dateRange.until;
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(
        locale,
        bucketMs >= DAY_MS
          ? { timeZone, month: "numeric", day: "numeric" }
          : {
              timeZone,
              month: "numeric",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
            },
      ),
    [bucketMs, locale, timeZone],
  );

  const tpsFormatter = useMemo(
    () => new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    [locale],
  );

  const countFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);

  function formatTooltipItem(value: unknown, name: unknown, item: { payload?: unknown }) {
    const key = String(name);
    const detail = (item.payload as Point | undefined)?.details[key];
    if (!detail || typeof value !== "number") return null;
    return (
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <span className="truncate text-foreground-subtle">{chartConfig[key]?.label}</span>
          <span className="shrink-0 font-mono font-medium tabular-nums">
            {intl.formatMessage(
              { id: "settings.usage.outputSpeedChart.tps" },
              {
                value: tpsFormatter.format(value),
              },
            )}
          </span>
        </div>
        <div className="flex flex-wrap gap-x-2 text-ui-xs text-foreground-subtle">
          <span>
            {intl.formatMessage(
              { id: "settings.usage.outputSpeedChart.requests" },
              { count: countFormatter.format(detail.requestCount) },
            )}
          </span>
          <span>
            {intl.formatMessage(
              { id: "settings.usage.outputSpeedChart.tokens" },
              { count: countFormatter.format(detail.outputTokens) },
            )}
          </span>
          {detail.avgTtftMs !== null ? (
            <span>
              {intl.formatMessage(
                { id: "settings.usage.outputSpeedChart.ttft" },
                { value: countFormatter.format(Math.round(detail.avgTtftMs)) },
              )}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <section
      data-testid="app-usage-output-speed-trend"
      className="space-y-3 rounded-xl bg-surface p-4"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.usage.outputSpeedChart.title" })}
          </h3>
          <span className="text-ui-xs text-foreground-subtle">
            {intl.formatMessage({ id: "settings.usage.outputSpeedChart.subtitle" })}
          </span>
        </div>
        <AppUsageDateRangePicker value={dateRange} onChange={setDateRange} />
      </div>
      {error ? <UsageStatsErrorNotice error={error} /> : null}
      {series.size === 0 ? (
        <UsageEmptyState
          title={intl.formatMessage({
            id: loading ? "settings.usage.loadingTitle" : "settings.usage.emptyTitle",
          })}
          description={intl.formatMessage({
            id: loading
              ? "settings.usage.appUsageLoadingDescription"
              : "settings.usage.outputSpeedChart.empty",
          })}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            {[...series].map(([identity, { label, color }]) => (
              <button
                key={identity}
                type="button"
                aria-pressed={!hiddenKeys.has(identity)}
                title={label}
                onClick={() =>
                  setHiddenKeys((current) => {
                    const next = new Set(current);
                    if (next.has(identity)) next.delete(identity);
                    else next.add(identity);
                    return next;
                  })
                }
                className={cn(
                  "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-0.5 text-ui-xs hover:bg-hover",
                  hiddenKeys.has(identity) && "opacity-40",
                )}
              >
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
                <span className="min-w-0 truncate font-mono text-foreground-subtle">{label}</span>
              </button>
            ))}
          </div>
          <ChartContainer config={chartConfig} className="h-60 w-full">
            <LineChart accessibilityLayer data={points} margin={APP_USAGE_TREND_CHART_MARGIN}>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis
                dataKey="bucketStart"
                type="number"
                domain={[Math.min(visibleSince, points[0]!.bucketStart), visibleUntil]}
                tickFormatter={(value: number) => dateFormatter.format(value)}
                tickLine={false}
                axisLine={false}
                minTickGap={16}
                tickMargin={8}
              />
              <YAxis tickLine={false} axisLine={false} width={44} />
              <ChartTooltip
                cursor={false}
                content={
                  <ChartTooltipContent
                    labelFormatter={(_, payload) => {
                      const point = payload[0]?.payload as Point | undefined;
                      return point ? dateFormatter.format(point.bucketStart) : "";
                    }}
                    formatter={formatTooltipItem}
                  />
                }
              />
              {[...series].map(([identity, { key }]) =>
                hiddenKeys.has(identity) ? null : (
                  <Line
                    key={key}
                    name={key}
                    dataKey={(point: Point) => point.details[key]?.outputTps ?? null}
                    type="linear"
                    connectNulls={false}
                    stroke={`var(--color-${key})`}
                    strokeWidth={2}
                    dot={{ r: 2.5 }}
                    activeDot={{ r: 4 }}
                    isAnimationActive={false}
                  />
                ),
              )}
            </LineChart>
          </ChartContainer>
        </>
      )}
    </section>
  );
}
