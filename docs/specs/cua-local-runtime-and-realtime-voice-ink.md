# CUA 实机一键就绪、原生离线极速语音与默认低延迟「边说边画」闭环方案

Status: superseded (by [miniskydive-desktop-agent-and-standalone-ink.md](./miniskydive-desktop-agent-and-standalone-ink.md))
Predecessor: [docs/specs/cua-driver-and-single-screen-ink.md](./cua-driver-and-single-screen-ink.md)（工单 01–05 已全部 `done`）

## 1. 背景与待解决缺口

前序方案（工单 `01`–`05`）已完成 `ICuaDriverService`、`CuaDesktopScheduler`、`CuaBrainService`（TS 版 MiniSkydive 快慢脑）、单屏透明覆盖层/虚拟光标、单屏 `perfect-freehand` 画笔、可插拔 OpenAI 兼容 ASR 与 `Alt+Space` 后台小浮窗的全部框架与单测落地。但在 Windows 真机联调中暴露出三个直接影响用户体感的实机缺口：

1. **驱动未就绪且协议待对齐**：设置页打开「电脑控制」后，因本机尚未安装 MIT `cua-driver.exe`，点击「重新检测」报 `doctor failed: connect ENOENT \\.\pipe\zcode-cua-driver-...`；同时当前 `PipeCuaDriverTransport` 发送自定义 JSON-lines（`{ id, method, params }` / `{ id, ok, result }`），与上游 `trycua/cua` 真实二进制的 CLI 参数和 JSON-RPC 2.0 / MCP 协议尚未完成实机对齐。
2. **缺少原版级本地极速语音（`SenseVoice-Small int8`）的一键安装**：原版 MiniSkydive 依靠本地量化 `SenseVoice-Small int8` 获得极低延迟 partial（零网络 RTT、免登录、免 API Key）；ZCode 虽然已有 `sensevoice-ws` 传输客户端，但没有原生零 Python 的本地引擎一键下载与托管生命周期。
3. **缺少默认低延迟「边说边画」实时闭环**：当前画笔只在点击「发送」时合图提交，未支持在桌面语音指挥态中“一边说话、一边落笔圈选”时自动将最新墨迹快照实时喂给 CUA 执行大脑；同时云端模型 `fast` 快步默认走 `thinking: "low"`，首步延迟偏高。

本方案目标是**不增加多余档位开关、不要求配置第二套执行模型、不把大二进制提交进 Git**，把上述三块补齐为可真机实测的端到端闭环。

---

## 2. 产品规则与关键裁决

### 2.1 统一一键按需下载框架（`{dataBaseDir}/.zcode/tools/`）

- **不直接塞入 Git、不强迫非 CUA 用户承担体积**：`cua-driver` 与 `SenseVoice-Small int8` 两个原生二进制/模型包均走**设置页一键按需下载**（支持未来打包脚本复用同一清单与校验逻辑，但源码仓库绝不提交 `.exe` 或百 MB 模型）。
- **托管目录**：统一落盘在 `{dataBaseDir}/.zcode/tools/<toolId>/`：
  - `versions/<version>/`：版本化安装目录；
  - `current/`（或元数据指针 `installed.json`）：原子切换当前生效版本，切换成功后清理旧版本；
  - `NOTICE.txt`：保留上游 MIT / Apache-2.0 版权与协议声明；
  - 下载临时文件放 `.staging/<attemptId>/`，校验通过后再原子重命名，失败/取消立即清理不留残片。
- **下载链路与安全**：
  - 复用 Zeno 统一动态代理链路（优先级：Zeno 代理设置 > 环境变量 > Windows/macOS 系统代理，含自定义 CA 证书），流式推送下载/解压/校验进度百分比与字节数，**全阶段支持用户主动取消**；
  - 每个版本固定 manifest（下载 URL、平台/架构、字节上限、**强制 SHA-256 校验**，不信任未校验二进制）；
  - **合规红线**：严格仅拉取纯 MIT `cua-driver` 核心与 Apache-2.0/MIT `sherpa-onnx` + `SenseVoice-Small int8`，**绝不下载或加载 AGPL `cua-perception`（OmniParser）**；
  - **远端守卫**：仅 `serviceAuthorityMode === "desktop-local"` 允许下载、安装、卸载与启动本机工具；SSH/WSL/Docker 与 standalone server 恒 fail-closed。

