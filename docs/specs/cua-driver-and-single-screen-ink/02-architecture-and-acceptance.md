## 3. 模块边界与架构治理

- **涉及模块**：
  - `packages/shared`：清理 `entryDecider` 类型并保留旧 `setting.json` 宽容解析；新增 `cuaDriver.ts`、`validationAppSettings.ts`（`cuaEnabled`、`cuaKeepAliveMinutes`、`cuaShowVirtualCursor`、`cuaVisualModel`、`cuaInkLegend`、`cuaVoiceEarlyAction`、可插拔 `voiceInput`、快捷键与小浮窗几何配置）、`zcode-protocol/index.ts`（`interaction/cuaDriver`、`interaction/cuaOverlay`、`interaction/cuaTask`、`interaction/cuaModel`）、`zcode-protocol-v4/command.ts`（`steerWorker` 双目标兼容扩展）、`platform.ts`（画笔与小浮窗 IPC 接口）。
  - `packages/services`：新增 `packages/services/src/cua-driver/`（`ICuaDriverService` + `CuaDesktopScheduler` + `CuaSteerService`）与 `packages/services/src/cua-brain/`（TS MiniSkydive 快慢脑 + 记忆/帧管理 + 红十字自检 + 统一 `steer` 接口 + `CuaModelPort` 消费）；扩展 `voice-input/` 支持 OpenAI 兼容 ASR 与流式；扩展 `cuaOperationTurnTracker` 接受 CUA 任务事件；复用 `createDynamicProxyFetch`（仅 ASR/非模型网络）并在 `node.ts`/`accessor.ts`/`zcodeAgentService.ts` 接线。
  - `packages/desktop`：新增 `cuaDriverProcessManager.ts`（机器级 daemon 单例）、`cuaTransparentOverlay.ts`（Main `CuaOverlayController` 状态机 + 5 条红线 + 分层 `Esc`）、`screenInkOverlay.ts`（单屏画笔窗口与主屏合图）、`zcodeMiniWindow.ts`（`Alt+Space` 可自由拉伸、共享主窗 Host attachment 的小浮窗）；更新 `windowsCuaOperationIndicator.ts` 与 `docs/agents/runtime-boundaries.md` / 根 `AGENTS.md` 的 Host 归属表述。
  - `apps/zcode-cli`：移除 `entry-decider` 猜路由（保留确定性显式路由与扩展后的 `steerWorker`）；`contracts` 新增 `CuaPort`/`CuaModelPort`/`CuaSteerPort` 与 `ExternalTurnPermissionRequest.zcodeHostToolName`；`bootstrap` 新增反向 RPC broker（`interaction/cuaApps`、`cuaOverlay`、`cuaTask`、`cuaModel`）并退役 Antigravity 旧 CUA MCP 直通（`plugin-runtime-features.ts`、`create-app.ts`）；`adapters` 实现 `CuaModelPort`（复用现有模型适配器）与 Antigravity `zcode-host` 3 工具（`getCuaHost` 静态挂载、`zcode-host-permission-policy`、`acp-turn-executor-zcode-host.ts`/`acp-turn-executor-helpers.ts`/`tool-boundary.ts`、`system-prompt-append.ts`）；`core` 注册 3 工具、`mode.intent.cuaRequiresWorkerDispatch`（含 `external-permission.ts` 对 `zcode_cua_task` 的映射）、移除子代理 CUA 禁用、`session-features`/`result-display` 适配；严禁 `adapters` 依赖 `core`。
  - `packages/ui`：引入 `perfect-freehand`（MIT 4KB）；清理 `ModelCollaborationSection.tsx` 的 `entryDecider` 表单；升级 `ComputerUseSection.tsx`（`cuaEnabled` 总开关、驱动诊断、视觉模型、虚拟光标、语音抢跑、保活分钟、快捷键）、`ToolCallBlocks/renderers/cua.tsx`、`resolveRenderer.ts`、`result-display`（同时识别原生 `CuaApps/CuaOverlay/CuaTask`、旧 `mcp__computer-use__*` 与 Antigravity 的 `mcp__zcode-host__zcode_cua_*`）；实现单屏画笔 React UI（含快捷调色浮窗与目标胶囊）及小浮窗精简视图；补齐全部 10 套 locale。
