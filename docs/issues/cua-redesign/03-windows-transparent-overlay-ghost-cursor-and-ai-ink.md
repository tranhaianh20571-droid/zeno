# 03: Windows 单屏透明穿透覆盖层（Main `CuaOverlayController` 状态机、矢量虚拟鼠标 5 条红线、`CuaOverlay` AI 反向标注与分层急停）

Status: done
Spec: [docs/specs/cua-driver-and-single-screen-ink.md](../../specs/cua-driver-and-single-screen-ink.md)
Blocked by: [01-cua-driver-host-service-and-lease.md](./01-cua-driver-host-service-and-lease.md)

## 目标

基于 Electron Main 单主屏无焦点透明穿透窗口，打造零性能拖累的美观矢量虚拟鼠标（严格落实 5 条显隐与遮挡抑制红线，绝不穿墙漂浮）、`CuaOverlay` AI 反向指路标注（荧光圈/线条/文字气泡/底部字幕）以及物理鼠标移动 / 分层 `Esc` 软暂停急停机制；修复现有 `windowsCuaOperationIndicator` 的隐藏时序与置顶丢失问题。

## 关键范围

### 1. 单主屏原生透明穿透覆盖窗（`packages/desktop/src/main/cuaTransparentOverlay.ts`）

- 复用并升级 `windowsCuaOperationIndicator.ts` 的窗口安全配置（**仅复用窗口 flags，0ms 隐藏由 Main 同步完成**）：
  - 仅覆盖主显示器（不做多屏）；`transparent: true`、`frame: false`、`focusable: false`、`skipTaskbar: true`、`hasShadow: false`、`resizable: false`；
  - 永久 `setIgnoreMouseEvents(true)`（鼠标 100% 穿透）、`showInactive()`、`setContentProtection(true)`（Windows 启用 `WDA_EXCLUDEFROMCAPTURE`，加入抓屏 probe 验证是否生效；不生效则在抓帧前隐藏 overlay）；
  - **每次显示前**重钉 `setAlwaysOnTop(true, "screen-saver")` 并 `moveTop()`（Windows 隐藏透明窗会清 `WS_EX_TOPMOST`）；
  - 懒创建；无活跃虚拟光标且无活跃 `CuaOverlay` 标注时保持隐藏不占资源；应用退出彻底 `destroy()`。
- **Main 侧 `CuaOverlayController` 状态机**：`hidden | visible | fading | suppressed`；
  - **0ms 隐藏由 Main 同步 `setOpacity(0)` / `hide()` 完成**，不依赖 renderer `executeJavaScript` 往返；
  - renderer 只负责 140ms 三次贝塞尔滑行、点击涟漪、动作药丸与 `CuaOverlay` 荧光圈/标签/底部字幕。
- **坐标与单屏**：Host 以物理像素传递目标点；Main 用 `screen.screenToDipPoint` 转 DIP 给 renderer；目标点不在主显示器（副屏/负坐标越界）时直接不显示，在小浮窗显示状态；Per-Monitor DPI 换算显式处理。
- **遮挡探测**：调用 `ICuaDriverService.isTargetPointVisible(targetHwnd, x, y)`（< 0.5ms，缓存到动作结束；不确定态 300ms 宽限）；排除自身 overlay HWND、小浮窗（工单 05）与画笔窗口（工单 04）；确定被其他窗口遮挡时 Main 同步 `alpha = 0` 并丢弃待播涟漪，仅在小浮窗/低调状态条显示「后台正在操作 `<App>`」。

### 2. 美观矢量虚拟鼠标与严格 5 条显隐红线（零阻塞性能）