### 2.2 `cua-driver.exe`（MIT）上游协议对齐与一键安装

- **先核对上游真实契约，再接线**：
  - 在写下载器前，必须固定上游 `trycua/cua` 目标 release/tag 与对应 `win32-x64`（及可选 `darwin-arm64`）纯 MIT 产物，逐项核对真实可执行文件的：
    1. 启动子命令与监听参数（如 `serve` / `--embedded` / `--socket` 或 stdio MCP 模式）；
    2. 帧格式与协议头（JSON-RPC 2.0 `{ jsonrpc: "2.0", id, method, params }` vs 行分隔 JSON / Content-Length）；
    3. `doctor`、`list_apps`、`get_window_state`、`run_steps`、`capture_window`、`value_readback`、`get_z_order`、`foreground_window`、`cursor_position` 的方法名、参数与返回字段映射；
    4. 环境变量/标志禁止加载任何 AGPL perception 组件。
  - 在 `packages/services/src/cua-driver/` 中将 `PipeCuaDriverTransport`（或新增协议适配层）对齐到上游真实协议，保留严格的 Zod 输出校验与既有 `ICuaDriverService` 业务契约不变。
- **可执行文件解析优先级**：
  1. `ZCODE_CUA_DRIVER_PATH`（开发/覆盖调试最高优先）
  2. `{dataBaseDir}/.zcode/tools/cua-driver/`（一键下载托管目录，由 `installed.json` 指向已校验版本）
  3. 安装包资源目录 `resources/tools/cua-driver/cua-driver(.exe)`
  4. 本机 `PATH`
- **诊断态与 UI 体验修正**：
  - `doctor()` 必须在未找到二进制时**直接返回结构化未安装态**（`available: false`, `status: "not_installed"`, `reason: "未安装本地桌面驱动 cua-driver"`），绝不再先尝试连接不存在的 Named Pipe 导致界面显示生硬的 `doctor failed: connect ENOENT \\.\pipe\...`；
  - **设置 → 电脑控制 → 驱动诊断** 卡片提供：**「一键下载安装」**（未装时）/ **「更新 / 重新安装」** / **「卸载」** + 实时进度条 + 取消按钮；安装完成后自动启动守护进程并刷新 `doctor` 为「驱动可用（版本号 + UIA/WGC 能力）」。

### 2.3 原版离线极速语音 `SenseVoice-Small int8`（`sherpa-onnx` 原生零 Python，可选）

- **可选、不强装、随时切换**：
  - `voiceInputProvider` 扩展为 `"official" | "openai-compatible" | "local-sensevoice"`（默认维持 `"official"`；旧设置完全兼容）；
  - 在 **设置 → 电脑控制 → 语音输入服务** 的「服务类型」下拉中新增 **`本地离线（SenseVoice-Small）`**，选中后若未安装则展示 **「一键下载（含引擎与 int8 模型）」** + 进度条 + 取消按钮 + 磁盘占用提示，已安装则展示版本、模型路径与「卸载清理」。
- **零 Python 强依赖原生架构**：
  - 下载固定版本的原生 `sherpa-onnx` 推理运行时（C++/ONNX Runtime，无需安装 Python/PyTorch/CUDA）与 `SenseVoice-Small int8` 量化模型（含 `tokens.txt` 与轻量 VAD 模型，按需支持中/英/日/韩/粤混合识别与标点/ITN）；
  - Desktop Main 新增机器级单例 **`LocalSenseVoiceProcessManager`**（`packages/desktop/src/main/localSenseVoiceProcessManager.ts`）：
    - 仅 `desktop-local` 且用户选中 `local-sensevoice` 并开始录音时**按需懒启动**（应用冷启动不常驻占内存）；
    - 监听 `127.0.0.1` 随机空闲端口，并校验启动期生成的一次性私有 Bearer Token（防本机其他进程蹭用或注入）；
    - 将协议适配为本仓已有的 `sensevoice-ws` JSON/PCM16 帧（或直接复用的轻量 WS 协议），Host `createRoutedVoiceInputService` 无缝接入；
    - 录音结束且无活跃桌面语音会话后，沿用 `cuaKeepAliveMinutes`（默认 3 分钟）热保活，超期/切走 provider/卸载/应用退出彻底终止进程树释放内存；
    - 使用本地离线语音时**免官方登录、免 API Key**（`useComposerVoiceInput` 与画笔语音按钮放行 `voiceInputProvider === "local-sensevoice"`）。

