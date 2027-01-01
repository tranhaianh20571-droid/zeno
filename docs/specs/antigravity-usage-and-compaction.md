# Antigravity 用量/缓存/原生压缩与统计页增强 Spec

## 1. 背景与实测事实

经源码审查、本机 `.zeno-dev` 会话库（`db.sqlite`）核对与 `agy.exe` v1.6.4 ACP 真机抓包，确认以下事实：

### 1.1 `agy.exe` ACP 实际报文格式（真机实测）

- `session/new` 后推送 `session/update`:
  ```json
  { "sessionUpdate": "usage_update", "used": 0, "size": 1048576 }
  ```
- 每步模型调用后推送 `session/update`:
  ```json
  {
    "sessionUpdate": "usage_update",
    "used": 21428,
    "size": 1048576,
    "_meta": {
      "antigravity": {
        "turnUsage": {
          "inputTokens": 2288,
          "outputTokens": 22,
          "cachedReadTokens": 19118,
          "cachedWriteTokens": 0,
          "thoughtTokens": 19,
          "totalTokens": 21428
        }
      }
    }
  }
  ```
- `session/prompt` 返回体同样携带 `usage`:
  ```json
  {
    "stopReason": "end_turn",
    "usage": {
      "inputTokens": 2288,
      "outputTokens": 22,
      "cachedReadTokens": 19118,
      "cachedWriteTokens": 0,
      "thoughtTokens": 19,
      "totalTokens": 21428
    }
  }
  ```
- **关键口径差异**：
  - `agy.exe` 的 `inputTokens` **不包含** `cachedReadTokens` / `cachedWriteTokens`（实测 `2288 + 19118 + 22 = 21428 === totalTokens === used`）；`thoughtTokens` 已包含在 `outputTokens` 内。
  - **多步轮次累加差异（2026-12-30 真机核对 `4820cd08-515a-4e40-af73-54438992ad75.db`）**：单轮内发生多次内部 LLM 调用时，`promptResult.usage`（与 `turnUsage`）上报的是**整轮所有内部调用的累加值**（例如 5 步累加 `input=910166, cache=720257, output=11292, total=921458`）；而底层会话库 `gen_metadata` 每行 protobuf 的 `1.4` 子消息记录单步用量（`1.4.2` uncached input、`1.4.5` cached read、`1.4.3` output），最后一条有效行才是真实单次上下文水位（`2482 + 186602 + 1807 = 190891`）。
- **原生压缩**：`agy acp` 支持在 `session/prompt` 中发送 `/compact`（实测生成 `step_type = 23, status = 3` 的原生压缩步骤，并在完成后推送更新后的 `usage_update` 与 `promptResult.usage`）。

### 1.2 既有问题

1. `acp-event-translator-utils.ts` 未识别 `cachedReadTokens` / `cachedWriteTokens` / `thoughtTokens` / `_meta.antigravity.turnUsage` / `size`，且 `acp-turn-executor.ts` 未读取 `promptResult.usage`。
2. `core/runtime/methods/external-turn.ts` 在 `ModelComplete` 未传 `cacheHit` / `contextWindow`、缺失 usage 时补全 0、未写 `model_usage` 表。
3. `product-projection.ts` 在 `onModelComplete` 缺 `cacheHit` 时清空 `cache`，且在 `onModelSelected` 上一状态 `contextWindow === null` 时重建不带 `cache`。
4. `contextUsage.tsx` 在生产构建隐藏 `< 78%` 的缓存命中率。
5. `turn.ts` 把 Antigravity 的 `/compact` 落回原生 `createTurnModel`，直接抛 `Antigravity ACP Provider 不能通过 AI SDK model factory 执行`。
6. 应用用量统计页（`usage.ts` / `usage-stats-builder.ts` / UI）：
   - 按裸 `model_id` 合并，会把不同供应商同名模型混在一起（例如官方 DeepSeek 与中转 DeepSeek）；
   - 缺少按「供应商名 + 模型名」拆分的每日缓存命中率趋势图；
   - 时间范围仅有 `近 7 日 / 近 30 日` 切换，不支持可控日期时间范围与快捷预设。

---

## 2. 产品规则与唯一所有者

