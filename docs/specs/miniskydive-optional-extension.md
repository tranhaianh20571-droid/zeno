# MiniSkydive 独立可选扩展与独立画笔空闲回收方案

Status: ready-for-agent
Supersedes: [miniskydive-desktop-agent-and-standalone-ink.md](./miniskydive-desktop-agent-and-standalone-ink.md)（其中 MiniSkydive 与画笔部分拆分至此，CUA 部分由 [cua-trycua-driver-mcp.md](./cua-trycua-driver-mcp.md) 承接）

## 1. 背景与目标

前序方案把 MiniSkydive 直接挂在了 ZCode CUA（`CuaTask` / `zcode_cua_task`）的槽位上，造成两套定位互相挤占：
- **CUA**：面向 ZCode Agent / Worker 的原生桌面控制，要求后台不抢焦点、与代码会话共享上下文、轻量零 Python（现切换回原版 `trycua/cua-driver`，见 [cua-trycua-driver-mcp.md](./cua-trycua-driver-mcp.md)）；
- **MiniSkydive**：面向用户本人通过快捷键与持续语音实时指挥桌面的视觉伴侣（悬浮横栏、LIVE 语音打断、物理 `Esc` 急停、跨轮记忆、慢脑 Bash）。

本方案**完整保留现有 MiniSkydive 全部已调通能力与代码资产（不删核心代码、不硬塞进 `plugin.json` 插件商店）**，仿照 `claude-mem` 的内置可选安装扩展范式将其独立出来，并补齐独立画笔窗口的空闲销毁与退出强清理：
1. **默认未安装、未启用、零占用**：不建 `.venv`、不启 Python、不建浮条 `BrowserWindow`、不注册全局快捷键、0 内存占用；
2. **独立设置页与配置键**：新增设置分区 `"miniSkydive"` 与独立 `miniSkydive*` 配置项（从旧 `cua*` 项做一次性平滑迁移），一键按需安装 / 卸载；
3. **与 CUA 彻底解绑**：不再承接主 Agent 的 `CuaTask` / `zcode_cua_task`，不向主会话模型注册桌面工具，避免和 `cua-driver` 抢路由；
4. **独立画笔（`Alt+D`）3 分钟空闲自动销毁**：关闭画笔后缓冲 3 分钟仍未复用则自动 `destroy()` 透明 `BrowserWindow` 释放 ~60–100 MB 显存与 Renderer 内存；同时保留 `setContentProtection(false)` 使 MiniSkydive（启用时）实时看见画笔笔迹。

## 2. 产品规则与边界

### 2.1 四板块清晰分工

| 模块 | 设置页分区 | 总开关 | 职责边界 |
| --- | --- | --- | --- |
| **浏览器控制** | `browser` | 默认启用（IAB 零门槛） | 网页、`localhost`、侧边栏 IAB 与 Chrome/Edge 扩展 |
| **电脑控制（CUA）** | `computerUse` | `cuaEnabled`（默认 `false`） | 给 Agent / Worker 用的原版 `trycua/cua-driver` 纯 MIT MCP |
| **独立画笔** | `screenInk` | 随桌面可用（0 依赖 CUA / MiniSkydive） | `Alt+D` 全屏圈选/旁注发给当前 ZCode 对话；保持 `setContentProtection(false)` |
| **MiniSkydive（可选扩展）** | `miniSkydive` | `miniSkydiveEnabled`（默认 `false`） | 给人按快捷键/语音指挥的独立桌面伴侣，按需安装/卸载 |

### 2.2 MiniSkydive 安装、启停与内存回收硬约束

| 维度 | 约束 |
| --- | --- |
| 未安装 / 关闭态 | 0 Python 子进程、0 浮条 `BrowserWindow`、0 全局快捷键注册、0 SenseVoice 占用、0 MB 额外内存 |
| 作用域守卫 | 仅 `serviceAuthorityMode === "desktop-local"` 允许安装与启停；远端 SSH / WSL / Docker 与 standalone Web 明确提示仅本机桌面可用 |
| 依赖隔离 | 源码位于 `apps/miniskydive-runtime/`（Apache-2.0），`.venv` 通过 `uv` 按需装到 `{dataBaseDir}/.zcode/tools/miniskydive/.venv`，可选 `[audio]` 按需安装 |
| 保留功能 | `Alt+Shift+Space` 唤出、`Alt+Shift+H` 显隐横栏、直连 `WS /v1/session`、`EnergyVAD` / `SileroVAD`、SenseVoice WS 桥懒启动（无 WinError 1225）、开口打断（barge-in）、`GlobalEscMonitor` 物理 `Esc` 急停、双协议 LLM（`/v1/chat/completions` & `/v1/responses`）、慢脑 Bash、跨轮桌面记忆、空闲主动盯屏（默认关）、原生 TTS（默认关）、画笔可见性 |
| 鉴权与隐私 | 随机 loopback 端口 + 32 字节一次性 Bearer Token；API Key 仅由 Host 内存态通过 `POST /v1/config` 注入，绝不落盘、绝不进 Renderer、绝不写日志 |
| 语言与完成摘要 | Host 通过 `POST /v1/config` 同步 `locale` 与可选 `reply_language`；Python 运行时据此注入系统提示词语言规则并本地化过程提示（如 `正在打开 …`），在 `task.completed` 透传模型 `done` 摘要（仅 `status == "completed"`），经 `task.updated` 覆盖反馈横栏气泡，避免停留在中间过程提示 |
| 磁盘归档上限 | `frame_retention_max_files = 300`、`128 MiB`、`2h`、`min_keep = 24`、`watch_max_edge = 1280`、`jpeg_quality = 60`、`context.max_tokens = 65536` |
| 空闲自动回收 | 无活跃语音流 + 浮条隐藏 + 无活跃任务超过 `miniSkydiveKeepAliveMinutes`（默认 3，0–10；`0` 立即回收）→ `POST /v1/shutdown`（2s 超时杀进程树）+ **`destroy()` 浮条 `BrowserWindow`** + `releaseAsr()` 释放 SenseVoice 引用 |
| 关闭开关即刻强清 | 关闭 `miniSkydiveEnabled` 不等保活倒计时：立即注销全局快捷键、销毁浮条窗口、停止 Python 进程树、释放 SenseVoice 引用 |
| 卸载彻底清理 | 先执行关闭强清，再删除 `{dataBaseDir}/.zcode/tools/miniskydive/` 整个目录并复位 `miniSkydiveEnabled = false` |
| 崩溃防护 | 子进程异常退出仅清理 PID / 端口 / 状态并报错，严禁无限自动重启死循环 |

