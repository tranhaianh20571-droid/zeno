# 独立托管联网搜索（Tavily + DeepSeek + Firecrawl + AnySearch）

Status: in-progress

## 1. 目标与边界

为 **原生 ZCode 引擎**（任意模型/中转站）和 **Antigravity ACP**（经 `zcode-host` 的 `zcode_image_search` 搜图工具）提供统一托管的多供应商联网搜索与搜图后端：

- **设置页入口**：`设置 → Agent 能力 → 联网搜索`（`id: "webSearch"`）。
- **桌面与手机边界**：桌面渲染层通过 `RemoteServiceAccess.webSearchService` 访问 Host `IWebSearchService`；手机远控对话仍通过桌面 Host 的 `interaction/*` 内部 RPC 使用已配置搜索/搜图/爬虫能力，**不**把 `ServiceChannels.WebSearch` 放进手机 allowlist，防止明文 API Key 下发至远端手机。
- **零新常驻进程 / 零后台轮询**：全部走 Host 侧 Node `fetch`（复用 Zeno 代理优先级 `Zeno > env > OS`），不开 `setInterval` 轮询额度。
- **密钥安全**：API Key 复用 `ApiKeyInput`，仅保存于 Host 设置并在桌面本机内存编辑；绝不写 `localStorage`、绝不落日志、绝不把本地图片 base64 写入历史或日志。

## 2. 供应商折叠密钥池 + 两层优先级路由（v4.4.1）

### 2.1 供应商（共享 Key 池，每家一张折叠卡）

| 供应商 | 基础地址（官方固定） | 搜索能力 | `advanced` 深度行为 | 条数上限 | 额度查询（10 分钟缓存） |
| --- | --- | --- | --- | --- | --- |
| **Tavily** | `https://api.tavily.com` | 文本 + 文搜图（`include_images` + `include_usage`） | `search_depth: "advanced"`（2 credits） | `1–20` | `GET /usage` + 本地扣减 |
| **DeepSeek** | `https://api.deepseek.com` | 文本 + 文搜图 + **精确图搜图**（`region`） | `need_content: true`（`basic` 为 `false`） | `1–50` | `GET /user/balance`（CNY/USD） |
| **Firecrawl** | `https://api.firecrawl.dev` | 文本 + 文搜图（`sources: ["images"]`） | 叠加 `scrapeOptions`（`markdown` + `onlyMainContent: true`） | `1–100`（每 10 条 2 credits） | `GET /v2/team/credit-usage` |
| **AnySearch** | `https://api.anysearch.com` | 文本（Key 选填，匿名 IP 免费额度） | 不支持（`advanced` 时跳过，仅在三家全不可用时兜底） | **`1–10`**（适配器硬夹紧） | 本机计数 + 控制台链接 |

### 2.2 两层优先级（供应商排序 + 供应商内多 Key 排序）
1. **供应商内 Key 排序**：展开某供应商折叠卡后，列表从上到下即为该供应商内 Key 的尝试顺序；支持 `↑`/`↓` 排序、单 Key 余额、冷却状态/「恢复」、测试、编辑、启用开关与删除；折叠头行汇总总余额与可用 Key 数。
2. **四组能力优先级（按供应商排序，每组最多 2–4 行）**：
   - **`textSearch`**（最多 4 行）：AnySearch / Tavily / DeepSeek / Firecrawl
   - **`imageSearch`**（最多 3 行）：Tavily / DeepSeek / Firecrawl
   - **`webFetch`**（最多 4 行）：Firecrawl / Tavily / DeepSeek / AnySearch
   - **`webCrawl`**（最多 2 行，`map`/`crawl` 仅 Firecrawl / Tavily；`batch_extract` 仍可兜底 DeepSeek / AnySearch）
3. **`search_depth: "advanced"` 能力优先路由**：优先跳过 AnySearch，依次尝试 Tavily / DeepSeek / Firecrawl（按 `textSearch` 供应商顺序）；仅当三家全未配置或全冷却时，允许回退健康 AnySearch 并标注 `searchDepthApplied: "basic"`。
4. **旧版兼容**：`v4.4.0` 的平铺 `channels` 与 `routing` 自动迁移为供应商内顺序 + `providerRouting`，不丢任何 Key 与开关。

### 2.3 默认参数设置（User-configurable）
- `maxResults`：`1–10`（默认 `8`，适配 AnySearch 上限与 Firecrawl 2-credit 档位）。
- `searchDepth`：`"basic" | "advanced"`（默认 `"basic"`）。
- `snippetChars`：`600 | 1200 | 2400`（默认 **`1,200`** 字符，兼顾中文细节与防噪音）。

