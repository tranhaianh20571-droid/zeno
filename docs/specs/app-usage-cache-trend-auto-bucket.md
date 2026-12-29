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
