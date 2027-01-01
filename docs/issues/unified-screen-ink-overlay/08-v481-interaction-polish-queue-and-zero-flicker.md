# 08: v4.8.1 统一悬浮画笔交互稳定性、双向零闪烁、项目控制面板与全功能接线补强

**Parent:** [统一悬浮画笔对话条、静默定格标注与单轮任务计时重置](../../specs/unified-screen-ink-overlay-and-turn-timing.md)

**Status:** done

## 背景与目标

基于 v4.8.0 真机体验反馈，一次性根治统一悬浮画笔与对话抽屉的 10 项核心缺陷与缺失闭环，并确保不破坏 `Alt+X` 静默定格、窗外中键呼出、画笔切回滚轮、弹窗安全区、`Enter` 单双击与双按钮等全部既有体验。

## 改动清单（严格对照 Spec §8）

1. **Main 进程 4 态窗口、穿透解耦与零闪烁 (`packages/desktop/src/main/screenInkOverlay.ts`, `screenInkOverlayTypes.ts`, `screenInkOverlayOperations.ts`)**：
   - 将 `mousePassThroughManager` 拆清「点击穿透 (`hitTestPassThrough`)」与「鼠标态后台守护（窗外中键采样、前窗 HWND 采样、双击 `Esc`）」：
     - 普通局部窗（`!drawing && !lightbox && !popup`）：锁定 `setIgnoreMouseEvents(false)` 永远可点，仅在光标位于窗口矩形之外时响应 Windows 中键静默定格与 `lastExternalForeground` 采样，并保留双击 `Esc` 隐藏；
     - 局部弹层安全区（`popup === true`）：按 `chromeRects` 对窗口内空白区启用点击穿透。
   - `syncSurface()` 以 Main 内部 `lastAppliedBounds` 判断是否需要 `setBounds`（消除 Windows 分数 DPI ±1px 误判），且 **`setBounds` 永不调用 `clearChromeRects()`**；为 `ScreenInkSurfaceState` 或 surface 通知保留状态同步，避免 Renderer `lastRegions` 陈旧去重。
   - Main 独立记录 `capsuleHeight`（不被抽屉高度污染），展开/收起及画笔→鼠标回到展开态直接按 `expanded ? capsuleHeight + drawerHeight + 6 : capsuleHeight` 一步单次 `setBounds`。
   - **双向零闪烁**：
     - MiniSkydive 未启用时，画笔窗口创建起**常驻 `setContentProtection(true)`**，抓原屏与 📷 截屏均不做 `false ↔ true` 反复切换（零 35ms 等待、零 DWM 表面重建闪）；仅当设置中 `miniSkydiveEnabled === true` 时保留原按需切换逻辑。
     - 隐藏态按 `Alt+X`：抓屏后保持窗口隐藏，先 `setBounds(全屏)` 并下发全屏 `surface + frame`，等 Renderer `painted` 回执后再单次 `show()` + `focus()`；可见态进画笔同步扩全屏并配对全屏 `surface + frame`。
     - 画笔→鼠标：先清理定格图并同步落位局部 `surface`，再单次 `setBounds(最终局部窗)` + `blur()` + 归还 `priorForeground`；已可见窗不再调 `showInactive()`，已置顶窗不再重复调 `setAlwaysOnTop()`。
   - Main 以 `drawing` 为唯一模式事实源：`freeze.start(!drawing)` 不再依赖 `mousePassThroughManager.isEnabled()`；`SetScreenInkMousePassThrough` 被拒绝时立即回发权威 `ScreenInkMouseModeChanged` 强制对齐 Renderer；`toggle-drawer` 避免连续重复调 `syncSurface()`。
