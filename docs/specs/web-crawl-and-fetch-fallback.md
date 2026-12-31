# WebFetch 云端兜底、WebCrawl 多页爬虫与 Antigravity ACP 接入

Status: in-progress

## 1. 目标与分工

- **`WebFetch`（单页读取，免审批 `readOnly: true` / `needsApproval: false`）**：已知单个 URL 时使用。保留免费本地直抓优先（公网出站防护禁 localhost/内网 IP/凭证 URL）；当遇到 **403 / 4xx-5xx / 网络失败 / JS 空壳 SPA 页面** 且 `external` 模式配置了可用 `webFetch` 路由渠道时，自动按 `webFetch` 优先级回退云端（Firecrawl `/v2/scrape`、Tavily `/extract`、DeepSeek `/v1/tools/fetch`、AnySearch `/v1/extract`）。支持可选 `onlyMainContent`（默认 `true`，可传 `false` 重抓）。
  - **`≤ 24 KB` 小页直返 Markdown**：跳过二次 LLM 摘要（零额外等待、零额外 token、保真代码与表格）。
  - **`> 24 KB` 大页落盘 + 可选独立摘要模型（`20s` 短超时）**：先将完整 Markdown 存至 `cli/artifacts/`，优先使用 `设置 → 联网搜索` 中配置的 **WebFetch 摘要模型**（复用已保存模型与凭据，排除 `antigravity-acp`，支持 `测试` 按钮，本机地址绕过系统代理，零新进程、零主缓存影响）；未配置时回退当前主模型；摘要超时（`20s`）或失败时绝不丢弃页面，自动返回前 `24 KB` 干净 Markdown 与落盘路径。
  - **摘要提示词**：精简去冗并标记网页内容为不可信数据（防提示词注入）。
- **Mermaid 代码块容错（前端纯本地）**：仅在首次 `renderer.render()` 报错时执行轻量本地正则修复（补节点/边标签双引号、归一化 `<br` 标签）并重试 1 次（`< 0.1 ms`、0 token、0 缓存影响）；仍失败则退回源码 `<pre>` 并显示极简提示徽标。
- **`WebCrawl`（多页与站点地图，免审批 `needsApproval: false`）**：未知子页结构或需要一次读取多页时使用，收口为单一工具的三种 `action`：
  - `map`：仅枚举站点 URL 清单（0 正文，默认 `limit=50`，硬上限 `100`）；
  - `batch_extract`：传入 1–10 个已知 URL 并行提取正文（复用 `webCrawl` 优先级，若无 Firecrawl/Tavily 可回退 DeepSeek/AnySearch）；
  - `crawl`：有界多页抓取（默认 `limit=10` 硬上限 `25`、`maxDepth=1` 硬上限 `2`、`maxBreadth=10` 硬上限 `25` 仅 Tavily），支持 `includePaths` / `excludePaths` / `instructions` / `onlyMainContent`（默认 `true`）。
  - **只读子智能体放行（2026-12-31 裁决）**：因 `WebCrawl` 仅写应用数据目录 `cli/artifacts/` 缓存、绝不改动用户工作区，将其纳入 `Explore` 与内置只读 `worker`（`read_only: true`）的工具白名单（`EXPLORE_AGENT_ALLOWED_TOOLS`、`EXPLORE_AGENT_EMBEDDED_SEARCH_ALLOWED_TOOLS`、`EXPLORE_AGENT_DESCRIPTION_TOOL_PRIORITY` 与 `createBuiltInExploreAgentProfile`）；严格只读 `/side` 辅助会话白名单仍排除 `WebCrawl`。
  - **子运行时端口继承（2026-12-31 裁决）**：`subagent.ts` 及工作流子运行时（`script-workflow-child-runtime.ts`、`workflow-facade.ts`）必须继承父运行时 `webSearchPort`，确保子智能体调用 `WebCrawl` 与 `WebFetch` 云端兜底/专用摘要正常工作。