### 2.3 配置键独立与一次性平滑迁移

在 `packages/shared/src/validationAppSettings.ts` 新增独立 `miniSkydive*` 设置键，彻底脱离 `cua*` 命名空间（旧 `cua*` 字段保留宽容解析，不因历史配置报错）：

| 新配置键 | 默认值 | 一次性迁移策略（仅当新键缺省且未标记 `miniSkydiveSettingsMigrated`） |
| --- | --- | --- |
| `miniSkydiveEnabled` | `false` | **不从 `cuaEnabled` 自动开启**（避免升级后意外占快捷键）；若本地 `.zcode/tools/miniskydive/.venv` 已存在，设置页展示「已安装，可开启」 |
| `miniSkydiveKeepAliveMinutes` | `3`（0–10） | 复制旧 `cuaKeepAliveMinutes` |
| `miniSkydiveProactiveScreenWatch` | `false` | 复制旧 `cuaProactiveScreenWatch` |
| `miniSkydiveEarlyActionOnPartial` | `true` | 复制旧 `cuaEarlyActionOnPartial` |
| `miniSkydiveSlowBashEnabled` | `true` | 复制旧 `cuaSlowBashEnabled` |
| `miniSkydivePersistentDesktopMemory` | `true` | 复制旧 `cuaPersistentDesktopMemory` |
| `miniSkydiveShowVirtualCursor` | `true` | 复制旧 `cuaShowVirtualCursor` |
| `miniSkydiveDisplayTarget` | `"auto"` | 复制旧 `cuaDisplayTarget` |
| `miniSkydiveVisualModel` | 跟随当前会话模型 | 复制旧 `cuaVisualModel` |
| `miniSkydiveFallbackVisualModel` | 空 | 复制旧 `cuaFallbackVisualModel` |
| `miniSkydiveRealtimeModel` | 空 | 复制旧 `cuaRealtimeModel` |
| `miniSkydiveMicSource` | `"renderer"` | 复制旧 `cuaMicSource` |
| `miniSkydiveVadBackend` | `"energy"` | 复制旧 `cuaVadBackend` |
| `miniSkydiveVadHangoverMs` | `450` | 复制旧 `cuaVadHangoverMs` |
| `miniSkydiveAsrMode` | `"ws"` | 复制旧 `cuaAsrMode` |
| `miniSkydiveAsrLocalProfile` | `"sensevoice-small"` | 复制旧 `cuaAsrLocalProfile` |
| `miniSkydiveTtsEnabled` | `false` | 复制旧 `cuaTtsEnabled` |
| `miniSkydiveTtsMode` | `"native"` | 复制旧 `cuaTtsMode` |
| `miniSkydiveBarGeometry` | 底部居中 | 沿用既有键 |
| `miniSkydiveShortcuts`（`summon` / `toggleBar`） | `Alt+Shift+Space` / `Alt+Shift+H` | 从旧 `cuaShortcuts.voiceCommand` / `cuaShortcuts.feedbackBar` 迁移 |

补充契约（实现核对确认）：
- 唯一解析出口为 `appSettingsSchema`（`SettingService` 读写与 Main `mainSettingService` 均经此解析）。迁移在 schema 预处理中同步执行、幂等返回 `miniSkydiveSettingsMigrated: true`；新键显式存在时不被旧 `cua*` 覆盖（`cuaShortcuts` 仅在字段为显式非默认值或用户对象中显式存在对应键时迁移对应子键，避免默认值覆盖）。迁移标记持久化沿用 `SettingService` 的 `shouldPersistSettingsMigrations` 检查，确保首次落盘后重启不再重复迁移。
- 语音输入端点配置（`voiceInputProvider` / `voiceInputBaseUrl` / `voiceInputModel` / `voiceInputApiKey` 等）仍是全 App 共享语音配置，MiniSkydive 读取但不复制为独立键；`miniSkydiveBarGeometry` 沿用既有键。
- MiniSkydive 与 Host CUA 解耦后，独立 RPC 频道为 `mini-skydive`（`IMiniSkydiveService`：仅 `syncConfig` 与横栏 WS 不可用时的 `submitPrompt`/`stopTask` 兜底），不再注册为 `cua-brain` / `ICuaSteerService` 的实现。Host 的 `cuaBrainService` 恢复为基于 `cuaDriverService`（`cuaEnabled` 门控）的原有 `createCuaBrainService`，保证 `cuaEnabled=true` 时不再拉起 Python。
- MiniSkydive 安装支持流式进度（`PlatformChannels.MiniSkydiveInstallProgress` 广播 + `onMiniSkydiveInstallProgress`）与取消（`cancelMiniSkydiveInstall` 终止 uv 子进程树），`getMiniSkydiveStatus` 额外返回 `enabled`、`serviceAuthorityMode` 与 `audioCapabilities`（`onnxruntime`、`sherpa_onnx`、`sounddevice`、`websockets` 及可选 `silero_vad` / `silero_vad_source` / `silero_vad_path`，按 `vad.py` 的 `_locate_silero_onnx` 检索顺序探测本地 `silero_vad.onnx`）。
- 可选音频组件与 `SileroVAD` 均提供真实安装/卸载能力（`UninstallMiniSkydiveAudio`、`InstallMiniSkydiveSileroVad`、`UninstallMiniSkydiveSileroVad`）：
  - `[audio]` 组件（`onnxruntime`、`sherpa-onnx`、`sounddevice`）在头部提供「安装音频组件」（有缺失时）与「卸载音频组件」（已装任意项时）；
  - `SileroVAD` 使用 `uv pip install --no-deps silero-vad` 装入受管 `.venv`（避免拉入 PyTorch）；卸载仅移除 `.venv` 内 `silero-vad` 与 `{installDir}/models/silero_vad.onnx`；若模型来自外部共享目录（如 `%LOCALAPPDATA%\MiniSkydive\models\silero_vad.onnx`）或内置目录，则标明来源路径、禁止误删外部文件。