```mermaid
sequenceDiagram
    participant AGY as agy.exe (ACP)
    participant TR as acp-event-translator
    participant EX as acp-turn-executor
    participant CORE as core/external-turn & compact
    participant DB as sessionStore (message / model_usage)
    participant PROJ as product-projection & session-mapper
    participant UI as ChatContextUsage & AppUsagePanel

    AGY->>TR: usage_update (used, size, _meta.antigravity.turnUsage)
    AGY->>EX: promptResult (stopReason, usage?)
    Note over TR,EX: 归一化 inputTokens = uncached + cachedRead + cachedWrite<br/>保留 contextWindowSize(size) 与 contextUsed(used)；未上报保持 undefined
    EX-->>CORE: ExternalTurnExecutionResult / ExternalTurnCompactResult
    CORE->>DB: completeAssistantMessage (仅真实 usage 写入) + recordModelUsageFact
    CORE->>PROJ: ModelComplete (usage?, contextWindow?, cacheHit?)
    Note over PROJ: contextWindowState 保留既有 cache；未知 usage 不抹掉 cache
    PROJ-->>UI: desktop-continuous / web-remote-replayable 共用同一载荷
    UI-->>UI: 取消 0.78 隐藏阈值；应用用量按 (providerId, modelId) 聚合展示
```

### 2.1 Antigravity 用量与缓存归一化

- **唯一归一化点**：`apps/zcode-cli/packages/adapters/src/antigravity/acp-event-translator-utils.ts` 的 `parseUsage`。
- 字段解析优先级：
  - 优先读取 `update._meta.antigravity.turnUsage`（或 `promptResult.usage`），其次顶层 `update`。
  - 识别 `cachedReadTokens` / `cacheReadTokens` / `cache_read_tokens` / `cacheRead`。
  - 识别 `cachedWriteTokens` / `cacheWriteTokens` / `cache_write_tokens` / `cacheWrite`。
  - 识别 `thoughtTokens` / `reasoningTokens` / `reasoning_tokens` / `reasoning`。
  - `agy` 风格（含 `cachedReadTokens` / `cachedWriteTokens` 且 `totalTokens === input + cachedRead + cachedWrite + output` 或 `used === input + cachedRead + cachedWrite + output`，或当 `input + output < totalTokens` 且差值匹配 cache 时）：归一化 `inputTokens = rawInput + cachedRead + cachedWrite`，确保全仓库唯一口径（`inputTokens` 为包含 cache 的总输入，`hitRate = cacheRead / inputTokens`）。
  - **严格区分未知与零**：缺失 `input`/`output` 且无 `used` 时返回 `undefined`，绝不补全 0。`size` 作为 `contextWindowSize` 单独提取，仅在正整数时透传。
  - 若一轮存在多次 `usage_update`（例如后台唤醒或多步模型调用），`promptResult.usage` 作为整轮真实合并用量优先（用于 `model_usage`、`turn_usage`、累计消耗与缓存命中率）；
  - **上下文水位 `contextUsed` 与整轮累加用量解耦**：
    - `parseUsageUpdate` 仅在 `usage_update.used > 0` 时提取 `contextUsed`，严禁回退到整轮累加的 `usage.totalTokens`；
    - `AntigravityAcpTurnExecutor` 在普通 turn 结束时优先读取本轮新增 `gen_metadata`（`idx > genMetadataWatermark`）中最后一条有效单步记录的 `1.4.2 + 1.4.5 + 1.4.3`，缺失时才回退到 `usage_update.used`（严禁回退到 `promptResult.usage.totalTokens`）；
    - `compactSession` 保持读取 `/compact` 完成后的 `usage_update.used`（不读取汇总调用自身的 `gen_metadata`，也不回退到累加 `totalTokens`）。