- **视觉表现**：硬件加速 SVG/Canvas 矢量箭头（柔和会话配色、清晰描边，暗亮背景均可见）+ ~140ms 三次贝塞尔曲线平滑滑行（朝向随路径切向微倾、到达弹簧回正）+ 点击扩散涟漪 + 简短动作药丸标签；
- **异步零延迟（Fire-and-Forget）**：光标动画纯异步渲染，**`CuaTask` 动作绝不等待 140ms 动画结束**；
- **严格 5 条显隐红线**：
  1. **遮挡抑制（核心防穿墙）**：目标点被用户其他窗口遮挡 → 确定遮挡立刻 `alpha = 0` 并丢弃待播涟漪；不确定态 ~300ms 后隐藏；
  2. **纯只读 / 思考期 / 排队等待期不显**：`CuaApps`、`get_window_state`、模型思考与排队态绝不显示；
  3. **物理前台 `SendInput` 期间隐藏箭头**：收到 `deliveryMode === "foreground"` 事件时隐藏虚拟箭头（防真假双鼠重影，仅可留轻量点击涟漪）；
  4. **任务结束 / 租约释放 / 急停 / 关闭会话 0ms 立刻隐藏**：轮内动作间隔超 1.5s 自动淡出；
  5. **设置关闭或用户画笔打开时**：`cuaShowVirtualCursor === false` 或单屏画笔打开时立即隐藏抑制 AI 虚拟光标；
  - **✅ 显示条件**：仅当 `CuaTask` 正在执行后台窗口交互动作 + 「显示虚拟光标」开启 + 目标坐标经 `isTargetPointVisible` 校验未被遮挡（排除自身/小浮窗/画笔）+ 目标在主显示器内。

### 3. `CuaOverlay` AI 反向标注与回绘快照

- 渲染 `CuaOverlayCommand`：`circle`、`pen`、`label`、`caption`（底部轻量字幕条）、`clear`，每项默认 `ttlMs = 8000` 自动淡出；
- 暴露当前活跃标注几何快照供 `cuaBrainService` 在需要视觉闭环验证时回绘至校验帧副本（弥补 `WDA_EXCLUDEFROMCAPTURE`）。

### 4. 软暂停、物理让权与分层 `Esc` 急停

- **全局 `Esc` 仅在存在活跃 `CuaTask`、活跃 AI 叠加层或打开的用户画笔时消费**，空闲时绝不劫持用户 `Esc`；
- **单次 `Esc` 严格唯一消费顺序**：**① 急停/软暂停活跃 `CuaTask` → ② 清空并退出用户画笔或 AI 叠加层 → ③ 既有渲染层处理**；
- 触发后立即调用 Host `cuaBrainService.softPause` / `abortActive` 挂起未发步骤（不重放 `possibly_sent`）、0ms 隐藏虚拟光标并给出轻量提示（「已暂停桌面操作，可在小浮窗或画笔中继续纠偏」）；
- **物理前台期间**：用户切窗或移动物理鼠标 > 24px 立刻让权/软暂停并隐藏光标；
- **画笔 / 语音联动**：从浮条/小浮窗「纠偏」进入画笔 → 0ms 软暂停；`Alt+D` 进入 → 后台纯 UIA 不打扰，CUA 处于物理前台输入时立刻软暂停；检测到用户正在语音说话或画笔落笔时可暂停未发前台步骤（已发 `possibly_sent` 不重放）。

## 验收与测试

- 在 `packages/desktop` 工程测试中补齐纯状态机/窗口控制器单测（注入 mock `BrowserWindow` / `screen` / `globalShortcut` / mock 遮挡探测）：
  - 5 条虚拟光标显隐红线逐条覆盖（可见滑行、遮挡立刻 `alpha=0`、只读/思考/排队不显、`foreground` 隐藏箭头、结束/急停/会话关闭 0ms 隐藏与 1.5s 淡出、开关/画笔抑制）；
  - **0ms 隐藏由 Main 同步 `setOpacity(0)`/`hide()`**（断言不依赖 renderer 执行）；每次显示前 `setAlwaysOnTop(true, "screen-saver")` + `moveTop()`；
  - `setContentProtection(true)` 生效 probe 与不生效时抓帧前隐藏分支；
  - 遮挡探测排除自身 overlay/小浮窗/画笔；物理像素→DIP 换算与副屏/越界目标不显示；
  - 光标事件处理异步无阻塞；
  - `CuaOverlay` 队列、TTL 过期清除与回绘快照一致；
  - `Esc` 优先级正确且空闲不拦截；物理鼠标 >24px / 切窗立刻让权；前台期隐藏箭头；画笔打开/语音落笔暂停未发前台步骤；
  - 覆盖窗懒创建、空闲隐藏与 `destroy()` 生命周期。
- 运行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`（逐条清零 React Hooks 诊断）并报告真实结果。
