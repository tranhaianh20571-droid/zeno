# 05: Antigravity 补齐 `<in-app-browser-context>`、`selection.ts` 智能路由与 6 个紧凑 AX 浏览器工具

Status: ready-for-human
Spec: [docs/specs/antigravity-browser-and-cua-cohesion.md](../../specs/antigravity-browser-and-cua-cohesion.md)
Blocked by: 无（可立即开始，与 01、02 并行）

## 目标

打通 Antigravity（ACP）链路在 Browser Use 上的核心断链：注入 `<in-app-browser-context>` 隐形上下文、淘汰 12 个冗余单步旧 `zcode_browser_*` 工具并替换为 6 个接入 `selection.ts` 智能路由 + AX Fast Path 批处理的紧凑工具，同步对齐 Antigravity 提示词并保护 Prompt Cache。

## 关键范围

### 1. `runExternalTurn` 注入 `<in-app-browser-context>`（`apps/zcode-cli/packages/core`）
- 在 `apps/zcode-cli/packages/core/src/runtime/methods/turn.ts` 调用 `runExternalTurn` 前，对常规用户输入复用 `formatBrowserAmbientUserInput(input, options.browserAmbientContext, effectiveInputOrigin)`（与原生路径完全一致：`background_task` 仍走 `formatExternalBackgroundWakePrompt`，持久化历史与前端用户气泡仍保留原始 `displayInput`）；
- 验证右侧边栏打开页面时，Antigravity 在模型输入中收到当前 Tab 数、URL 与桌面端 Design Mode 提示。

### 2. 复用 `selection.ts` 智能路由与 6 个紧凑 AX 浏览器工具（`apps/zcode-cli/packages/adapters/src/antigravity/`）
- 将 `selectBrowserForUrl`、`selectDefaultBrowser`、`selectTabForUrl` 经合法公开模块入口复用于 `zcode-host-browser-tools.ts`（遵守架构边界，禁止跨包私有路径直引）；
- **淘汰旧 12 个单步 `zcode_browser_*` 工具名**（不再出现在 `tools/list`），替换为 6 个紧凑工具：
  1. `zcode_browser_list`（只读：列后端与默认浏览器元数据）
  2. `zcode_browser_open`（变更：走 `selectBrowserForUrl` + `selectTabForUrl` 同域原地复用防 `<webview>` 膨胀 + 自动滑出侧边栏 IAB + 返回初始 `ax` 状态；用户设 Chrome/Edge 未连接时报错停止不静默切 IAB）
  3. `zcode_browser_tabs`（`action: "list" | "activate" | "claim" | "close"`，按稳定 `tabId` 操作）
  4. `zcode_browser_ax`（直连 `BrowserControlPort` `{ method: "ax" }`，支持 `state` / `click` / `type` / `batch` 1–20 步，自动 settle + 回显状态 + JS 弹窗安全中止）
  5. `zcode_browser_screenshot`（只读：按需截图，大图像走有界图片输出，不塞巨型 base64 进文本）
  6. `zcode_browser_escape`（按需逃生舱：`click` / `scroll` / `press` / `drag` / `evaluate` / `handle_dialog`）
- 同步更新 `zcode-host-mcp-shared.ts` 与 `zcode-host-permission-policy.ts` 的只读白名单和权限分类。

### 3. Antigravity 提示词对齐与缓存保护（`apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts`）
- 移除写给 Antigravity 却不存在的 `agent.browsers` / `tab.ax` / `tab.cua` 错误引用，改为准确描述 `zcode_browser_open` / `zcode_browser_ax` / `zcode_browser_tabs` / `zcode_browser_screenshot` / `zcode_browser_escape` 与 AX Fast Path 优先规则，并加上非技术汇报约束；
- 保持 `session/resume` 逐字节复用 `systemPromptAppendOverride`，绝不改写历史会话快照。

## 验收与验证

- 更新并补齐 `@zcode/adapters` 与 `@zcode/core` 工程单测：
  - `runExternalTurn` 携带 `<in-app-browser-context>` 而持久化显示文本仍为原话；
  - `zcode-host` `tools/list` 仅含 6 个新 `zcode_browser_*` 工具（0 个已淘汰旧单步工具名）；
  - `zcode_browser_open` 对 `localhost` 命中 IAB、对 Chrome 默认未连接报明确错误、对同域名 URL 原地复用 Tab；
  - `zcode_browser_ax` 覆盖 `state` / `batch` / JS 弹窗中止；
  - `session/resume` 逐字节复用 `systemPromptAppendOverride`。