- `ExternalTurnExecutionResult` 与 `ExternalTurnAssistantMessageCompletion` 均支持可选 `contextWindowSize?: number` / `contextUsed?: number`；`ModelCompletePayload` 与 `TokenUsageInfo` 新增可选 `contextUsed?: number`（仅记录真实单次上下文水位，不影响账单累加字段）。
- 统一读取助手：`@zcode/contracts` 导出 `getModelCompleteContextTokens(payload)`，按 `positiveInteger(payload.contextUsed) ?? getModelUsageContextTokens(payload.usage)` 计算。
- `external-turn.ts`：
  - 若 `result.usage` 存在且具备有效 token：
    - `completeAssistantMessage` 写入真实累加 `tokens`；若 `result.contextUsed > 0`，一并写入 `tokens.contextUsed`（确保切回原生模型时 `persistedTokenUsageBaseline`、手动压缩前 `latestContextTokens` 与冷恢复 `contextUsedFromTokens` 均取单步水位，避免误触发自动压缩）。
    - 调用 `recordMainTurnCacheHitUsage(this, result.usage)` 生成 `cacheHit` 并随 `ModelComplete` 发出。
    - 调用 `recordModelUsageFact` 写入 `model_usage`（`querySource: "main_turn"`、`providerId: selection.providerId`、`modelId: selection.modelId`、`durationMs`、`toolCallCount`、`status`）。
  - 若 `result.usage` 缺失：不写全 0 的 `model_usage` 记录，不发送 `cacheHit`，`ModelComplete` 省略虚假用量（兼容协议可选或保留 `contextWindow` 时不覆盖旧 cache）。
  - `ModelComplete` 携带 `contextWindow = result.contextWindowSize ?? readCatalogModelContextWindow(this, options.selection)` 以及可选 `contextUsed`（正整数时透传）。
  - 不伪造 `contextUsageBreakdown`。
- `event-reducer.ts`、`product-projection.ts`、`session-mapper.ts` 统一优先读取 `payload.contextUsed` / `tokens.contextUsed`（缺省时回退原 `usage` 计算口径，完全兼容原生模型与历史数据）；`invalidateRuntimeTokenUsage` 必须将 `contextUsed` 一并归零，防止 compact 后泄漏压缩前水位。
- **实时 `usage_update` 投影与协议兼容（2026-12-30 补强）**：
  - `packages/shared/src/zcode-protocol-legacy-types.ts` 的 `zcodeTokenUsageSchema` 必须放行可选字段 `contextUsed: z.number().int().nonnegative().optional()`，避免 `zcode-task-index-syncer` 回源同步 Antigravity 历史消息时因 `.strict()` 抛出 `ZodError`。
  - `ExternalTurnHost` 暴露可选 `reportContextUsage?(update: { contextWindowSize?: number; contextUsed?: number; usage?: ModelUsage })`，当 `acp-event-translator.ts` 收到 `agy.exe` 推送的 `usage_update` 时实时发出上下文用量更新事件（不改变账单累计，只更新 live `snapshot.usage.contextWindow`），确保回合进行中或中途取消时小圆环仍能及时显示真实上下文水位。
  - `readCatalogModelContextWindow` 对 `antigravity-acp` 模型在目录缺少显式 `contextWindow` 时回退默认 `1_000_000`（与 `antigravityAccountService.ts` 一致），避免切换模型时 `ModelSelected { contextWindow: null }` 把小圆环清空。

### 2.2 缓存命中率展示与切模型稳定性

- `packages/ui/src/chat-input-toolbar/contextUsage.tsx`：移除 `CACHE_HIT_RATE_DISPLAY_THRESHOLD`（`0.78`），只要 `hitRate` 是有限数字，生产与开发环境均显示真实缓存命中率。
- `product-projection.ts`：
  - 在 `contextWindowState` 上保留最新有效 `cache`。
  - `onModelSelected`：即使 `previousContextWindow === null`，新建 `contextWindow` 时仍保留 `this.contextWindowState.cache`。
  - `onModelComplete`：当 `payload.cacheHit` 存在时更新 `contextWindowState.cache`；当 `payload.cacheHit` 缺失且未发生压缩（且当前 `payload.usage` 未携带真实输入/缓存上报）时，保留既有 `contextWindowState.cache`，避免切到未上报缓存的回合时突然抹掉缓存行；`onCompactLifecycle` 成功时清除 `contextWindowState.cache`。
- **delivery 边界**：`desktop-continuous`（实时 delta）与 `web-remote-replayable`（冷恢复 `session-mapper.ts`）共享同一 `cacheHit` / `contextWindowState` 规则。

### 2.3 Antigravity 原生 `/compact`

- `ExternalTurnExecutorPort` 新增可选方法：
  ```ts
  compactSession?(request: ExternalTurnCompactRequest): Promise<ExternalTurnCompactResult>;
  ```
