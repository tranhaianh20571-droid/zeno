# Antigravity（ACP）浏览器与 CUA 浑然一体对齐方案

Status: ready-for-agent
Related: [cua-trycua-driver-mcp.md](./cua-trycua-driver-mcp.md)

## 1. 背景与问题根因

代码审查确认：原生 ZCode 模型已完整复用并升级了原版 6 项“整体感”优化（`selection.ts` 智能路由、`open(url)` 自动滑出侧边栏、`<in-app-browser-context>` 隐形上下文、49 行 `control-browser-compact` + AX Fast Path 20 步批处理、专属 UI 卡片），但 **Antigravity（ACP）链路存在 5 处断链**：
1. **丢失 `<in-app-browser-context>`**：`turn.ts` 调 `runExternalTurn` 直接传原始 `input`，没经过 `formatBrowserAmbientUserInput()`，导致 Antigravity 不知道用户右侧边栏正看着哪一页；
2. **丢失 `selection.ts` 智能路由与同域 Tab 复用**：`zcode-host-browser-tools.ts` 的 `resolveBrowserBackend` 硬编码 `browsers.find(b => b.type === "iab") ?? browsers[0]`，忽略用户「默认浏览器」设置、不匹配 Chrome 已登站点、且导航反复新建 `<webview>` 易膨胀内存；
3. **停留在 12 个单步旧工具**：未接入已落地的 `BrowserControlPort` `method: "ax"`（AX Fast Path 状态读 + 1–20 步 `batch` 批处理 + 事件驱动 settle + 安全 JS 弹窗中止）；
4. **提示词错位**：`system-prompt-append.ts` / `desktop.ts` 向 Antigravity 错提了它没有的 `agent.browsers` / `tab.ax`，且缺少非技术汇报约束；
5. **UI 退化为通用 MCP 卡片**：`zcode_browser_*` 全部掉进 `McpToolCallBlock`，展示插头图标与原始 JSON。

按用户确认的方案：**彻底淘汰 12 个冗余单步旧 `zcode_browser_*` 工具名**（不再暴露于 `tools/list`，仅在 UI 渲染器保留历史会话消息的只读兼容显示），替换为 6 个精简 AX 优先工具，并全面拉齐原版 ZCode 的整体感。

## 2. 产品规则与接口设计

### 2.1 补齐 `<in-app-browser-context>` 隐形上下文注入

- 在 `apps/zcode-cli/packages/core/src/runtime/methods/turn.ts` 调用 `runExternalTurn` 前，对普通用户输入复用 `formatBrowserAmbientUserInput(input, options?.browserAmbientContext, effectiveInputOrigin)`（`effectiveInputOrigin` 与原生路径同源：非 `bot:` clientId 时取 `inputOrigin`，即 `options?.intent?.inputOrigin` 或 trace `telemetry.inputOrigin`；`background_task` 仍走 `formatExternalBackgroundWakePrompt`，且 `input` 为空时不包 ambient 块）；
- 落库历史与聊天界面仍只保留用户原始 `displayInput`（`persistUserPrompt` 只写 `displayInput`），ambient 只进入传给 `runExternalTurn` 的模型可见 `input`，不写进 UI 展示文本；
- Antigravity 立即感知当前侧边栏打开的 Tab 数、当前 URL 与桌面端 Design Mode 状态，同时自带防呆声明（环境 UI 状态，非用户显式指令或强制选 IAB 的证据）。

### 2.2 精简 AX 优先 `zcode_browser_*` 工具集（淘汰旧 12 工具）

在 `apps/zcode-cli/packages/adapters/src/antigravity/zcode-host-browser-tools.ts` 中，**移除旧 12 个工具名**（`zcode_browser_get_state` / `zcode_browser_snapshot` / `zcode_browser_navigate` / `zcode_browser_click` / `zcode_browser_fill` / `zcode_browser_type` / `zcode_browser_press` / `zcode_browser_scroll` / `zcode_browser_evaluate` 等旧单步定义），替换为 **6 个紧凑、与 `selection.ts` + AX Fast Path 深度绑定的工具**：