### 2.3 图搜图两档分工（绝不静默偷换）
1. **精确像素级图搜图**（存在可用 DeepSeek 渠道时）：调用 `POST /v1/tools/search`（`type: "image_to_image"`，`image: { url }` 或无 data-URI 前缀 `{ base64 }`，可选 `region` 0–1 裁剪框与辅助 `query`），返回 `matchMode: "visual_exact"`。
2. **语义兜底指引**（无可用 DeepSeek 渠道或全部冷却时）：不在 Host 暗中另调视觉模型；直接返回 `handled: false, reason/errorCode: "no_visual_search_provider", suggestedFallback: "vision_then_text_search"` 与明确指引，让当前多模态主模型先识别图中主体/文字/品牌/风格，再改调 `mode: "text_to_image"` 或 `text` 搜索，并向用户如实说明这是语义近似而非精确同图溯源。

### 2.4 自动冷却熔断
状态持久化至 `{dataBaseDir}/.zcode/v2/web-search-state.json`（零密钥）：
- AnySearch `402` → 冷却至下一 UTC `00:00`；
- Tavily `432`/`433`、DeepSeek `402`、Firecrawl `402`、或刷新余额 `<= 0` → 冷却 `6h`（刷新确认恢复余额或手动点「恢复」解除）；
- 任意渠道 `429` → 按 `Retry-After` 头，缺省 `60s`；
- 任意渠道 `401`/`403` → `auth_invalid`（`24h` / 改 Key 或手动「恢复」立即解除）；
- 用户取消（`AbortSignal`）或超时不静默重试下一渠道，避免误烧额外额度。

## 3. 图片呈现与防盗链
- 结果结构同时保存 `previewUrl`（临时预览图，如 DeepSeek 约 7 天过期链）与 `imageUrl`（原图 URL）及 `sourceUrl`（来源页）、`title`、`description`、`width`、`height`。
- UI 渲染使用 `referrerPolicy="no-referrer"`、`loading="lazy"`、`decoding="async"`，加载顺序 `previewUrl` → `imageUrl` → 标题与源站链接兜底卡，不展示碎图图标。

## 4. 预算、记忆、子智能体继承与提示词兼容
- `WebSearch` 输出预算：`maxInlineBytes = 24_000`、`maxModelBytes / maxOutputBytes = 32_000`、单条摘要默认 `1,200` 字符（设置页可选 `600 / 1200 / 2400`）、默认条数 `8`（`1–10`）、默认 `search_depth: "basic"`（`advanced` 跳过 AnySearch 并开启 Tavily/DeepSeek/Firecrawl 深度正文）；`include_raw_content` 保持 `false`（整页正文交由 `WebFetch` / `WebCrawl` 落盘）。
- **子智能体与工作流子运行时继承 `webSearchPort`（2026-12-31 裁决）**：
  - 核心子代理派生入口（`apps/zcode-cli/packages/core/src/runtime/methods/subagent.ts`，覆盖 `worker`、只读 `worker`、`general-purpose`、`Explore` 与自定义 profile）以及两处工作流子运行时入口（`apps/zcode-cli/packages/bootstrap/src/app/script-workflow-child-runtime.ts`、`workflow-facade.ts`）**必须统一透传父运行时的 `webSearchPort`**。
  - 透传后，所有子智能体在第三方/中转模型下均可见并可执行 `WebSearch`（文本 + 搜图），`WebCrawl` 不再因缺少端口报错，`WebFetch` 同步获得云端反爬兜底与专用摘要模型能力，且统一共享主进程冷却熔断与密钥池状态。
- `CLAUDE_MEM_MEMORY_PROMPT`（原生 ZCode 与 Antigravity 共用）保持逐字节静态，同时兼容仅启动时间线注入与 `semanticInjectEnabled` 每轮 `<system-reminder>` 注入；不随开关切换文本，保住 Prompt Cache。
- 工具描述与 `system-prompt-append.ts` 保持静态短句风格（不拼入 Key / 优先级 / 冷却状态）。

## 5. 验收标准
1. 桌面端 `设置 → Agent 能力 → 联网搜索` 不再出现「当前环境暂不支持托管联网搜索。」，手机远控仍可正常通过桌面 Host 搜图/搜索/爬取且不收到明文 Key。
2. 4 家共享 Key 池与 4 组独立优先级可用，旧版 `channels` 自动兼容迁移。
3. Tavily 实测通过 `/usage`、带图 `/search`（`include_images` + `include_usage`）、`/extract`、`/map`。
4. DeepSeek 缺失时图搜图返回结构化 `vision_then_text_search` 指引；存在时走精确 `image_to_image` + `region`。
5. `web-search-state.json` 不包含任何明文 API Key。
6. `worker`、`worker (read_only)`、`general-purpose`、`Explore` 及工作流子运行时均收到父运行时的 `webSearchPort`，在非原生搜索模型下可正常暴露并调用托管 `WebSearch` / `WebCrawl` / `WebFetch` 云端兜底。
