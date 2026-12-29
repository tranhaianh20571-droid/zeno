# 08: CUA 2b 收口（`apps` + `computer` 2 工具紧凑桥、`scroll_until` 翻页与统一权限治理）

Status: done
Spec: [docs/specs/cua-trycua-driver-mcp.md](../../specs/cua-trycua-driver-mcp.md)
Related: [02-cua-driver-upstream-probe-manifest-and-schema-cache.md](./02-cua-driver-upstream-probe-manifest-and-schema-cache.md)、[03-cua-in-process-lazy-mcp-bridge-and-stop.md](./03-cua-in-process-lazy-mcp-bridge-and-stop.md)、[04-cua-zcode-style-prompts-skill-and-native-ui-cards.md](./04-cua-zcode-style-prompts-skill-and-native-ui-cards.md)、[07-windows-live-verification-memory-and-cohesion-acceptance.md](./07-windows-live-verification-memory-and-cohesion-acceptance.md)

## 目标

在不引入 JS REPL 沙箱、不牺牲 Option C（虚拟光标浮层 + 默认后台 + 单步 `delivery_mode: "foreground"` + 64 步 `run_steps`）的前提下，将 `cua_driver` MCP 对外暴露面从 **17 个工具 / 77 KB** 收口为 **2 个紧凑结构化工具（`apps` + `computer`，≤ 5.5 KB / 目标 ~4.5 KB）**，内置桥侧声明式翻页动作 **`scroll_until`**，并统一 Intent / Native 权限治理（不再拆分只读与变更 CUA）。

## 关键范围

### 1. 驱动升级 `v0.88.0`、共享契约常量与 2 工具紧凑 Schema（`cuaToolInstaller.ts` + `packages/shared/src/cuaDriver.ts`）
- `packages/desktop/src/main/cuaToolInstaller.ts` 内置纯 MIT 清单升级至 **`cua-driver-rs-v0.88.0`**（更新 6 平台官方 `SHA256SUMS` 与字节数）；
- 明确 `CUA_COMPACT_MCP_TOOL_NAMES = ["apps", "computer"]`（与 `CUA_PACKED_MCP_TOOL_NAMES` 同源），将底层 `CUA_EMBEDDED_MCP_TOOL_NAMES` 扩为 19 个核心业务工具（原 17 + `clipboard_write` + `set_window_frame`），`policy.yaml` 白名单（`CUA_DRIVER_ALLOWED_TOOL_NAMES`）扩为 22 项（19 核心工具 + `set_agent_cursor` / `get_agent_cursor_state` + 内部 `end_session` 供 `v0.88.0` 断连清理释放会话/按住态；继续排除 `kill_app` / `browser*` / `parse_visual_regions`）；
- 定义并导出编译期静态的 2 工具紧凑 MCP Schema 定义（纯扁平 JSON Schema、**严禁 `oneOf`/`anyOf`**，两工具均标 `annotations: { readOnlyHint: false }`，总序列化字节 **≤ 5.8 KB**）：
  - `apps` 支持 `action: "list" | "launch" | "focus" | "set_frame" | "permissions" | "clipboard_read" | "clipboard_write"`（默认 `"list"`，支持 `include_apps: true` 合并返回 `{ windows, apps }`）；
  - `computer` 支持纯观察（窗口/桌面，透传 `query`/`since`/`tree_format`/`include_accessibility_tree`/`display_only`/`region` 原生高清局部裁剪/`capture_id`/`max_image_dimension: 0`/`timeout_ms`）、最多 64 步扁平 `steps[]`（`click` 含 `hold: "down"|"up"` / `hover` / `drag` 含 `path` 多点路径 / `type_text` / `press_key` / `set_value` / `scroll` / `invoke_menu` / `scroll_until`，像素动作统一支持 `capture_id`）、`delivery_mode`、`foreground_fallback`、`delay_ms` 与默认 `observe: true`（动作后默认 `since: "latest"` + `include_screenshot: false` 零图增量回显）。

### 2. Main 懒启桥 2 工具路由与 `scroll_until` 执行器（`packages/desktop/src/main/cuaMcpBridge.ts` + 辅助模块）
- `tools/list`：未安装 `cua-driver` 返回 `[]`；已安装直接返回内存静态 2 工具 Schema（**0 子进程、0 磁盘读、字节恒定保 Prompt Cache**），保留 SSE `GET /mcp` `notifications/tools/list_changed` 热激活；
- `tools/call`：对外白名单收紧为 `["apps", "computer"]`，非白名单工具一律返 `-32602 unknown tool`；
- 桥内路由：
  - `apps` 映射至 `list_windows`（+ 可选 `list_apps` 合并）/ `launch_app` / `bring_to_front` / `set_window_frame` / `check_permissions` / `clipboard_read` / `clipboard_write`（校验 `text`/`image_path`/`file_path` 恰传其一）；
  - `computer` 映射至 `get_desktop_state` / `get_window_state` / 单步工具 / `run_steps`（自动把扁平 step 转为 `{ tool, args }`，防御性兼容传入 `{ tool, args }`；当 `steps` 混含 `invoke_menu` 时按段拆跑，因上游 `run_steps` 仅接受 7 项动作枚举；动作后 `observe` 默认 `since: "latest"` + `include_screenshot: false` 省图，显式 `include_screenshot: true` 附带截图）；
  - `scroll_until` 桥内有界循环：
    - 执行前原子预检（`pid`/`window_id` 必填、`scroll_until` 必须是唯一或最后一步、`query` 非空 ≤ 256 字符）；
    - 前序步骤先跑 `run_steps`，失败即停；
    - 独占同一 `callQueue` 槽位（`activeCallCount > 0` 禁空闲回收），循环 `page = 0..max_pages`（默认 8，上限 20）：每步检 `AbortSignal` → `get_window_state(include_screenshot: false)` → `query` 大小写不敏感/`a|b` 匹配 + 去易变快照 ID 的归一化页指纹触底检测 → `scroll(by: "page")`（支持 `foreground_fallback` 单步前台重试）；
    - 结束后（未中止且 `observe !== false`）拉唯一一次终态带截图 `get_window_state`，前置 `{ scroll_until: { found, query, direction, pages_scrolled, stop_reason, matched_preview?, error? } }` 文本块并原样保留上游 `image` 内容块。