- 设置页「语音与音频」分区规则：
  - 顶部常驻展示 `onnxruntime`、`SileroVAD`、`sherpa-onnx`、`sounddevice` 四项安装状态（全部已装时也保持可见，不再隐藏）；缺失可选依赖（`onnxruntime` / `sherpa-onnx` / `sounddevice`）时在卡片头部提供「安装音频组件」入口，已装时提供「卸载音频组件」入口；`SileroVAD` 卡片内直接提供「安装」/「卸载」（共享目录来源显示提示而不误删）；若仅缺 `silero_vad.onnx` 则安静提示运行时将自动回退 `EnergyVAD`；
  - 第一层只保留面向日常使用的「语音识别（ASR）」与「语音播报（TTS）」。ASR 下拉框采用宽列布局避免文案截断；`WS` 模式下的 `SenseVoice-Small int8` 安装/大小/重装/卸载状态、`Local` 模式的本地模型选择、`HTTP` 模式的端点表单均作为缩进子面板紧贴 ASR 行下方展示，明确从属关系；TTS 仅在开启时展示模式选择器（选 `HTTP` 时提示端点由运行时配置提供）；
  - 「麦克风采集源」与「VAD 自动断句（后端 + 静音时长）」收拢进默认折叠的「高级音频设置」，折叠态右侧显示当前摘要（如 `mic.py · SileroVAD · 450 ms`）；展开后在选 `SileroVAD` 且模型缺失时显式提示自动回退 `EnergyVAD`。

### 2.4 独立画笔（`Alt+D`）生命周期、前后台联动、直接发送与无闪烁启动

- 画笔定位保持不变：纯发给当前 ZCode 会话，0 依赖 CUA / MiniSkydive，保持 `setContentProtection(false)` 与抓底图前短暂保护；
- **空闲窗口回收与 Host attachment 唯一生命周期（`packages/desktop/src/main/screenInkOverlay.ts`）**：
  - 用户关闭或退出画笔时先 `hide()` 并启动 **3 分钟（180,000 ms）** 空闲定时器（短时间内再按快捷键近乎 0 延迟秒出）；
  - 3 分钟内未再次打开，定时器触发时彻底 `destroy()` 画笔 `BrowserWindow` 并 `detachHostAttachment()`，释放 ~60–100 MB 显存与 Chromium Renderer 内存；下次按快捷键时按需懒重建；应用退出时立即销毁并取消定时器；
  - Main 单槽追踪 `rendererHostAttachment`（`host` / `attachmentId` / `webContentsId`）与 `hostAttachment`（`screen-ink-main-*`）：
    - 热重开时若 `host` 与 `webContentsId` 均未变化且已存在 `rendererHostAttachment`，**不**再新建 `MessageChannel` 或发送新 `AttachServicePort`；
    - 仅在首次 `ScreenInkRendererReady`（先 `DetachServicePort` 旧 `screen-ink-renderer-*` 后建新槽）、切换主窗 Host 或之前挂接失败时重新投递端口；
    - `detachHostAttachment()`、窗口 `closed`、`destroyHiddenPenWindow()`、`dispose()` 均同步向 Host 发送 `DetachServicePort` 清理 `screen-ink-renderer-*`（及 `screen-ink-main-*`）；
    - 渲染层 `screenInkOverlayBridge.ts` 改为持久监听 `ScreenInkServicePort`，切换新端口时先 `dispose()` 旧 `MessagePortServiceConnection` 并关闭旧端口，防止迟到/替换端口泄漏。
- **冷启动无闪烁（2026-12-29 修正）**：
  - `packages/desktop/src/renderer/screen-ink/index.html` 初始 `cursor` 改为 `default`（不再在 HTML 解析期强设 `crosshair`）；蓝色激活边框仅在 React 挂载后通过 `body.screen-ink-ready` 显示；
  - 冷启动 `open()` 创建窗口保持 `show: false` 并记录 `pendingColdOpenShow`，不提前调用 `show()` / `focus()` / `showInactive()`；直到渲染层完成加载并触发 `ScreenInkRendererReady` 后，才一次性执行窗口展示、聚焦（或后台 `showInactive()` + `mousePassThroughManager.setEnabled(true)`）及小浮屏置顶提升；
  - 等待首帧期间若再次触发 `open()`，仅更新 `pendingColdOpenShow` 的前后台标记而不抢先显示；若 `loadPenWindowContent` 失败则清理并销毁未展示窗口，避免幽灵顶层窗。
