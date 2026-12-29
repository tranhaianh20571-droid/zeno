# 05: ZCode 后台可自由拉伸小浮窗（共享主窗 Host attachment、全局快捷键、CUA 任务条与画笔回复联动）

Status: done
Spec: [docs/specs/cua-driver-and-single-screen-ink.md](../../specs/cua-driver-and-single-screen-ink.md)
Blocked by: [03-windows-transparent-overlay-ghost-cursor-and-ai-ink.md](./03-windows-transparent-overlay-ghost-cursor-and-ai-ink.md), [04-single-screen-user-ink-labels-and-pluggable-voice.md](./04-single-screen-user-ink-labels-and-pluggable-voice.md)

## 目标

为 ZCode Desktop 打造全局快捷键（默认 `Alt+Space`）0ms 唤出/收回、可自由拉伸长宽高并记忆几何位置的紧凑伴侣小浮窗；**不创建自己的 Local Host**，而是通过 `HostMessageTypes.AttachServicePort` 作为主窗口 Host 的第二个 renderer attachment 共享会话状态（修正与 `docs/agents/runtime-boundaries.md` 的冲突），无缝承接后台画笔提问回复与活跃 CUA 任务监控/纠偏。

## 关键范围

### 1. Electron Main 小浮窗生命周期与窗口控制（`packages/desktop/src/main/zcodeMiniWindow.ts`）

- **共享主窗 Host（架构修正）**：
  - 懒创建紧凑独立窗口 `zcodeMiniWindow`，**绝不创建自己的 Local Host / CLI 进程**；
  - Main 创建 `MessageChannelMain`，向主窗口 Host child 发 `HostMessageTypes.AttachServicePort`（新 `attachmentId`、`clientMode: "desktop-continuous"`、`scope: { kind: "local" }`），另一端 postMessage 给 mini renderer；
  - 小浮窗与主窗口共享同一 Host 的 session / queue / broadcast 投影；主窗关闭时先关闭小浮窗并 detach；主窗最小化/隐藏/reload 时 Host 存活，小浮窗继续可用；应用退出统一销毁；
  - 同步更新 `docs/agents/runtime-boundaries.md` 与根 `AGENTS.md`：辅助窗口（小浮窗）不拥有独立 Host，作为主窗口 Host 的附加 attachment；每个主 BrowserWindow 仍只有一个 window-scoped Local Host。
- **全局快捷键唤出/收回**：注册可自定义的全局快捷键（默认 **`Alt+Space`**，冲突时优雅降级并可在设置页改键）：
  - 隐藏时：立即 `show()` + `focus()` 小浮窗，**绝不唤起后台/最小化的主大窗**；
  - 可见时：立即 `hide()` 收回（不销毁实例，下次 0ms 瞬显）；
- **自由拉伸长宽高 + 几何持久化**：
  - `resizable: true`、`frame: false`（细边框 + 顶部 `-webkit-app-region: drag` 拖曳栏 + 8 方向缩放）、`minWidth: 320`、`minHeight: 240`、最大不限；
  - 拖动位置或调整长宽高防抖 300ms 持久化 `{ x, y, width, height, pinned }` 至应用设置；每次显示前与 `display-metrics-changed` 时按显示器 `workArea` 夹紧，防外接屏拔出后窗口落在可见屏外；
- **收回与置顶规则**：
  - **只通过全局快捷键或关闭按钮手动收回**，绝不因为点击外部软件自动隐藏消失；
  - 顶部「置顶图钉」切换（默认开启 `alwaysOnTop: true`）；取消置顶后失焦自然沉到其他窗口下方而不隐藏；
- 通过 `packages/shared/src/platform.ts` 与 `channels.ts` 暴露 IPC（`toggleMiniWindow`、`setMiniWindowPinned`、`expandMiniWindowToMain`、`revealMiniWindowForBackgroundReply`）；UI 严禁直调 `window.zcode`。

### 2. 单所有者状态共享与紧凑 UI 视图（`packages/ui` + `packages/desktop/src/renderer/`）

- 小浮窗 renderer 通过 `useServices()` / `IPlatformService` 接入主窗 Host 的同一投影与 Zustand store（**不新建第二套 Store/真相源**），主窗口与小浮窗对同一会话的流式消息、审批与 CUA 状态 100% 实时同步；
- 紧凑布局（遵循 `DESIGN.md`，兼容暗亮主题与 320px 窄宽自适应）：
  - **顶部精简栏**：当前会话快速切换下拉 + 置顶图钉按钮 + 「在主窗口展开」按钮（定位主窗到同一会话并隐藏小浮窗）+ 收回按钮；
  - **活跃 CUA 任务条（仅当有 CUA 任务运行或排队时显示）**：展示当前目标应用、步骤摘要、排队任务数，以及 `[暂停/继续]`、`[画笔纠偏]`、`[停止]` 按钮（「画笔纠偏」触发 0ms 软暂停并打开预选为「纠偏任务」的单屏画笔；按钮走 Host `CuaSteerService` / `softPause` / `abortTask`）；
  - **对话消息区**：流式文本、Markdown、单/多图内联预览与精简工具卡片，窄宽下紧凑排版；
  - **底部精简输入框**：文字输入 + 单屏画笔按钮（`Alt+D`）+ 语音按钮 + 发送/停止按钮。

### 3. 与后台画笔提问的自动联动

- 当 ZCode 主窗口处于最小化或不可见后台状态，用户通过 `Alt+D` 画笔圈选并选择发给「当前对话 (ZCode)」点击发送时：
  - 消息提交后自动调用 `revealMiniWindowForBackgroundReply()` 用 `showInactive()`（不抢焦点）在屏幕上次记忆位置唤出小浮窗流式展示回答（不弹出主大窗口）；
  - 若 ZCode 主窗口本身就在前台可见，则正常在主窗口内回复，不重复弹小浮窗。

### 4. 设置项与 10 套语言包

- 在设置页快捷键/通用配置中暴露「后台小浮窗快捷键（默认 `Alt+Space`）」与启用开关（工单 01 的 Schema 字段）；
- 补齐 `packages/ui/src/i18n/locales/` 全部 10 套语言包。

## 验收与测试

- 在 `packages/desktop` 工程测试中补齐小浮窗纯窗口控制器单测（mock `BrowserWindow` / `screen` / `globalShortcut` / `MessageChannelMain`）：
  - 小浮窗**只通过 `AttachServicePort` 挂载主窗 Host 第二 attachment，断言不 spawn 第二个 Host/CLI 进程**；主窗关闭小浮窗随之关闭并 detach；主窗隐藏/最小化/reload 时 attachment 保持可用；
  - `Alt+Space` 隐藏→显示不激活主窗、显示→隐藏不销毁实例；`Alt+Space` 注册冲突优雅降级；
  - 自由缩放/移动防抖 300ms 持久化 + 外接屏移除边界夹紧回主屏工作区；
  - 置顶图钉开时 `blur` 不隐藏不沉底、关时取消 `alwaysOnTop` 仍不隐藏；只有快捷键/关闭按钮能收回；
  - 后台画笔提交在主窗隐藏时自动 `showInactive()` 唤出小浮窗、主窗可见时不重复弹；
  - 小浮窗 CUA 任务条按钮正确调用 Host `softPause`/`resume`/`abortTask`/打开预选纠偏画笔；渲染层不直触 `window.zcode`；
  - 修改 React 组件/hooks 后必跑 `pnpm lint`（Oxlint）逐条清零 `react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断；
  - 运行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint` 并报告真实结果（不新增废弃 App 业务单测，不跑慢速 Desktop E2E）。
