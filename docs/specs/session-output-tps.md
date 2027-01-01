# 会话模型输出速度（TPS）与精简四项统计

Status: ready-for-agent

## 1. 目标与边界

在现有输入框上下文小圆环悬浮卡片（`ChatContextUsage`）内、紧邻「平均缓存命中率」下方，参考 DeepSeek Harness 的极简视觉层次展示当前会话的 **4 项核心执行统计**（兼顾主窗口与小浮窗窄卡片）：

- **零额外工具栏占位**：仅在悬浮小圆环弹出的卡片内呈现；小浮窗底部工具栏同步复用 `<ChatContextUsage>`（窄视口自动限制弹层宽度，不溢出 400px 浮窗）。
- **零新库表迁移、零 Prompt Cache 影响**：复用现有 V4 `turnHeader` 统计字段、CLI `model_usage` 与事件流；不新增额外轮询请求，仅在最新 `turnHeader.state === "running"` 时每 `500ms` 节流刷新实时估算。

## 2. 全模型统计口径与计算修正（2026-12-31 校准）

### 2.1 CLI 侧唯一事实源（消除普通模型与 Antigravity 测速偏慢）

1. **解除 `highspeed` 门槛（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/product-projection.ts`）**：
   - `modelDurationMs`、`toolDurationMs`、`modelStepCount` 不再按 `isHighspeedProviderId(payload.providerId)` 过滤；**所有模型（原生模型、第三方 OpenAI/DeepSeek 兼容接口、Antigravity ACP）**均聚合真实模型耗时与工具耗时。
   - 纯聊天轮（无工具调用）与多步工具轮统一输出真实 `modelDurationMs`（仅在无有效模型计时样本时才留 `undefined` 退回估算，绝不再把工具轮的 `modelDurationMs` 写死为 `0` 导致被 `sessionOutputSpeed` 跳过）。
2. **首字延迟（TTFT）覆盖纯工具调用步（`apps/zcode-cli/packages/core/src/runtime/methods/usage-observability.ts`）**：
   - `firstModelTokenAt()` 除 `text_delta` / `reasoning_delta` 外，同步纳入 `tool_input_delta` / `tool_call`（与 `runner-stream.ts` 的 `timeToFirstContentMs` 保持同源），避免纯工具调用步骤的 TTFT 为空或漂移。
3. **Antigravity 分段模型耗时与首字校准（`apps/zcode-cli/packages/core/src/runtime/methods/external-turn.ts`、`apps/zcode-cli/packages/adapters/src/antigravity/`）**：
   - Antigravity 整轮可能穿插多次本地工具调用与权限审批等待；写入 `model_usage` 与投影统计时，扣除已观测工具执行与权限等待区间（或按可观测每步模型思考/输出窗口累计 `modelDurationMs` 与首字时间），避免把 3 分钟的工具/审批时间全计入分母拉低 `outputSpeedTrendBuckets` 与会话 TPS。
4. **缓存命中与总量兜底（`runner-normalization.ts` / `acp-event-translator-utils.ts`）**：
   - `apps/zcode-cli/packages/adapters/src/model/runner-normalization.ts`：当 AI SDK `usage.inputTokenDetails.cacheReadTokens` 缺失时，兜底读取 OpenAI 兼容 / DeepSeek 代理原样透传的 `usage.raw.prompt_cache_hit_tokens`（以及 `prompt_tokens_details.cached_tokens`），确保缓存命中率与有效输入统计一致。
   - `apps/zcode-cli/packages/adapters/src/antigravity/acp-event-translator-utils.ts`：规范化用量时校验 `totalTokens === rawInput + cacheSum + output + thoughtTokens` 等变体，避免重复计入或漏计 `thoughtTokens`。

### 2.2 前端 4 项指标口径（`packages/ui/src/chat-input-toolbar/sessionOutputSpeed.ts`）

两项耗时取 V4 会话窗口内最新有效的非 `controlOnly` 任务轮（详见[统一悬浮条与单轮计时规格](unified-screen-ink-overlay-and-turn-timing.md) §6）。未完成轮仅在它位于窗口末尾时参与统计；冷恢复与切换会话同样直接从各自的窗口派生，不另存耗时状态。其余指标保持会话窗口口径。

1. **模型用时（`modelDurationMs`）**：展示该任务轮的纯模型耗时（不含工具执行与审批等待），无精确值时沿用当前估算规则及估算标记。新任务从 0 重新计时，任务完成后保留最终结果，控制轮不清零。
2. **工具用时（`toolDurationMs`）**：展示同一任务轮的工具执行时长，并行工具按时间区间并集计；无工具时显示 `0 s`。
3. **平均首字（`avgTtftMs`）**：对窗口内具备有效首字延迟（`ttftMs > 0`）的模型步 / 轮次取算术平均（如 `1.4s` 或 `620ms`）；同时作为纯吐字耗时扣除依据。
4. **输出速度（`tps` / `decodeTps`）**：
   - **已完成轮**：纯吐字耗时 `decodeDurationMs = modelDurationMs - deductedTtftMs`（当 `deductedTtftMs > 0 && decodeDurationMs >= 250ms` 时扣除；否则退回 `modelDurationMs`）；会话均速 `Σ outputTokens / (Σ decodeDurationMs / 1000)`；最新轮速度同理。
   - **生成中（实时估算）**：扣除当前轮已累计的已完成/进行中工具执行耗时与首字等待（不再把工具和审批时间计入 `nowMs - firstOutputAt`），文本/思考估算按汉字 `1.5 chars/token`、其余 `4 chars/token` 估算，显示 `~XX t/s` 并附呼吸小圆点。
5. **辅助元信息**：轻量角标展示 `X 轮 · Y 步`（轮数与模型步数 / 工具调用数），不喧宾夺主。

```text
V4 会话投影（权威轮头与工具行；实时增量或冷恢复）
  → 窗口内按行序扫描：旧任务完成 → 跳过控制轮 → 新任务开始即替换耗时
  → ChatContextUsage（主窗口 / 子代理侧栏 / 悬浮条）
