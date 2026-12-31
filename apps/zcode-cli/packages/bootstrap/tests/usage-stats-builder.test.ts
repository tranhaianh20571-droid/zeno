import { describe, expect, it } from "vitest";
import type { AppUsageQueryResult } from "@zcode/contracts";
import { appUsageSnapshotSchema, resolveAutoCacheBucketMs } from "@zcode/shared";
import {
  buildAppUsageSnapshot,
  resolveTzOffsetMs,
} from "../src/zcode-protocol/usage-stats-builder.js";

const DAY = 86_400_000;

function emptyResult(): AppUsageQueryResult {
  return {
    totals: {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      modelRequestCount: 0,
      modelErrorCount: 0,
      avgTimeToFirstTokenMs: null,
    },
    turnTotals: {
      totalSessions: 0,
      totalTurns: 0,
      avgTurnDurationMs: null,
      longestSessionMs: 0,
    },
    toolTotals: { toolCallCount: 0, toolErrorCount: 0 },
    models: [],
    tools: [],
    days: [],
    dayModels: [],
  };
}

describe("buildAppUsageSnapshot", () => {
  it("computes summary, cache hit rate, error rates and pads heatmap days", () => {
    const until = 7 * DAY; // tzOffset 0 → dayIndex 7 == until 当天
    const since = until - 7 * DAY;
    const result = emptyResult();
    result.totals = {
      totalTokens: 1000,
      inputTokens: 800,
      outputTokens: 200,
      reasoningTokens: 0,
      cacheCreationTokens: 100,
      cacheReadTokens: 600,
      modelRequestCount: 10,
      modelErrorCount: 2,
      avgTimeToFirstTokenMs: 120,
    };
    result.turnTotals = {
      totalSessions: 3,
      totalTurns: 12,
      avgTurnDurationMs: 1500,
      longestSessionMs: 3500,
    };
    result.toolTotals = { toolCallCount: 20, toolErrorCount: 5 };
    result.models = [
      {
        providerId: "official-ds",
        modelId: "deepseek-flash",
        totalTokens: 800,
        inputTokens: 640,
        outputTokens: 160,
        cacheCreationTokens: 0,
        cacheReadTokens: 480,
        requestCount: 8,
      },
      {
        providerId: "relay-1",
        modelId: "deepseek-flash",
        totalTokens: 200,
        inputTokens: 160,
        outputTokens: 40,
        cacheCreationTokens: 0,
        cacheReadTokens: 120,
        requestCount: 2,
      },
    ];
    result.tools = [
      { toolName: "Read", callCount: 12, errorCount: 2, avgDurationMs: 50 },
      { toolName: "Bash", callCount: 8, errorCount: 3, avgDurationMs: 300 },
    ];
    // 连续两天活跃，末尾对齐 until 当天
    result.days = [
      { dayIndex: 6, totalTokens: 400, turnCount: 5, toolCallCount: 8 },
      { dayIndex: 7, totalTokens: 600, turnCount: 7, toolCallCount: 12 },
    ];
    result.dayModels = [
      {
        dayIndex: 7,
        providerId: "official-ds",
        modelId: "deepseek-flash",
        totalTokens: 500,
        inputTokens: 400,
        cacheCreationTokens: 0,
        cacheReadTokens: 320,
        requestCount: 5,
      },
      {
        dayIndex: 7,
        providerId: "relay-1",
        modelId: "deepseek-flash",
        totalTokens: 100,
        inputTokens: 80,
        cacheCreationTokens: 0,
        cacheReadTokens: 20,
        requestCount: 2,
      },
    ];

    const snapshot = buildAppUsageSnapshot(result, {
      range: "7d",
      timeZone: "UTC",
      tzOffsetMs: 0,
      generatedAt: until,
      since,
      until,
      resolveProviderName: (providerId) =>
        providerId === "official-ds" ? "DeepSeek 官方" : "中转站 A",
    });

    expect(snapshot.source).toBe("agent-db");
    expect(snapshot.summary.totalTokens).toBe(1000);
    // cacheHitRate = cacheRead / inputTokens(total input) = 600/800
    expect(snapshot.summary.cacheHitRate).toBeCloseTo(0.75, 5);
    expect(snapshot.summary.modelErrorRate).toBeCloseTo(0.2, 5);
    expect(snapshot.summary.toolErrorRate).toBeCloseTo(0.25, 5);
    expect(snapshot.summary.totalSessions).toBe(3);
    expect(snapshot.summary.totalTurns).toBe(12);
    expect(snapshot.summary.longestSessionMs).toBe(3500);
    expect(snapshot.summary.activeDays).toBe(2);
    expect(snapshot.summary.currentStreakDays).toBe(2);
    expect(snapshot.summary.longestStreakDays).toBe(2);
    expect(snapshot.summary.peakDayTokens).toBe(600);
    expect(snapshot.summary.favoriteModel?.providerId).toBe("official-ds");
    expect(snapshot.summary.favoriteModel?.providerName).toBe("DeepSeek 官方");
    expect(snapshot.summary.favoriteModel?.modelId).toBe("deepseek-flash");
    expect(snapshot.summary.favoriteModel?.share).toBeCloseTo(0.8, 5);

    // heatmap 覆盖 8 天（since..until inclusive），缺失日补 level 0
    const cells = snapshot.heatmap.weeks.flatMap((w) => w.days).filter((c) => c !== null);
    expect(cells.length).toBe(8);
    expect(snapshot.heatmap.maxTokens).toBe(600);

    // trend: until 当天同名模型按 providerId 分开统计，且命中率各自计算
    const lastDay = snapshot.dailyModelUsage.at(-1);
    expect(lastDay?.models.length).toBe(2);
    expect(lastDay?.models[0]).toMatchObject({
      providerId: "official-ds",
      providerName: "DeepSeek 官方",
      modelId: "deepseek-flash",
      cacheHitRate: 0.8,
    });
    expect(lastDay?.models[1]).toMatchObject({
      providerId: "relay-1",
      providerName: "中转站 A",
      modelId: "deepseek-flash",
      cacheHitRate: 0.25,
    });

    expect(snapshot.models[0].share).toBeCloseTo(0.8, 5);
    expect(snapshot.models[0].cacheHitRate).toBeCloseTo(0.75, 5);
    expect(snapshot.models[1].providerId).toBe("relay-1");
    expect(snapshot.tools[0].errorRate).toBeCloseTo(2 / 12, 5);
  });

  it("computes all-time peak tokens, longest chat duration and longest streak", () => {
    const until = 10 * DAY;
    const result = emptyResult();
    result.turnTotals = {
      totalSessions: 2,
      totalTurns: 4,
      avgTurnDurationMs: 2000,
      longestSessionMs: 9_000,
    };
    result.days = [
      { dayIndex: 1, totalTokens: 100, turnCount: 1, toolCallCount: 0 },
      { dayIndex: 2, totalTokens: 300, turnCount: 1, toolCallCount: 0 },
      { dayIndex: 4, totalTokens: 200, turnCount: 1, toolCallCount: 0 },
      { dayIndex: 5, totalTokens: 800, turnCount: 1, toolCallCount: 0 },
      { dayIndex: 6, totalTokens: 700, turnCount: 1, toolCallCount: 0 },
    ];

    const snapshot = buildAppUsageSnapshot(result, {
      range: "all",
      timeZone: "UTC",
      tzOffsetMs: 0,
      generatedAt: until,
      since: 0,
      until,
    });

    expect(snapshot.summary.peakDayTokens).toBe(800);
    expect(snapshot.summary.longestSessionMs).toBe(9_000);
    expect(snapshot.summary.longestStreakDays).toBe(3);
    expect(snapshot.summary.currentStreakDays).toBe(0);
  });

  it("separates cn: prefixed and unprefixed models and handles custom range", () => {
    const since = 3 * DAY;
    const until = 5 * DAY;
    const result = emptyResult();
    result.models = [
      {
        providerId: "relay-1",
        modelId: "cn:hy4.1-flash",
        totalTokens: 500,
        inputTokens: 400,
        outputTokens: 100,
        cacheCreationTokens: 0,
        cacheReadTokens: 300,
        requestCount: 2,
      },
      {
        providerId: "relay-1",
        modelId: "hy4.1-flash",
        totalTokens: 300,
        inputTokens: 200,
        outputTokens: 100,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        requestCount: 1,
      },
    ];
    result.dayModels = [
      {
        dayIndex: 4,
        providerId: "relay-1",
        modelId: "cn:hy4.1-flash",
        totalTokens: 500,
        inputTokens: 400,
        cacheCreationTokens: 0,
        cacheReadTokens: 300,
        requestCount: 2,
      },
      {
        dayIndex: 4,
        providerId: "relay-1",
        modelId: "hy4.1-flash",
        totalTokens: 300,
        inputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        requestCount: 1,
      },
    ];

    const snapshot = buildAppUsageSnapshot(result, {
      range: "custom",
      timeZone: "UTC",
      tzOffsetMs: 0,
      generatedAt: until,
      since,
      until,
      resolveProviderName: () => "中转站",
    });

    expect(snapshot.range).toBe("custom");
    expect(snapshot.startTime).toBe(since);
    expect(snapshot.endTime).toBe(until);
    expect(snapshot.dailyModelUsage).toHaveLength(3);
    const activeDay = snapshot.dailyModelUsage[1]!;
    expect(activeDay.models).toHaveLength(2);
    expect(activeDay.models[0]?.modelId).toBe("cn:hy4.1-flash");
    expect(activeDay.models[0]?.cacheHitRate).toBe(0.75);
    expect(activeDay.models[1]?.modelId).toBe("hy4.1-flash");
    expect(activeDay.models[1]?.cacheHitRate).toBeNull();
  });

  it("resolveTzOffsetMs returns a finite offset for a named zone", () => {
    const off = resolveTzOffsetMs("UTC", 0);
    expect(off).toBe(0);
    expect(Number.isFinite(resolveTzOffsetMs("America/New_York", 0))).toBe(true);
  });

  it("resolveAutoCacheBucketMs picks sparse bucket sizes automatically across span thresholds", () => {
    expect(resolveAutoCacheBucketMs(20 * 60_000)).toBe(60_000);
    expect(resolveAutoCacheBucketMs(90 * 60_000)).toBe(5 * 60_000);
    expect(resolveAutoCacheBucketMs(6 * 3_600_000)).toBe(15 * 60_000);
    expect(resolveAutoCacheBucketMs(24 * 3_600_000)).toBe(30 * 60_000);
    expect(resolveAutoCacheBucketMs(5 * DAY)).toBe(4 * 3_600_000);
    expect(resolveAutoCacheBucketMs(30 * DAY)).toBe(DAY);
    expect(resolveAutoCacheBucketMs(120 * DAY)).toBe(7 * DAY);
  });

  it("projects sparse speed buckets with weighted TPS and mean valid TTFT", () => {
    const speedBucketMs = 60_000;
    const tzOffsetMs = 3_600_000;
    const until = DAY;
    const opts = { range: "custom", timeZone: "UTC", tzOffsetMs, generatedAt: until, since: 0, until } as const;
    const result = emptyResult();
    const row = {
      bucketIndex: 70,
      providerId: "relay-1",
      modelId: "example",
      requestCount: 5,
      outputTokens: 360,
      decodeDurationMs: 5000,
      ttftSumMs: 500,
      ttftSampleCount: 2,
    };
    result.speedBucketModels = [
      { ...row, bucketIndex: 72, ttftSumMs: 0, ttftSampleCount: 0 },
      row,
      { ...row, providerId: "relay-2", decodeDurationMs: 0 },
    ];

    expect(buildAppUsageSnapshot(result, opts).outputSpeedTrendBuckets).toBeUndefined();
    expect(buildAppUsageSnapshot(emptyResult(), { ...opts, speedBucketMs }).outputSpeedTrendBuckets)
      .toBeUndefined();
    expect(buildAppUsageSnapshot({ ...result, speedBucketModels: [] }, { ...opts, speedBucketMs })
      .outputSpeedTrendBuckets).toEqual([]);
    const snapshot = buildAppUsageSnapshot(result, { ...opts, speedBucketMs });
    const { outputSpeedTrendBuckets } = appUsageSnapshotSchema.parse(snapshot);
    expect(outputSpeedTrendBuckets).toEqual([
      {
        bucketStart: 70 * speedBucketMs - tzOffsetMs,
        bucketMs: speedBucketMs,
        models: [
          { providerId: "relay-1", modelId: "example", requestCount: 5,
            outputTokens: 360, decodeDurationMs: 5000, outputTps: 72, avgTtftMs: 250 },
          { providerId: "relay-2", modelId: "example", requestCount: 5,
            outputTokens: 360, decodeDurationMs: 0, outputTps: null, avgTtftMs: 250 },
        ],
      },
      {
        bucketStart: 72 * speedBucketMs - tzOffsetMs,
        bucketMs: speedBucketMs,
        models: [{ providerId: "relay-1", modelId: "example", requestCount: 5,
          outputTokens: 360, decodeDurationMs: 5000, outputTps: 72, avgTtftMs: null }],
      },
    ]);
  });

  it("aggregates cacheTrendBuckets with weighted hit rate and requestCount when cacheBucketMs is supplied", () => {
    const result = emptyResult();
    const bucketMs = 5 * 60_000;
    result.cacheBucketModels = [
      {
        bucketIndex: 100,
        providerId: "relay-1",
        modelId: "gpt-test",
        inputTokens: 1000,
        cacheCreationTokens: 0,
        cacheReadTokens: 750,
        requestCount: 4,
      },
      {
        bucketIndex: 102,
        providerId: "relay-1",
        modelId: "gpt-test",
        inputTokens: 500,
        cacheCreationTokens: 0,
        cacheReadTokens: 250,
        requestCount: 2,
      },
    ];
    const snapshot = buildAppUsageSnapshot(result, {
      range: "custom",
      timeZone: "UTC",
      tzOffsetMs: 0,
      generatedAt: 105 * bucketMs,
      since: 99 * bucketMs,
      until: 105 * bucketMs,
      cacheBucketMs: bucketMs,
      resolveProviderName: () => "Relay",
    });
    expect(snapshot.cacheTrendBuckets).toHaveLength(2);
    expect(snapshot.cacheTrendBuckets![0]).toMatchObject({
      bucketStart: 100 * bucketMs,
      bucketMs,
      models: [{ providerName: "Relay", modelId: "gpt-test", requestCount: 4, cacheHitRate: 0.75 }],
    });
    expect(snapshot.cacheTrendBuckets![1]).toMatchObject({
      bucketStart: 102 * bucketMs,
      bucketMs,
      models: [{ requestCount: 2, cacheHitRate: 0.5 }],
    });
  });
});
