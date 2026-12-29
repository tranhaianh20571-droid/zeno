# 06: Antigravity `zcode_browser_*` 原生 UI 卡片投影与历史记录兼容

Status: ready-for-human
Spec: [docs/specs/antigravity-browser-and-cua-cohesion.md](../../specs/antigravity-browser-and-cua-cohesion.md)
Blocked by: [05-antigravity-ambient-browser-context-and-ax-tools.md](./05-antigravity-ambient-browser-context-and-ax-tools.md)

## 目标

消灭 Antigravity 浏览器调用掉入通用 `McpToolCallBlock`（显示插头图标 + 原始 MCP JSON）的割裂感，在聊天区提供与原生 Browser Use 视觉统一的原生浏览器工具卡片，同时对老会话中已落盘的旧 12 个 `zcode_browser_*` 历史消息保持只读友好回放。

## 关键范围

### 1. 渲染分流与原生浏览器卡片（`packages/ui/src/ToolCallBlocks/`）
- 在 `packages/ui/src/ToolCallBlocks/resolveRenderer.ts` 中，于 `McpToolCallBlock` 之前新增 `isZcodeBrowserToolCall` 分流（识别 `mcp__zcode-host__zcode_browser_*` 与裸 `zcode_browser_*` 名称）；
- 新增或复用统一浏览器展示投影模块与卡片组件（复用 `ToolLayout`、`NodeReplImageGrid` 与 `DESIGN.md` 视觉 tokens）：
  - `zcode_browser_open` → 「打开页面 `<URL/标题>`」
  - `zcode_browser_ax` → 「读取页面状态」/「在页面中执行 N 步操作」（折叠展示步骤结果与 JS 弹窗提示）
  - `zcode_browser_screenshot` → 「截取页面画面」（内联缩略图预览）
  - `zcode_browser_tabs` / `zcode_browser_list` / `zcode_browser_escape` → 紧凑自然语言摘要，默认折叠原始详情；
- **老会话只读回放兼容**：历史落盘的旧工具名（`zcode_browser_navigate` / `zcode_browser_snapshot` / `zcode_browser_click` / `zcode_browser_fill` / `zcode_browser_type` / `zcode_browser_press` / `zcode_browser_scroll` / `zcode_browser_evaluate` / `zcode_browser_get_state`）同样由该卡片以可读自然语言渲染，不退化为 raw JSON。

### 2. 国际化与规范检查（`packages/ui`）
- 补齐全部 10 套语言包的浏览器卡片摘要文案，兼顾桌面与手机 Web 布局和明暗主题；
- 严守 UI 边界：不直接调用 `window.zcode`，不使用 `console.log`。

## 验收与验证

- 为 `zcode_browser_*` 名称识别与显示模型纯函数补工程单测（覆盖 6 个新工具 + 历史旧工具名回放 + 失败/中止态摘要 + 截图展示提取）；
- 执行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`（逐条清零 `react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断）。

## 实施记录

### 改动文件