- `turn.ts`：当 `compactInstructions !== null` 且选中的模型命中 `externalTurnExecutor`（且实现了 `compactSession`）时，不再落回 `createTurnModel` / AI SDK factory，直接进入 `executeManualCompact` 的外部原生压缩分支。
- `executeManualCompact`（外部原生分支）：
  - 发 `CompactStarted`（`status: "running"`, `preCompactTokenCount`）。
  - 调用 `externalExecutor.compactSession(...)`（在 `AntigravityAcpTurnExecutor` 中复用/恢复现有 ACP 会话绑定，**不注入 Handoff、不作废绑定**，发送 `/compact` 或 `/compact <instructions>` 并等待 `end_turn`）。
  - 若无现有 ACP 会话绑定且无规范消息，返回 `{ compacted: false, reason: "nothing_to_compact" }` 并发 `CompactCompleted`（`status: CompactTimelineStatus.Skipped`）。
  - 成功时：
    - 如有 `usage`，写入 `model_usage`（`querySource: "compact"`，不污染 `main_turn` 缓存命中率）。
    - 发 `CompactCompleted`（`status: CompactTimelineStatus.Completed`，`postCompactTokenCount` / `truePostCompactTokenCount` 取 `contextUsed`）。
    - 不调用 `invalidateExternalTurnBindings`，保留 `agy.exe` 已压缩的 live 会话。
  - 失败/取消时：复用现有 `finishCompactTimelineFailure` 与取消语义。
  - **2027-01-01 账号隔离与宿主工具保活补强**：跨账号切换、绑定损坏、`session/resume` 失败禁止回退新建空白会话，以及冷恢复 `/compact` 必须同步初始化 `zcode-host` 与 `claude-mem` 门控工具面的正式约束，见 [antigravity-compact-profile-and-host-tools-preservation.md](./antigravity-compact-profile-and-host-tools-preservation.md)。

### 2.4 应用用量统计增强

1. **分组维度 = `(providerId, modelId)`（严禁按 URL 或裸 `modelId` 合并）**
   - 身份键：`providerId` + `modelId`（`model_usage` 已持久化 `provider_id` 与 `model_id`）。同一 URL 下创建的两个不同供应商拥有不同的 `providerId`，天然分开统计；同一供应商下 `cn:hy4.1-flash` 与 `hy4.1-flash` 拥有不同 `modelId`，天然分开统计。
   - 展示名由 CLI 侧通过 `context.deps.providerRegistry?.getProvider(providerId)?.providerName` 解析后下发为 `providerName: string | null`（回退显示 `providerId`），UI 统一格式：`供应商名 · 模型名`（当 `providerName` 缺失时显示 `providerId · 模型名`；仅 `providerId` 缺失时退回裸 `modelId`）。
   - `queryAppUsage` 的 `models` 和 `dayModels` 均按 `provider_id, model_id` 分组；`dayModels` 额外聚合 `inputTokens`、`cacheReadTokens`、`cacheCreationTokens`、`requestCount`。
   - `AppUsageDailyModelItem`、`AppUsageModelUsage`、`AppUsageFavoriteModel` 均携带 `providerId: string | null`、`providerName: string | null`、`modelId: string | null`；`AppUsageDailyModelItem` 额外携带 `inputTokens`、`cacheReadTokens`、`cacheCreationTokens`、`cacheHitRate: number | null`（无输入/缓存样本时为 `null`，不能显示为 0%）。

2. **每日缓存命中趋势图（`AppUsageDailyCacheTrendChart.tsx`）**
   - 位置：紧跟「每日 Token 趋势图」下方，在「模型用量」饼图上方。
   - 系列维度：Top 6 `(providerId, modelId)` 组合（按总输入 token 或总 token 排序，与 Token 趋势图色板一致）。
   - Y 轴固定 `[0, 1]`（显示 `0%`、`50%`、`100%`），当日无请求样本输出 `null` 且 `connectNulls={false}`（保留断档，孤立点用 `dot` 可见）。
   - 图例采用紧凑换行布局（色点 + 次级色供应商名 + 等宽主色模型名，`min-w-0` + `truncate` + `title` 全称提示），支持长供应商名和长模型名不溢出、不拥挤。
   - Tooltip 显示日期、当天加权总命中率，以及各系列命中率与 `cacheRead / inputTokens` 摘要。