- 执行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint` 与 CLI 包测试。

## 实施记录

- **`<in-app-browser-context>` 注入**（`core/src/runtime/methods/turn.ts`）：`runExternalTurn` 的模型可见 `input` 对非 `background_task` 调用 `formatBrowserAmbientUserInput(input, options?.browserAmbientContext, effectiveInputOrigin)`（`bot:` clientId 排除 Design Mode origin）；`persistUserPrompt(displayInput)` 与聊天 UI 仍只写原话。新增 `core/tests/external-turn-ambient-browser-context.test.ts` 验证模型收到 URL/Tab 数/Design Mode 而落库文本无 ambient，且 `background_task` 仍走 `formatExternalBackgroundWakePrompt`。
- **共享 `selection` 路由**：纯函数 `selectBrowserForUrl` / `selectDefaultBrowser` / `selectTabForUrl` / `defaultBrowserPreference` / `isPreferredBrowser` 下沉至 `packages/contracts/src/interfaces/browser-control.port.ts`（从 `@zcode/contracts` 与 `@zcode/contracts/browser-control` 公开导出；用纯 URL 判断替代 `node:net.isIP`；合并进既有 port 文件而非新建 `browser-selection.ts` 以避免在 `managed: false` 的 `zcode-cli` 下触发 `unmanaged-new-file`）。`core/src/browser-client/selection.ts` 改为原签名 re-export，`browser-selection.test.ts` 原断言全绿，adapters 未新增对 core 的依赖。
- **6 个紧凑工具替换旧工具**（`zcode-host-browser-tools.ts` / `zcode-host-mcp-shared.ts`）：`tools/list` 仅返回 `zcode_browser_list`、`zcode_browser_open`、`zcode_browser_tabs`、`zcode_browser_ax`、`zcode_browser_screenshot`、`zcode_browser_escape`，旧单步工具名全部退役并移出 `ZCODE_HOST_SAFE_TOOL_NAMES`。只读白名单仅保留 `zcode_browser_list` 与 `zcode_browser_screenshot`；`open`/`tabs`/`ax`/`escape` 归变更审批（`zcode-host-permission-policy.ts` 无需改代码即按新白名单生效）。
- **提示词与 Prompt Cache**（`system-prompt-append.ts`）：新增静态 `### Browser control` 段（6 工具说明、AX Fast Path 优先、网页不走桌面 CUA、非技术汇报约束、继续禁用内置 `browser_*`/`open_browser*`），并修正 CUA 契约首条的浏览器指向；CUA 其他条目与 `systemPromptAppendOverride` 复用逻辑未改。
- **文档同步**：`docs/specs/antigravity-browser-and-cua-cohesion.md`（§2.1–2.3 精确契约）、`apps/zcode-cli/docs/design/v2/tool/00-tool-change-chain.md` 与 `tool/README.md` 已同步。
- **验证结果**：
  - `pnpm --filter @zcode/contracts build`、`core` 与 `adapters` 的 `tsc --noEmit --incremental false`：全部通过；
  - 定向 Vitest 全绿：`core` 的 `browser-selection` / `external-turn-ambient-browser-context` / `browser-client` / `external-selection-model-guards`（56 passed），`adapters` 的 `antigravity-zcode-host-browser-tools`（含权限分类、工具契约、prompt cache 复用）、`antigravity-command-shell-and-summary`、`antigravity-permission-governance`、`antigravity-intent-worker-bridge`、`antigravity-doc-edit-bridge`、`antigravity-real-payload-permission-and-mcp` 等（57 passed + 46 passed）；未跑全仓 `pnpm typecheck`（按并行约束留给主代理统一执行）。
  - `architecture:check --changed` 本次改动文件 0 违规（当前剩余 5 条 `unmanaged-new-file` 均属并行子代理在 `packages/desktop` 与 `packages/ui` 新建的文件）。
  - 范围外遗留：`packages/bootstrap/tests/antigravity-zcode-host-mcp.test.ts`（不在本票文件所有权内，未改）第 738–792、1096–1125、1174、1281 行仍引用旧 `zcode_browser_snapshot` / `zcode_browser_click`，需替换为 `zcode_browser_ax` / `zcode_browser_escape`（其中第 1125 行原断言 `zcode_browser_snapshot` 走 safe auto-allow，现在只有 `list`/`screenshot` 属 safe 白名单）。