```

## 3. UI 呈现（美观简约）

- 遵循 `DESIGN.md` 语义 Token，在 `ChatContextUsage` 悬浮卡片内「平均缓存命中率」下方新增紧凑的 **2×2 轻量统计网格**（无厚重边框，小号次级标签 + 等宽数字 `tabular-nums`）与一行极简副标题 `X 轮 · Y 步`：
  - 左上：`模型用时`（如 `18.4s`）
  - 右上：`工具用时`（如 `4.2s`）
  - 左下：`平均首字`（如 `1.2s`）
  - 右下：`输出速度`（如 `68.5 t/s`，生成中显示 `~64.0 t/s` + 呼吸点；有单轮/均速差异时可用精简次级提示或 tooltip 补充）
- 主窗口、子代理侧栏与后台小浮窗共用同一 `ChatContextUsage` 组件与 `sessionOutputSpeed.ts` 纯计算模块（10 套语言包同步本地化文案）。

## 4. 验收标准

- `core` / `adapters` / `bootstrap` 回归测试覆盖：普通模型与 Antigravity 产出非零 `modelDurationMs` 与 `toolDurationMs`、`firstModelTokenAt` 覆盖 `tool_input_delta`/`tool_call`、`runner-normalization` 识别 `prompt_cache_hit_tokens`、`acp-event-translator-utils` 正确处理 `thoughtTokens`。
- UI 与小浮窗：在主窗和小浮窗中点击/悬停上下文圆环均正确呈现 2×2 四项统计且无横向溢出；`pnpm typecheck`、`pnpm lint`（含 React Hooks 复核）与 `pnpm architecture:check --changed` 全通过。

## 5. 二次校准：单步有效解码口径、排队去噪、实时工具估算与卡片主格统一（2026-12-31 裁决）

针对实机发现的「上游攒包突吐导致多步累加绕过 250ms 阈值爆出 `1,992.8 t/s`」「无 TTFT 样本与排队时间拉慢均速」「写文件时实时估算漏算工具参数暴跌」及「主格单轮估算与底行会话均速维度打架」四项问题，统一按以下口径收口：

1. **单步有效解码样本过滤（CLI 权威聚合 + V4 `turnHeader` 透传）**：
   - 单次模型请求仅在同时满足以下条件时才计入「有效解码测速样本」（`decodeOutputTokens` 与 `decodeDurationMs`）：
     1. 具备真实正值首字延迟 `ttftMs >= 0` 且 `modelDurationMs > ttftMs`；
     2. 单步纯解码耗时 `stepDecodeMs = modelDurationMs - ttftMs >= 250`（`MIN_STEP_DECODE_MS = 250`）；
     3. 排除上游缓冲突吐异常步：若 `stepDecodeMs < 500` 且单步隐含速率 `outputTokens / (stepDecodeMs / 1000) > 1000`（如 13–98ms 一次性吐出整批工具 JSON），该步判定为上游攒包突吐，**不计入** `decodeOutputTokens` 与 `decodeDurationMs`（也不回退成 `modelDurationMs` 拉垮均速）。
   - V4 `TurnHeaderRow`（`packages/shared/src/zcode-protocol-v4/`）additive 新增可选字段 `decodeOutputTokens?: number`、`decodeDurationMs?: number`（兼容旧快照缺省）；`ProductProjection`（`product-projection.ts`）与 `transcript-hydration.ts` 按单步实时/冷恢复累加有效解码样本（同时 `modelDurationMs`、`toolDurationMs`、`modelStepCount`、`ttftSamplesMs` 仍照常完整统计全部步骤，不丢任何总耗时与平均首字）。
   - 旧快照缺少 `decodeOutputTokens` / `decodeDurationMs` 时，`sessionOutputSpeed.ts` 安全回退并按步数约束最小解码窗口（`MIN_DURATION_MS * Math.max(1, stepCount)`）且排除无有效 TTFT 或超 1000 t/s 短窗口异常轮，避免旧数据继续爆表或失真。
2. **模型计时起点排除本地并发排队（`apps/zcode-cli/packages/adapters/src/model/runner-stream.ts`）**：
   - `startedAt = Date.now()`（以及 `localAttemptStartedAt = performance.now()`）移至 `admitAttempt()` 获得并发槽位**之后**（若在 `admitAttempt` 阶段失败/取消，则使用排队前捕获的 `admitStartedAt` 记录失败耗时），彻底避免多 Worker 排队空等时间混入 `durationMs` 与 `timeToFirstContentMs`。
3. **实时流式估算计入工具参数（`packages/ui/src/chat-input-toolbar/sessionOutputSpeed.ts`）**：
   - 在 `running` 状态估算 `estimatedTokens` 时，除 `assistantText` 与 `reasoning` 的 `row.text` 外，同步纳入当前轮 `toolCall` 行的流式入参文本（如 `row.inputText` 或可序列化 `row.input` 字符），避免模型写大文件 / 生成长工具 JSON 时分子停滞导致实时 TPS 暴跌。
4. **4 格卡片主格与底行布局（2026-12-31 初始版，现由 §6 升级）**：
   - 底行精简为**仅显示 `X 轮 · Y 步`**，避免在底行重复铺开两套速度文字。

## 6. 三次校准：主显当前/最新轮速度 + 均值副标/Tooltip 与 Antigravity 多步解码样本（2027-01-01 裁决）

参考 DeepSeek Harness (`dsh` `session-stats` 与社区 #14297) 对长会话累计均值“只跌不涨 / 切模型钝化”问题的复盘，并修复 Antigravity 外部多步整轮样本丢失，对 §5 做出以下精确升级：

1. **右下格「输出速度」主显「当前 / 最新轮」，副标与悬停对照「会话均值」**（`packages/ui/src/chat-input-toolbar/contextUsage.tsx`、`sessionOutputSpeed.ts`）：
   - **生成中（`streaming && tps !== null`）**：主数字实时显示当前轮估算速度 `~XX.X t/s` 并附呼吸绿点（不再被先前已完成轮的 `avgTps` 锁死掩盖）；
   - **完成后**：主数字优先显示最新有效轮的真实速度 `tps`（`XX.X t/s`）；仅当最新轮本身属于不可测突吐步而无 `tps` 时，优雅回退展示 `avgTps`；均无则展示 `—`；
   - **会话均值对照**：当存在 `avgTps !== null` 且具有对比意义（`turnCount > 1` 或当前处于 `streaming` 实时估算态）时，在主数字下方以极克制小字显示 `均 XX.X t/s`（`text-ui-2xs text-foreground-subtlest tabular-nums`，10 套语言包补齐该简短标签），同时在悬停 `title` Tooltip 中给出「本轮 / 会话均值」完整数值，确保主窗、子代理侧栏与 400px 窄悬浮条均零溢出。
2. **Antigravity 多步整轮进入精确解码样本**（`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/product-projection.ts`、`transcript-hydration.ts`）：
   - 解除对 `modelStepCount > 1` 的一刀切丢弃：当单条汇总 `modelTiming` 携带的 `ttftSamplesMs` 完整覆盖全部 `stepCount` 步（`stepCount >= 1 && ttftSamplesMs.length === stepCount` 且每项均为有限非负数）时，使用 `totalTtftMs = Σ ttftSamplesMs` 计算整轮纯解码时长 `decodeMs = modelDurationMs - totalTtftMs`；
   - 校验按步数缩放的防突吐条件：`outputTokens > 0 && decodeMs >= 250 * stepCount && !(decodeMs < 500 * stepCount && (outputTokens * 1000) / decodeMs > 1000)`；通过即计入 `decodeOutputTokens` 与 `decodeDurationMs`；
   - 缺少完整 `ttftSamplesMs`（如历史旧快照多步合计数）的记录仍保持过滤、不猜测单步耗时；实时投影（`product-projection.ts`）与冷恢复（`transcript-hydration.ts`）共用同一判定逻辑确保完全一致。
