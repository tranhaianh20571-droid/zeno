# MiniSkydive 桌面控制直连与独立画笔方案

Status: superseded (by [miniskydive-optional-extension.md](./miniskydive-optional-extension.md) and [cua-trycua-driver-mcp.md](./cua-trycua-driver-mcp.md))
Supersedes: [cua-driver-and-single-screen-ink.md](./cua-driver-and-single-screen-ink.md)、[cua-local-runtime-and-realtime-voice-ink.md](./cua-local-runtime-and-realtime-voice-ink.md)

## 1. 背景与目标

前序方案把自研 TS 快慢脑强行套在 `trycua/cua-driver`（后台 UIA + 前台 grant）上，又把画笔纠偏、实时墨迹喂帧与 CUA 状态面板缠在一起，导致：
- Windows 现代应用（Chrome/Electron/微信/QQ）大量后台输入不可用，频繁陷入 `background_unavailable` / `foreground_grant_required` / 无效重试；
- 自研大脑维护成本高，延迟与成功率明显不如原版 `MiG-NJU/MiniSkydive`；
- 设置页混杂了驱动诊断、画笔参数、语音服务和虚拟光标等无关项。

本方案彻底转向 **直接托管原版 `MiG-NJU/MiniSkydive` Python 引擎（Apache-2.0）+ Electron 薄壳反馈浮条 + 完全独立的单屏画笔**，并把资源占用、内存回收与进程生命周期作为硬约束设计。

## 2. 产品规则与关键裁决

### 2.1 两大场景与独立画笔

1. **场景 1：模型 / Worker 直接调用桌面任务**（沿用 `CuaTask` / `zcode_cua_task` 工具名与既有 Intent Worker 派发/权限规则）
   - 直接交由 `MiniSkydive` 引擎执行；
   - **默认隐藏反馈浮条**（不创建浮条 `BrowserWindow`，0 渲染进程内存），任务完成后回传摘要（与可选终图路径）给调用方，对话工具卡同步展示运行状态；
   - 运行期间按 `Esc` 急停，也可随时按显隐快捷键拉出浮条查看当前进展/插话/停止。
2. **场景 2：用户通过快捷键唤出指挥**（默认 `Alt+Shift+Space`，可在设置页修改）
   - 懒启动 `MiniSkydive` 并**显示**反馈/指挥浮条，支持直接打字或语音发送指令给 `MiniSkydive`。
3. **独立显示 / 隐藏反馈浮条快捷键**（默认 `Alt+Shift+H`，可在设置页修改）
   - 随时 toggle 反馈浮条显隐，不影响在跑的任务；`Esc`（仅在任务活跃或浮条聚焦时注册拦截）立即急停当前任务。
4. **独立单屏画笔（默认 `Alt+X` / `Alt+D`，完全解耦）**
   - 删除「画笔纠偏」按钮、目标切换胶囊（`TargetCapsule`）、`liveInkSampler` 实时喂帧、`screenInkTaskPanel` 紧凑状态面板与 `correct-cua-task` 路由；
   - 单屏画笔 100% 纯发给当前 ZCode 会话，**0 依赖、0 调用 MiniSkydive**；
   - **发送后保持画笔模式与零闪烁抓底图（2026-12-28 方案 1A 裁决）**：
     - `current-chat` 投递成功后**不关闭/销毁画笔窗口**，保留已有笔迹、旁注与指令草稿，仅当用户主动点 `×` 或按 `Esc` 才退出画笔模式；
     - 平时保持 `win.setContentProtection(false)`（取消 `WDA_EXCLUDEFROMCAPTURE`），使 MiniSkydive 的 GDI `BitBlt` 截屏直接实时看到屏幕画笔内容（已知代价：工具栏、边框与输入框也会进入 MiniSkydive 截图）；
     - 仅在 `capturePrimaryScreen` 抓取 `current-chat` 干净底图的瞬间执行**无藏窗保护切换**：`win.setContentProtection(true)` → 短等待（~30ms，供 DWM 应用 `WDA_EXCLUDEFROMCAPTURE`）→ `desktopCapturer.getSources()` 抓底图 → `finally` 立即恢复 `win.setContentProtection(false)`；全程**不再调用 `win.setOpacity(0)` / `win.hide()`**，Renderer 也不再切换 `chromeHidden = true`，消除按 Enter 发送时的整窗与工具条闪烁（若窗口不支持 `setContentProtection` 或未来实机驱动不兼容，则保留兜底退回 `hide()` 路径）。
     - 验收场景：① 在画笔写字/画圈按 Enter 发送，肉眼无整窗消失或工具条闪烁；② 合成发给 ZCode 的底图不含旧笔迹双绘或工具栏；③ 发送后画笔窗口与已有笔迹/旁注/指令保持可见可用；④ 抓图结束后 MiniSkydive 截屏仍能实时看到屏幕画笔内容。