- **前后台联动与状态机修正（2026-12-29 裁决）**：
  - 打开画笔前（`penWindow.show()/focus()` **之前**）读取主窗口状态 `{ visible, minimized, focused }`；
  - **后台判定**（遮住也算后台）：`!visible || minimized || !focused`（或无主窗口）→ 联动唤出后台小浮屏（`showInactive()`，尊重 `cuaMiniWindowEnabled`，不抢焦点、已显示时不闪烁），画笔默认进入**鼠标穿透态**（`showInactive()`，不抢当前应用焦点）；
  - **前台判定**：`visible && !minimized && focused` → 不启动小浮屏，画笔默认进入**画笔态**（`show()` + `focus()`）；
  - **后台穿透态快捷键唤回**：画笔可见未聚焦时再按画笔快捷键（`Alt+D` / 自定义快捷键），`show()/focus()/moveTop()` 的同时必须调用 `mousePassThroughManager.setEnabled(false)`，立即退出穿透态、停止 25ms 轮询并注销临时全局 `Escape` / `Ctrl+方向键`；
  - **暂存目标清理**：`screenInkOverlayOperations.ts` 的 `clear()`（全清或按 `stageIds` 删至空）与 `removeItem()`（删至空）均同步重置 `stagedTargetSession = null`，避免后续省略 `targetSession` 时误投上一轮旧会话；
  - 3 分钟空闲复用隐藏窗口时，每次 `open()` 都重新读取最新 `settings`（含 `cuaInkAutoClearAfterSend`）、重新判定前后台状态并显式重置 `mousePassThroughManager` 与 renderer 工具态（含 `ScreenInkRendererReady` 与 `ScreenInkContextUpdated` 下发 `initialMousePassThrough`）；
  - 画笔打开期间，若小浮屏可见，临时提升其置顶层级以免被画笔 `screen-saver` 层盖住；关闭画笔时恢复原 `pinned` 置顶状态。抓取 `current-chat` 干净底图时同步对可见小浮屏短暂开启 `setContentProtection(true)`，`finally` 恢复 `false`，避免小浮屏被截入合图。
- **工具栏 `Ctrl+方向键` 循环切换（2026-12-29 裁决）**：
  - 顺序包含文字旁注，全部 4 项循环：`["mouse", "pen", "label", "eraser"]`；
  - `Ctrl+→` / `Ctrl+↓` 切换下一项（末尾回绕到 `mouse`）；`Ctrl+←` / `Ctrl+↑` 切换上一项（首项回绕到 `eraser`）；
  - 画笔聚焦态由 `ScreenInkCanvas` 监听 `keydown`（在 `<input>`/`<textarea>`/`contentEditable` 内放行，保留按词移动光标）；
  - 鼠标穿透态（可能失焦）在 Windows/Linux 由 Main 临时注册全局 `Ctrl+Left/Right/Up/Down` 与未占用的 `Escape` 拦截（仅记录自身成功注册的键，退出穿透/隐藏/关闭/销毁时立即注销，绝不误删 MiniSkydive 的全局 `Escape`；macOS 不注册全局 `Ctrl+Arrow`，避免与系统空间切换冲突）。从鼠标态切向绘制工具时退出穿透并聚焦 `penWindow`，确保连续按键生效。
- **调色快捷色与画笔右键调色面板（2026-12-29 升级为连续三原色面板 + 粗细滑杆）**：
  - 取消独立 `B` / `Ctrl+B` 调色小浮窗快捷键与画布空白处右键弹出浮窗（`cuaShortcuts.inkPalette` 仅在设置 schema 中保留兼容解析，不再出现在设置页快捷键列表）；
  - 工具栏 `画笔` 按钮右侧常驻 **4 个可直接点击的快捷色色块**（默认 `["#ff3b30", "#ffd60a", "#0a84ff", "#30d158"]`，经 `AppSettings.cuaInkQuickColors` 持久化，点击立即切换到画笔并使用该颜色）；
  - **右键点击工具栏「画笔」按钮** 在其正下方弹出紧凑「调色与粗细面板」（点击外部或按 `Esc` 优先收起面板不关闭画布）：包含 4 个可自定义色槽、**连续 2D HSV 饱和度/明度色板 + 色相（Hue）滑杆 + Hex 数值显示**（实时改写当前选中色槽并持久化）、**连续粗细滑杆（`1–32px` 进度条 + 实时预览）** 及紧凑「荧光笔」开关（0.35 半透明）。
- **画笔底部长方形输入栏与目标会话上拉选择器（2026-12-29 更新）**：
  - 底部输入栏由胶囊改为紧凑**长方形圆角栏（`rounded-xl`）**；
  - 左侧新增紧凑目标会话按钮：点击弹出**上拉列表**（展示主会话与辅助会话标题，辅助会话带明确徽标），**鼠标悬浮标题时懒加载并显示该会话最近一条消息摘要**帮助定位；默认选中当前所见会话（前台取主窗当前显示的主/辅助会话，后台取小浮屏当前会话）。
- **小浮屏精简与模式切换（2026-12-29 更新）**：
  - 移除小浮屏输入区画笔按钮（保留全局画笔快捷键）；
  - 新增 `Native` / `Intent` 治理模式切换按钮（复用主窗语义，活跃会话调 `zcodeTaskService.setMode`，无会话时作用于新建会话）。
