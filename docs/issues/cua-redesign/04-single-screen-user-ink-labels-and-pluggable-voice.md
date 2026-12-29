# 04: 独立单屏画笔（`perfect-freehand` + 旁注气泡 + 快捷调色浮窗 + 统一载荷双目标路由）与可插拔/流式 ASR

Status: done
Spec: [docs/specs/cua-driver-and-single-screen-ink.md](../../specs/cua-driver-and-single-screen-ink.md)
Blocked by: [03-windows-transparent-overlay-ghost-cursor-and-ai-ink.md](./03-windows-transparent-overlay-ghost-cursor-and-ai-ink.md)

## 目标

基于 4 KB 零依赖 MIT 库 `perfect-freehand` 与仓库既有矢量标注架构（参考 MIT `DmytroVasin/DrawPen` 的 Electron Windows 透明窗实践），落地彻底独立于 CUA 驱动的**单主屏极简画笔**（自由画笔/旁注气泡/按笔画橡皮擦/撤销重做/一键清屏 + `B`/右键紧凑调色浮窗）、**统一「1 张高清合图 artifact + `<screen_annotation>` 结构化旁注文本」模型载荷**、兼容 `steerWorker` 的双目标路由，以及可插拔 OpenAI 兼容语音 ASR（含可选流式传输供安全抢跑）。

## 关键范围

### 1. 依赖引入与单主屏画笔窗口（`packages/ui` + `packages/desktop/src/main/screenInkOverlay.ts` + `IPlatformService`）

- 在 `packages/ui` 引入 `perfect-freehand`（MIT，~4 KB 零依赖；**严禁引入 tldraw / Fabric.js / Konva**）；
- 在 `packages/shared/src/platform.ts` 与 `channels.ts` 新增平台画笔能力（`openScreenInkOverlay`、`cancelScreenInkOverlay`、结果回传事件）；UI 严禁直调 `window.zcode`；
- 默认全局快捷键 **`Alt+D`**（设置页可改）或输入框/小浮窗按钮呼出覆盖主屏的全屏透明画布窗口（`packages/desktop/src/main/screenInkOverlay.ts`）：
  - 打开时 **0 启动 `cua-driver`、0 启动 CUA 大脑**，并通知透明穿透层隐藏可能存在的 AI 虚拟光标；
  - 透明画笔窗口使用 `WDA_EXCLUDEFROMCAPTURE` 或抓图前隐藏自身；
  - 从正在运行的桌面浮条 / 小浮窗「纠偏」按钮进入 → **0ms 立刻软暂停当前 `CuaTask`**；从 `Alt+D` 进入 → 后台纯 UIA 运行时不打扰，仅 CUA 处于物理前台输入时立刻软暂停防抢鼠标；检测到用户语音说话或落笔可暂停未发前台步骤（已发 `possibly_sent` 不重放）。

### 2. 画笔工具箱与光标旁快捷调色小浮窗

- 复用并扩展 `packages/ui/src/image-preview-editor/` 的矢量对象模型：
  - **自由画笔（`perfect-freehand`）**：5–6 个高对比色（红/黄/蓝/绿/白/黑）+ 4 档粗细（细 / 中 / 粗 / 半透明荧光笔），带丝滑笔锋轮廓；
  - **旁注文字标签**：点画布任意位置弹紧凑输入框，回车固定为带自动编号角标（`#1`、`#2`）的高对比圆角气泡，支持拖动定位、双击编辑与删除；
  - **按笔画整条橡皮擦**：划过任意笔画或旁注气泡整条擦除；
  - **撤销 / 重做（`Ctrl+Z` / `Ctrl+Shift+Z`）**；
  - **一键清屏（`C` 或按钮）**：清空全部墨迹与标签，支持 `Ctrl+Z` 撤回；
- **紧凑调色小面板浮窗**：
  - 画笔激活期间按 **`B`（或鼠标右键）** 在光标旁弹出紧凑调色小面板（切换画笔/标签/橡皮擦、颜色、粗细、一键清屏），选完或再按一次自动收起，不遮挡屏幕；
  - 按 **`Esc`** 一键清空并关闭画布（遵循工单 03 分层 `Esc` 顺序，仅在画笔打开时消费）。

### 3. 统一模型载荷与目标路由

- **合图（1 张）**：点击发送时自动隐藏全部工具条与调色小面板 → 抓取主屏干净底图 → Canvas 将**主屏底图 + 全部 `perfect-freehand` 墨迹 + 带 `#1`/`#2` 编号的旁注文字气泡**合成为 1 张清晰图（1080p 1:1 原分辨率，2K/4K 等比缩至长边 ≤ 1920px，PNG/高质量 JPEG）；图片存为 `zcode-artifact://` artifact，不把 base64 常驻 store；
- **精确文本锚点层（零 OCR 错字）**：生成 `<screen_annotation>` 纯文本块，列出每个旁注气泡的编号、颜色、粗略屏区（如“屏幕左上”）与原字文本，列出自由笔迹摘要；用户设置可选 `cuaInkLegend`（≤ 500 字）时仅在此块末尾附带一行（空时不输出）；随后附用户指令（打字或语音转写）：
  ```text
  [Image: 1 张全屏合成标注图（底图 + 全部画笔墨迹 + 带 #1/#2 编号的旁注气泡）]

  <screen_annotation>
  用户屏幕标注（1920×1080）：
  - 标签 #1（红色，屏幕左上）："把这里背景改成深灰"
  - 标签 #2（蓝色，屏幕右下）："点这个按钮没反应"
  - 自由笔迹：黄色圈选 1 处（屏幕中部）
  </screen_annotation>

  用户指令（打字或语音转写）："..."
  ```
