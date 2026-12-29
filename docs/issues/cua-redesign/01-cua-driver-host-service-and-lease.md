# 01: 清理 `entryDecider` 猜路由（保留 `steerWorker`）、机器级 `cua-driver`（MIT）守护与多 Worker 桌面排队调度器

Status: done
Spec: [docs/specs/cua-driver-and-single-screen-ink.md](../../specs/cua-driver-and-single-screen-ink.md)
Blocked by: 无

## 目标

1. **彻底清理外挂 LLM 猜路由 `entryDecider`**（Decider 猜测分支、HTTP 适配器、协议/设置字段、设置页表单、locale 与测试），**完整保留确定性显式路由**（`selectedWorkerId` / `@mention` → 运行中 Worker 1 跳直达）、`steerWorker` 与 `workerToolCancellationEnabled`；
2. 在 Desktop Main 落地**机器级单例 `cua-driver` 守护进程**（`CuaDriverProcessManager`），在 Host 侧落地唯一所有者 `ICuaDriverService`（嵌入式纯 MIT `trycua/cua-driver`、Windows 严格后台不作弊派发与 WGC 窗图、多 Worker 并发 **`CuaDesktopScheduler` FIFO `CuaTask` 队列**、0ms 撤租约 + 3 分钟轻态热保活、目标点遮挡查询）；
3. 在 `packages/shared` 定义共享协议与设置 Schema（含 `cuaEnabled` 迁移、CUA/画笔/小浮窗/语音配置），升级 `ComputerUseSection.tsx`。

## 关键范围

### 1. 清理 `entryDecider`（保留确定性显式路由与 `steerWorker` 底座）

- **删除 Decider 猜测与 HTTP 猜路由**：
  - `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/entry-decider/{gate,port,router}.ts`：删除 `decideEntryGate` 的 `decider` 分支、`EntrySubmitRouter` 的 Decider 调用与回落、`createEntryDeciderProviderResolver`；
  - 把 `gate.ts` 里的确定性 `explicitTargetDecision`（`selectedWorkerId` / `@mention` → 运行中 Worker）迁到 `session-flow.ts` 或独立 `explicitWorkerRouter.ts`，不访问任何 LLM/HTTP；`inkAnchorPurpose` 字段保留给显式目标路由或目标胶囊载荷；
  - 删除 `apps/zcode-cli/packages/contracts/src/interfaces/entry-decider.port.ts` 与 `apps/zcode-cli/packages/adapters/src/entry-decider/`。
- **清理协议、设置与 UI 字段**：
  - `packages/shared/src/validationAppSettings.ts` 移除 `entryDeciderSettingsSchema` 与 `entryDecider` 字段；旧 `setting.json` 含 `entryDecider` 时宽容忽略（zod 剥离未知键），补解析兼容测试；
  - `packages/shared/src/zcode-protocol/index.ts` 移除 `entryDecider` schema/字段引用；
  - `bootstrap/src/zcode-protocol-v4/commands/types.ts`、`session-flow.ts`、`v4-bridge.ts`、`bootstrap/src/zcode-protocol/{server-types,server-operations}.ts`、`bootstrap/src/app/types.ts` 同步清理；
  - `packages/ui/src/settings/ModelCollaborationSection.tsx` 移除 `entryDecider` 配置表单与相关草稿状态，**保留 `workerToolCancellationEnabled` 与 Worker 默认模型设置**；清理不再使用的 i18n 键并核对 10 套 locale 一致；
  - 更新/删除引用 `entryDecider` 的测试，保留并补充 `steerWorker` 与确定性显式路由测试；旧工单 `docs/issues/multimodal-ink-cua-orchestration/05-entry-decider-and-direct-worker-steering.md` 标注 superseded（不删历史文件）。
- **`workerToolCancellationEnabled` 完整保留**：继续由 Host `user-execution` 偏好实时读取，不物化覆盖。

### 2. 共享协议与设置 Schema（`packages/shared`）

