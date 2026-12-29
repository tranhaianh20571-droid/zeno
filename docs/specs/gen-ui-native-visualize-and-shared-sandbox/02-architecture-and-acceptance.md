## 3. 模块边界与架构治理

- 改动跨 `gen-ui-protocol`、`gen-ui-service`、`gen-ui`、`plugin-sandbox`、`ui`、`desktop`、`zcode-cli`（`core` / `adapters` / `bootstrap`）。
- 严格遵守 `architecture-policy.yaml` 现有层级（`contract < domain < app < adapters < ui`）：
  - `packages/ui/src/gen-ui/app/` 放纯逻辑的 `GenUiProjectPool`（不直接碰 DOM/timer，注入时钟回调，类似 `PluginUiPageManager`）；
  - `packages/ui/src/gen-ui/adapters/` 放 `iframe` 承载、`MessageChannel` 接线与 `moveBefore` 迁移；
  - `packages/desktop/src/main/pluginSandbox/` 扩展或并行维护 Gen UI `iframe` 宿主，确保所有新增文件位于受管模块根目录内，执行 `pnpm architecture:check --changed` 零新增违规；
  - **不得**让 UI 直接调用 Repo，**不得**向 CLI 泄漏 `projectId`，**不得**破坏手机 `/remote` replayable 链路与桌面 continuous 链路边界（手机仍拒绝 Gen UI 沙箱并显示既有桌面专用提示）。

---

## 4. 验收场景与回归矩阵

1. **资源完整性与构建**：
   - `pnpm test:engineering packages/desktop/scripts/gen-ui-runtime-assets.test.ts` 通过（8 个文件哈希全部匹配）。
2. **纯原生隐藏与入口边界**：
   - 桌面设置 → 插件商店（公开/已安装/可恢复内置）均不出现 `visualize@zcode-plugins-official`；
   - 输入框 `/` 与 `$` 面板不出现官方 `visualize`；用户/项目自定义同名 `visualize` 技能仍正常发现；
   - 即使配置存在旧的 `enabledPlugins["visualize@zcode-plugins-official"]: false` 或 `suppressedBuiltins`，桌面可写会话仍原生可用；
   - 普通 CLI 终端、`readOnlyVerify: true` 侧边会话、`subagent_child`、`workflow_child` 不注入交互视图契约与目录。
3. **方案 X 自动触发、Antigravity 与模型切换**：
   - 原生模型与 Antigravity 模型在桌面会话收到算法演进/参数探索类问题（不显式说“可视化”），可免调 `Skill` 一跳写出紧凑 HTML 并内联渲染，无多余 Bash/Python 循环自检；
   - 静态架构类问题继续优先输出 Mermaid，普通对比输出 Markdown 表格；
   - 复杂 D3/地图/Mockup+Tweak/日历场景可按需读取拆分后的专题参考文件；
   - 同一会话内 Native ↔ Antigravity 切换后旧图照常渲染、新图写同一目录。
4. **路径错误三层根治**：
   - Windows 环境公告与 Antigravity prompt 均输出正斜杠路径；
   - 模型输出相对文件名 `::visualize{"path":"demo.html"}`、漏点前缀路径 `.zeno-dev/zcode/v2/visualizations/.../demo.html` 或未转义反斜杠路径时，CLI 落盘前（原生 + Antigravity 双出口）自动展开为规范绝对路径，Fork 子会话与文件变更去重均正常；
   - 直接以错误前缀路径请求 `gen-ui.readDocument`（模拟历史坏消息重试）在文件存在于当前会话目录或合法 `<hash64>/<basename>` 时成功读取并回传规范 `document.path`；越界任意本地文件、符号链接、超 5 MB、完整 `<html>` 仍严格拒绝；
   - SSH / WSL / Docker 远端 RPC 链路保持透传。
5. **原生加载态替换**：
   - 原生 `Write` 与 Antigravity 写文件工具向会话 `visualizations/` 写 `.html` 时，展示原生「正在绘制交互视图…」加载态并隐藏底层文件路径；失败/拒绝时显示明确错误。