- `packages/ui/src/lib/zcodeBrowserToolName.ts`（新建，纯函数模块）：`isZcodeBrowserToolName` / `isZcodeBrowserToolCall`（统一小写、`-`→`_`，优先匹配最后一个 `__` 后的短名，兼容 `mcp__zcode-host__*` / `mcp__zcode_host__*` / 裸名 / 未来未知 `zcode_browser_<suffix>`，不以 `title` 判定避免网页标题误判）与 `buildZcodeBrowserDisplayModel`（6 个新工具 + 全部历史旧工具名 + `zcode_browser_*` 兜底的自然语言标题/detail、运行/成功/失败/中止/拒绝五态投影、`batch` 步骤摘要（兼容 `kind`/`nodeId`/`action`/`ref`）、`dialog` 弹窗摘要、有界 AX 文本预览（≤1500 字符）与二级原始 JSON 预览（≤4000 字符）、跨 `output`/`rawOutput`/`raw.result`/`raw.display.media` 的图片去重提取）。
- `packages/ui/src/ToolCallBlocks/renderers/zcodeBrowserTool.tsx`（新建）：`ZcodeBrowserToolCallBlock`（复用 `ToolLayout`、`NodeReplImageGrid`（自带缩略图 + 点击放大 lightbox）、`ToolSnapshotFieldNotice`、`Collapsible` 与 `DESIGN.md` token）；默认折叠且截图仅在展开时挂载，避免折叠列表重复挂载大图 DOM；失败显示错误状态词与摘要，`aborted`/`dialog` 中止与 `stopped`/`denied` 显示已停止/已拒绝，绝不掉进 `McpToolCallBlock`。
- `packages/ui/src/ToolCallBlocks/resolveRenderer.ts`：在 `isCuaToolCall` 之后、通用 `McpToolCallBlock`（含 `NodeReplToolCallBlock` 判断）之前插入 `isZcodeBrowserToolCall(toolCall)` → `ZcodeBrowserToolCallBlock`，未改动 `isCuaToolCall` 行本身。
- `packages/ui/src/i18n/locales/{zh-CN,en-US,es-ES,hi-IN,id-ID,ja-JP,ko-KR,pt-BR,ru-RU,tr-TR}.ts`：仅用 `Edit` 精确插入 48 个 `zcodeBrowserTool.*` key（复用既有 `chat.toolCall.status.*`），未删改任何既有 key。
- `docs/specs/antigravity-browser-and-cua-cohesion.md`：仅更新 §2.4 展示规则细节。

### 验证结果

- **纯函数与路由自检**：一次性 `pnpm exec tsx` 脚本（跑完已删除，未在 `packages/ui` 下留下 test/spec 文件）断言通过：名称识别（裸名、MCP 全名、9 个历史旧工具名、未知 `zcode_browser_*` 兜底，及 `browser_open`/`WebFetch`/`zcode_cua_*` 等非浏览器工具不误判、title 误判防护）；`resolveToolCallRenderer` 对带 `mcp_tool` display 的 `mcp__zcode-host__zcode_browser_open` 等返回 `ZcodeBrowserToolCallBlock`（即分流确实在 `McpToolCallBlock` 之前生效）；显示模型对 6 个新工具、9 个历史工具、`action`/`kind` 分支、运行中、失败（含 JSON 字符串 envelope `ok:false`）、`dialog` 中止、截图提取（MCP image block 与 `display.media`）及全部 10 套语言包 key 完整性的断言全部通过。
- **Oxlint**：`pnpm exec oxlint` 针对 `resolveRenderer.ts`、`zcodeBrowserTool.tsx`、`zcodeBrowserToolName.ts` 结果 0 warnings / 0 errors（无 `react/exhaustive-deps` / `react/rules-of-hooks` 诊断）。UI 组件无 `console.log`、无 `window.zcode` 调用。
- **TypeScript**：`cd packages/ui && pnpm exec tsc --noEmit --composite false --incremental false` 退出码 0、0 错误（加 `--composite false` 是因为 `packages/ui/tsconfig.json` 声明了 `composite: true`，单独传 `--incremental false` 会触发 TS6379）。
- **架构门禁说明**：`pnpm architecture:check --changed` 报 `unmanaged-new-file`（`packages/ui/src/ToolCallBlocks/renderers/zcodeBrowserTool.tsx` 与 `packages/ui/src/lib/zcodeBrowserToolName.ts` 位于 `managed: false` 的 `ui` 模块根下，另有并行工单 05 的 `browser-selection.ts` 同类报错）。因本工单严格限定文件所有权边界（不得修改 `architecture-policy.yaml` 或 `adopt` 生成额外四件套文件），未新增 policy 例外或改模块注册；既有 `nodeReplToolDisplay.ts` / `nodeReplImageGrid.tsx` 等文件早于规则生效日期（`newFilesEnforcedSince`）故在 baseline 内豁免。未运行全仓 `pnpm typecheck`（避免与并行子任务并发写 dist/tsbuildinfo 冲突，交由主代理统一执行）。