- **单按暂存多图、双击直接发送、发送后回到鼠标态与自动清屏设置（2026-12-30 裁决，取代 2026-12-29 单按直发条款）**：
  - 独立画笔窗口（`ScreenInkOverlayWindowApp`）向 `ScreenInkCanvas` 完整接入 `onStage` 与 `onRequestSendStaged`，对主窗口与后台小浮窗统一恢复「**单按进输入框，连续两下才直接发送**」并完整启用既有多图多段暂存能力：
    - **单按 `Enter` 或单击发送按钮** → 调用 `onStage` → 走 `submitComposite({ deliveryAction: "stage", commandId, targetSession })`，将当前合图与标注/说明幂等追加到 Main 唯一状态所有者 `stagedDraft`（自动 `#1 / #2 / ...` 重编号并实时广播给所有存活主窗口与小浮窗输入框，支持连续截多张图合并进同一输入框再发送），并提示轻量状态反馈（如「已暂存到输入框，连按两次发送」）；单按暂存不强制关闭画笔，便于继续补充下一张图或紧接按第二下发送；
    - **400ms 内连按两次 `Enter` 或连点两次发送按钮**（`SCREEN_INK_DOUBLE_ENTER_MS`）→ 等待在途 `stage` 完成后调用 `onRequestSendStaged` → 调 `bridge.sendStagedRequest({ targetSession })` → Main 的 `dispatchSend` 按前后台路由发送 `ScreenInkSendStagedDraft`：
      - `openedInBackground === true` 且小浮屏可见时路由给小浮屏（`MiniWindowSessionHost.onScreenInkSendStagedDraft` 合并输入框正文与全部暂存图发送 V4 `sendText`）；
      - 前台或小浮屏不可见时路由给主窗（`ScreenInkResultBridge.onScreenInkSendStagedDraft` 优先投递给当前所见 `ConversationComposer`，批量上传全部暂存图并清理已发 `sentStageIds`）；
  - **双击发送成功后状态迁移**（失败时保持原工具、笔迹与指令不清空）：
    - 发送成功后统一收起调色面板、失焦输入框并切回**鼠标穿透态**（`setPassThrough(true)`），并提示「已发送」；
    - 继续遵守设置项 `cuaInkAutoClearAfterSend`（`boolean`，默认 `true`）：开启时发送成功后自动清空当前画布墨迹/标签（`clearInk` 保留 `Ctrl+Z` 撤销栈）、语音字幕及指令文本；关闭时保留原有笔迹/旁注/指令；
  - 保留底层直接 `send` 路由（`ScreenInkOverlayEvent` `kind: "send"`）作为兼容通道；同步更新画笔底部输入栏占位提示（`screenInk.input.instructionPlaceholder` → 明确体现「Enter 暂存，连按两次发送」）。
- **所见即所得双端独立目标计算、辅助会话优先与实时重绘（2026-12-29 修正）**：
  - Main 进程分别维护 `lastDisplayedMainTarget`（主窗最后显示的会话，若最近在辅助会话内操作或切到辅助会话页签则指向辅助会话）与 `lastDisplayedMiniTarget`（小浮屏自身当前会话），**严格分开计算，互不覆盖**；
  - 小浮屏首次打开时默认选中主窗最小化/进后台前最后显示的会话（`lastDisplayedMainTarget`）；后续主窗点击切换绝不影响小浮屏；
  - 画笔在前台打开期间，临时对主窗关闭 `backgroundThrottling` 并在 `ScreenInkStagedDraftChanged` 广播后调用 `invalidate()`。
- **独立快捷键设置页目录（2026-12-30 更新）**：
  - `设置 → 快捷键` 的「全局与画笔快捷键」区移除已废弃的「调色小浮窗快捷键（`B`/`Ctrl+B`）」，保留全局可改快捷键（小浮窗、单屏画笔、唤出桌面控制、显隐反馈横栏）并补齐画笔内置快捷键只读条目（其中 `Enter` 说明同步更新为「按一次暂存到输入框，连按两次直接发送并切回鼠标态」）。
- **Win32 全遮挡检测、侧边栏全视图路由与笔宽稳定性（2026-12-30 v4.2.1 更新）**：
  - `onVisibilityChanged(true)` 不再无条件唤出小浮窗；仅在判定为后台打开画笔（`onOpenInBackground`）时才联动唤出。
  - Windows 主进程通过 `koffi` 懒加载调用 `user32` / `dwmapi`（`EnumWindows`、`IsWindowVisible`、`IsIconic`、`GetWindowRect`、`GetWindowLongW`、`DwmGetWindowAttribute(DWMWA_CLOAKED=14)`），结合精确坐标压缩矩形覆盖检查判定主窗是否被其它可见窗口**完全遮挡**（跳过自身、画笔、小浮窗、cloaked 与透明穿透窗）：部分遮挡算前台不弹小浮窗；隐藏、最小化或完全遮挡算后台弹小浮窗。非 Windows 或 `koffi` 加载失败时优雅回退 `focused === false`。
  - **侧边栏全视图与活跃面路由**：
    - `reportDisplayedSession` 扩展可选 `mainChatOccludedByFullView?: boolean`；
    - 侧边栏处于全视图且当前激活非辅助会话 tab（新标签页 / 文件 / 浏览器 / 终端 / 审查等）遮住主聊天时，视作后台状态（弹小浮窗，默认目标取 `lastDisplayedMiniTarget ?? lastDisplayedMainTarget`）；
    - 侧边栏全视图展示辅助会话时，默认目标为该辅助会话（不弹小浮窗）；
    - 侧边栏半开（主会话与辅助会话同时可见）时，以 `lastActiveSurface: "main" | "side"`（由用户 `pointerDown` / `focus` / 发送 / 页签切换更新）决定目标，关闭侧边栏或切离辅助会话时复位为 `"main"`。
  - **笔迹宽度稳定性**：`strokeOptionsFor` 仅在点序列携带真实压感值时启用 `thinning`，鼠标与橡皮擦重采样段强制 `thinning: 0, simulatePressure: false`，消除慢画与擦除时笔画变粗膨胀。