### 2.4 默认低延迟「边说边动」与画笔实时喂帧（无多余档位开关）

- **不加冗余模式开关**：
  - **不新增**「安全档 / 激进档」「云端切思考开关」等繁琐开关；用户打开语音指挥即可默认享受低延迟体验。
  - **不要求配置第二套执行模型**：CUA 执行大脑默认继续复用当前会话模型（`跟随当前会话模型（需支持视觉）`）；保留设置页「CUA 视觉执行模型」下拉框作为可选覆写入口（已确认保留）。
- **100% 确定性入口分流（零 AI 猜路由）**：
  - **主会话车道**：主窗/小浮窗文字聊天、无 CUA 任务时的普通 `Alt+D` 画笔提问 → 发给**主会话 AI**（0 启动 `cua-driver`）。
  - **CUA 执行大脑快车道**：
    1. 主会话调用 `CuaTask` 工具；
    2. 有活跃 `CuaTask` 时从浮条/小浮窗点「画笔纠偏」（或在画笔底部 `Tab` 切到纠偏目标）；
    3. 新增全局快捷键 **「桌面语音指挥」**（默认 `Alt+Shift+Space`，避开 Windows `Alt+V` 视图菜单助记符，与 `Alt+Space` 小浮窗同族，统一放在 **设置 → 键盘快捷键 → 全局与画笔快捷键**，桌面端常显、不受 `cuaEnabled` 隐藏）→ 立刻进入桌面语音指挥态，直连 Host `CuaBrainService`（若当时没有运行中的 `CuaTask`，直接启动一个低延迟语音指挥 `CuaTask`；任务完成后将摘要与结果回传当前活跃主会话）。
- **默认低延迟执行策略**：
  - **扩充零 LLM 确定性快路径**（0 模型往返，本地毫秒级执行）：清屏、打开明确应用（支持无激活启动时）、打开明确网址、上下滚动、暂停当前任务、继续当前任务、停止当前任务；
  - **同模型低延迟 `fast` 快步**：System 1 快步流式输出、`maxOutputTokens=768`、优先窄观察 `tree_markdown` + `since:"latest"` 与 `run_steps` 语义批处理；云端模型在 `fast` 阶段优先使用最低延迟思考档（支持关闭思考的 provider 默认 `off`；不支持或必须保前缀签名的模型按 `providerPolicy` 能力表回退最低可用档，不再一刀切强制 `low` 拖慢首步）；
  - **全双工改口打断（barge-in）**：新 partial 到达且语义偏离在途 early action 时，0ms 软取消未发步骤（绝不重放 `possibly_sent`），立刻按最新意图原地转向；
  - **内置不可绕过安全硬护栏（非 UI 开关）**：在 `final` transcript 到达前，严禁执行不可逆/高危动作（支付/付款/下单、删除、发送消息/邮件、表单提交、覆写保存、前台强抢焦点）；高危与前台切换仍受既有执行策略与 `foregroundGrantId` 约束。
- **画笔 + 语音同步实时喂帧（边说边画，不等手动点发送）**：
  - 触发条件：处于「画笔纠偏」态或「桌面语音指挥 + 画笔打开」态，且画布上存在墨迹或 `#1` 旁注气泡；
  - 采样防抖：每次落笔抬笔（`pointerup`）或确认旁注标签后，经 **300ms 防抖**（且与上次已喂帧的 `inkRevision` 不同、当前有活跃语音会话或新 partial 时）自动执行一次轻量合图：
    - 抓主屏底图（WDA 排除画笔自身与 AI 虚拟光标，隐藏工具条/浮窗 chrome，不闪烁），合成长边 ≤ **1280px** 的 JPEG（q65）写至任务临时目录（纳入 `frameStore` 全局磁盘配额回收，不进主会话附件、不常驻 base64 到 store）；
    - 同时生成最新 `<screen_annotation>` 结构化旁注文本；
    - 通过 `cuaBrainService.onLiveInkSnapshot({ taskId?, inkRevision, imagePath, annotationBlock, screenDip })` 附加到下一次 `onPartialSpeech` / `onFinalSpeech` 的末尾 user 消息（**只附新帧、绝不改写历史帧**，保护前缀缓存）；
  - 当语音 `final` 到达时自动带最新画面 + 语音指令收敛执行；用户也可随时手动点「发送」走原 1920px 高清合图提交，或按 `Esc` 一键清屏退出并软暂停。