### 2.2 引擎与双协议适配（`apps/miniskydive-runtime/`）

- 仅 vendor `MiG-NJU/MiniSkydive`（Apache-2.0）纯源码 `src/skydive_agent/`、`LICENSE`、`NOTICE` 与精简 `pyproject.toml`（不带 arena/android/linux/app/pdf/模型权重）。
- **双协议 LLM 适配**：
  - 保留原有 `/v1/chat/completions`（`deepseek` / `openai` / `kimi`）；
  - 新增 `openai_responses` dialect（`/v1/responses`）：把 `messages`（含 `image_url` data URL）转为 `instructions` + `input`（`input_text` / `input_image`），兼容 SSE 流式（`response.output_text.delta` / `response.completed`）与非流式 JSON，提取 `usage.cached_tokens`，保留 temperature HTTP 400 自动省略与 `reasoning.effort` 映射。
- **鉴权与隐私**：
  - 监听 `127.0.0.1:<随机空闲端口>`；
  - 启动时生成 32 字节随机 Token 经子进程 env `SKYDIVE_LOCAL_AUTH_TOKEN` 传入，在 `api/security.py` 对全部 HTTP 与 WebSocket 请求用 `hmac.compare_digest` 校验 Bearer Token（WS 兼容 `?token=`）；
  - API Key 由 Host 在内存态通过已鉴权 loopback `POST /v1/config` 注入，绝不落盘到 `config.toml`/`.env`、绝不进 Renderer、绝不写日志。

### 2.3 盯屏策略（空闲默认关，干活完整保留）

- **空闲主动盯屏开关**：`cuaProactiveScreenWatch`（默认 **`false`**）。
  - 关闭时：`is_idle` 空闲期 **0 截图、0 token、0 CPU**；
  - **干活时（`not is_idle`）**：完整保留原版帧闭环（每步动作后 `post_action_settle_ms` 抓帧确认 + `wait`/慢脑期间变化帧按 `active_stream_min_interval_s` 唤醒），执行效果与原版一致。
- 在「电脑控制」设置页提供「空闲主动盯屏」开关，并明确提示开启后空闲会持续截屏并消耗 token。

### 2.4 资源、内存与进程回收硬约束

| 维度 | 约束 |
| --- | --- |
| 冷启动 | 0 Python 子进程、0 浮条 `BrowserWindow`（0 额外内存） |
| 单例与端口 | Desktop Main `MiniSkydiveProcessManager` 唯一持有；随机空闲 loopback 端口；仅 `desktop-local` 允许启用 |
| 音频懒加载与完整原生栈 | 纯视觉 `CuaTask` 保持 `--lazy-audio` 零 ONNX 占用；反馈横栏直连原版 `WS /v1/session` + `EnergyVAD`（默认，0 ONNX 内存），可选切换 `SileroVAD`、Python `audio/mic.py` 直采、`audio/asr.py`（`ws` 直连 Zeno SenseVoice / `local` / `http`）与 `[audio]` 依赖一键安装 |
| 会话内存回收 | 新增 `DELETE /v1/sessions/{id}` 取消任务、释放历史/截图引用并 `gc.collect()`；`SessionManager` LRU 上限（最多 4 个会话）；一次性 `CuaTask` 结束即释放；横栏长期会话可选保留 `persistent_desktop_memory` |
| 磁盘归档上限 | `frame_retention_max_files = 300`、`frame_retention_max_bytes = 128 MiB`、`frame_retention_max_age_hours = 2.0`、`min_keep = 24`、`watch_max_edge = 1280`、`jpeg_quality = 60`、`context.max_tokens = 65536`；默认开启 `prefill_on_rollover = true` |
| 空闲自动回收 | 无活跃任务 + 浮条隐藏 + 无活跃语音流后，经 `cuaKeepAliveMinutes`（默认 3，可设 `0` 立即回收）触发 `POST /v1/shutdown`，等 2s 后 Windows `taskkill /PID <pid> /T /F`（POSIX 杀进程组）彻底清树 |
| 浮条窗口回收 | 隐藏超时（同 `cuaKeepAliveMinutes`）且无活跃任务时 `destroy()` 浮条 `BrowserWindow`，释放 ~60–100 MB Chromium renderer 内存 |
| 物理 Esc 急停 | 横栏 `WS /v1/session` 启用原版 `GlobalEscMonitor`（Win32 只读 `GetAsyncKeyState(0x1B)` 25ms 轮询，忽略合成按键，双击暂停聆听，不劫持其他软件 `Esc`） |
| 异常崩溃 | 清理 PID/端口/状态，不做无限重启死循环；`input_text` 捕获 `asyncio.CancelledError` 返回 HTTP 200 `{status:"cancelled"}` |
| 依赖隔离 | Python venv 通过 `uv` 按需安装到 `{dataBaseDir}/.zcode/tools/miniskydive/.venv`，可选 `[audio]` 按需安装，不进 Git、不污染系统 Python |