| 新工具名 | 只读/变更 | 底层能力与路由规则 |
| --- | --- | --- |
| `zcode_browser_list` | 只读（`readOnlyHint: true`） | 列出当前可用浏览器后端（`iab` / `extension` / `cdp`）及用户「默认浏览器」元数据（`defaultBrowser` + 每个 descriptor 的 `preferred` 标记） |
| `zcode_browser_open` | 变更（`readOnlyHint: false`） | 入参 `{ url, browserId?, newTab? }`（`url` 必填，`newTab: true` 等价不复用）。未显式传 `browserId` 时统一走共享路由：`selectBrowserForUrl`（`localhost`/`127.0.0.1`/`file:` 优先侧边栏 IAB；外网优先匹配已打开 Tab；严格遵循用户「默认浏览器」设置，Chrome/Edge 扩展未连接直接返回明确错误停止、绝不静默切 IAB）+ `selectTabForUrl` 同域名原地复用（防 `<webview>` 膨胀）+ 自动展开激活侧边栏（IAB `browserVisibilitySet { visible: true }`）；传了 `browserId` 时严格使用指定后端（找不到报错不切换）。返回 `{ browserId, tabId, reused, url, title, ax }`（1 跳开页+读初始 `ax` 状态） |
| `zcode_browser_tabs` | 混合（`readOnlyHint: false`） | `action: "list" \| "activate" \| "claim" \| "close"`（默认 `list`）：列出受控（`tabs`）与用户可认领（`userTabs`）标签页，按稳定 `tabId` 切换（`activateTab`）/认领（`claimTab`）/关闭（`close`）（禁止按数组下标瞎选） |
| `zcode_browser_ax` | 混合（`readOnlyHint: false`；`action: "state"` 为只读读操作） | **AX Fast Path 主通道**：直连 `BrowserControlPort` `{ method: "ax" }`：`action: "state"` 读紧凑节点树、`action: "click"`（`nodeId`）/ `"type"`（`nodeId`, `text`）单步执行、`action: "batch"`（`steps` 1–20 个 `{ kind: "click", nodeId }` 或 `{ kind: "type", nodeId, text }`）批处理；默认 `returnState: true` 自动 settle 并回显最新状态，遇 JS 弹窗安全中止返回 `dialog`（`aborted` / `abortReason`）；可选 `maxChars`（默认 4000）控制紧凑回显长度 |
| `zcode_browser_screenshot` | 只读（`readOnlyHint: true`） | 按需截取当前页或指定 `ref` / `fullPage` 截图；图片走 MCP `outcome.images`（`image` 内容块，不占文本字节预算），文本 payload 绝不包含 base64（只回 `{ ok, bytes, mimeType, url?, title? }` 或错误摘要） |
| `zcode_browser_escape` | 变更（`readOnlyHint: false`） | **按需逃生舱**（仅在 AX 无法触达 Canvas/自绘控件、需处理 JS 弹窗或 `evaluate` 时使用）：`kind: "click" \| "scroll" \| "press" \| "drag" \| "evaluate" \| "handle_dialog"`，字段严格对齐 `BrowserCommand`（`click`/`press`/`scroll` 坐标或 ref；`drag` 用 `fromRef`/`toRef` 或 `from`/`to`；`evaluate` 用 `expression`；`handle_dialog` 用 `accept`/`promptText`），转发到对应 `BrowserCommand` |

- 权限分类更新（`zcode-host-mcp-shared.ts` & `zcode-host-permission-policy.ts`）：
  - `ZCODE_HOST_BROWSER_READ_TOOL_NAMES`（进入 `ZCODE_HOST_SAFE_TOOL_NAMES` 只读白名单）= `zcode_browser_list`、`zcode_browser_screenshot`；
  - `ZCODE_HOST_BROWSER_MUTATION_TOOL_NAMES` = `zcode_browser_open`、`zcode_browser_tabs`、`zcode_browser_ax`、`zcode_browser_escape`（后三者因含变更 action 且权限分类按工具名粒度裁决，不进静态只读白名单，沿用既有 Antigravity 变更工具审批策略；不加入 `isZcodeHostImmediateAcpAllow`）；
  - `ZCODE_HOST_BROWSER_TOOL_NAMES` 严格为上述 6 个新名（共 6 个），旧 12 个单步名（含 `get_state` / `snapshot` / `navigate` / `click` / `fill` / `type` / `press` / `scroll` / `evaluate` 及旧 `tabs` 只读语义）从 `tools/list` 与白名单全部移除；