- 新增 `packages/shared/src/cuaDriver.ts`（自 `index.ts` 导出）：`CuaAppsRequest/Result`、`CuaTaskRequest/Result/Progress/SteerInput`、`CuaOverlayCommand`、`CuaScreenAnnotationPayload`、`CuaDriverDoctorResult`、`CuaQueueStatus`、`CuaCursorEvent`、`CuaOcclusionCheckResult`、`CuaActionResult`（`confirmed | pending | unverifiable | suspected_noop | refused` + `value_readback`）、`CuaForegroundGrant`（绑定 `taskId + 动作/步骤`）及严格 Zod Schema；
- `packages/shared/src/validationAppSettings.ts` 与 `protocol.ts` 新增向前兼容配置：
  - `cuaEnabled`: `z.boolean().default(false)`（唯一总开关；首次升级把 `enabledPlugins["computer-use@zcode-plugins-official"] === true` 迁移为 `cuaEnabled: true`，迁移只做一次且不覆盖显式值；旧 `runtimeFeatures.computerUse` 不再作为 CUA 开关来源，Antigravity 旧 `cuaPluginEnabled`/`cuaMcpServer` 直通由工单 02 退役，`zcode-host` 3 工具经 `getCuaHost` 按 `cuaEnabled` 门控）；
  - `cuaKeepAliveMinutes`: `z.number().int().min(0).max(10).catch(3).default(3)`；
  - `cuaShowVirtualCursor`: `z.boolean().default(true)`；
  - `cuaVoiceEarlyAction`: `z.boolean().default(true)`；
  - `cuaVisualModel`: 可选 `{ providerId: string; model: string }`（空表示跟随当前会话视觉模型）；
  - `cuaInkLegend`: `z.string().max(500).default("")`；
  - 画笔默认色/粗细、全局快捷键（小浮窗默认 `Alt+Space`、单屏画笔默认 `Alt+D`、调色小浮窗默认 `B`）与小浮窗持久化几何 `{ x, y, width, height, pinned }`（`pinned` 默认 `true`）；
  - 可插拔语音：`voiceInputProvider: "official" | "openai-compatible"`（默认 `official`）、`voiceInputBaseUrl`、`voiceInputApiKey`（掩码存盘，绝不落日志）、`voiceInputModel`、`voiceInputLanguage`；
- `packages/shared/src/zcode-protocol/index.ts` 新增反向 RPC 通道：`interaction/cuaApps`、`interaction/cuaOverlay`、`interaction/cuaTask`、`interaction/cuaModel`（供工单 02 的 `CuaModelPort` 使用）。

### 3. 机器级 `cua-driver` 守护进程（`packages/desktop/src/main/cuaDriverProcessManager.ts`）

- **全机单例**：Desktop Main 持有唯一 `CuaDriverProcessManager`，拉起一个私有守护进程 `cua-driver serve --embedded --socket <private-pipe-or-socket>`（Windows 私有 Named Pipe；macOS 继承宿主 TCC 责任链）；各窗口 Host 的 `ICuaDriverService` 通过 pipe attachment 接入，引用计数管理；
- **解析顺序**：`ZCODE_CUA_DRIVER_PATH` → 安装资源目录 `resources/tools/cua-driver/cua-driver(.exe)` → 本机 `PATH`；`doctor` 探活（COM / UIA / 版本）；**严禁加载 AGPL `cua-perception`**；
- **仅 `serviceAuthorityMode === "desktop-local"` 启用**：远端 SSH/WSL/Docker 与 standalone server 恒 fail-closed，绝不启动本机驱动；
- **复用与清理**：沿用 `windowsCuaDevHelperHost.ts` 的复用、失效与 generation 清理经验；处理 stale pipe/锁文件/孤儿进程；最后一个 attachment 断开后进入 `cuaKeepAliveMinutes`（默认 3 分钟）轻态保活（无截屏/轮询/钩子），超期/关总开关/应用退出彻底终止进程树并清理。

### 4. Host `ICuaDriverService` 与 Windows 行为基线（`packages/services/src/cua-driver/`）