- **全视图方案 A 自动唤出、草稿/新会话首屏同步与底部上下文圆圈（2026-12-31 裁决）**：
  - **修复主窗遮挡态被焦点捕获覆盖**：[WorkspaceShellLayout.tsx](../../packages/ui/src/app-shell/WorkspaceShellLayout.tsx) 单实例对话容器的 `onPointerDownCapture` / `onFocusCapture` 不再硬编码回传 `mainChatOccludedByFullView: false`，改用与主上报 `useEffect` 同源计算的实时 `mainChatOccludedByFullView`，避免全视图切项目/新建草稿自动聚焦时将 `true` 冲成 `false`。
  - **全视图小浮窗克制触发（选项 2，2026-12-31 二次裁决，取代原「方案 A 进全视图自动弹」与「全视图下后台回复自动弹」）**：
    - **绝不在进入全视图时主动弹出小浮窗**：移除 `updateFullViewAutoReveal` / `refreshMiniWindowFullViewAutoReveal`（存在运行中后台会话时，用户切入右侧全视图阅读文档 / PDF / 网页绝不自动弹小浮窗打扰）；
    - **全视图下后台回复完成也不自动弹小浮窗**：`shouldRevealMiniWindowForBackgroundReply` 仅在主窗真正隐藏（`!mainWindowVisible`）、最小化（`mainWindowMinimized`）或被其它应用完全遮挡时自动弹小浮窗，不再因 `mainChatOccludedByFullView === true` 在全视图前台自动弹出；
    - **全视图内仅两种显式入口唤出小浮窗**：① 在全视图下启动单屏画笔（`Alt+D`，`mainChatOccludedByFullView === true` 仍用于准确判定主聊天被遮挡、使画笔联动正确唤出小浮窗并隐藏原版全视图浮动输入条）；② 用户手动按 `Alt+Space` 呼出小浮窗。普通左右分屏继续绝不自动弹。
  - **画笔直接双击发送输入框残字竞态修复（2026-12-31 裁决）**：
    - **根因**：用户在画笔内 400ms 连按两次 Enter 直接发送时，`ConversationComposer` 的 `handleSubmitStaged` 在调用 `submit()` 的同一同步帧先调用了 `inputApi.setText(nextText)`，但 Lexical 的 `onChange` 异步晚一微任务触发并递增 `contentRevisionRef`，导致 `settleSubmittedContent()` 误判 `contentRevisionRef !== cleanupRevision`（以为发送期间用户新打了字）而跳过清空编辑器，同时 `clearStagedInkDraft` 清除了缩略图与 `lastSyncedInkSegmentRef`，造成缩略图消失但 `--- 截图标注 #1 ---` 残留在输入框。
    - **修复契约**：
      - `handleSubmitStaged` 不再在调用 `submit()` 前一刻调用 `inputApi.setText(nextText)` 污染编辑器 `contentRevisionRef`；改为通过 `pendingForcedStagedSnapshotRef` 把最新暂存快照传入 `submit()`，由 `submit()` 直接合并当前编辑器文本与暂存标注文本进行发送；
      - 发送成功后同步清空 `lastSyncedInkSnapshotRef`（更新为清空后的空快照或新 revision）与 `lastSyncedInkSegmentRef`（置 `""`），并确保若编辑器中原本已由 `useEffect` 同步了旧暂存段也能干净清空（用户发送期间若真的输入了新字则只剥离已发送标注段、保留用户新输入）；同步核查小浮窗输入框（`MiniWindowSessionHost` / `MiniWindowComposer`）是否存在同源残留并一并保持一致。
  - **小浮窗首屏（含自动唤出与手动重开）优先同步主窗当前会话或新建草稿（绝不误落到运行中旧会话）**：
    - Main 追踪器 `displayedTargets` 与 `GetMiniWindowInitialTarget` / 显示同步通道完整保留主窗当前显示的**新建草稿**（`{ sessionId: null, workspacePath, workspaceIdentity?, title? }`）与已落库会话；
    - 取消 `miniAttachmentReader.ts` 中 `if (target?.sessionId)` 丢弃草稿的限制，并修复 `loadMiniWindowInitialState` 与 `refreshProjectsAndSessions` 的并发 `listLoadedOnceRef` 竞态（初始/同步目标未就绪前，列表刷新不得抢先把 `activeSession` 落成 `loaded.sessions[0]`）；
    - 小浮窗关闭走 `hide()` 保活：每次从**隐藏变为显示**（无论方案 A 自动唤出还是用户按 `Alt+Space` 手动唤出），主进程向小浮窗推送最新主窗目标（`lastDisplayedMainTarget`，支持指定已存在会话或指定 `workspacePath` 的全新草稿态）；用户已在小浮窗展开并主动在浮窗内切换/操作会话后，主窗后台变化不强行打断；
    - 当同步目标为主窗的新建草稿（`sessionId === null, workspacePath` 非空）时，小浮窗**首屏即进入该 `workspacePath` 对应项目的空白新会话/草稿视图**（顶部显示该项目与新会话态，发送首条消息时直接在该项目创建并发送），而不是显示另一个正在运行的会话（如 `zeno`）。
  - **小浮窗底部工具栏补齐 `<ChatContextUsage>` 上下文圆圈**：
    - `MiniWindowSessionHost` / `subscribeMiniWindowSession` 从当前活跃会话的权威 V4 快照同步 `contextWindow`、用量与 `sessionOutputSpeed` 四项统计；草稿/无历史消息态按空上下文处理；
    - `MiniWindowComposer` 底部工具栏接入共用 `<ChatContextUsage>` 组件（窄浮窗下自动约束悬浮卡片最大宽度与位置，避免撑破或裁切 400px 浮窗）。
  - **小浮窗最小宽度降至 `240px` 与窄宽自适应布局（2026-12-31 裁决）**：
    - 共享常量 `CUA_MINI_WINDOW_MIN_WIDTH`（`packages/shared/src/cuaDriver.ts`）从 `320` 降至 `240`（`CUA_MINI_WINDOW_MIN_HEIGHT` 保持 `240`），同步覆盖窗口最小尺寸、几何夹紧、边缘拖拽计算与配置 schema 校验；
    - 针对 `240px–300px` 窄浮窗宽度自适应排版（利用独立窗口视口宽度响应规则，零 JS 测量抖动）：
      - 宽度 `<= 300px` 时，底部模式切换按钮自动隐藏 `Native` / `Intent` 文字仅保留图标与原生 `title` / `aria-label`，并收紧控件间距；
      - 宽度 `<= 270px` 时，`MiniWindowModelPicker` 触发器隐藏思考档位文字标签（仍保留完整 `title` 提示与弹出菜单选择），模型名称以 `min-w-0 flex-1 truncate` 优雅截断，确保语音、模型选择、上下文圆圈与发送/停止按钮在 `240px` 下完整可见、零裁切、零横向滚动条；
      - `MiniWindowTopBar` 在 `240px` 下保持左侧会话标题 `min-w-0 truncate`，右侧置顶 / 展开主窗 / 关闭按钮 `shrink-0` 完整可点；`<ChatContextUsage>` 悬浮卡最大宽度按视口自适应夹紧（如 `calc(100vw - 16px)`），在 `240px` 宽下不越界裁切。
  - **桌面悬浮层可见性聚合广播（2026-12-31 裁决）**：
    - `zcodeMiniWindowController` 与 `ScreenInkOverlayController` 分别暴露轻量 `onVisibilityChanged?: (visible: boolean) => void` 回调（仅在真实可见态变化时触发）；
    - Desktop Main 聚合两者状态，新增通道 `GetDesktopFloatingOverlayVisibility`（查询）与 `DesktopFloatingOverlayVisibilityChanged`（去重推送 `{ miniWindowVisible: boolean; screenInkVisible: boolean }`），经 preload 与 `IPlatformService` 提供给主窗，供全视图浮动输入框互斥隐藏（详见 [side-pane-full-view.md](../ui/side-pane-full-view.md)）。
  - **画笔暂存/发送双向自动清屏、自动切回鼠标穿透态、底栏/顶栏拖拽修复与输入框暂存图放大预览（2026-12-31 裁决）**：
    - **暂存（发到输入框）与发送后均自动清屏 + 均自动切回鼠标穿透态**：
      - 设置键 `cuaInkAutoClearAfterSend`（默认 `true`）语义与 10 套语言包文案同步更新为「暂存或发送后自动清屏」（保持原设置 key 与 i18n key 不破坏兼容性）；在设置页修改该开关时实时推送至存活的画笔窗口（无需重开生效）；
      - 无论「单按 `Enter` / 单击发送按钮暂存到输入框（`runStage`）」还是「直接/双击发送（`handleSend` / `onRequestSendStaged`）」成功（失败时仍保持原工具、笔迹与指令不动）：
        - 统一结束待提交笔迹/旁注气泡、关闭调色面板、失焦输入框；
        - 当 `cuaInkAutoClearAfterSend` 开启时，**立即**执行 `clearInk`（保留 `Ctrl+Z` 撤销栈）并清空指令文本与语音字幕 `voiceCaption`；
        - **无论自动清屏开关是否开启，暂存或发送成功后均自动切回鼠标穿透态（`setPassThrough(true)`）**；
      - **保护 400ms 双击发送**：首次单按暂存成功后立即清屏并记 `hasStagedAnyRef = true`，但切回鼠标穿透态延迟至 400ms 双击窗口剩余时间结束后执行（若在 400ms 内按下第二次 Enter 或连点发送按钮，立即取消该延迟并直接触发 `onRequestSendStaged()` 发送刚暂存批次，发送完成后再切回鼠标穿透态；绝不因清屏导致重复截空图，也不因过早切穿透丢失第二次 Enter）。
    - **输入框画笔暂存缩略图点击居中放大查看**：
      - `ScreenInkStagedDraftStrip`（主窗 `ConversationComposer` 与小浮窗 `MiniWindowSessionHost` 共用）将每张 `#1/#2/...` 暂存缩略图改为可点击触发器（`cursor-zoom-in`、无障碍标签），点击后复用居中缩放预览弹窗 `ImagePreviewDialog`（居中展示、50%–300% 滚轮/按钮缩放、拖拽平移、多张暂存图左右切换与下载）；右上角移除 `×` 按钮调用 `stopPropagation` 绝不误触预览。
    - **画笔底栏可拖动与顶栏/底栏拖动保持当前工具态不变**：
      - 底部浮动输入栏（`screen-ink-instruction-bar`）左侧将原先无图标的 8px 占位改为清晰可见的 6 点 `GripVertical` 拖拽把手（与顶部工具栏视觉一致、舒适命中宽度），栏内非输入/非按钮空白区域仍可拖动；
      - 顶部工具栏拖拽（`toolbar-drag`）、底部输入栏拖拽（`instruction-drag`）与四角缩放（`instruction-resize`）**绝不切换鼠标/画笔工具态**：若起拖前处于鼠标穿透态（`mousePassThroughRef.current === true`），仅向 Main 临时暂停穿透（`setScreenInkMousePassThrough(false)`）以防中途被 25ms 命中轮询打断，**不改变 React `mousePassThrough` 工具态（图标不跳变为画笔）**；松手或取消（`finishGesture`）后立即上报最新 `[data-ink-chrome="true"]` 矩形并恢复 `setScreenInkMousePassThrough(true)`；
      - `ScreenInkOverlayWindowApp` 根捕获 `onPointerDownCapture` 排除 `[data-ink-chrome="true"]`，点击或拖动顶栏/底栏把手不误触发 `notifyStroke`。
  - **2027-01-01 取代说明**：独立后台小浮窗（`zcodeMiniWindow`）、旧默认顶部画笔调色栏与空白画布强制抓图条款已由新正式规格 [unified-screen-ink-overlay-and-turn-timing.md](./unified-screen-ink-overlay-and-turn-timing.md)（`Status: ready-for-agent`）取代；统一悬浮画笔对话条、`Alt+X` 静默定格、右键快捷选单、穿透态中键、📷 按需抓屏、上方展开 Zeno V4 会话抽屉及单轮模型/工具用时重置均以该新规格为唯一权威口径。本文件继续维护 MiniSkydive 独立可选扩展与应用退出统一强清理条款。

