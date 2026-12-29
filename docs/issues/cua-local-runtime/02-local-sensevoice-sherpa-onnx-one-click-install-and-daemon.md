# 02: 原生离线极速语音（`sherpa-onnx` + `SenseVoice-Small int8`）可选一键下载与按需守护

Status: done
Spec: [docs/specs/cua-local-runtime-and-realtime-voice-ink.md](../../specs/cua-local-runtime-and-realtime-voice-ink.md)
Blocked by: 无（与工单 01 的 `cuaToolInstaller` 共享底座，可先落纯管理/协议模块后合入或紧随 01 复用安装器）

## 目标

为 ZCode Desktop 增加原版 MiniSkydive 同级别的**本地离线极速流式语音**（`SenseVoice-Small int8`），作为「语音输入服务」中的**可选第三选项**（与「官方」「OpenAI 兼容」并列，默认不强装）。通过设置页一键下载轻量原生 `sherpa-onnx` 运行时与量化模型（**零 Python 依赖**），免官方登录、免 API Key，空闲自动退出释放内存。

## 关键范围

### 1. 共享设置与契约扩展（`packages/shared`）

- `packages/shared/src/cuaDriver.ts`、`validationAppSettings.ts` 与 `protocol.ts`：
  - `VoiceInputProvider` 扩展为 `"official" | "openai-compatible" | "local-sensevoice"`（默认仍为 `"official"`，向后兼容旧配置）；
  - 在 `cuaToolInstaller` 清单中登记 `sensevoice` 工具项（固定版本的 `sherpa-onnx` 原生二进制 + `SenseVoice-Small int8` 量化模型、SHA-256 校验和、体积说明与 Apache-2.0/MIT `NOTICE`）。

### 2. 机器级本地语音守护进程管理器（`packages/desktop/src/main/localSenseVoiceProcessManager.ts`）

- **仅 `desktop-local` 按需懒启动**：
  - 全机单例；应用启动时不拉起进程、不预加载模型，仅在用户切到 `local-sensevoice` 且首次按下录音/语音指挥时启动；
  - 绑定 `127.0.0.1` 随机空闲端口 + 每次启动随机生成的一次性私有 token，仅本机 Host 可连接；
  - 输出与本仓既有 `sensevoice-ws`（`packages/services/src/voice-input/openAiCompatibleWs.ts` 与 `asrProtocol.ts`）兼容的整句 partial / final 事件流（若 `sherpa-onnx` 原生 WS 帧格式有差异，在 `asrProtocol.ts` / 本地轻量适配层做确定性解析，保持 `IVoiceInputService` 的“整句快照替换、不追加”不变量）；
  - 录音结束且无活跃桌面语音会话后进入 `cuaKeepAliveMinutes`（默认 3 分钟）热保活，超期、切走 provider、卸载模型或应用退出时彻底终止进程树并释放内存；
  - 启动期/异常退出时清理残留 pid/锁文件；日志绝不记录任何语音原文或私有 token。

### 3. Host 语音路由接线与免登录可用性（`packages/services` + `packages/ui`）

- 扩展 `packages/services/src/voice-input/routedVoiceInputService.ts` 与 `packages/services/src/node.ts`：
  - 当 `voiceInputProvider === "local-sensevoice"` 时，向 Main 申请本机守护进程就绪端点（`ws://127.0.0.1:<port>` + 私有 token），复用全局单识别会话互斥与流式 partial 转发；
  - `getCapabilities()` 返回 `{ provider: "local-sensevoice", streaming: true, earlyActionSupported: true, transport: "sensevoice-ws" }`；
  - 守护进程未安装时返回明确结构化错误（引导到设置页一键下载），绝不静默改投官方或云端 OpenAI 端点；
- 扩展 `useComposerVoiceInput`、小浮窗语音与画笔语音的可用性门禁：配置 `local-sensevoice`（且已安装）时**无需官方登录、无需 API Key** 即可直接使用麦克风。

### 4. 设置页可选一键下载与管理 UI

- 在 `packages/ui/src/settings/ComputerUseAdvancedSection.tsx` 的「语音输入服务」中：
  - 「服务类型」下拉新增 **`本地离线（SenseVoice-Small）`**；
  - 选中该项时隐藏云端 `Base URL` / `API Key` / `传输方式` 表单，展示本地引擎与模型状态卡片（模型体积说明、已安装版本、**「一键下载」** + 进度条 + 取消按钮、已安装后的「重新安装 / 卸载清理」）；
  - 卸载前先优雅终止运行中的本地语音守护进程，再删除托管目录释放磁盘；
  - 补齐全部 10 套 locale（遵守 `DESIGN.md`）。

## 验收与测试

- 工程 Vitest 单测：
  - `localSenseVoiceProcessManager`：懒启动、单例复用、热保活虚拟时钟自动回收、切换 provider / 卸载 / dispose 彻底杀进程树、远端 fail-closed、日志不含 token/原文；
  - `routedVoiceInputService`：`official` / `openai-compatible` / `local-sensevoice` 三路切换互斥（切源先 cancel 旧 attempt）、未安装 fail-closed 不改投、`getCapabilities()` 返回 `streaming: true, earlyActionSupported: true`；
  - `asrProtocol`：覆盖 `sherpa-onnx` / `SenseVoice` 真实 WS partial 与 final 帧解析及整句快照替换语义；
  - 设置 Schema 与 10 套 locale 一致性校验；
- 静态门禁：`pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`（逐条清零 React Hooks 诊断）全通过。