- 通过私有 pipe 封装 `doctor`、窄观察 `get_window_state({ pid, window_id, query, since: "latest" })` 紧凑 `tree_markdown`、`run_steps` + `observe:{}`、`value_readback` 透传、窗口级 WGC 截屏与动作执行；最小化窗口树保持可用，截图请求返回显式 `minimized` 错误，不自动还原；
- **`since:"latest"` 与 `query`**：若 pinned upstream 不是真 delta，按 `docs/cua/ax-tree-optimization-design.md` 补 state_id/delta/语义裁剪，静态指导不随每次结果重复；`query` 未命中目标回退完整树；
- **严格后台优先派发契约**：
  - 默认 `delivery_mode: "background"`（绝不拉前台、绝不提 z-order、绝不移动物理鼠标、绝不闪任务栏）：UIA 语义通道（`element_token = <snapshot_id>:N`，按 `Invoke → Toggle → SelectionItem.Select → ExpandCollapse.Expand` / `ValuePattern.SetValue` 仅用元素声明 action）→ 坐标点击先 UIA 窗口域 hit-test（UWP / WinUI3 / Win11 打包应用无闪窗）→ 未遮挡目标坐标注入或 Win32 子窗口 `PostMessage`；
  - 遇遮挡或已知后台必丢路径（Chromium 坐标/键盘/滚轮/文本、GTK 按钮、LibreOffice/VCL 快捷键、WPF 拖拽/键盘/文本、WinForms TrackBar 拖拽、无 UIA peer 的 Canvas/终端）返回 `background_unavailable` + `{ reason, hint, next_call, can_request_foreground }`，**不自动升级前台**（旧 `docs/cua/2026-10-13-windows-input-delivery-spec.md` 顶部标 superseded/差异说明，明确取代旧 auto-upgrade 语义）；
  - 显式 `delivery_mode: "foreground"` 必须携带权限层产生的 `foregroundGrantId`（绑定 `taskId + 动作/步骤`，不可复用给其他任务）：精确 HWND gate（同 PID 兄弟窗不算命中）→ 动作级短 `SetForegroundWindow(target)` → `SendInput`（含 Unicode 文本与滚轮）→ 条件恢复原前台窗口；严格沿用已验证恢复细节（键盘排水 120ms、文本排水 `max(120, n×20)`ms、逐字符 4ms 节拍、>50 UTF-16 单位长文本完成后不恢复、三条件恢复：prev 有效、prev≠目标根窗、此刻前台仍==目标根窗）；用户切窗或移动物理鼠标 >24px 立刻让权。
- **已验证 Windows 行为回归基线**（以 `docs/cua/2026-10-13-windows-input-delivery-spec.md`、`2026-10-19-windows-input-s4-plan.md`、`2026-10-23-windows-app-frame-surface-spec.md`、`ax-tree-optimization-design.md` 与探针报告为清单）：
  - UIPI 完整性预检（不可达直接 `refused`，不激活不 `SendInput`）；
  - XAML/Chromium 焦点自抢 shield（`EnableWindow` / `NoActivateGuard`、超时按 generation 接管、single-flight 不重放）；
  - Chromium 普通左键元素中心 `PostMessage` 特例（直接宿主后台 + 遮挡可达，UIA 成功不采信，异步自激活残差记录）；
  - scroll 仅 WPF/WinUI3 根窗 `WM_VSCROLL/WM_HSCROLL` SB 码族可达（滚轮 `PostMessage` 全败）；drag 35ms 驻留/12 步/25ms 节拍；VCL 键盘丢但 `WM_CHAR` 文本可用；GTK 点击保守；WinForms TrackBar 控件级丢弃；
  - App-frame surface D1–D8：根 WGC（不开 `IncludeSecondaryWindows`）+ 已证明弹层各自独立 WGC + 预乘 alpha 按实际 z 序合成（限根边界）；弹层归属（owner 链/菜单态/UIA 链/操作关联候选）、装饰窗过滤（SysShadow/Ghost/`tooltips_class32` 等）、`owned_popup`/`menu_popup` 像素收编、`capture_surfaces` 记录真实来源、候选清单（同 exe 未证明归属）、跨 PID 模态/文件面板独立观察；
  - `frame_id` 内部绑定、捕获/窗口/探针同源坐标、投前重验（代际+引用+关系+bounds）、Per-Monitor DPI Awareness v2（物理像素与 DIP 显式换算）、虚拟桌面/负坐标安全；
  - 严格消费 `ActionResult`（`confirmed | pending | unverifiable | suspected_noop | refused` + `value_readback`）：`type/set_value` 写前/写后读回（替换 `after==requested`、插入 changed+contains、ValuePattern→TextPattern、Chromium echo 降级、400ms 延迟发布），`possibly_sent` 绝不自动重放。
- **版本审计**：固定 `cua-driver` commit 前逐项核对 upstream 是否具备上述行为；缺失项以 MIT patch/fork 或 Host 适配层补齐并保留 NOTICE 归属，旧 fixture 矩阵迁移为回归验收。

