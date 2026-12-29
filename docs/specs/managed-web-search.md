# 独立托管联网搜索（Tavily + AnySearch 多 Key 优先级与冷却熔断）

Status: in-progress

## 1. 目标与边界

为 **原生 ZCode 引擎**（DeepSeek / GPT 等 OpenAI 兼容中转站或任意模型）提供独立的托管 `WebSearch` 后端，与「模型配置」完全解耦：

- **设置页入口**：`设置 → Agent 能力 → 联网搜索`（`id: "webSearch"`，紧邻「图片生成」）。
- **Antigravity 边界**：`agy` 账号有额度即原生支持 `search_web`，保持不变（不额外挂载 `zcode_web_search` 占工具 schema）。
- **零新常驻进程 / 零后台轮询**：全部走 Host 侧 Node `fetch`（复用 Zeno 代理优先级 `Zeno settings > env > OS system proxy`），**不开 `setInterval` 后台轮询额度**。
- **密钥安全**：API Key 复用 `ApiKeyInput`（默认小圆点、点眼睛看明文，仅在桌面本机 React 组件内存态编辑），绝不写 `localStorage`、绝不落日志。

## 2. 产品规则

### 2.1 顶层模式切换
- **`native`（跟随模型原生，默认）**：沿用模型供应商原生 `WebSearch`，界面**隐藏**下方所有渠道配置，保持清爽。
- **`external`（外部搜索：Tavily / AnySearch）**：选中后展开有序渠道列表、优先级按钮、额度/冷却状态、测试按钮与可选开关「外部渠道全不可用时回退模型原生」（默认 `true`）。

### 2.2 有序渠道列表（支持多 Key 与优先级）
每个渠道条目：`id`、`provider`（`"tavily" | "anysearch"`）、`label`、`apiKey`、`enabled`。列表从上到下即优先级顺序，支持 `↑` / `↓` 调整、单条启用/停用、编辑、删除、测试。

| 供应商 | 搜索接口 | 额度查询 | 特点 |
| --- | --- | --- | --- |
| **Tavily** | `POST https://api.tavily.com/search` | `GET https://api.tavily.com/usage`（限频 10 次 / 10 分钟；Host 做 **10 分钟内存缓存** + 每次搜索返回 `usage.credits` 本地扣减） | 支持多账号 Key 排序轮用；保留 `title`、`url`、`content`、`score`、`published_date`、`search_depth` |
| **AnySearch** | `POST https://api.anysearch.com/v1/search` | 上游无公开余额 REST 接口（仅 `anysearch.com/console` 网页可见）；UI 诚实显示 **本机已用次数 + 状态标签** | `apiKey` 可选（留空匿名走 IP 免费额度）；同账号多 Key 共享配额 |

### 2.3 自动冷却熔断（避免每次先报错）
Host 维护各渠道冷却表（持久化到 `{dataBaseDir}/.zcode/v2/web-search-state.json`，零密钥仅存非敏感冷却截止时间与本机计数）：

| 触发条件 | 冷却策略 | 恢复方式 |
| --- | --- | --- |
| AnySearch `402`（`daily_free_quota_exhausted`） | 冷却至下一个 **UTC `00:00`** | 到点自动恢复，或手动点「恢复」 |
| Tavily `432` / `433` 或 `/usage` 返回 `remaining <= 0` | 冷却 **6 小时** | 刷新额度发现有余额 / 手动点「恢复」 / 到点自动恢复 |
| 任意渠道 `429` 限流 | 优先 `Retry-After` 头，缺省 **60 秒** | 到点自动恢复 |
| 任意渠道 `401` / `403` 鉴权失败 | 标记 `auth_invalid` 暂停（最长 24 小时） | 修改该渠道 Key 或手动点「恢复」立即解除 |

- 搜索执行按列表顺序跳过 `disabled` 或仍在冷却中的渠道；若某渠道在请求中触发上述错误，立刻写入冷却并自动尝试下一个可用渠道。
- 用户取消（`AbortSignal`）或网络超时不触发静默重发或冷却误伤。

## 3. 架构与接口

- `packages/shared/src/webSearch.ts`：配置/渠道/结果/额度/冷却状态 Zod schema 与公开类型。
- `packages/services/src/web-search/`：`IWebSearchService`（`getConfig`、`updateConfig`、`search`、`testProvider`、`refreshUsage`、`clearCooldown`）与 Tavily / AnySearch 适配器、冷却状态管理。
- 反向 RPC：`interaction/webSearch`（沿用 `interaction/imageGenerate` 模式，由 `zcodeAgentService.ts` 分发至 `webSearchService`）。
- CLI：`apps/zcode-cli/packages/core/src/tool/handlers/websearch.ts` 优先检查 `context.webSearchPort`；若外部模式启用且返回结果直接映射到原 `WebSearchOutput`（保留原有 UI 卡片、`Sources:` 与 `webSearchBudget`）；未启用或需回退时无缝走原 `supportsNativeWebSearch` 逻辑。
- UI：`packages/ui/src/settings/web-search/`（简洁分段开关、有序卡片、紧凑徽标与 tooltip，拒绝密密麻麻小字）。

## 4. 验收标准

1. 默认 `native` 模式隐藏渠道配置；切 `external` 展开有序列表，可新增多条 Tavily 与 AnySearch（含匿名无 Key）、调整 `↑`/`↓` 优先级。
2. Tavily 额度查询走 10 分钟缓存且响应 `usage.credits` 本地递减；AnySearch 诚实显示本机已用次数与控制台提示。
3. 模拟 `402` / `432` / `429` / `401` 时自动记录冷却并立刻切换下一个健康渠道，后续搜索直接跳过冷却渠道。
4. 取消/超时不盲目重发；API Key 不落日志与 `localStorage`。
