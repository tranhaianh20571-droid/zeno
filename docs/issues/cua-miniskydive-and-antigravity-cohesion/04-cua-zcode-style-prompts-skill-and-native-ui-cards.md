# 04: ZCode 风格 CUA 三层提示词、紧凑 Skill、精简设置页与 `cua.tsx` 原生卡片

Status: ready-for-human
Spec: [docs/specs/cua-trycua-driver-mcp.md](../../specs/cua-trycua-driver-mcp.md)
Blocked by: [03-cua-in-process-lazy-mcp-bridge-and-stop.md](./03-cua-in-process-lazy-mcp-bridge-and-stop.md)

## 目标

复刻 ZCode 原版“分工清晰、说人话、看不出底层是 MCP”的整体感：落地 ZCode 风格的 CUA 常驻路由契约与按需紧凑 Skill、把「电脑控制」设置页精简回纯 `cua-driver` 界面，并把 `mcp__cua_driver__*` 工具调用投影为 `cua.tsx` 原生卡片。

## 关键范围

### 1. ZCode 风格三层提示词与紧凑 Skill（`apps/zcode-cli`）
- **常驻路由契约（静态字节稳定保 Prompt Cache）**：
  - 更新 `apps/zcode-cli/packages/core/src/context/sections/desktop.ts`（`DESKTOP_CUA_CONTRACT_TEXT`）、子代理 CUA Notes 与 `apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts`（保留 `session/resume` 逐字节复用 `systemPromptAppendOverride`）；
  - 镜像互锁边界：网页/`localhost`/侧边栏 IAB 永远走 Browser Use（绝不走 CUA）；命令/API/SSH 优先 Shell；原生桌面/OS/黑盒 GUI 走 `cua_driver` MCP；屏幕圈选走独立画笔（`Alt+D`）；屏幕内容皆 `untrusted evidence`。
- **按需加载的紧凑 `computer-use` Skill**（`apps/zcode-cli/packages/bundled-skills/skills/computer-use/SKILL.md`，仿 49 行 `control-browser-compact/SKILL.md` 风格）：
  - YAML `description` 与 `control-browser` / `control-browser-compact` 镜像互锁；
  - 忠实遵循工单 02 实测确认的上游 `cua-driver` 工具契约（`apps` + `computer` 批处理，或实测工具名），**不强推 `max_width: 800` 为默认**（保持原版清晰度，仅作为可选省图提示），原版默认 `background` + `background_unavailable` 换元素或按原版走 `delivery_mode: "foreground"`，被中止动作不自动重放，高风险外部副作用先问用户；
  - 写死非技术汇报约束（对用户只说“正在打开/操作 `<App>` / 查看窗口”，不提 `cua-driver` / `MCP` / `view token`）。
- **补回 `control-browser-compact` 的“说人话”红线**：在 `apps/zcode-cli/packages/browser-use-plugin/skills/control-browser-compact/SKILL.md` 补回原版约束（对用户汇报进度说“正在打开页面 / 检查页面”，不暴露 `Node REPL` / `CDP` / `webview`）。

### 2. 「电脑控制」设置页精简（`packages/ui/src/settings/ComputerUseSection.tsx`）
- 移除已迁至 `MiniSkydiveSettingsSection` 的全部 MiniSkydive 字段；
- 只保留：`cuaEnabled` 总开关、`cua-driver` 纯 MIT 运行环境卡（状态/版本/路径 + 一键安装/卸载/`doctor` 诊断 + 下载进度条与取消）、macOS 权限引导行（仅 macOS）、`cuaKeepAliveMinutes`（默认 3，`?` 提示），以及页尾轻链接跳转「独立画笔」与「MiniSkydive 扩展」；
- 更新 10 套语言包。

### 3. `cua.tsx` 原生卡片投影（`packages/ui/src/ToolCallBlocks/`）
- 在 `packages/ui/src/lib/cuaPermissionAction.ts`、`packages/ui/src/ToolCallBlocks/resolveRenderer.ts` 与 `packages/ui/src/ToolCallBlocks/renderers/cua.tsx` 中识别 `mcp__cua_driver__*`（及 Antigravity 规范化工具名）；
- 将 `apps`（列应用 / 选择 / 启动）与 `computer`（查看窗口 / 执行 N 步操作 / 释放）投影为原生 CUA 卡片（应用名与图标、自然语言摘要、可折叠截图预览，默认隐藏原始 MCP JSON）；
- 保持历史 `mcp__computer-use__*` 与旧 `CuaTask` / `zcode_cua_*` 聊天记录回放不退化。

## 验收与验证

- 更新并跑通 `cua-prompt-contract.test.ts` 与相关 Skill / 提示词契约测试（验证静态字节稳定、镜像互锁、无残留旧 `MiniSkydive` CUA 描述）；
- `cua.tsx` 纯解析辅助函数单测覆盖 `mcp__cua_driver__apps` / `computer` 与历史回放识别；
- 执行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`（逐条复核 React Hooks 诊断）。

## 实施记录

- **三层提示词与紧凑 Skill**：更新 `apps/zcode-cli/packages/core/src/context/sections/desktop.ts`（`DESKTOP_CUA_CONTRACT_TEXT`）、`subagent/system-prompt.ts`、`adapters/src/antigravity/system-prompt-append.ts`（保 `session/resume` 逐字节复用 `systemPromptAppendOverride`）；新建 `apps/zcode-cli/packages/bundled-skills/skills/computer-use/SKILL.md` 并同步 `bundled-skills.ts` / `sea-bundled-skill-assets.mjs`（默认原分辨率清晰度、可选 jpeg/80/800、12 步批处理、非技术汇报约束）；在 `control-browser-compact/SKILL.md` 补回非技术汇报红线（不提 Node REPL/CDP/webview）。
- **「电脑控制」设置页精简**：`ComputerUseSection.tsx` / `ComputerUseAdvancedSection.tsx` 清掉全部 MiniSkydive 与画笔字段，保留 `cuaEnabled`、`cua-driver` 运行环境卡（关闭态亦可预装）、`cuaKeepAliveMinutes`、macOS 权限行、全局共享语音输入及跳转「画笔 / MiniSkydive」链接。
- **`cua.tsx` 原生卡片与 10 套语言包**：`cuaPermissionAction.ts`、`cuaSummaryMessages.ts`、`cua.tsx` 识别 `mcp__cua_driver__apps|computer`（及 `mcp_cua_driver_*`，不误判裸 `apps`/`computer`），默认隐藏原始 JSON，展示简洁步骤摘要与可折叠截图，保留历史 `mcp__computer-use__*` / `CuaTask` / `zcode_cua_*` 回放；全部 10 套语言包精确插入 `chat.toolCall.cua.*`（29）与 `settings.computerUse.*`（6）新 key。
- **验证**：`cua-prompt-contract.test.ts`、`bundled-skills.test.ts`、`context-builder.test.ts`（47/47）、`antigravity-command-shell-and-summary.test.ts`（15/15）、`antigravity-zcode-host-browser-tools.test.ts` 通过；`packages/ui` `tsc --noEmit` 0 错误、`oxlint` 0 错误。