6. **按项目共进程沙箱、设置上限与释放规则（真实 Electron 验证）**：
   - 同一项目（含受管 worktree 与多会话）打开 10 张卡片：`app.getAppMetrics()` 确认全部共享 **1 个**独立沙箱渲染进程（与主窗口隔离），且 `origin === "null"`、卡片间互不可访问 DOM/storage；
   - 打开项目 A 与项目 B 卡片：确认分别占各自 1 个独立沙箱进程；
   - 内联 ↔ 放大弹窗切换、同项目切会话/切 worktree：通过 `moveBefore` **0ms 瞬显且保留未持久化 JS 状态**；
   - `copyImage` 截图、`Tweak` 调参、`setWidgetState` 持久恢复、`sendFollowUpMessage` 与 `openExternal` 手势校验全部通过；
   - 设置页修改「交互视图常驻项目上限」（如调为 2）：打开第 3 个带图项目时 LRU 自动整组释放第 1 个不可见非 busy 项目进程；后台满 4 小时（单测用虚拟时钟）自动整组释放；删会话/关窗立即释放；
   - **无项目收口、组内停放上限与归档释放**：不同 `draft-<uuid>` 无项目会话（`projectId === null`）共享同一个 `unassigned:<hostId>` 进程组，仅占 1 个常驻名额；单组内不可见停放卡片超过 16 张时按 LRU 释放最久未见的不可见非 busy 单卡（可见与 busy 卡片永不淘汰，切回可重建）；收到 `task_archived` 时后台归档会话立刻释放内存 iframe（若当前可见则在卸载锚点后立刻释放），保留磁盘 HTML 以便重开归档会话时重建；
   - 第三方 MCP App 既有 `<webview>` 沙箱与 E2E 回归不受影响。
7. **写入即静态体检、Native+Build 免审、Gen UI 纯文件 Bash 免审与有界自动修复（方案 C）**：
   - CLI 单测验证：`validateGenUiHtmlFragment` 精准拦截语法错、`<!doctype>/<html>`、超 1 MB、未闭合 `<script>`、缺失 `getElementById` 目标 ID 与非白名单外链，且对动态前缀 ID 与 `type="module"` 0 误报；
   - `Write` / `Edit` 写入 `genUiOutputDirectory/*.html` 时模型可见输出附带体检结果（且不含“本机无 Playwright”等易过时假设），写入普通工作区文件不受影响；
   - Native + Build 模式下写入 `genUiOutputDirectory` 免审（仍受项目 `deny`/`ask`、`readOnlyVerify` 与子代理约束）；
   - Intent 模式下 POSIX Bash 与 Windows PowerShell 纯文件操作（`mkdir`/`touch`/`rm`/`cp`/`mv`/`tee`/`New-Item`/`Set-Content`/`Remove-Item`/`Copy-Item`/`Move-Item` 及只读命令输出重定向）全部写目标经 `realpath` 证明落在 `genUiOutputDirectory` 内时免弹窗放行；包含越界路径、符号链接逃逸、通配符、`$(...)`、变量展开、`cd` 或 `node`/`python` 等脚本解释器时严格 fail-closed 走确认窗；
   - Electron Gen UI E2E 验证：iframe 运行时同步/异步报错被捕获去重上限 3 条；仅在 `allowAutoFix === true`、≤3s 初始加载窗口、会话 `canAutoFixGenUi() === true` 时经 300ms 合并防抖静默触发最多 1 次 fenced followUp（无确认弹窗、无额外 UI 横幅/按钮）；同一路径第 2 次、历史卡片（`allowAutoFix === false`）、超 3s 窗口、会话非空闲均不触发自动修复；同时验证 `GenUiInspector` 离屏沙箱预检可准确检出未定义 CSS 变量（如 `var(--qs-qs-idle)`）、透明柱子、短标签折行、运行时错并返回非空 JPEG 截图，且验证 Zai Dark 下 `--viz-series-1` 呈现蓝色强调色而非单色白。
8. **门禁验证**：
   - `pnpm architecture:check --changed`、`pnpm lint`（重点复核 Oxlint React Hooks 规则）、`pnpm typecheck`、CLI 相关 Vitest 套件、`node packages/desktop/scripts/gen-ui-e2e.mjs`、重建 `apps/zcode-cli/packages/cli/dist/zcode.cjs` 并桌面端实机复测。