### 2.5 反馈横栏交互（直连原版 `WS /v1/session`）

- **形态**：`560px` 宽磨砂圆角悬浮横栏胶囊；左侧圆点把手采用 Electron 原生 `WebkitAppRegion: "drag"`（所有交互控件标 `"no-drag"`），主进程监听 `moved` 200ms 防抖持久化位置（`miniSkydiveBarGeometry`）。
- **内部透明连接**：主进程 `MiniSkydiveProcessManager` 代理/直连 `ws://127.0.0.1:<port>/v1/session?token=...`，永远不要求用户手填任何 `WS` 地址。
- **左半状态/语音胶囊**：本身即为可点击的 `LIVE` 语音开关（对齐原版 `FloatingCompanionView`），开启后进入持续聆听，走原版 `EnergyVAD`/`SileroVAD` 自动断句直发执行、实时 `partial` 字幕、任务中开口打断（barge-in）；录音中按 `Esc` 优先取消/暂停。
- **实时反馈**：直接消费原版 `WS /v1/session` 事件（`computer.label.updated` / `say` / `task.updated` / `action` / `error` / `live.state` / `live.activity`），上方气泡卡实时展示当前步骤与回复，抽屉记录历史步骤。
- **主窗工具卡**：Host `MiniSkydiveService` 同步订阅 `WS /v1/stream?session_id=...`，把每一步实时进度推到 `CUA_RUNTIME_STATE_BROADCAST_CHANNEL`。

### 2.6 全量原版非 UI 优化开关与默认值（设置页统一收进 `?` 小问号提示）

- **执行与推理**：`cuaEarlyActionOnPartial`（边说边预执行，默认 `true`）、`cuaSlowBashEnabled`（慢脑 Bash 工具，默认 `true`）、`cuaPersistentDesktopMemory`（横栏跨轮桌面记忆，默认 `true`）、`cuaShowVirtualCursor`（AI 虚拟光标，默认 `true`）、`cuaDisplayTarget`（目标显示器，默认 `"auto"`）、`cuaProactiveScreenWatch`（空闲主动盯屏，默认 `false`）、`cuaFallbackVisualModel`（可选备用视觉模型）、`cuaRealtimeModel`（可选 OpenAI Realtime / Gemini Live，配置后自动走 `llm/realtime_bridge.py`）。
- **语音与播报**：`cuaMicSource`（`"renderer"` 前端带 AEC/NS 30ms 直传 `WS /v1/session` 默认 | `"python"` 原生 `audio/mic.py`）、`cuaVadBackend`（`"energy"` 默认 0 ONNX | `"silero"`）、`cuaAsrMode`（`"ws"` 默认复用 Zeno SenseVoice | `"local"` | `"http"`）、`cuaAsrLocalProfile`（`sensevoice-small` / `paraformer-zh` / `whisper-small`）、`cuaTtsEnabled`（语音播报开关，**默认 `false`**）、`cuaTtsMode`（`"native"` Windows SAPI 默认 | `"http"`）。

- 所有长篇说明文案统一收进选项旁的 **小问号圆圈 `?`**（复用 `ControlHintTooltip`，悬停或点击弹出），页面保持清爽不堆小字。

1. **「电脑控制」设置页**（精简后仅保留 MiniSkydive 相关项）：
   - 总开关（启用桌面控制 `cuaEnabled`）
   - MiniSkydive 运行环境（未安装 / 就绪 / 运行中 PID + 一键安装 / 卸载）
   - 视觉执行模型（跟随当前会话模型 / 手动覆盖）
   - 空闲主动盯屏开关（`cuaProactiveScreenWatch`，默认关闭；`?` 说明仅空闲生效，开启持续截屏消耗 token，关闭不影响任务内每步确认）
   - 空闲自动回收时间（`cuaKeepAliveMinutes`，0–10 分钟，默认 3；`?` 说明无任务/浮条隐藏/未开麦超时后结束子进程并销毁隐藏浮条，`0` = 任务完立即回收）
   - 语音输入服务（保留，不动主输入框 `localSenseVoice`）
   - 快捷键说明（唤出指挥 `Alt+Shift+Space`、显隐反馈浮条 `Alt+Shift+H`、`Esc` 急停）