```text
Main: ScreenInkOverlayController
  ├── 唯一持有: penWindow / activeSession / pendingColdOpenShow
  │            / hostAttachment (screen-ink-main-*)
  │            / rendererHostAttachment (screen-ink-renderer-*)
  │            / mousePassThroughManager
  │            / stagedDraft (entries[], revision, stagedTargetSession)
  ├── 冷启动: open() → createWindow(show:false) → loadPenWindowContent() [cursor=default]
  │                    → ScreenInkRendererReady → attachRendererPort(先 detach 旧槽)
  │                    → revealPendingColdOpen() → show()/focus() 或 showInactive()+passThrough(true)
  ├── 热重开: open() → 刷新 settings → 仅 host 变化或无 renderer 槽时新建 port → 展示窗口
  ├── 后台穿透态快捷键唤回: show()/focus()/moveTop() → mousePassThroughManager.setEnabled(false)
  ├── 单按暂存: Enter / 发送按钮 → onStage → submitComposite(deliveryAction="stage", commandId, targetSession)
  │              → stagedDraft.stage()（幂等追加多图 #1/#2/... 并广播 ScreenInkStagedDraftChanged 给主窗与小浮屏输入框）
  │              → ok === true → cuaInkAutoClearAfterSend === true 时立即 clearInk + 清空 instruction/caption
  │                           → 400ms 双击窗口结束后切回鼠标穿透态(setPassThrough(true))
  ├── 双击发送: 400ms 内连按两次 Enter / 发送按钮 → 取消延迟切穿透 → 等待在途 stage → onRequestSendStaged → sendStagedRequest(targetSession)
  │              ├── 后台且小浮屏可见 → MiniWindowSessionHost.onScreenInkSendStagedDraft ─┐
  │              └── 前台 / 兜底主窗  → ScreenInkResultBridge.onScreenInkSendStagedDraft  ─┴─► deliverStagedScreenInkToCurrentChat → V4 sendText + clear(sentStageIds)
  │              → ok === true → 切回鼠标穿透态(setPassThrough(true))
  │                           → cuaInkAutoClearAfterSend === true 时 clearInk + 清空 instruction/caption
  └── 关闭/销毁/切换 Host: detachHostAttachment() 同时 DetachServicePort main 与 renderer
```