3. **可控日期时间范围选择器（`AppUsageDateRangePicker.tsx`）**
   - 协议扩展：`APP_USAGE_RANGES` 扩展为 `["all", "7d", "30d", "custom"]`；`AppUsageRequest`、`v4UsageStatsParamsSchema`、`zcodeUsageStatsParamsSchema` 新增可选 `since?: number`、`until?: number`（unix ms，`since <= until`，`custom` 最大跨度 366 天）。`AppUsageSnapshot` 回显可选 `startTime?: number`、`endTime?: number`。
   - 交互与视觉（严格遵守 `DESIGN.md` 语义 token 与 `text-ui-*` 字号）：
     - 触发器为单行胶囊按钮（`font-mono tabular-nums text-ui-sm`）：`YYYY-MM-DD HH:mm:ss  ~  YYYY-MM-DD HH:mm:ss` + 日历图标；窄屏允许合理换行/紧凑显示。
     - 弹层 `bg-popover border border-popover-border rounded-xl shadow-md`：
       - 宽屏双月日历并排（`<< < YYYY年 MM月 > >>`），窄屏（`< sm`）单月纵向自适应，绝无横向溢出。
       - 底部起止日期（`YYYY-MM-DD`）+ 起止时间（`HH:mm:ss`）输入框（`h-8 rounded-lg font-mono text-ui-sm tabular-nums`）。
       - 底部快捷预设胶囊：`今天`、`近 7 天`、`本周`、`近 30 天`、`本月`，点击立即应用并关闭/同步。
       - 选定双日期或点击「应用」提交查询（校验 `since <= until`）。
     - 保持 `AppUsageLifetimeSummaryStrip` 与 `UsageHeatmap` 仍查询 `range: "all"` 全局活跃统计；范围选择器控制下方三张图（Token 趋势图、缓存命中趋势图、模型用量饼图）。

---

## 3. 验收与测试

- **CLI 回归测试**：
  - `acp-event-translator` / `acp-turn-executor`：解析 `_meta.antigravity.turnUsage`、`promptResult.usage`、`cachedReadTokens` / `cachedWriteTokens` / `thoughtTokens`、`size`、`used` 兜底；验证 uncached `inputTokens` 归一化公式（`2288 + 19118 = 21406`，命中率 `≈ 0.8931`）；验证缺失字段返回 `undefined` 不补 0；验证 `compactSession` 复用 ACP 会话并发送 `/compact`。
  - `core` 外部 turn & manual compact：验证有 usage 时写 `model_usage`（`main_turn`）、发 `cacheHit` 与 `contextWindow`；验证 Antigravity `/compact` 不抛 `AI SDK model factory` 报错、不作废 ACP 绑定、发出 `CompactCompleted`。
  - `bootstrap` `product-projection` & `usage-stats-builder` & `usage.ts`：
    - `onModelSelected`（含 `null` 窗口）与缺 `cacheHit` 的 `onModelComplete` 保留已有 `cache`。
    - 同名模型不同 `providerId`（即使同 URL）分开统计；同 `providerId` 下 `cn:hy4.1-flash` 与 `hy4.1-flash` 分开统计；`providerName` 正确解析。
    - `dayModels` 返回准确 `cacheHitRate`（无请求日为 `null`）；`range: "custom"` 按 `[since, until]` 精确过滤。
- **E2E / 浏览器验收**：
  - 更新 `packages/desktop/test/e2e/usage-stats/application/usage-stats-app-usage.test.ts` 与 fixture，覆盖同模型多供应商拆分、每日缓存命中趋势图、可控日期时间范围选择器（预设切换与自定义范围）。
  - 验证生产/开发模式下 `< 78%` 缓存命中率均显示。
  - 核查桌面宽屏、480px/390px 窄屏以及 Zai Light / Zai Dark 主题下的排版与可读性。
- **真机验收**：
  - 使用隔离测试会话跑一次真实 Antigravity 多轮对话、切模型与 `/compact`，核对 `db.sqlite` 中 `model_usage` 出现真实 `antigravity-profile-*` 记录与 `cache_read_input_tokens`，且界面上下文分子/分母与缓存命中率准确稳定。
