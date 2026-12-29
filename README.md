# Zeno

<div align="center">
  <img src="public/logo/icons/1024x1024.png" alt="Zeno" width="128" height="128" />
</div>

<p align="center">
  <strong>把 AI 编程从「文本回合制、扁平单环 ReAct」推进到<br/>「多模态意图输入 × Intent / Worker 双平面层级 ReAct × 契约式委托」</strong>
</p>

<p align="center">
  简体中文 | <a href="README.en.md">English</a>
</p>

---

## 为什么做 Zeno？

基于 [zai-org/ZCode](https://github.com/zai-org/ZCode)（`v4.2.0`，Apache-2.0）开源扩展，**Zeno** 不只是“又一个多接了几个模型的 AI IDE”，而是围绕两个核心范式问题重新设计的桌面 / Web / CLI 工作台：

1. **架构范式：单环 ReAct 把“讨论意图”和“动手改世界”混在一起**
   聊着想法就偷跑改代码、人类被迫审批几十个原子工具调用、思考与施工绑死在同一个模型上。
2. **输入带宽：纯文字强迫人类把空间、视觉、时间和交互偏好压成小作文**
   在纯文本输入框里描述“右上角第三个按钮往左一点”或“照着这个报错窗口排查”，表达和理解两端都在丢信息。

Zeno 用一套统一结构同时抬高人机协作的抽象层：**输入端用空间标注、语音、GUI 感知和直接操纵拓宽意图带宽；核心层用 Intent / Worker 双平面守住讨论与执行的权力边界。**

---

## 核心方向一：双平面权力分离的 Intent / Worker 架构

Zeno 没有消灭单步执行里的 ReAct（`Thought → Action → Observation`），而是改变了**切分系统的轴**：

| 维度 | 经典扁平 ReAct | 经典 Plan-and-Execute | **Zeno Intent / Worker 双平面** |
| --- | --- | --- | --- |
| **切分方式** | 不切分（意图与执行同环） | 按**时间**切分（先想完再盲执行） | 按**权力与抽象层级**切分（控制面与执行面始终在线） |
| **讨论期安全性** | 容易偷跑改源码 | 依赖一次性计划准确性 | **讨论期 0 静默落盘**；代码与工程配置只能委托 Worker |
| **人类介入位置** | 逐条原子工具审批（`Edit` / `Bash`） | 计划前一次性点头 | **语义契约层**：文档总卡（`why + 清单 + 改法`）与委托卡（`role + 目标 + 验收标准 + 模型`） |
| **智能拓扑** | 单一模型贯穿全程 | 通常是同一模型 | **异构职责分离**：意图决策、可写施工、只读探索（`Explore`）、独立评审（`read_only` Worker） |
| **纠偏与验收** | 只能打断重来 | 偏航后难以中途 steering | 1 跳直连纠偏 Worker、后台完成唤醒、按需 Worktree 验收合入 / 打回返工 / 丢弃 |

- **文档修改总卡（`RequestDocEdit` / `zcode_request_doc_edit`）**：Intent 模式下维护仓库纯文档（`.md` / `.mdx` / `.txt` / `.mmd` / `.mermaid`）必须先报总卡，说明整体理由与逐项改法；支持勾选部分批准，获批删除由 Core 直接安全执行，未批先写直接阻断引导走总卡。
- **跨模型并行 Worker 与异构评审**：主会话（含 **Google Antigravity ACP**）作为意图层，可单卡批量委托多个原生 API 模型作为执行层 `worker`（支持为每个任务独立指定角色提示词、验收标准与模型），也可免审批派发 `read_only: true` 只读 Worker 做跨模型独立评审。
- **按需受管 Worktree 隔离**：默认共享目录并行；当多路写仓可能碰重叠文件、需要独立验证或做方案对比时，由模型按静态准则显式传入 `isolation: "worktree"`（无全局一刀切自动开关）。隔离 Worker 共享一致脏基线，验收后按 `diff / merge / rework / discard` 闭环处理。

---

## 核心方向二：多模态输入与对称交互闭环

在 Zeno 里，多模态不只是“多支持几种附件”，而是把人类表达意图的通道拓展为 **4 种互补语言**，并与对称的输出形态接成闭环：

### 多模态输入

| 输入模态 | 在架构上解决的问题 |
| --- | --- |
| **空间标注（独立屏幕画笔 `Alt+X`）** | 解决**指代消解**：直接在屏幕上圈选、写 `#1` 旁注并抓取干净底图发给当前对话，无需费力用文字描述位置；完全解耦桌面控制，支持快捷色盘与后台小浮屏（`Alt+Space`）联动 |
| **实时语音（Composer ASR + 可选 MiniSkydive）** | 重构**时间维度**：主输入框支持流式语音输入（官方 / OpenAI 兼容 / 本地离线 `SenseVoice-Small int8`）；可选 **MiniSkydive** 桌面伴侣（`Alt+Shift+Space` / `Alt+Shift+H`）支持持续聆听、VAD 自动断句与开口打断（barge-in） |
| **GUI 混合感知（可选 `trycua/cua-driver` v0.88.0）** | **外部现实直连**：将无障碍语义树（增量 diff 与关键词投影）与原生分辨率 / 局部裁剪截图绑定到同一 `capture_id`，让 Agent 直接看见并理解桌面应用；网页始终交由浏览器控制（IAB） |
| **交互状态回流（Gen UI `widget state`）** | 把**直接操纵**接回对话：用户在交互视图里调滑块、切方案、改参数，结构化状态作为独立上下文回流下一轮，不用再把操作意图敲成文字 |
| **图片与文档原生透传** | 支持图片附件与 PDF 能力投影；**Antigravity ACP** 已原生打通 `image` 内容块透传，画笔合图与截图直达模型视野 |

### 多模态输出（与输入对称）

- **原生交互视图（Gen UI / `::visualize`）**：输出可执行、可调参、可单步模拟的按项目隔离交互界面，适合演进过程、参数调优与 UI 方案预览。
- **原生图片生成与循环 GIF（`GenerateImage` / `InspectGeneratedImage`）**：支持标准 Images API 与 Chat 兼容双协议（含 **GPT-Image-2.6** 原生 GIF 动图），默认内联画廊展示并托管在独立图片库，不污染工作区 Git；需要检查细节时再按需调用验图工具。
- **音视频产物预览**：支持本地与远端音视频卡片的原生流式预览，以及 MiniSkydive 可选语音播报（默认关闭）。

> 当「多模态输入」遇上「Intent / Worker 双平面」：你圈一块界面说“这里不对”，系统不会立刻冲去乱改源码，而是先在意图层对齐语义、给出文档提案或交互方案，确认契约后再委托执行层落地。

---

## 其他核心能力

- **Google Antigravity ACP（`agy acp`）多账号引擎**：独立运行时发现与一键升级，零前置表单多账号隔离登录（Personal / Business OAuth、Gemini API Key、Agent Platform），套餐徽章与 5h/7d 配额矩阵，以及同会话无感切换模型/档位（Zeno SQLite 为唯一真源 + 跨协议思维块剥离）。
- **生态全自动同步**：Zeno 的 Skills、Commands、普通 MCP / 旧版 SSE、声明式 UI 插件（自动代理）与 Hooks 全自动同步至 Antigravity，尊重工作区 Hook Trust 与安全边界。
- **全托管 `claude-mem` 长期记忆**：直连独立隔离的本地 Worker（默认中文提炼、SQLite 多语言向量检索、随 Zeno 常驻启停、端到端自检按钮与 Windows 托管 Bun 一键升级）；原生与 Antigravity 对话共享同一记忆库。
- **独立产品身份与便携数据**：身份标识 `dev.zeno.app`（`Zeno.exe` / `Zeno.app` / `zeno`），与官方 ZCode 安装及数据目录彻底隔离；保留官方 BigModel / Z.ai OAuth 登录兼容。

---

## 快速开始

### 方式一：安装 Windows 安装包（推荐）

前往 **[GitHub Releases](https://github.com/tranhaianh20571-droid/zcode-antigravity/releases)** 下载最新的 `Zeno-<version>-win-<arch>.exe` 安装运行。

> 首次安装提示：社区自构建安装包不含商业代码签名证书，若出现 Windows SmartScreen 提示，选择「更多信息 → 仍要运行」即可。

#### 安装目录与便携数据

- 在安装向导选择任意目录（如 `D:\` 或 `D:\Apps`）会自动补全 `\Zeno` 子目录；
- 默认将业务数据（设置、凭据、会话数据库、Antigravity 运行时、`claude-mem`）保存在 `<installDir>\data\.zcode\`，Electron 数据保存在 `<installDir>\data\electron\`；只读安装目录自动回退到用户目录（`~/.zeno` 与 `%APPDATA%\Zeno`）；
- 开发态独立使用 `~/.zeno-dev` 与 `%APPDATA%\Zeno Dev`，不读写官方 ZCode 数据；
- 重型外部组件（`agy.exe`、`claude-mem` / Bun、`cua-driver`、`MiniSkydive` Python 环境、`SenseVoice-Small int8`）均**按需下载**，不塞进安装包体积。

#### 常用快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Alt+X` | 打开独立单屏画笔（圈选 / 旁注 / 截底图发给当前对话） |
| `Alt+Space` | 呼出 / 隐藏后台小浮屏 |
| `Alt+Shift+Space` | 唤出 MiniSkydive 桌面伴侣（需在设置页启用） |
| `Alt+Shift+H` | 显隐 MiniSkydive 反馈横栏（需在设置页启用） |
| `Ctrl+Shift+D` | 主输入框语音输入（可在设置页修改） |

---

### 方式二：从源码开发与打包

环境要求：Git、Node.js **24.14.0+**（参考 [mise.toml](mise.toml)）、pnpm **10.33.2**；打包 Windows `.exe` 需 CMake 与 Visual Studio 2022 C++ Build Tools。

```bash
git clone https://github.com/tranhaianh20571-droid/zcode-antigravity.git
cd zcode-antigravity

# 初始化依赖、运行时资产与基础构建
pnpm bootstrap

# 启动桌面开发版
pnpm dev:desktop
```

构建 Windows x64 生产安装包（输出在 `packages/desktop/dist/`）：

```powershell
$env:ZCODE_ENV = "production"
pnpm bundle:desktop -- --os win --arch x64
```

常用验证命令：

```bash
NODE_OPTIONS="--max-old-space-size=4096" pnpm typecheck
pnpm lint
pnpm --dir apps/zcode-cli lint
pnpm architecture:check --changed
pnpm run test:architecture
```

---

## 架构概览

```text
多模态输入: 文本 │ 图片/PDF │ 屏幕画笔(Alt+X) │ 实时语音(ASR/MiniSkydive) │ GUI(cua-driver) │ Gen UI 状态
                                                  │
                                                  ▼
               Zeno Desktop / Web / Mobile (V4 ProductProjection + 多模态内联输出)
                                                  │
                     Intent 控制面（讨论 / 总卡文档审批 / 委托契约 / 独立评审）
                          │                               │
                          ▼                               ▼
           Native LLM / Antigravity ACP          Execution 施工面（原生 Worker）
          (同会话无感互切 · SQLite 真源)         (自治 ReAct · 按需 Worktree 隔离)
```

### 主要目录

| 目录 | 职责 |
| --- | --- |
| `packages/provider` / `packages/provider-node` | 模型供应商抽象、Antigravity 运行时发现、多账号认证与配额探测 |
| `packages/services` | 核心宿主服务（Antigravity、`claude-mem`、图片生成、语音、CUA 驱动、MiniSkydive、受管 Worktree） |
| `packages/ui` | 共享 React UI（Intent 文档总卡/派发确认卡、画笔、小浮屏、内联生图画廊、设置页） |
| `packages/desktop` | Electron Main、Host、Renderer、CUA 紧凑 MCP 桥、画笔透明窗口与安装包构建 |
| `apps/zcode-cli` | 会话内核、Intent/Native 双模式治理、工具与权限、Antigravity ACP 适配器与 `zcode-host` MCP |
| `apps/miniskydive-runtime` | 可选 MiniSkydive 桌面伴侣 Python 运行时源码（Apache-2.0，按需建虚拟环境） |

> 说明：`@zcode/*` 内部包名、`ZCODE_*` 环境变量、`zcode-host` MCP 名称、`apps/zcode-cli` 目录及官方 OAuth 回调配置（`zcode://oauth/callback`、`appId: "zcode"`）作为内部标识或外部契约保留不变，面向用户的产品名称统一为 **Zeno**。

---

## 致谢、许可与声明

- 基于 [zai-org/ZCode](https://github.com/zai-org/ZCode)（`v4.2.0`）二次开发，延续 **Apache License 2.0** 协议，详见 [LICENSE](LICENSE)、[NOTICE.md](NOTICE.md) 与 [third-party/README.md](third-party/README.md)。
- 桌面控制能力分别遵循 `trycua/cua`（纯 MIT 核心驱动，不加载 AGPL perception 组件）与 `MiG-NJU/MiniSkydive`（Apache-2.0）许可协议。
- 本项目为社区开源项目，与 Google / Antigravity 或 Zhipu / Z.ai 官方无隶属关系；使用各模型服务时请遵守相应服务条款。