- `cuaToolsSchemaCache.ts` / `cuaToolInstaller.ts`：保留安装时 `probeCuaDriverToolsSchema` 对底层 17 工具与 `browser*`/`parse_visual_regions` 排除的校验能力，不再把 77 KB 明细直接暴露给模型。

### 3. 统一权限与治理规则（`apps/zcode-cli/packages/core/src/permission/` + `external-permission.ts`）
- **移除 CUA 只读/变更分拆**：`decision-helpers.ts` 提供统一 `isCuaDriverToolName(toolName)`（覆盖 `mcp__cua_driver__apps|computer`、Antigravity `mcp_cua_driver_*`、`Run mcp_cua_driver_*`、历史 17 名与 `CuaTask`/`zcode_cua_task`）；
- **Intent 模式**（`service.ts` `checkIntentMode` 与 `external-permission.ts` `evaluateExternalPermission` 同步）：
  - 主会话调 `cua_driver` 任意工具（含 `apps` 与 `computer`）一律 `deny`（`mode.intent.cuaRequiresWorkerDispatch`），引导派发执行 Worker；
  - 非只读执行 Worker（`runtimeScope === "subagent"`）免审批直跑（`mode.intent.cuaTaskWorker`）；
  - `read_only: true` Worker 与 `Explore` 因两工具 `readOnlyHint: false` 由 `ReadOnlySubagentPermissionService` 自动拒绝（`rule.readOnlySubagent`）。
- **Native 模式**（Build / Edit / Guarded / YOLO，含 Native CLI 与 Antigravity 主会话）：
  - 在 `disallowedTools` 与项目显式 `deny`/`ask` 判定之后，对 `cua_driver` 工具预批放行（`tool.cuaDriver.preapproved`），消除 Native+Build 逐次 MCP 确认弹窗；项目 `deny`/`ask` 规则仍优先。
  - 清理 `external-permission.ts` 中旧 `isReadOnlyExternalCall` 对 `cua_driver` 的只读直通特判，防止在 Intent 主会话绕过 `mode.intent.cuaRequiresWorkerDispatch`。

### 4. 三层提示词、紧凑 Skill 与原生 UI 卡片
- **静态提示词**（同步三处：`core/src/context/sections/desktop.ts`、`core/src/subagent/system-prompt.ts`、`adapters/src/antigravity/system-prompt-append.ts`）：更新为 `apps` + `computer` 2 工具、Intent 全量走执行 Worker、`scroll_until` 翻页指引与后台优先/单步前台升级（保 Antigravity `session/resume` 逐字节复用 `systemPromptAppendOverride`）；
- **紧凑 Skill**（`apps/zcode-cli/packages/bundled-skills/skills/computer-use/SKILL.md`）：重写为 ~45 行 2 工具实战指南（含 `apps` 5 动作、`computer` 观察/64 步批处理/`scroll_until`/原分辨率清晰度/单步 `delivery_mode: "foreground"`/安全与非技术汇报红线）；
- **原生 UI 卡片**（`packages/ui/src/ToolCallBlocks/renderers/cua.tsx`、`cuaSummaryMessages.ts` 及 10 套语言包）：
  - 补全 `cua_driver_apps` 对 `action: "list" | "launch" | "focus" | "set_frame" | "permissions" | "clipboard_read" | "clipboard_write"` 的自然语言摘要；
  - 补全 `cua_driver_computer` 对 `scope: "desktop"`、`scroll_until` 步骤徽章与结果命中/翻页数摘要的投影；
  - 保持历史 17 个 Option C 工具名、`mcp__computer-use__*`、`CuaTask`、`zcode_cua_*` 的只读回放兼容。

## 验收与验证

- 工程与包级测试：
  - `packages/desktop/test/cuaMcpBridge.test.ts`：覆盖 2 工具 `tools/list`（≤ 5.5 KB、无 `oneOf`/`anyOf`、未安装 `[]`）、`apps` 5 动作（含 `include_apps: true` 合并）、`computer` 观察/桌面/单步/`run_steps` 转发、非白名单 `-32602`、`scroll_until`（命中即停 / 归一化指纹触底停 / `max_pages` 停 / `foreground_fallback` / `AbortSignal` 即时中断 / 非尾步前置拒绝）、3 分钟空闲回收与跨代透明重连；
  - `apps/zcode-cli/packages/core/tests/cua-tools-governance.test.ts` & `cua-prompt-contract.test.ts`：覆盖 Intent 主会话对 `apps` 与 `computer` 全拒绝、可写 Worker 放行、`read_only` Worker 拒绝、Native Build/Guarded/YOLO 预批放行、项目 `deny`/`ask` 优先；
  - `apps/zcode-cli/packages/adapters/tests/antigravity-command-shell-and-summary.test.ts` & `antigravity-zcode-host-cua.test.ts`：覆盖 Antigravity Intent 拒绝 + Native 预批 + `systemPromptAppend` 静态契约；
  - `packages/ui/test/cua/cuaDriverToolCard.test.tsx`：覆盖 `apps` 5 动作、`computer` `scroll_until` 卡片与历史 17 工具回放；
- 全量门禁：`pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`（逐条复核 React Hooks 诊断）。