- **底部发送栏目标路由胶囊**：
  - **无 CUA 运行时**：彻底隐藏胶囊，100% 作为标准多模态 `user` 消息发给当前活跃 ZCode 会话（复用 `zcode-artifact://` 附件持久化，Append-Only 护缓存）；
  - **有 CUA 运行时**：左侧展示紧凑二选一胶囊 `[ 当前对话 (ZCode) | 纠偏正在运行的 <App> 任务 ]`，按 **`Tab`** 秒切：
    - 从浮条/小浮窗「纠偏」进入 → 默认选「纠偏任务」；从 `Alt+D` 进入 → 默认选「当前对话」；
    - 选「纠偏任务」发送 → 0ms 软暂停当前 `CuaTask` → 经统一 `CuaSteerService` / `steerWorker(cuaTaskId)` **1 跳尾追加**进 TS MiniSkydive 滚动上下文立刻转向；
    - 选「当前对话」发送 → 发给 ZCode 主模型（若主窗口在后台/最小化，联动工单 05 自动唤出小浮窗流式回复）。

### 4. 可插拔桌面 ASR 与流式抢跑透传（扩展 `packages/services/src/voice-input/`）

- 保持 `IVoiceInputService` 公共事件契约兼容（`start/sendAudio/finish/cancel` 与 `result` 整句快照事件）；主输入框、小浮窗与单屏画笔共用同一麦克风权限引导、AudioWorklet 16kHz PCM16 采集与全局单识别会话互斥；
- 保留官方实时 ASR；新增 **OpenAI 兼容 `/audio/transcriptions` 适配器**：
  - 设置项：`voiceInputProvider: "official" | "openai-compatible"`、`voiceInputBaseUrl`、`voiceInputApiKey`（掩码存盘绝不落日志）、`voiceInputModel`、`voiceInputLanguage`；
  - PCM16 封装有界内存 WAV 经 `createDynamicProxyFetch` 发往 `POST {baseUrl}/audio/transcriptions`，兼容云端及本地离线 SenseVoice/Whisper HTTP 服务，无需官方登录态，出错绝不静默改投；
- **流式支持（安全抢跑前置）**：
  - 官方实时 ASR 已有 partial；OpenAI 兼容适配器额外支持可选流式传输（`stream=true` SSE `/audio/transcriptions` 或 WS `/v1/realtime`/本地 SenseVoice WS），流式 partial 实时转发；
  - 仅当 `cuaVoiceEarlyAction === true` 且处于桌面语音指挥/纠偏态时，把 `result`（整句快照，替换不追加）转发给 `cuaBrainService.onPartialSpeech` 触发安全前置抢跑；final transcript 到达后收敛并重置计数；
  - 非流式 HTTP ASR 无法 partial：UI 明确“安全抢跑不可用（说完后执行）”，优雅降级不报错；
- 在设置页配置默认画笔粗细/颜色、快捷键、可选「画笔图例约定」与语音服务，补齐全部 10 套 locale（遵守 `DESIGN.md`）。

## 验收与测试

- 在 `packages/services/src/voice-input/` 与 `packages/ui` 纯工具模块（`<screen_annotation>` 构造器、笔画命中擦除几何、合图尺寸计算、目标胶囊路由状态机）补齐聚焦工程 Vitest 单测：
  - `openai-compatible` ASR 的 WAV 打包、请求校验、`AbortSignal`、错误透传、API Key 脱敏、无官方登录态可用；SSE/WS 流式 partial 解析与 final 收敛；`result` 整句快照替换语义；
  - 流式 partial 仅在 `cuaVoiceEarlyAction === true` 且桌面语音态转发；非流式降级提示；
  - `<screen_annotation>` 精确保留旁注原文、编号、颜色、屏区与可选 `cuaInkLegend`（空时不输出）；合图 1080p 原分辨率 / 2K/4K 长边 ≤ 1920 规则；artifact 引用不驻留 base64；
  - 画笔打开与纯发送路径 **0 调用 `ICuaDriverService` / `cuaBrainService`**；浮条「纠偏」入口 0ms 软暂停、`Alt+D` 默认发 ZCode 且 `Tab` 可切换；无 CUA 运行时不显示目标胶囊；
  - 调色小面板 `B`/右键开关与自动收起、一键清屏可 `Ctrl+Z` 撤回、按笔画橡皮擦几何；
  - 修改 React 组件/hooks 后必跑 `pnpm lint`（Oxlint）逐条清零 `react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断。
- 运行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint` 并报告真实结果（不新增废弃 App 业务单测，不跑慢速 Desktop E2E）。