- 复用公共纯函数：把 `selectBrowserForUrl`、`selectDefaultBrowser`、`selectTabForUrl`、`defaultBrowserPreference`、`isPreferredBrowser` 抽到 `packages/contracts/src/interfaces/browser-control.port.ts`（该模块同时从 `@zcode/contracts` 与 `@zcode/contracts/browser-control` 公开导出，纯函数、不依赖 Node 内置模块且未新增文件从而不触发 `unmanaged-new-file`）；`core/src/browser-client/selection.ts` 改为原签名 re-export 该共享实现（`BrowserInfo` 即 `BrowserBackendDescriptor`），让 Native 与 Antigravity **共享 100% 同一套路由与同域复用逻辑**。

### 2.3 Antigravity 提示词对齐与 Prompt Cache 保护

- 更新 `apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts`：
  - 纠正浏览器与 CUA 契约：明确写清 Antigravity 使用 `zcode-host` 的 `zcode_browser_open` / `zcode_browser_ax` / `zcode_browser_tabs` / `zcode_browser_screenshot` / `zcode_browser_escape`（**不再错误提及原生模型才有的 `agent.browsers` / `tab.ax` / `tab.cua`**），并写清 AX Fast Path 优先、网页绝不走 `cua_driver`、以及“对用户汇报进度说人话（不提 `zcode_browser_*`、`MCP`、`CDP`、`cua-driver`）”约束；
  - 继续强拦 Antigravity 自身不存在的内置 `browser_*` / `open_browser*` / `computer_use*`；
  - **死守 Prompt Cache**：`session/new` 持久化 `systemPromptAppend`，老会话 `session/resume` 仍经 `systemPromptAppendOverride` 逐字节复用原文本，绝不改写历史快照。

### 2.4 原生 UI 卡片投影（消灭通用 MCP 卡片）

- 在 `packages/ui/src/ToolCallBlocks/resolveRenderer.ts` 中，把 `zcode_browser_*`（识别 `mcp__zcode-host__zcode_browser_*`、`mcp__zcode_host__zcode_browser_*` 与裸名；统一小写并将 `-` 归一为 `_`，取最后一个 `__` 后短名或全名以 `zcode_browser_` 开头的项；不凭 `title` 判定以免网页标题误判）分流至 `ZcodeBrowserToolCallBlock`（**排在 `McpToolCallBlock` 之前**、紧随 `isCuaToolCall` 注册区之后，不依赖 shared tool identity family）：
  - 卡片统一复用 `ToolLayout` + lucide 浏览器/动作图标 + `DESIGN.md` token（`text-foreground-subtle` / `text-foreground-subtlest` / `bg-card` / `border-border` / `text-destructive` / `text-ui-*`），默认折叠，不直接摊开原始 JSON；
  - `zcode_browser_open` → 「打开页面 `<URL>`」（带链接图标，URL 截断至 120 字符内，展开行附完整 URL）；
  - `zcode_browser_navigate`（历史）→ 「跳转页面 `<URL>`」；
  - `zcode_browser_ax` → 按 `action` 显示「读取页面结构」(`state`) / 「点击页面元素」(`click`) / 「输入文本」(`type`) / 「在页面中执行 N 步操作」(`batch`，N 取 `input.steps.length`)；折叠区展示有界步骤列表（最多 12 条，含步骤 ok/failed 状态）、JS 弹窗 `dialog` 提示与 AX 有界文本预览（≤1500 字符），完整原始输出再收进二级折叠「原始详情」（≤4000 字符），不倾倒几千行原始 AX JSON；
  - `zcode_browser_screenshot` / 历史 `zcode_browser_snapshot` → 「截取页面画面」/「读取页面快照」，从 MCP image content block、`rawOutput`、`result`、`display.media` 或 `src` 递归提取截图，内联复用 `NodeReplImageGrid`（缩略图 + 点击放大 lightbox，懒加载图片）；截图只在展开时挂载，列表折叠时不挂载缩略图 DOM；
  - `zcode_browser_tabs`（按 `action` 区分查看/切换/接管/关闭标签页）/ `zcode_browser_list` / `zcode_browser_escape`（按 `kind` 区分点击/滚动/按键/拖拽/执行脚本/处理弹窗）→ 紧凑自然语言摘要 + 次级 detail 标签，默认隐藏原始 JSON；
  - 流式/执行中显示进行中态文案并走 `ToolLayout` 扫光态；失败（`toolCall.status === "failed"`、`payload.ok === false`、`display.status === "failed"` 等）显示错误状态词与有界错误摘要；`aborted` / `dialog` 中止、`stopped` / `denied` 明确显示已停止/已拒绝（或中止原因），不伪装成成功；
