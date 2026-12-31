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

### 4.4 单步有效解码样本过滤校准（2026-12-31 裁决）

与 [session-output-tps.md](./session-output-tps.md) §5 对齐，防止上游缓冲突吐步（如 13–98ms 吐整批工具 JSON）拉爆曲线、以及缺失 `time_to_first_token_ms` 的历史记录把整段首字等待算进解码分母拉垮曲线：

- `usage.ts` 的 `speedBucketModels` SQL 对每条 `status = 'completed' AND output_tokens > 0 AND duration_ms > 0` 记录逐行判定：
  - **有效解码样本条件**：`time_to_first_token_ms IS NOT NULL AND time_to_first_token_ms >= 0 AND (duration_ms - time_to_first_token_ms) >= 250` **且非短窗口突吐**（排除 `(duration_ms - time_to_first_token_ms) < 500 AND output_tokens * 1000.0 / (duration_ms - time_to_first_token_ms) > 1000`）；
  - 仅有效解码样本计入该桶该模型的 `outputTokens` 与 `decodeDurationMs`（用于计算加权 `outputTps`）；
  - 桶内若无任何有效解码样本，则不生成虚假的速度数据点（留空，与无请求桶一致）；回归测试（`usage-query.test.ts`）同步覆盖无 TTFT 排除、`< 250ms` 排除及短窗口 `> 1000 t/s` 突吐排除场景。

---

## 5. Token 趋势图自动稀疏分桶（2026-12-31 扩展）

### 5.1 产品规则与口径

- **复用同一套自动稀疏分桶**：`AppUsageDailyModelTrendChart`（原固定按自然日 `dailyModelUsage` 展示，导致短跨度如 3 小时/今天只显示 1 个点）升级为消费与缓存命中率趋势图、输出速度趋势图一致的自动稀疏分桶函数 `resolveAutoCacheBucketMs(spanMs)`（`1m / 5m / 15m / 30m / 4h / 1d / 7d`）。
- **继续跟随页面中部「时间范围」联动**：`AppUsagePanel` 查询全局 `snapshot` 时按当前 `dateRange` 跨度计算 `tokenBucketMs = resolveAutoCacheBucketMs(dateRange.until - dateRange.since)` 并传入 `useAppUsageStats`，保持 Token 趋势图与下方「模型用量」环形图使用同一时间范围口径；**保留原有 `dailyModelUsage` 字段向后兼容**（当 `tokenTrendBuckets` 缺失时图表平滑回退 `dailyModelUsage`）。
- **零数据库迁移**：复用 `model_usage` 既有列，按稀疏 `GROUP BY bucketIndex, provider_id, model_id` 聚合该桶内每模型的 `totalTokens`（`coalesce(sum(computed_total_tokens), 0)`）、`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheCreationTokens` 与 `requestCount`；无请求时段留空，按最新顺序上限 1,000 桶。
  - **口径一致性（2027-01-01 审阅修正）**：`totalTokens` 必须与同表 `days` / `dayModels` / `models` / `summary.totalTokens` 一致，统一取 `computed_total_tokens` 之和；`model_usage.input_tokens` 已是 total input（缓存 breakdown 已包含在内），若再叠加 `cache_read_tokens + cache_creation_tokens` 会把缓存 Token 重复计入，导致 Token 趋势图总量高于「模型用量」环形图与摘要卡片。
- **标题与横轴格式**：卡片标题由「每日 Token 趋势图」更新为更准确的「Token 趋势图」（同步更新 10 套语言包）。X 轴标签与 Tooltip 时间格式随 `bucketMs` 与查询范围自动切换，与 `AppUsageDailyCacheTrendChart` 保持一致：
  - `bucketMs < 1 天` 且范围首尾在同一自然日（如「今天」的 `30m` 桶）：显示 `HH:mm`；
  - `bucketMs < 1 天` 且范围跨日（如 48 小时的 `30m` 桶或 `4h` 桶）：显示 `MM/dd HH:mm`，避免昨天 14:00 与今天 14:00 都显示成裸 `14:00` 无法区分；
  - `bucketMs ≥ 1 天`：显示短日期（`zh-CN` 下为 `M月dd日` 这类自然日期，而非不完整的 `"12月31"`；其它 locale 为 `MM/dd`）。

### 5.2 协议与接口扩展（向后兼容）

```text
AppUsagePanel (dateRange → tokenBucketMs = resolveAutoCacheBucketMs(until - since))
  → useAppUsageStats({ range: "custom", since, until, tokenBucketMs })
  → UsageStatsService / ZCodeAgentService (透传 tokenBucketMs，缓存键包含 tokenBucketMs)
  → CLI usage-stats-builder / usage.ts (model_usage 稀疏 GROUP BY bucketIndex, provider_id, model_id)
  → AppUsageSnapshot.tokenTrendBuckets?: AppUsageTokenTrendBucket[]
```

- `AppUsageQueryInput`、`packages/shared/src/usage-stats.ts`、`zcode-protocol`、`zcode-protocol-v4/transport.ts` 均以可选字段扩展 `tokenBucketMs?: number`（`60_000 .. 7 * 86_400_000`）与 `tokenTrendBuckets?: AppUsageTokenTrendBucket[]`；不传 `tokenBucketMs` 时不执行该聚合查询，零额外开销。

### 5.3 扩展验收标准

1. CLI `adapters`（`usage-query.test.ts`）与 `bootstrap`（`usage-stats-builder.test.ts`）回归覆盖 `tokenBucketMs` 按 15m/4h/1d 等粒度返回多桶聚合结果、按 `(provider, model)` 分组求和、无请求桶留空且上限 1,000 桶；带 `cacheReadInputTokens > 0` 的请求，桶内 `totalTokens` 必须等于 `computed_total_tokens` 之和，不重复计入缓存 Token，并与 `dayModels` / `summary.totalTokens` 口径一致。
2. UI `AppUsagePanel` 选择 3 小时自定义范围（如 `21:00:00 ~ 23:59:59`）或「今天」时，Token 趋势图按 15 分钟 / 30 分钟呈现多个连续数据点与对应时间标签，不再缩成单个日期点；选择 `7d`/`30d` 时自动切为 `4h`/`1d`；10 套语言包标题同步更新；跨日短桶（48 小时的 `30m` 桶）标签同时显示月日与时分，`data-bucket-ms` 保持兼容既有 E2E 断言。