2. **Renderer 观测器、定格帧提交与主题修复 (`packages/desktop/src/renderer/src/screenInkOverlayBridge.ts`, `screen-ink-overlay.tsx`)**：
   - `OVERLAY_POPUP_SELECTOR` 补齐 `[data-slot="popover-content"]`、`[data-slot="select-content"]`。
   - `MutationObserver` 增加 `data-ink-chrome` 到 `attributeFilter`，并在回调中忽略完全位于 `[inert]` 隐藏抽屉内的变动，消除收起态流式刷新空转；当 `surface` 变化时重置 `lastRegions` 强制重报最新 `chromeRects`。
   - `useScreenInkSurfaceEnvelope` 独立测量并上报 `capsuleHeight`（不含抽屉高度），供 Main 一步计算局部窗最终尺寸。
   - `screen-ink-overlay.tsx` 删除错误读取 `settings.theme ?? "system"` 的主题覆盖逻辑，严格跟随 `StoreProvider` + `broadcastService` 与主窗主题实时同步，并为窗口根容器补上 `text-foreground`。
3. **画布定格解码提交、固定高亮 `✎` 按钮与运行态双按钮 (`packages/ui/src/screen-ink/ScreenInkCanvas.tsx`, `useScreenInkFrozenFrame.ts`)**：
   - 定格 `<img data-testid="screen-ink-frozen-frame">` 在 `onLoad` 后执行 `img.decode().catch(() => {})` + **双 `requestAnimationFrame`** 再回调 `onFrozenFrameReady(id, true)`，确保全屏 1:1 纹理提交到 GPU 合成器后再交权聚焦。
   - `penControl` 改为**固定显示画笔图标 `✎`**：画笔态高亮主色（`bg-primary/15 text-primary`），鼠标态中性默认，无障碍标签与 Tooltip 准确区分当前状态与点击动作。
   - 运行态下当输入区/附件区有可发内容（`canSend === true`）时，**同时保留 `■` 停止按钮与 `↑` 发送（排队）按钮**（去掉无条件隐藏 `↑` 的 CSS 规则，仅在无内容且运行中时隐藏或禁用 `↑` 让 `■` 成为主操作）；并支持 `externalEditBanner` / 外部编辑态下按 `Enter` 或点 `↑` 直接提交编辑而非走画笔暂存。
4. **实底高对比外观、常驻 `^` 按钮与链接打通 (`packages/desktop/src/renderer/src/ScreenInkOverlayWindowApp.tsx`)**：
   - 抽屉外层去掉 `transition-[height]` 动画；抽屉 `<section>` 改为 **100% 实底 `bg-background text-foreground border border-popover-border shadow-2xl`**，胶囊改为 **`bg-popover text-popover-foreground`**，确保深/浅主题下文字高对比、零底层透字。
   - `^` / `v` 展开收起按钮在画笔态与鼠标态**始终显示**，画笔态点击即发 `toggle-drawer` 自动解冻并一步展开抽屉。
   - **上方抽屉右上角 `×` 只收起抽屉、不关闭下方胶囊**：将抽屉 `<header>` 右上角 `×` 的点击动作由 `handleClose` 改为仅收起上方抽屉（仅在 `drawerVisible` 时发 `surfaceCommand({ kind: "toggle-drawer" })`，`aria-label` 与 `title` 改为 `drawerLabel` /「收起会话抽屉」）；下方胶囊右下角 `×` 保持 `handleClose` 关闭整个悬浮条。
   - 为 `<SessionPane>` 补齐 `onOpenBrowserUrl`（`platform.openExternal`）、`onOpenFileLink`（`platform.openPath`），以及 `onOpenCodeViewer` / `onOpenSubagentSession` / `onOpenWorkflowRun` 等紧凑抽屉无侧栏承载的操作点击自动跳主窗打开当前会话（`surfaceCommand({ kind: "open-main" })`）。