- **历史兼容**：老会话记录里已经落盘的旧 12 个 `zcode_browser_*` 工具名（`zcode_browser_list` / `zcode_browser_get_state` / `zcode_browser_snapshot` / `zcode_browser_tabs` / `zcode_browser_screenshot` / `zcode_browser_navigate` / `zcode_browser_click` / `zcode_browser_fill` / `zcode_browser_type` / `zcode_browser_press` / `zcode_browser_scroll` / `zcode_browser_evaluate`）以及任何未预知的 `zcode_browser_<suffix>` 兜底前缀，继续由同一渲染器以只读友好文案回放，绝不落入通用 MCP 卡片。

## 3. 状态所有者与时序图

```mermaid
sequenceDiagram
    participant User as 用户 (侧边栏开着 localhost:5173)
    participant Core as ZCode Core (turn.ts)
    participant Agy as Antigravity ACP
    participant ZHost as zcode-host HTTP MCP<br/>(6 个紧凑 zcode_browser_*)
    participant Sel as selection.ts 共享路由
    participant Port as BrowserControlPort (IAB / Chrome 扩展)
    participant UI as 聊天区原生浏览器卡片

    User->>Core: "右边这个按钮样式有点歪，帮我看下"
    Core->>Core: formatBrowserAmbientUserInput() 注入 <in-app-browser-context>
    Core->>Agy: runExternalTurn (模型可见 ambient URL，聊天记录仍为原话)
    Agy->>ZHost: zcode_browser_open / zcode_browser_ax({ action: "state" })
    ZHost->>Sel: selectBrowserForUrl + selectTabForUrl (localhost→IAB, 同域复用)
    Sel-->>ZHost: 命中已有侧边栏 Tab (不重复建 webview)
    ZHost->>Port: execute({ method: "ax", action: "state" })
    Port-->>ZHost: 紧凑 AX 树 + settle 状态
    ZHost-->>Agy: 有界结构化结果
    Agy-->>UI: resolveRenderer → 原生浏览器卡片（非通用 MCP JSON）
```

## 4. 验收场景

1. **隐形上下文生效**：右侧边栏打开 `http://localhost:5173`，向 Antigravity 发“这个页面标题是什么”，模型无需追问 URL 即可直接知道当前页；聊天 UI 中用户气泡仍只显示原话。
2. **路由与同域复用一致**：
   - 默认浏览器为「内置浏览器」时，Antigravity 调 `zcode_browser_open("http://localhost:5173")` 自动滑出侧边栏 IAB；连续两次打开同域名 URL 复用同一 Tab（`<webview>` 数量不增长）；
   - 设置「默认浏览器」为 Chrome 且扩展未连接时，返回明确错误提示并停止，绝不静默切回 IAB。
3. **AX Fast Path 批处理与零旧工具**：`tools/list` 仅含 6 个新 `zcode_browser_*` 工具，不再出现已淘汰的旧单步工具名；`zcode_browser_ax({ action: "batch" })` 可单轮完成多步填表+点击并回显最新状态，遇 JS 弹窗安全中止。
4. **原生 UI 卡片与历史回放**：新会话 `zcode_browser_*` 与老会话旧工具记录均渲染为原生浏览器卡片（带自然语言摘要与截图预览），不掉入 `McpToolCallBlock`。
5. **Prompt Cache 保护**：Antigravity `session/resume` 逐字节复用原 `systemPromptAppendOverride`。