- **架构红线**：
  - 严禁远端 SSH/WSL/Docker 或 standalone server 启动本机 `cua-driver` / CUA 大脑 / 桌面覆盖层；
  - 严禁引入 AGPL 依赖（`cua-perception`）或商业授权受限画布（`tldraw` / Fabric.js / Konva）；
  - 严禁 UI 直调 `window.zcode` 或磁盘/子进程，严禁 API Key 落日志；
  - 小浮窗与主窗口严格共享单一 Local Host 与会话状态（通过 `AttachServicePort` attachment），绝不另起第二套 Agent 运行时；辅助窗口不拥有独立 Host；
  - 全机只有一个 `cua-driver` daemon 与一个 `CuaDesktopScheduler` 活跃租约；
  - 执行 `pnpm architecture:check --changed` 零新增违规，修改 React 组件/hooks 后逐条清零 Oxlint `react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断。

---

## 4. 验收场景与回归矩阵

1. **旧插件退役、`entryDecider` 清理与 `steerWorker` 双目标**：
   - `ComputerUseSection` 用 `cuaEnabled` 总开关；旧 `setting.json` 含 `entryDecider` 与旧 `enabledPlugins["computer-use@zcode-plugins-official"]` 可无错升级；旧 `computer-use` skill/docs 不再注入新会话；旧 `mcp__computer-use__*` 历史回放仍可渲染；
   - Antigravity 旧 CUA MCP 直通退役：`cuaPluginEnabled`/`cuaMcpServer` 不再产出或注入 `session/new`（`plugin-runtime-features.ts`/`create-app.ts`/`acp-turn-executor-zcode-host.ts`/`tool-boundary.ts`），`zcode-host` 的 `zcode_cua_*` 为唯一 CUA 面；`system-prompt-append.ts` 更新并保持 `session/new` 与 `session/resume` 字节一致；
   - 设置页不再显示 `entryDecider` 猜路由表单；显式 `selectedWorkerId` / `@mention` 确定性路由仍 1 跳直达；
   - V4 `steerWorker` 对运行中代码 Worker（旧 payload）与运行中 `CuaTask`（`cuaTaskId`）均 1 跳纠偏，`staleTask`/`completed`/`noReceiver`/`commandId` 幂等正确；`workerToolCancellationEnabled` 精准取消仍正常；终态携带 `userCorrections[]` 回传。
2. **子代理直接使用 CUA 与多 Worker 并发**：
   - 子代理 provider-visible 工具面包含 `CuaApps`/`CuaOverlay`/`CuaTask`，无额外 CUA 授予即可直接调用；Native 子代理可直接 `CuaTask`；Intent 主会话直调 `CuaTask` 被 `mode.intent.cuaRequiresWorkerDispatch` 拒绝并引导派发 Worker，Worker 经正常派发确认后可直接调用；
   - Antigravity ACP：`zcode-host` 静态 `tools/list` 含 `zcode_cua_apps`/`zcode_cua_overlay`/`zcode_cua_task`（`cuaEnabled=false` 仍列出并返回 `CUA_DISABLED`）；`ZCODE_HOST_SAFE_TOOL_NAMES` 与 `isZcodeHostImmediateAcpAllow` 含 apps/overlay、不含 task；agy 主会话与 agy 原生子代理可直接调用 `zcode_cua_*`（子代理归因传入权限与 `CuaTask.origin`）；Intent 下 agy 主会话调 `zcode_cua_task` 经 `zcodeHostToolName` 映射命中 `mode.intent.cuaRequiresWorkerDispatch` 并引导 `zcode_worker_dispatch`；`zcode_worker_dispatch` 派出的 ZCode Worker 用原生 `CuaTask`；结果 ≤8KB 摘要 + artifact/`images`；`mcp__zcode-host__zcode_cua_*` 在 UI 渲染为 CUA 卡片；
   - 两个并行 Worker 同时调用 `CuaTask`：非桌面工作（代码/终端/Browser Use/只读 `CuaApps`）全并行，Worker B 进入 `CuaDesktopScheduler` FIFO 队列静默等待（不触发工具超时，取消即摘除），Worker A 释放后 0ms 无缝交棒。
3. **Windows 后台策略、daemon 单例与热保活**：
   - 机器级 daemon 单例（多窗口/多 Host attachment 共享）；`cua-driver`（纯 MIT）懒启动、0ms 撤租约、3 分钟热保活自动回收（虚拟时钟单测：保活期复用、超期/关总开关/dispose 彻底退出）；远端环境 fail-closed；
   - 后台 UIA/`PostMessage` 不抢前台焦点、不移动物理鼠标；WGC 按 `HWND` 清晰抓取被遮挡窗口；`background_unavailable` 诚实回报且不自动前台；`foreground` 必须带 `foregroundGrantId`，恢复遵循 120ms 排水/长文本不恢复/三条件恢复；
   - 已验证 Windows 行为回归：UIPI 预检、shield、Chromium 普通左键 PostMessage 特例、宿主丢弃矩阵、scroll/drag、写后读回、app-frame surface 弹层合成与候选/装饰过滤、DPI/坐标绑定、最小化窗口树可用/截图报错、`tree_markdown`/`since` 真 delta（或补齐）。
4. **TS MiniSkydive 快慢脑、缓存与流式语音安全抢跑**：
   - 模型调用走 CLI `CuaModelPort`（复用现有适配器/凭据/缓存断点/思考映射）；`cuaVisualModel` 与当前会话视觉模型解析正确；无视觉模型时 UIA-only 降级；
   - System 1 借 `run_steps`（仅语义确认步骤，遇 `unverifiable`/`suspected_noop` 即停）+ `value_readback=confirmed` 跳冗余反思；异常/验收时同前缀 System 2 反思；循环/爆发触发 System 2；长任务 85%→50% 压缩、ephemeral probe 不增历史、空闲 rollover+prefill、帧下采样、`prune_old_images`、有界帧保留与 `recall` 正常；
   - 缓存策略按 provider 区分：本地 vLLM/SGLang 可切思考保前缀；云端默认同 effort 或显式接受 miss；记录 `cachedTokens`；红十字与叠加层回绘只画新校验帧；
   - 流式 ASR 吐出 `≥ 3` 字符 partial 且 `cuaVoiceEarlyAction` 开启时：零 LLM 快路径、单句上限 5 次、排队最新 partial/取代旧 early task、仅安全前置白名单动作提前抢跑，不可逆/提交型动作在 final transcript 前 0 执行；尾句改口可无缝转向；非流式 HTTP ASR 优雅降级；OpenAI 兼容流式端点（如配置）可触发抢跑。
5. **虚拟鼠标 5 条红线与性能**：
   - 后台可见动作平滑 140ms 贝塞尔滑行且不阻塞动作；目标点被其他窗口遮挡时 Main 同步 `alpha = 0`（0 穿墙）；排除自身 overlay/小浮窗/画笔；只读/思考/排队期不显；`foreground` `SendInput` 期隐藏箭头；结束/急停 0ms 隐藏（轮内 1.5s 淡出）；关开关/开用户画笔隐藏；副屏目标不显示；每次显示 `setAlwaysOnTop("screen-saver")` + `moveTop()` 且 `setContentProtection(true)` 生效（probe 验证）；
   - 分层 `Esc` 优先级正确且空闲不拦截；物理鼠标移动 >24px/切窗立刻让权；语音/画笔开笔可暂停未发前台步骤。
6. **独立单屏画笔、快捷调色浮窗、目标路由与可插拔 ASR**：
   - `Alt+D` 呼出画布（0 启动 `cua-driver`/brain），`perfect-freehand` 画笔、粗细/颜色、旁注气泡（`#1`/`#2`）、按笔画橡皮擦、撤销、一键清屏（`C`）与 `B`/右键紧凑调色浮窗均正常；
   - 发送输出「1 张高清合图（artifact）+ 精确 `<screen_annotation>` 旁注文本」；无 CUA 运行发 ZCode；有 CUA 运行时浮条进入默认 0ms 软暂停 + 1 跳 `steer` 纠偏，`Alt+D` 默认发 ZCode 且 `Tab` 秒切；未登录官方账号时 OpenAI 兼容 ASR 正常转写；流式端点 partial 转发正常；API Key 脱敏不落日志。
7. **ZCode 后台自由拉伸小浮窗**：
   - ZCode 主窗最小化/在后台时按 `Alt+Space` 仅唤出小浮窗（不弹主大窗），再按收回；不新建 Host/daemon 进程，通过 `AttachServicePort` 挂主窗 Host；主窗关闭小浮窗随之关闭；可自由拉伸长宽高并记忆位置尺寸；置顶图钉开时点击外部不收回，关时失焦沉底；后台画笔发给 ZCode 的提问自动用 `showInactive()` 唤出小浮窗流式回复；主窗可见时不重复弹；小浮窗与主窗会话状态 100% 实时同步。
8. **静态门禁与聚焦测试**：
   - `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm --filter "./apps/zcode-cli/packages/*" typecheck`、`pnpm lint` 全通过（逐条清零 React Hooks 诊断）；`packages/services`、`packages/desktop`（纯控制器）与 `apps/zcode-cli` 聚焦 Vitest 单测全通过（Windows 下 CLI 加 `--no-file-parallelism --testTimeout=60000`；不新增废弃 App 业务单测，不跑慢速 Desktop E2E）；改动 `apps/zcode-cli` 后重建 CLI bundle；10 套 locale 完整。