5. **新建会话「控制项目的面板」(`packages/desktop/src/renderer/screen-ink/ScreenInkTargetPicker.tsx`, `ScreenInkOverlayWindowApp.tsx` + 10 语言包)**：
   - 点击目标选择器 `+` 新建会话时，进入草稿态并打开（或在草稿态 `sessionId === null` 发出首条消息前在目标栏/抽屉顶部提供可点击入口的）与主窗 `ProjectComposerMenu` 同风格的**项目控制面板**：
     - 搜索框过滤本地项目；
     - 列出全部本地已有项目并带当前选中 `✓`；
     - 「创建项目 / 打开文件夹」（调用桌面目录选择与项目创建/准备能力）；
     - 「不在项目中工作」（调用 `projectService.prepareSession({})` 走默认无项目目录）。
   - 发出首条消息晋升为正式 `sessionId` 后锁定归属项目。
6. **抽屉 V4 排队队列 5 项全可用 & 历史消息编辑/回退/推荐插字打通 (`packages/ui/src/v4/SessionPane.tsx`, `buildSessionBottomDock.tsx`, `buildSessionPaneView.tsx`, `buildSessionComposer.tsx`, `ScreenInkOverlayWindowApp.tsx`)**：
   - `buildSessionBottomDock` 在 `externalComposer` 存在且 `queueNode` 非空时，直接渲染 `<ConversationQueuePanel>` 在抽屉底部（不依赖 `blockingInteractionId`），且修正负边距避免在无内部 `ConversationComposer` 时错位。
   - 扩展 `SessionPaneProps["externalComposer"]` 与 `SessionPaneExternalComposer` 桥接编辑与回填闭环：
     - 排队项 `✎` 编辑、历史用户消息「编辑」(`beginUserQueryEdit`)、「回退」(`refillUserQueryToComposer`)、草稿推荐卡片插字(`composerTextInsertRequest`) 均同步回填胶囊输入框并聚焦；
     - 编辑态下胶囊上方显示清晰紧凑的「正在编辑排队消息 / 正在编辑消息 · 取消」条；按 `Enter` 或点 `↑` 走 `composerEditRouting.handleSendText`（内部自动走 `commitEdit` 提交更新并释放锁），点取消或按 `Esc` 调 `cancelEdit` 立即释放后端编辑锁并恢复原草稿。
   - 确认 10 套语言包（`en-US`, `zh-CN`, `ja-JP`, `ko-KR`, `es-ES`, `pt-BR`, `ru-RU`, `tr-TR`, `id-ID`, `hi-IN`）键 100% 对齐，遵守 `DESIGN.md` 语义 token。

## 回归测试与门禁要求

- 扩展既有工程测试（不新增已退役 App 业务单测或 `contract.test.ts`）：
  - `packages/desktop/test/screenInkOverlay.test.ts`：覆盖普通局部窗常驻 `setIgnoreMouseEvents(false)`、窗外中键与双击 `Esc` 仍可用、`setBounds` 不清 `chromeRects`、`lastAppliedBounds` 防 DPI 1px 抖动、常驻 `setContentProtection(true)`（MiniSkydive 关闭时零切换）、隐藏态/可见态进画笔与画笔→鼠标切回展开态一步单次 `setBounds`、拒收 `SetScreenInkMousePassThrough` 回推纠偏。
  - `packages/ui/src/screen-ink/screenInkCanvasIntegration.test.tsx`：覆盖固定 `✎` 高亮状态、运行态有内容同时显示 `■` 与 `↑`、`img.decode()` + 双 rAF 后触发 `onFrozenFrameReady`、外部编辑态按 `Enter` 直接提交而非暂存。
- 实跑并汇报真实结果：
  - `node scripts/check-workspace-freshness.mjs`
  - `pnpm typecheck`
  - `pnpm lint`（重点核查所有改动 TSX/hooks 的 React Hooks 诊断）
  - `pnpm architecture:check --changed`
  - `pnpm run docs:stale-phrases:check`
  - `pnpm test:engineering packages/desktop/test/screenInkOverlay.test.ts packages/ui/src/screen-ink/screenInkCanvasIntegration.test.tsx packages/ui/src/screen-ink/delivery.test.ts`
  - `git diff --check`
- 全部通过后把本工单 `Status:` 更新为 `done`（不要改动 `docs/agents/issue-tracker.md`，不执行 `git commit` 或 `push`）。