- **Antigravity ACP**：通过 `zcode-host` 本地 HTTP MCP **静态**注入两个不撞名原生 `search_web` / `read_url_content` 的工具：
  - `zcode_web_crawl`（复用同一 `WebSearchPort.crawl`）
  - `zcode_image_search`（复用同一 `WebSearchPort.search`，支持 `text_to_image` / `image_to_image` + `region` + 无 DeepSeek 语义兜底指引）
  建会话时按宿主能力静态冻结 `tools/list`，不随轮次或配置切换增删条目，保护 Prompt Cache。

## 2. 防打爆上下文（6 层护栏）

1. **两段式工作流**：优先 `map` 摸清目录，再 `batch_extract` / 有界 `crawl`。
2. **硬上限护栏**：校验层强制夹紧 `limit`、`maxDepth`、`maxBreadth`（免审批后防止指数级扩散烧光 credits）。
3. **源头去噪与切片**：
   - Firecrawl 强制 `formats: ["markdown"]` + `onlyMainContent`（默认 `true`）。
   - Tavily 在传入 `instructions` 时默认带上 `chunks_per_source: 2`（上限 `3`）。
4. **双层输出预算**：回灌给模型的摘要严格封顶——单页预览 `≤ 1,200` 字符、总文本 `≤ 24 KB`。
5. **完整 Markdown 落盘（应用数据目录，不污染项目仓库）**：
   - 存放于 `{dataBaseDir}/.zcode/cli/artifacts/<safeSessionId>/web-crawl/<jobId>/`（`01-<slug>.md` + `index.json`），与 `NodeToolArtifactStore` 及 `storageCatalog.ts` 的 `toolOutputs` 归类完全一致。
   - 模型通过返回的本地绝对路径用 `Read` / `Grep` 精读任意页。
6. **Host 内部轮询与取消**：Firecrawl `/v2/crawl` 由 Host 内部 2–3s 退避轮询（总超时 90s）；超时或用户中止（`AbortSignal` / `interaction/webCrawlCancel`）立即调用 `DELETE /v2/crawl/{id}` 取消云端任务，并将已完成页面照常落盘返回。

## 3. 产物清理策略（零常驻进程 / 零定时器）

1. **7 天自动懒清理**：每次 `crawl` 落盘新任务时，顺带扫描 `{dataBaseDir}/.zcode/cli/artifacts/*/web-crawl/*`，删除超过 7 天且不属于当前 `sessionId` 的旧目录。
2. **现有清理复用**：删除会话 / 批量清理归档 / 删除项目会连带删除 `cli/artifacts/<sessionId>/`；存储空间页的 `toolOutputs` 分类可统一查看与清理。
3. **手动清理按钮**：`设置 → Agent 能力 → 联网搜索` 展示爬虫产物数量与占用，并提供「立即清理」按钮调用 `IWebSearchService.clearCrawlCache()`。

## 4. 验收标准

1. `WebFetch` 与 `WebCrawl` 均设为 `readOnly: true`、`needsApproval: false`、`riskLevel: "low"`（解决 `permission/service.ts` 因 `readOnly: false && sideEffectScope !== "none"` 误弹审批确认框）；公网出站防护与显式 deny 规则保留，严格只读 `/side` 白名单仍排除 `WebCrawl`。
2. SPA 空壳 / 403 / 本地直抓失败时 `WebFetch` 按 `webFetch` 优先级回退云端。
3. `WebCrawl` 参数超限被硬夹紧；全文写盘至 `cli/artifacts/<sessionId>/web-crawl/<jobId>/`，返回模型摘要 ≤ 24 KB。
4. Firecrawl `crawl` 支持内部轮询及超时/取消主动 `DELETE`；7 天懒清理与「立即清理」按钮均生效。
5. Antigravity `zcode-host` 静态暴露 `zcode_web_crawl` 与 `zcode_image_search`，不撞名原生工具。
6. `Explore` 与只读 `worker` 工具集包含 `WebCrawl`，且所有子智能体与工作流子运行时继承父 `webSearchPort`，调用 `WebCrawl` 不报 `not configured`、`WebFetch` 可触发云端兜底与专用摘要。