---

## 3. 状态所有者与事件时序图

### 3.1 状态所有者边界

| 能力 | 唯一所有者 | 职责与红线 |
| --- | --- | --- |
| 工具包下载/校验/安装/卸载 | Main `DesktopToolInstaller`（`packages/desktop/src/main/cuaToolInstaller.ts`） | 串行安装锁、代理下载、SHA-256 校验、原子切换、取消与清理；经 `IPlatformService` 暴露给设置页，UI 不触盘/不调 `window.zcode` |
| `cua-driver` 守护进程 | Main `CuaDriverProcessManager` | 机器级单例、热保活、彻底清进程树与 stale pipe；Host 仅经 pipe attachment 访问 |
| 本地 `SenseVoice` 守护进程 | Main `LocalSenseVoiceProcessManager` | 机器级单例、按需懒启动、`127.0.0.1` + 私有 token、热保活回收 |
| 语音路由与桌面语音态 | Host `createRoutedVoiceInputService` | 全局单识别互斥、在 `official` / `openai-compatible` / `local-sensevoice` 间路由、维护 `desktopVoiceActive` 与 partial/final 转发 |
| 实时画笔帧采样与 CUA 大脑 | 画笔窗口（采样触发）+ Main（底图抓取与落盘）+ Host `CuaBrainService`（消费与裁剪） | 画笔不存长期图、不直连驱动；Main 不存业务状态；Host `frameStore` 统一有界回收 |

### 3.2 事件时序：边说边画实时喂帧 + Barge-in 转向

```text
用户按「桌面语音指挥」快捷键 (Alt+Shift+Space) 或从 CUA 浮条点「画笔纠偏」
  │
  ├─▶ Main 通知 Host 进入 desktopVoiceActive=true
  │     └─ 若选用 local-sensevoice → LocalSenseVoiceProcessManager 按需懒启动 127.0.0.1 WS
  │
  ├─▶ [音频流] AudioWorklet 16kHz PCM16 ──▶ SenseVoice-Small int8 (~20ms partial)
  │     └─ partial 整句快照 ──▶ Host cuaBrainService.onPartialSpeech(text)
  │                               ├─ 命中零 LLM 快路径 (清屏/滚动/暂停/打开URL) ──▶ 0ms 本地执行
  │                               ├─ 偏离旧 early task ──▶ 0ms 软取消未发步骤 (不重放 possibly_sent)
  │                               └─ 携带最新 pendingLiveInkSnapshot ──▶ System 1 低延迟快步 ──▶ cua-driver (UIA/WGC)
  │
  ├─▶ [画笔流] 用户同时落笔圈选 / 打 #1 标签 (pointerup + 300ms 防抖, inkRevision 变化)
  │     └─ 画笔窗口轻量合成 (≤1280px JPEG q65 + <screen_annotation>)
  │          └─ Main 落盘至 frameStore 临时目录 ──▶ Host cuaBrainService.onLiveInkSnapshot(...)
  │                                                    (仅附末尾新帧，绝不改写历史帧)
  │
  └─▶ 用户说完 (final transcript)
        └─ cuaBrainService.onFinalSpeech(finalText + 最新 liveInk) ──▶ 收敛完成 / 任务结束回传摘要给主会话
```

---

## 4. 已确认裁决与待确认项

