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

基于窗口内全部已完成轮（以及最新进行中轮的实时片段）计算以下 4 项核心指标：

1. **模型用时（`modelDurationMs`）**：累加窗口内各轮纯模型耗时（不含工具执行与审批等待）；无精确字段时退回扣除已知工具段后的 `activeMs` 并标注估算。
2. **工具用时（`toolDurationMs`）**：累加窗口内全部工具调用执行耗时（若为 0 则显示 `0s` 或简洁隐藏工具占比）。
3. **平均首字（`avgTtftMs`）**：对窗口内具备有效首字延迟（`ttftMs > 0`）的模型步 / 轮次取算术平均（如 `1.4s` 或 `620ms`）；同时作为纯吐字耗时扣除依据。
4. **输出速度（`tps` / `decodeTps`）**：
   - **已完成轮**：纯吐字耗时 `decodeDurationMs = modelDurationMs - deductedTtftMs`（当 `deductedTtftMs > 0 && decodeDurationMs >= 250ms` 时扣除；否则退回 `modelDurationMs`）；会话均速 `Σ outputTokens / (Σ decodeDurationMs / 1000)`；最新轮速度同理。
   - **生成中（实时估算）**：扣除当前轮已累计的已完成/进行中工具执行耗时与首字等待（不再把工具和审批时间计入 `nowMs - firstOutputAt`），文本/思考估算按汉字 `1.5 chars/token`、其余 `4 chars/token` 估算，显示 `~XX t/s` 并附呼吸小圆点。
5. **辅助元信息**：轻量角标展示 `X 轮 · Y 步`（轮数与模型步数 / 工具调用数），不喧宾夺主。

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
