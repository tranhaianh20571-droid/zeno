# 应用用量缓存命中趋势图：独立时间选择器与自动稀疏分桶

Status: done

## 1. 背景与目标

`AppUsageDailyCacheTrendChart` 原先跟随页面顶部的全局时间范围，且 SQL 层硬编码 `DAY_MS = 86_400_000` 按天归桶。当用户在最近 1–2 天内高频调试或只关注近几小时波动时，整张图往往只有 1–2 个数据点，无法判断缓存命中率变化。

## 2. 产品规则与技术方案

- **独立时间选择器**：在 `AppUsageDailyCacheTrendChart` 卡片头部内置独立的 `AppUsageDateRangePicker`（与页面顶部全局范围解耦），默认独立查询近 `7d`（支持切换今天 / 近 7 天 / 本周 / 近 30 天 / 本月 / 自定义精确到秒）。
- **纯自动稀疏分桶（不提供手动粒度下拉）**：根据查询时间跨度 `spanMs = max(0, until - since)` 由纯函数 `resolveAutoCacheBucketMs(spanMs)` 自动选取桶宽：
  - `≤ 30 min` → `1 min`
  - `≤ 2 h` → `5 min`
  - `≤ 12 h` → `15 min`
  - `≤ 48 h` → `30 min`
  - `≤ 7 d` → `4 h`
  - `≤ 90 d` → `1 d`
  - `> 90 d` → `7 d`
- **复用 `model_usage` 零迁移**：`queryAppUsage` 增加可选参数 `cacheBucketMs`（仅在传入时执行稀疏 `GROUP BY` 查询，只返回存在请求的桶，并按最新顺序上限 1,000 桶防止极端跨度膨胀）。
- **数据口径与呈现**：
  - 保留原有 `dailyModelUsage` 不变，避免影响全局每日 Token 趋势图与已有契约；
  - 新增可选 `cacheTrendBuckets`（含 `bucketStart`、`bucketMs`、`models[]` 以及每模型 `requestCount`、`cacheHitRate`、`cacheReadTokens`、`inputTokens`、`cacheCreationTokens`）；
  - 桶内按加权公式 `Σ cache_read / Σ total_input` 计算命中率，无请求桶留空（不补假 `0%`）；
  - Tooltip 展示加权命中率、请求次数与 `cacheRead / totalInput`。

## 3. 验收标准

1. `resolveAutoCacheBucketMs` 覆盖 30m / 2h / 12h / 48h / 7d / 90d / >90d 各边界。
2. `AppUsageDailyCacheTrendChart` 头部有独立时间选择器且无手动粒度控件；切换缓存图时间范围不影响顶部其它图表。
3. 短跨度（如今天 / 近数小时）可呈现分钟/小时级多个稀疏数据点，Tooltip 含请求次数。

---

## 4. 输出速度趋势图（扣除首字延迟、同缓存颗粒度，2026-12-30 扩展）

### 4.1 产品规则与口径

- **与缓存命中趋势图同款体验**：在「使用统计」页新增 `AppUsageOutputSpeedTrendChart` 卡片，内置独立的 `AppUsageDateRangePicker`（与页面顶部范围及缓存趋势图互不干扰），默认独立查询近 `7d`，复用纯函数 `resolveAutoCacheBucketMs(spanMs)` 执行同一套自动稀疏分桶（`1m / 5m / 15m / 30m / 4h / 1d / 7d`，不提供手动粒度下拉）。
- **零数据库迁移（复用 `model_usage` 既有列）**：
  - 仅统计 `status = 'completed'`、`output_tokens > 0` 且 `duration_ms > 0` 的请求（涵盖主会话与 Zeno 原生 `subagent`/Worker 请求）。
  - 单条请求有效纯吐字耗时（扣除首字延迟 TTFT）：
    - 当 `time_to_first_token_ms IS NOT NULL AND time_to_first_token_ms >= 0 AND duration_ms > time_to_first_token_ms` 时：`decodeDurationMs = duration_ms - time_to_first_token_ms`；
    - 否则安全回退 `decodeDurationMs = duration_ms`（防除零与异常倒挂）。
  - 桶内按加权平均计算纯吐字速度：`outputTps = Σ output_tokens / (Σ decodeDurationMs / 1000)`（单位 `t/s`），同步汇总 `requestCount`、`outputTokens`、`decodeDurationMs` 与有效样本的加权平均首字延迟 `avgTtftMs`（`null` 表示该桶无有效 TTFT 样本）。
  - 无请求时段留空（不补假 `0 t/s`），按最新顺序上限 1,000 桶防止超长跨度膨胀。

### 4.2 协议与接口扩展（向后兼容）

```text
AppUsageOutputSpeedTrendChart (独立 range + resolveAutoCacheBucketMs)
  → useAppUsageStats({ ..., speedBucketMs })
  → UsageStatsService / ZCodeAgentService (透传 speedBucketMs)
  → CLI usage-stats-builder / usage.ts (model_usage 稀疏 GROUP BY bucketIndex, provider_id, model_id)
  → AppUsageSnapshot.outputSpeedTrendBuckets?: AppUsageOutputSpeedTrendBucket[]
```

- `AppUsageQueryInput` / `zcode-protocol` / `zcode-protocol-v4` / `AppUsageSnapshot` 均以可选字段扩展：`speedBucketMs?: number`（`60_000 .. 7 * 86_400_000`）与 `outputSpeedTrendBuckets?: AppUsageOutputSpeedTrendBucket[]`；不传 `speedBucketMs` 时不执行该聚合查询，零额外查询开销。
- Tooltip 展示该桶各模型加权纯吐字均速（`t/s`）、请求次数、总输出 Token 以及平均首字延迟（`TTFT`，如有）。

### 4.3 扩展验收标准

1. CLI `adapters`（`usage-query.test.ts`）与 `bootstrap`（`usage-stats-builder.test.ts`）回归覆盖：
   - 带 `time_to_first_token_ms` 的请求按 `duration_ms - time_to_first_token_ms` 计算加权 `outputTps` 与 `avgTtftMs`；
   - `time_to_first_token_ms` 为 `null` 或 `>= duration_ms` 时安全退回 `duration_ms` 不产生 `NaN`/`Infinity`；
   - 排除 `status !== 'completed'`、无输出或 `duration_ms <= 0` 的请求；无请求桶留空且最多返回 1,000 桶。
2. UI `AppUsageOutputSpeedTrendChart` 内置独立时间选择器、复用自动稀疏分桶与 `供应商 · 模型` 多曲线图例过滤，Tooltip 展示 `t/s`、请求数、输出 Token 与平均 TTFT，兼顾深浅主题与中英文等多语言。