### 2.5 应用退出统一强清理（Electron `before-quit`）

Desktop Main 在首次 `before-quit` 拦截并并行执行所有桌面运行时清理（设 **2.5 秒硬上限**，超时直接 `taskkill /PID <pid> /T /F` 或 POSIX 进程组强杀后放行退出）：
- 停止 `MiniSkydiveProcessManager` 并销毁 `MiniSkydiveFeedbackBar`；
- 停止 `CuaDriverProcessManager`（见 [cua-trycua-driver-mcp.md](./cua-trycua-driver-mcp.md)）；
- 停止 `LocalSenseVoiceProcessManager`；
- 销毁 `ScreenInkOverlayController` 窗口与后台小浮窗。

## 3. 状态所有者与时序图

```mermaid
sequenceDiagram
    participant User as 用户
    participant UI as 设置页 (MiniSkydiveSettingsSection)
    participant Main as Desktop Main<br/>(MiniSkydiveProcessManager & FeedbackBar)
    participant Host as Window Local Host<br/>(MiniSkydiveConfigSync)
    participant Py as Python skydive_agent<br/>(127.0.0.1 + Bearer)
    participant ASR as SenseVoice WS Bridge

    Note over Main: 唯一持有：安装/卸载 / 子进程 / 端口 / Token / 浮条窗口 / 全局快捷键 / 空闲回收
    Note over Host: 唯一持有：内存态模型与 API Key 解析及同步（不挂载 CuaTask）

    User->>UI: 点击「安装」
    UI->>Main: InstallMiniSkydive (uv venv)
    Main-->>UI: 进度流 → installed
    User->>UI: 开启 miniSkydiveEnabled
    Main->>Main: 仅在 installed && enabled 时注册 Alt+Shift+Space / Alt+Shift+H

    User->>Main: 按 Alt+Shift+Space
    Main->>Py: 懒启动 skydive_agent (--lazy-audio + env Token)
    Main->>Host: syncConfig()
    Host->>Py: POST /v1/config (Bearer + 内存模型/ASR/VAD/TTS)
    Main->>Main: 懒创建并显示 FeedbackBar (直连 WS /v1/session)

    opt 用户开启 LIVE 语音
        Main->>ASR: ensureAsrReady() 懒启动
    end

    User->>Main: 隐藏浮条且无活跃任务/语音超过 miniSkydiveKeepAliveMinutes
    Main->>ASR: releaseAsr()
    Main->>Py: POST /v1/shutdown (2s 超时杀进程树)
    Main->>Main: destroy() 浮条 BrowserWindow (0 MB)
```

## 4. 验收场景

1. **未安装零占用**：冷启动时无 Python 进程、`Alt+Shift+Space` 不拦截、无浮条渲染进程；「设置 → MiniSkydive」显示未安装卡片与一键安装入口。
2. **安装-使用-回收闭环**：一键安装并启用后，唤出浮条、打字、LIVE 语音（SenseVoice 懒启无 WinError 1225）、物理 `Esc` 急停、开着 `Alt+D` 画笔圈选被 MiniSkydive 实时看到均正常工作；隐藏超时后 Python 进程与浮条窗口均彻底销毁。
3. **立即关闭与彻底卸载**：关闭总开关不等超时立刻清进程/毁窗口/注销快捷键；点击卸载后清空 `{dataBaseDir}/.zcode/tools/miniskydive/`，重启保持未安装态。
4. **独立画笔 3 分钟回收**：按 `Alt+D` 打开再关闭，3 分钟内再按秒出；静置超过 3 分钟后窗口被 `destroy()`（Renderer 进程数回落），再次按 `Alt+D` 正常重建可用。
5. **与 CUA 彻底解耦**：关闭 MiniSkydive 且开启 `cuaEnabled` 时，主会话/Antigravity 的 CUA 走 `trycua/cua-driver` 且 0 启动 Python；关闭 `cuaEnabled` 且开启 MiniSkydive 时，主会话不挂载 CUA 工具而 MiniSkydive 独立可用。