### 5. `CuaDesktopScheduler` 与目标点遮挡查询（`packages/services/src/cua-driver/`）

- **全局单活跃 `CuaTask` + FIFO 队列**：
  - 按完整逻辑 `CuaTask` 原子排队（绝不按单个点击穿插抢锁）；`CuaApps` 等只读不进队列；代码、终端、Browser Use（各自 Tab）与只读 `CuaApps` 100% 并行；
  - 任务执行预算由 scheduler 拥有（默认 36 步 / 可配置时长熔断）；**排队等待时间绝不扣减执行超时预算**，工具调用不设墙钟超时或接可暂停信号；严格绑定调用方 `AbortSignal`（排队中被取消立刻摘除）；
  - 任务结束/急停 **0ms 释放执行权**并交棒队列下一个；队列为空时 0ms 触发隐藏虚拟光标并进入 `cuaKeepAliveMinutes` 轻态热保活；
  - `getQueueStatus()` 供 UI 与小浮窗显示当前活跃任务、目标应用、排队数与步骤摘要。
- **目标点遮挡查询**：`isTargetPointVisible(targetHwnd, screenX, screenY)`（基于 `cua-driver` Z-order/bounds 或同源原生探测），支持排除自身 overlay HWND、小浮窗与画笔窗口；结果缓存到动作结束（目标 < 0.5ms，不确定态 300ms 宽限）。

### 6. Host 接线与设置页 `ComputerUseSection.tsx`

- 在 `packages/services/src/node.ts`、`accessor.ts`、`index.ts` 注册 `ICuaDriverService` 与 `CuaDesktopScheduler`（复用既有 `cuaOperationTurnTracker` 与 `desktop-local` 守卫）；
- 升级 `packages/ui/src/settings/ComputerUseSection.tsx`：
  - `cuaEnabled` 总开关（从旧插件开关迁移）；
  - 驱动诊断条（版本、可用态、「重新检测」与安装指引）；
  - 「CUA 视觉执行模型」下拉（默认「跟随当前会话模型（需支持视觉）」，可选任意已配置视觉模型）；
  - 「显示虚拟光标」开关、「流式语音安全抢跑」开关、「驱动热保活分钟数（0–10）」；
  - 画笔默认颜色/粗细/可选「画笔图例约定」与快捷键、小浮窗快捷键与启用开关、语音输入服务（官方 / OpenAI 兼容 baseUrl/apiKey/model/language + 流式可用性提示）；
  - 补齐 10 套 locale，遵守 `DESIGN.md`。

## 验收与测试

- 在 `packages/services/src/cua-driver/`、`packages/desktop`（纯控制器）与 `apps/zcode-cli` 聚焦 Vitest 单测（Windows CLI 加 `--no-file-parallelism --testTimeout=60000`）：
  - `CuaDesktopScheduler`：多 Worker 并发 FIFO 排队不报错、等待期不扣执行预算/不触发超时、排队中 `AbortSignal` 摘除、结束 0ms 无缝交棒、`getQueueStatus()`；
  - 机器级 daemon 单例：多窗口/多 attachment 复用、3 分钟热保活虚拟时钟（保活期复用、超期/关总开关/dispose 彻底退出并清理 stale pipe）、远端环境与非 `desktop-local` fail-closed 不启子进程；
  - 遮挡查询（高 Z 序覆盖不可见、无覆盖可见、排除自身 overlay/小浮窗/画笔）与 DIP↔物理像素换算辅助；
  - 前台授权绑定 `taskId + 动作`、恢复三条件/长文本不恢复/120ms 排水/4ms 节拍、用户移动 >24px 让权（纯控制器单测）；
  - `entryDecider` 移除后旧 `setting.json` 宽容解析、确定性显式路由 1 跳直达、`steerWorker` 与 `workerToolCancellationEnabled` 实时读取测试全绿；
  - `cuaEnabled` 旧插件开关迁移与关闭时 fail-closed 返回结构化 disabled；旧 `runtimeFeatures.computerUse` 不再是 CUA 开关来源（Antigravity 旧 CUA 直通退役与 `zcode-host` 3 工具见工单 02）。
- 运行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm --filter "./apps/zcode-cli/packages/*" typecheck`、`pnpm lint`（逐条清零 React Hooks 诊断）并报告真实结果。