1. **「CUA 视觉执行模型」设置项下拉框**：**已确认保留**（默认 `跟随当前会话模型（需支持视觉）`，无需另配；主会话为纯文本或慢模型时可按需覆写）。
2. **「桌面语音指挥」默认全局快捷键**：已由 `Alt+V` 调整为 **`Alt+Shift+Space`**（避开 Windows 菜单 `Alt+V`，与 `Alt+Space` 小浮窗形成一对，且在 **设置 → 键盘快捷键** 中可随时改键）；若倾向其他组合（如 `Alt+Shift+V` / `Ctrl+Alt+V`）可再替换。
  - **闭环交互（验收修正）**：按下「桌面语音指挥」快捷键时，Main 必须同时：
    ① 置位 `desktopVoiceActive` 并向画笔窗口直发 `ScreenInkDesktopVoiceCommand`（不依赖 Host 广播链路时序）；
    ② 自动打开（或聚焦）单屏画笔窗口（有运行中 CuaTask 进入 `correction-bar` 入口并预选桌面执行，否则 `alt-d` 入口但**目标切换按钮仍默认「桌面执行」**），初始 context 携带 `desktopVoiceCommandActive` 作为冷启动初值兜底；底部目标切换是**单个图标按钮**（点击在「桌面执行」与「ZCode 会话」间切换，悬停显示简短说明），任务出现/结束/改名时保持用户选择不弹回；`cuaEnabled` 为 true 时该按钮常显，ZCode 在后台时也可用；
    ③ 画笔窗口内 `ScreenInkOverlayVoiceButton` 读取 `autoRecordActive` 自动开始录音（复用 `startPcmCapture` + `voiceInputService`），Host 连接重建触发的本地 cleanup 不向外广播 `active:false` 冲掉意图；转写文本实时写入底部补充说明输入框，并在胶囊正上方以 MiniSkydive 风格字幕卡片展示当前转写反馈（最多 3 行，录音停止隐藏）。再次按下快捷键将 `desktopVoiceActive` 置 false 并停止录音收尾，画笔窗口保留供确认/编辑后发送（`Esc` 仍可关闭整个画布）。
    ④ **语音指挥自动任务的目标窗口不得是 ZCode 自身窗口**：Host 解析 `CuaTask` 目标时排除 Electron 主进程（主窗/小浮窗/画笔透明窗/AI overlay）全部窗口与 `ZCode Screen Ink`/`ZCode Mini` 标题，优先 focused 的非自身窗口，否则取 Z 序最高的可见非自身窗口；画笔底栏右侧提供「画笔纠偏」按钮（点击切到桌面执行并 0ms 软暂停活跃任务），主窗口不再显示内嵌的画笔纠偏浮条。
    ⑤ **语音指挥 / 画笔桌面执行的模型调用不依赖 ZCode 会话存在**：这类 `CuaTask` 的 `origin.sessionId` 是合成标识（`desktop-voice-command` / `screen-ink`），不是活跃 ZCode 会话；CLI `interaction/cuaModel` 在请求携带显式 `cuaVisualModel` 时借用任一活跃会话的 runtime 生成模型，不再因 `session_not_found` 让快慢脑空响应失败；模型真实失败原因（如模型目录校验失败、provider 报错）透出到任务 `error.message`。
    ⑥ **提交后不自动退出，收起为底部状态胶囊（实机验收修正 2026-12-28）**：画笔/桌面语音指挥向「桌面执行」提交（Enter 或发送按钮）成功后不再关闭画笔窗口，而是把画笔窗口收缩为屏幕底部居中的紧凑状态面板（宽 `min(680px, 屏幕宽-24)`、高约 156 DIP，其余屏幕区域完全可交互）；面板实时显示当前任务状态（`正在操作 {app} · 第 n/N 步` / `已暂停 · 等待纠偏` / `已完成` / `执行失败` 与最终摘要/错误，来源为 Host 队列快照 `CUA_RUNTIME_STATE_BROADCAST_CHANNEL` 的 `active` 与 `lastEnded`），保留输入框与语音按钮：有活跃任务时 Enter 以纯文本 steer（先 0ms `softPause`）且继续留在状态面板；无活跃任务时 Enter 新建后台 CuaTask；提供「画笔」按钮恢复全屏画布继续标注纠偏（同时 0ms `softPause` 活跃任务）、「停止」按钮中止活跃任务、「关闭」按钮销毁窗口（任务继续后台运行）。桌面语音指挥在提交后保持 `desktopVoiceActive` 不退出。Alt+X / Alt+Shift+Space 在状态面板存在时恢复全屏画笔模式而不是无操作。

  - **调色小浮窗快捷键闭环**：画笔激活时调色面板快捷键读取当前 `cuaShortcuts.inkPalette`（支持单键如 `B` 或组合键如 `Ctrl+Shift+B`），在 `keydown` 时与 `event.ctrlKey/metaKey/altKey/shiftKey` 精确匹配（不再写死只认 `B`）；设置页「全局与画笔快捷键」录入框改为键盘实时捕获（一次 `keydown` 捕获修饰键 + 一个主键并生成规范格式如 `Ctrl+Shift+B` 或 `B`），拒绝含空格的多次连按字符串（如 `ctrl z x`）。

