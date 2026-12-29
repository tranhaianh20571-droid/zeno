# 03: 默认低延迟「边说边动」、全局桌面语音指挥快捷键与画笔实时喂帧

Status: done
Spec: [docs/specs/cua-local-runtime-and-realtime-voice-ink.md](../../specs/cua-local-runtime-and-realtime-voice-ink.md)
Blocked by: [01-cua-driver-upstream-protocol-alignment-and-one-click-install.md](./01-cua-driver-upstream-protocol-alignment-and-one-click-install.md), [02-local-sensevoice-sherpa-onnx-one-click-install-and-daemon.md](./02-local-sensevoice-sherpa-onnx-one-click-install-and-daemon.md)

## 目标

在不新增多余模式开关、不要求配第二套执行模型的前提下，打通贴近原版 MiniSkydive 的默认低延迟体验：
1. 新增全局 **「桌面语音指挥」快捷键**（默认 `Alt+Shift+Space`，收口进 **设置 → 键盘快捷键**），一键直达 CUA 执行大脑低延迟车道；
2. 优化默认 `fast` 快步延迟、扩充零 LLM 确定性快路径与改口 0ms 软取消（barge-in），内置高危动作硬护栏；
3. 打通**画笔 + 语音边说边画实时喂帧**：在画笔纠偏或桌面语音指挥+画笔态下，无需等手动点发送，落笔后 300ms 防抖自动把最新标注帧喂给 CUA 执行大脑。

## 关键范围

### 1. 全局「桌面语音指挥」快捷键与确定性入口分流

- `packages/shared/src/cuaDriver.ts` 与 `validationAppSettings.ts`：
  - `CUA_SHORTCUT_DEFAULTS` 新增 `voiceCommand: "Alt+Shift+Space"`（旧配置自动补默认值，向后兼容）；
- `packages/ui/src/settings/ShortcutSettingsSection.tsx` 与 `settingsSearchIndex.ts`：
  - 在「全局与画笔快捷键」表中新增「桌面语音指挥」一行（作用域 `系统全局`，与小浮窗/单屏画笔/调色面板统一管理，桌面常显、不受 `cuaEnabled` 隐藏）；
  - 补齐 10 套 locale；
- Desktop Main 接线（`packages/desktop/src/main/index.ts`）：
  - 注册 `cuaShortcuts.voiceCommand` 全局快捷键（冲突优雅降级、改键实时刷新）；
  - 按下触发：向主窗 Host 切换 `desktopVoiceActive` 并启动/结束语音采集，同时在小浮窗或轻量状态指示中展示实时识别字幕（不强弹主大窗）；
  - 若当前已有活跃 `CuaTask` → 直接向该任务流式转发 partial / final；若无活跃 `CuaTask` → 在首个有效语音指令到达时自动创建低延迟桌面语音 `CuaTask` 直达 `CuaBrainService`，任务结束后把摘要回传当前活跃主会话。

### 2. 默认低延迟快步、零 LLM 快路径与 Barge-in（无多余开关）

- `packages/services/src/cua-brain/providerPolicy.ts`：
  - `fast` 快步默认走低延迟策略：对本地端点与支持关闭思考的 provider 默认 `thinking: "off"`，仅在模型强制要求同签名/不支持关闭时按能力回退最低思考档，降低首步 TTFT；
- `packages/services/src/cua-brain/voiceEarlyAction.ts` 与 `cuaBrainService.ts`：
  - 扩充零 LLM 确定性快路径：支持 `clear`、`open_url`、`open_app`（支持无激活启动时）、`scroll`、`pause_task`、`resume_task`、`stop_task` 本地毫秒级执行并按句去重；
  - 强化改口打断（barge-in）：新 partial 与在途 early task 意图不一致时，0ms 软取消旧 early task（严守不重放 `possibly_sent` 红线）并立即启动最新意图；
  - 保持不可绕过的底层安全硬护栏（非 UI 开关）：`final` 到达前禁止执行支付/删除/发送/提交/覆写/前台强抢焦点等不可逆动作；
  - 不新增「安全档 / 激进档」等 UI 开关。

### 3. 画笔「边说边画」实时喂帧闭环

- 画笔窗口与 Main 轻量采样：
  - 在 `packages/ui/src/screen-ink/` 新增防抖实时帧触发器（纯模块可单测）：仅当处于「画笔纠偏」态或「桌面语音指挥 + 画笔打开」态，且 `inkRevision` 发生变化（`pointerup` 落笔结束或旁注气泡提交）时，经 **300ms 防抖**触发一次轻量抓图；
  - Main 侧新增内部通道 `InternalChannels.ScreenInkSubmitLiveFrame`（严格校验 `sender.id === penWindow.webContents.id`）：抓取干净底图（WDA 排除自身与 AI 虚拟光标，不闪工具条），画笔窗口合成长边 ≤ **1280px** JPEG（q65）+ 最新 `<screen_annotation>`，Main 落盘至 `frameStore` 有界临时目录（绝不写进主会话附件、不常驻 base64），再经 Host attachment 调 `cuaSteerService.pushLiveInkSnapshot(...)` / `cuaBrainService.onLiveInkSnapshot(...)`；
- Host `CuaBrainService` 消费（`packages/services/src/cua-brain/`）：
  - `onLiveInkSnapshot` 只缓存最新一份 `pendingLiveInkSnapshot`（按 `inkRevision` 去重覆盖旧未消费帧，防止连画十笔塞爆上下文）；
  - 下一次 `onPartialSpeech` 或 `onFinalSpeech` 触发模型请求时，把该最新帧与 `<screen_annotation>` 附加到末尾新 user 消息（**Append-Only，绝不改写历史帧**，保护前缀缓存）；
  - 任务结束/画笔关闭时立刻清空 `pendingLiveInkSnapshot`，文件由 `frameStore` 按全局配额自动回收；
  - **严格保持普通 `Alt+D` 静态提问边界**：无 CUA 任务且非桌面语音指挥态时，落笔 **0 触发** `ScreenInkSubmitLiveFrame`，0 启动 `cua-driver` 与 `cuaBrainService`。

## 验收与测试

- 工程 Vitest 单测：
  - `providerPolicy`：验证 `fast` 低延迟 thinking 解析与不支持关闭思考模型的能力回退；
  - `voiceEarlyAction`：覆盖扩充的零 LLM 快路径、改口 0ms 软取消与排队最新 partial、不可逆动作在 `final` 前 0 执行硬护栏；
  - 实时画笔喂帧纯控制器：300ms 防抖合并、`inkRevision` 未变化不重复抓帧、普通 `Alt+D` 静态提问态 0 触发、`pendingLiveInkSnapshot` 覆盖去重、仅附末尾新帧不改写历史帧、关闭画笔/任务结束清理；
  - 快捷键 Schema / 设置页 10 套 locale 完整性；
- 静态门禁：`pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`（逐条清零 React Hooks 诊断）全通过。