2. **独立「画笔」设置页**（`settingsNavigation` 新增 `"screenInk"`，位于「电脑控制」之后）：
   - `?` 提示：独立单屏画笔，仅将标注与截图发给当前 ZCode 对话，不启动桌面控制；
   - 画笔颜色（`cuaInkBrushColor`）、画笔粗细（`cuaInkBrushWidth`）、图例约定（`cuaInkLegend`）、画笔与调色板快捷键说明。

### 2.7 面向模型的系统提示词与工具描述（CLI 同步契约）

- 保留 ZCode 原有的工具分工（网页优先 Browser Use、CLI/API/SSH 优先、仅原生桌面/OS/黑盒 GUI 调 `CuaTask`）、Intent 模式派 Worker 规则、并发 FIFO、`untrusted evidence` 安全边界与静态字节稳定（保护 Prompt Cache）。
- 移除所有旧 `cua-driver`、`background-first`、`background_unavailable` 与 foreground grant 描述，明确说明底层为 **MiniSkydive 视觉+键鼠桌面代理**：会真实操作桌面（可能切换焦点/移动鼠标/发送按键），调用方应提供完整可验证的终态 `goal`；工具调用期间反馈横栏默认隐藏（用户可用 `Alt+Shift+H` 显隐、`Esc` 急停）。
- `CuaApps` / `zcode_cua_apps` 移除 `cua-driver doctor` 描述（`includeDoctor` 参数保留作 schema 兼容并标注 deprecated）；`CuaOverlay` / `zcode_cua_overlay` 说明独立画笔（默认 `Alt+D`）不启动桌面控制。
- 四处同步点：`desktop.ts`（`DESKTOP_CUA_CONTRACT_TEXT`，子代理复用）、`system-prompt-append.ts`（`ANTIGRAVITY_DESKTOP_CUA_CONTRACT`，仅替换工具名为 `zcode_cua_*` 其余逐字节同文）、`tool/handlers/cua.ts`、`zcode-host-cua-tools.ts`。

## 3. 状态所有者与时序图

```text
Main: MiniSkydiveProcessManager ◄── 唯一子进程生命周期、端口、随机 Token、空闲回收、强杀进程树
Main: MiniSkydiveFeedbackBar    ◄── 唯一浮条窗口生命周期（懒创建、显隐切换、空闲销毁）
Host: MiniSkydiveService        ◄── 唯一任务队列（FIFO 单活跃）、config 内存注入、cancel 与结果归属
Main: ScreenInkOverlayController ◄── 纯画笔窗口（仅发送合图到主窗当前对话，0 桌面控制依赖）

场景 1（模型 / Worker 调 CuaTask）：
  CLI CuaTask/zcode_cua_task → Host MiniSkydiveService
    → Main ensureStarted()（浮条保持隐藏不创建）
    → POST /v1/config (Bearer + 内存模型配置, proactive_screen_watch=设置值)
    → POST /v1/input/text (isolated session_id)
    → 完成 / cancel / turn-failed → DELETE /v1/sessions/<id> → 返回摘要给调用方 → 启动空闲回收计时

场景 2（用户按 Alt+Shift+Space）：
  Main globalShortcut → ensureStarted() → show feedback bar → 用户打字/语音 → POST /v1/input/text

显隐快捷键（Alt+Shift+H）：
  Main globalShortcut → toggle feedback bar visibility（不中断在跑任务）
```

## 4. 清理与保留边界

- **删除**：`packages/services/src/cua-brain/**`、`packages/services/src/cua-driver/**`、`packages/desktop/src/main/cuaDriverProcessManager.ts`、`packages/desktop/src/main/cuaTransparentOverlay.ts`、`packages/desktop/src/main/cuaTransparentOverlayContent.ts`、`packages/desktop/src/main/cuaOverlayModel.ts`、`packages/desktop/src/main/screenInkTaskPanel.ts`、`packages/desktop/src/renderer/src/ScreenInkCompactTaskPanel.tsx`、`packages/ui/src/screen-ink/{TargetCapsule,targetCapsuleState,liveInkSampler}*`。
- **保留**：主输入框 `localSenseVoiceProcessManager.ts` / `localSenseVoiceBridge.ts` / `cuaToolInstaller.ts` 的 `sensevoice` 能力；历史 `mcp__computer-use__*` UI 回放；`Alt+Space` 后台小浮窗；独立单屏画笔（纯发送给当前对话）；`CuaTask` / `zcode_cua_task` 工具名与 Intent Worker 规则。