---

## 5. 模块边界、架构红线与验收回归矩阵

- **涉及模块**：
  - `packages/shared`：`cuaDriver.ts`（新增工具安装状态/进度类型、`doctor` 的 `not_installed` 细分态、`voiceInputProvider` 新增 `"local-sensevoice"`、快捷键 `cuaShortcuts.voiceCommand` 默认 `"Alt+Shift+Space"`）、`validationAppSettings.ts`、`platform.ts`、`channels.ts`；
  - `packages/services`：`cua-driver/pipeTransport.ts`（对齐上游真实协议）、`voice-input/routedVoiceInputService.ts`（接入 `local-sensevoice` 端点解析与免登录放行）、`cua-brain/`（默认低延迟 `providerPolicy`、扩充零 LLM 快路径、`onLiveInkSnapshot` 实时帧接力与 `frameStore` 回收）；
  - `packages/desktop`：`cuaToolInstaller.ts`（统一代理下载/SHA-256/原子安装/取消）、`cuaDriverProcessManager.ts`（解析托管目录 + `not_installed` 诊断）、`localSenseVoiceProcessManager.ts`（`sherpa-onnx` 原生单例守护）、`screenInkOverlay.ts`（300ms 防抖轻量实时合图 IPC）、`main/index.ts`（全局语音指挥快捷键与 IPC 接线）；
  - `packages/ui`：`ComputerUseAdvancedSection.tsx`（驱动与本地语音一键下载/进度/取消/卸载 UI）、`ShortcutSettingsSection.tsx`（新增「桌面语音指挥」一行）、`screen-ink/`（落笔防抖实时喂帧桥接）、10 套 locale；
  - `architecture-policy.yaml`：如在未受管根目录新增源文件，按既有 `cua-redesign-*` 约定显式登记，保证 `pnpm architecture:check --changed` 零新增违规。
- **架构红线**：
  - 严禁把 `.exe` / 模型权重提交进 Git；严禁加载 AGPL `cua-perception`；严禁引入 Python 强依赖；
  - 严禁 UI 直触 `window.zcode` 或磁盘/子进程；严禁在日志中输出语音原文、API Key 或私有 token；
  - 远端工作区与 standalone server 恒 fail-closed，绝不触发本机工具下载或守护进程启动；
  - 修改 React 组件/hooks 后逐条清零 Oxlint `react/exhaustive-deps` 与 `react/rules-of-hooks`。
- **实施工单拆分**（均位于 `docs/issues/cua-local-runtime/`）：
  - [01-cua-driver-upstream-protocol-alignment-and-one-click-install.md](../issues/cua-local-runtime/01-cua-driver-upstream-protocol-alignment-and-one-click-install.md)：`cua-driver` 上游协议对齐 + 统一一键下载安装器 + 诊断与安装 UI
  - [02-local-sensevoice-sherpa-onnx-one-click-install-and-daemon.md](../issues/cua-local-runtime/02-local-sensevoice-sherpa-onnx-one-click-install-and-daemon.md)：原生零 Python `sherpa-onnx` + `SenseVoice-Small int8` 可选一键下载与机器级单例守护（可与 01 并行）
  - [03-default-low-latency-voice-command-and-live-ink-streaming.md](../issues/cua-local-runtime/03-default-low-latency-voice-command-and-live-ink-streaming.md)：默认低延迟快步、全局「桌面语音指挥」快捷键与画笔边说边画实时喂帧（依赖 01、02）
  - [04-windows-live-machine-acceptance-and-latency-verification.md](../issues/cua-local-runtime/04-windows-live-machine-acceptance-and-latency-verification.md)：Windows 真机端到端闭环验收与延迟体感对比（`ready-for-human`，依赖 01、02、03）
