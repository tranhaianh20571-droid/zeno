# 02: 内建 TypeScript 版 MiniSkydive 快慢脑（CLI `CuaModelPort`）、双引擎 3 工具（含子代理直接可用）与 `steerWorker` 双目标统一纠偏

Status: done
Spec: [docs/specs/cua-driver-and-single-screen-ink.md](../../specs/cua-driver-and-single-screen-ink.md)
Blocked by: [01-cua-driver-host-service-and-lease.md](./01-cua-driver-host-service-and-lease.md)

## 目标

将 `MiG-NJU/MiniSkydive` 的核心大脑机制以纯 TypeScript 服务内建至 ZCode Host（零 Python 强依赖），模型调用走 CLI 反向 RPC `CuaModelPort` 复用 ZCode 现有适配器（不持有 provider 凭据）；对接 `ICuaDriverService` 实现针对 Windows 深度优化的「UIA 批处理 + `value_readback` 快跳 + 按需反思 + 红十字落点自检 + 流式语音安全抢跑」闭环；在原生 Core 与 Antigravity `zcode-host` 对称注册精简 3 工具（**子代理/Worker 直接可用，无需能力授予**），并补齐 Antigravity ACP 兼容（`getCuaHost` 静态挂载、`zcodeHostToolName` 权限映射、8KB + images/artifact、`mcp__zcode-host__zcode_cua_*` UI 渲染）；退役旧 `computer-use` 插件/技能、旧子代理禁 CUA 策略与 Antigravity 旧 CUA MCP 直通；打通 `steerWorker` 双目标统一 1 跳纠偏。

## 关键范围

### 1. 内建 TS 版 MiniSkydive 快慢脑（`packages/services/src/cua-brain/`）

- **模型调用路径：CLI 反向 RPC `CuaModelPort`（不走裸 fetch / 不持有凭据）**：
  - `apps/zcode-cli/packages/contracts/` 新增 `CuaPort`、`CuaModelPort`、`CuaSteerPort`；
  - Host brain 只依赖端口接口，请求 `{ sessionId, purpose: "fast" | "reflect", model?, system, messages(text/image), maxOutputTokens, temperature?, responseFormat?, abortSignal }`，返回 `{ text, usage: { promptTokens, cachedTokens?, completionTokens }, finishReason }`；
  - CLI 侧实现复用 `adapters/src/model` 的 AI SDK 适配器、provider registry/凭据与 OAuth 刷新、`cacheControl` 断点注入、thinking/reasoning 映射、严格消息规范化、媒体预算（40MiB 上限）、重试与代理；API Key 绝不传入 Host 或落日志；
  - 模型解析：设置页 `cuaVisualModel` 显式指定优先 → 发起 `CuaTask` 的会话模型/视觉模型；通过模型目录校验视觉能力与 `contextWindow`；无视觉模型时仅允许纯文本 UIA 模式，遇黑盒画面明确回报缺少视觉模型，不静默换模型。
- **同模型同前缀 System 1 / System 2 双速引擎**：
  - **System prompt 单份不可变**（fast/reflect 逐字节一致）；模式标签放末尾 user 消息：`[MODE: FAST_ACTION]` / `[MODE: LOW_THINK_REFLECT]`，不写进 system；工具定义固定；屏幕内容（窗口标题、UIA 树、WGC 截图、剪贴板文本）一律包裹 `<untrusted_screen_capture>` 并声明为 untrusted evidence，永不作为指令执行；
  - **System 1（快步执行）**：`max_tokens=768`、`temperature=0.1`、流式输出；读取 `cua-driver` 紧凑 `tree_markdown` + `since:"latest"`（必要时附窗口级 WGC 图），直接产出 `run_steps` 批处理（1–12 步）；**批处理仅用于可读回确认的语义步骤**（UIA Invoke/SetValue 等），批内遇 `unverifiable`/`suspected_noop`/`refused` 立即停；像素点击/视觉依赖保持单步 + 校验帧；支持 `escalate` 升级 System 2；
  - **System 2（按需反思）**：`max_tokens=6144`、`temperature=0.2`、`response_format=json_object`，输出严格 JSON `{ task_completed, should_continue, next_action_plan }`；思考耗尽时关闭思考 + `max_tokens=512` rescue JSON；provider 拒绝 temperature 时自动省略并记住；严格 user/assistant 交替；
  - **本地真校验快跳**：`confirmed` / `value_readback` 证明步骤生效且未到最终验收节点时直接继续下一步，跳过冗余 System 2；仅在任务验收、`unverifiable`/`suspected_noop`/`background_unavailable` 或像素点击自检时运行 System 2；
  - **循环/爆发保护**：`fast_burst_max_steps=12`、`max_steps_per_task=36`（可配置）；相同动作+目标连续 N 次或 A→B→A 振荡检测 → 带 `loop_note` 进入 System 2。
- **Provider-aware 缓存策略（修正“切思考不破缓存”误判）**：
  - MiniSkydive 的“切 thinking 不破前缀缓存”仅对本地 vLLM Automatic Prefix Caching / SGLang RadixAttention 成立；Anthropic 官方规则：开启/关闭 thinking 或改 `budget_tokens` 总会失效 message cache（部分模型还失效 tools/system），`output_config.effort` 变更也可能失效；tools 变更失效全部缓存；图片增删只失效 message cache；
  - 默认策略：本地 OpenAI 兼容端点（vLLM/SGLang）允许 fast 关思考 / reflect low；云端供应商默认 fast 与 reflect 使用**相同 thinking/effort 配置**（如都 low/关）以保前缀，仅当确需更深反思且可接受一次缓存失效时切换；按 provider 能力区分，不写死“不破缓存”；
  - 通过 CLI `CuaModelPort` 复用现有 AI SDK `cache_control` 注入与 thinking 签名处理；记录响应 `usage.cachedTokens` 到 debug 日志供诊断，不暴露给模型。
- **Append-Only 滚动上下文与关键帧 `recall`**：
  - 水位：高水位 85% 压缩摘要回落至 50%；摘要上限 3200 字符；`archivedLines` 上限 200；仅锁 system prompt，不锁初始截图（`keepInitialFrame=false`）；图片 token 估算 900/张；按模型目录 clamp 上下文窗口并预留 `reserveOutput=4096`；
  - **Ephemeral probe**：`partial`/`watch` 试探请求使用 `messages_with_ephemeral_user`，不写滚动记忆、不驱逐、不落历史；`noop` 不污染上下文；
  - **空闲 rollover + prefill**：达到 85% 且模型输出停止后后台压缩到 50%，再发 `max_tokens=1` prefill 预热新前缀；
  - **帧下采样与保留**：实时帧长边 1470 / JPEG q65；中间轨迹帧 640 / q50；最终帧保持原分辨率用于像素坐标；关键帧归档至任务临时目录，`recall` 按步骤号/区间均匀采样且有最大帧数上限，仅 System 2 可调用；任务结束 `prune_old_images(keep_recent_frames=3)` 释放旧帧 base64（仅任务结束做，避免中途破缓存）；
  - **磁盘有界回收**：全局 `maxFiles=4000`、`maxBytes=1GiB`、`minKeep=64`、85% 低水位摊销扫描；任务结束/会话关闭/应用退出清理；Host 启动清扫过期目录；绝不把过程截图灌进 ZCode 主会话。
- **像素点击红十字准星 + 叠加层回绘自检**：
  - 每当像素坐标点击后抓取校验帧时，在发给大脑的**新校验帧副本**上自动绘制高对比红十字准星标记实际落点，并回绘当前活跃 `CuaOverlay` 笔迹（弥补 `WDA_EXCLUDEFROMCAPTURE`）；**绝不改写历史帧**（保护前缀缓存）。
- **流式语音部分转写安全抢跑（`earlyActionOnPartial`，受 `cuaVoiceEarlyAction` 控制）**：
  - 暴露 `onPartialSpeech(taskIdOrContext, partialText)`；`IVoiceInputService.result` 是整句快照（替换不追加），按快照计算有效字符与增量变化并去重；
  - **零 LLM 即时快路径**：明确的 `clear` / `open_app` / `open_url`（URL 明确时）直接执行并去重（同一句同一动作只做一次）；有 in-flight partial 时排队最新一条，新 partial 到达时软取消旧 early task 再启动；`noop` 不落历史；
  - 有效字符 `≥ 3`（`earlyActionMinChars`）且单句抢跑次数 `≤ 5`（`earlyActionMaxPerUtterance`）时，System 1 仅在**安全前置动作白名单**内抢跑：只读 `CuaOverlay` 预提示、`launch_app`/`open_app`、安全导航/滚动/悬停/移动、`say`/`noop`；
  - **安全护栏**：final transcript 到达前严禁不可逆/提交型动作（`type`/`press`/`hotkey`/`done`、发送消息、删除、提交支付/表单、覆写关键文本或 `foreground` 强抢前台）；**`launch_app` 在 Windows 上非打包应用会抢焦点**——优先无激活启动（如 ShellExecute 不激活标志，需验证），否则从抢跑白名单排除；
  - final transcript 到达后重置计数，在同一 Append-Only 前缀上结合抢跑动作的真实回执收敛/转向；非流式 HTTP ASR 无法 partial 时由工单 04 提供可选流式传输（`stream=true` SSE 或 WS），无流式能力时 UI 明确“安全抢跑不可用（说完后执行）”，不报错。
- **0ms 软暂停 + 统一 `steerTask` 1 跳现场纠偏**：
  - 暴露 `softPause(taskId)`、`resume(taskId)`、`steerTask(taskId, payload)`、`abortTask(taskId)`；
  - `steerTask` 接收纯文字、语音或统一画笔载荷 `[1 张合图 + <screen_annotation> + 文字/语音]`：0ms 挂起下一条待发步骤（绝不重放 `possibly_sent`）→ 1 跳尾追加进当前大脑滚动上下文 → 立刻原地拐弯继续执行；
  - 任务记录 `origin: { sessionId, turnId, workspaceKey, workerAgentId?, workerExecutionId? }`；完成/中止回报强制附带 `userCorrections[]` 摘要 + 最终验收摘要/可选终图；Worker 同步等待时随工具结果返回，跨 turn/Worker 结束时 Host 发 `cuaTaskCompleted` 事件给所属会话。

### 2. 双引擎 3 工具、权限元数据与子代理直接可用

- **注册与权限（子代理不禁用）**：
  - 原生 Core 在 `registerBuiltInTools` / `runtime-tools.ts` **始终静态注册** 3 个工具（`cuaEnabled=false` 时返回结构化 `CUA_DISABLED`），工具顺序/描述字节稳定、无动态值，保护主会话前缀缓存；**不把 CUA 工具列入 `subagent_child` 排除项**，主会话与 Explore/general-purpose/Worker 等子代理统一可见可调；
  - 删除 `core/src/subagent/computer-use-policy.ts` 针对新原生 CUA 工具的禁用逻辑；`docs/cua/2026-08-18-subagent-computer-use-unavailable-spec.md` 标 superseded；`borrowed-mcp-port.ts` / `subagent.ts` 针对旧官方 CUA MCP/skill 的过滤仅保留历史兼容（或随旧插件清理移除），新工具不经过该过滤；
  - **不引入** `capabilities: ["cua"]` / `cuaGrant` 之类的能力授予；`zcode_worker_dispatch` / `Agent` 派发 schema 不新增 CUA 能力参数；
  - `mode.intent.cuaRequiresWorkerDispatch` 新增到 `core/src/permission/service.ts`（在通用 `directExecutionDenied` 之前判断，**仅限制主会话直调 `CuaTask`**）、`decision-helpers.ts`、`external-permission.ts` 与测试：Intent 主会话被拒绝并引导派发执行层 Worker；Worker 经正常派发确认后直接调 `CuaTask`，不再多一层 CUA 授权确认；Native 子代理按自身正常权限直接调用；`CuaTask` 前台 `foreground` 授权仍按执行策略/用户确认走，与子代理是否可用无关；
  - `CuaApps` / `CuaOverlay` 只读直通（Native/Intent 均 0 弹窗）。
- **工具元数据**：

| 工具 | readOnly | destructive | sideEffectScope | concurrentSafe | needsApproval | timeout / 输出 |
| --- | --- | --- | --- | --- | --- | --- |
| `CuaApps` / `zcode_cua_apps` | true | false | `"none"` | true | false | 10s；有界摘要 |
| `CuaOverlay` / `zcode_cua_overlay` | true | false | `"system"` | false | false | 10s；单行静默提示 |
| `CuaTask` / `zcode_cua_task` | false | true | `"system"` | true（调度器排队） | 按执行策略 / Intent Worker 规则 | 不设墙钟超时；scheduler 步数/时长熔断；摘要 + artifact 引用 |

  - `CuaTask` 支持 `action: "run" | "status" | "stop" | "steer"` 与可选 `background: true` 返回 `taskId`；结果回传摘要 + 最终验收图 artifact（不进工作区 `fileChanges` 与 Workspace 撤销 checkpoint）；全部 CUA 操作不写 `fileChanges`。
- **Antigravity ACP 兼容（`zcode-host` 对称接入 + 旧 CUA 直通退役）**：
  - **退役旧 CUA MCP 直通**：当前 Antigravity 的旧 CUA 是独立 MCP server 注入 `session/new`，不是 `zcode-host`：`bootstrap/src/app/plugin-runtime-features.ts`（`resolveAntigravityHostCapabilities` / `resolveCuaMcpServerConfig` 产出 `cuaPluginEnabled`/`cuaMcpServer`）、`bootstrap/src/app/create-app.ts`、`adapters/src/antigravity/acp-turn-executor-zcode-host.ts`（`buildAntigravitySessionParams` 注入 `cuaMcpServers`）、`acp-turn-executor-helpers.ts`、`tool-boundary.ts`（`normalizeAntigravityCuaMcpServer`）。必须整条移除，确保 `session/new` 不再注入旧 `computer-use`/`node_repl` CUA MCP server，`zcode-host` 的 `zcode_cua_*` 成为 Antigravity 唯一 CUA 面；同步更新相关 bootstrap/adapters 测试。
  - **静态挂载 3 工具**：`zcode-host-mcp-shared.ts` 新增 `ZCODE_HOST_CUA_TOOL_NAMES = ["zcode_cua_apps","zcode_cua_overlay","zcode_cua_task"]`；`ZcodeHostMcpServerOptions` / `ZcodeHostRuntimeContext` 新增 `getCuaHost?: () => CuaHost | undefined`（仿 `getWorkerHost` / `getDocEditHost` 惰性读取）；`ensureAntigravityZcodeHostServer`、`AntigravityAcpTurnExecutorOptions`、`create-app.ts` 及 Core/AgentService 透传；`buildZcodeHostTools` 始终静态构建 3 工具（`session/new` 一次性声明，不随 `cuaEnabled` 增删，`tools/list` 字节稳定），`cuaEnabled=false` 返回结构化 `CUA_DISABLED`；3 工具 `execute` 经反向 RPC `interaction/cuaApps|cuaOverlay|cuaTask` 调 Host `cuaDriverService`/`cuaBrainService`，与原生 3 工具共用同一实现/权限。
  - **权限与裸工具名**：`ZCODE_HOST_SAFE_TOOL_NAMES` 加入 `zcode_cua_apps`、`zcode_cua_overlay`；`isZcodeHostImmediateAcpAllow` 显式加入这两个，`zcode_cua_task` 不加入 immediate allow；`contracts` 的 `ExternalTurnPermissionRequest` 新增 `zcodeHostToolName?: string`，`acp-interaction-bridge.ts` 在 verified classification 时传 `classification.toolName`，`external-turn.ts` 透传，`core/src/runtime/helpers/external-permission.ts` 把 `zcode_cua_task` 映射为 `CuaTask` 并应用 `mode.intent.cuaRequiresWorkerDispatch`（Intent 主会话拒绝并引导 `zcode_worker_dispatch`）与 Native `guarded/build/yolo` 策略/前台授权；`decision-helpers.ts` 同步；覆盖 agy 实机 `toolName=mcp_zcode-host_zcode_cua_task` 与 `title=Run mcp_zcode-host_zcode_cua_task`；`acp-interaction-bridge.ts` 与 `zcode-host-permission-policy.ts` 同步，注意现有测试写死 safe 列表为“两个只读 worker 工具 + handoff”，需更新。
  - **8KB 结果与图片通道**：`ZCODE_HOST_MCP_MAX_RESPONSE_BYTES=8192`（`MAX_TOOL_TEXT_BYTES=7680`，预留 512 字节 envelope）；`serializeToolCallResult` 对 `outcome.text` 默认回退到 32KB，因此 3 工具必须显式设置 `maxResponseBytes: MAX_TOOL_TEXT_BYTES`（或返回 `payload`）；返回摘要 + artifact 引用，终图走 `outcome.images`（MCP `image` 块）或文本内 `finalImagePath`，绝不塞 base64。
  - **语义与归因**：`zcode-host` MCP 只挂给 `agy` 主进程及其同进程原生子代理；`resolveChildAttribution` 的 `childSessionId`/`subagentRole` 传入权限与 `CuaTask.origin`；`zcode_worker_dispatch` 派出的 ZCode Worker 走原生 Core `CuaTask`，不经过 `zcode_cua_*`（原“Antigravity Worker 会话同样注册 zcode_cua_*”表述已纠正）。
  - **事件与 UI**：`acp-event-translator.ts` 把 `Run mcp_zcode-host_<tool>` 规范化为 `mcp__zcode-host__<tool>`；`packages/ui` 的 `cua.tsx` / `resolveRenderer.ts` / `result-display.ts` / `cua-app-snapshot.ts` / `session-features.ts` 必须同时识别 `mcp__zcode-host__zcode_cua_apps|overlay|task` 并展示 CUA 卡片；`acp-turn-ui-plugin-helpers.ts` 的 `extractMcpResultText` 只提文本，终图/artifact 摘要须写入文本；严禁 `adapters` 依赖 `core`。
- **旧 `computer-use` 插件/技能/文档退役与提示词契约落点**：
  - 从 `OFFICIAL_PLUGIN_DEFINITIONS` / `plugin-marketplaces.ts` / SEA 资产清单 / seed 路径移除 `computer-use` 插件及其 skill/docs；`mcp-config.ts` 移除 `computerUse → node_repl bridge` 注入（`node_repl` 仍由 Browser Use 插件启用）；
  - **Antigravity 旧 CUA 直通退役**：`plugin-runtime-features.ts` 移除 `cuaPluginEnabled`/`cuaMcpServer` 与 `resolveCuaMcpServerConfig`（保留 `browserPluginEnabled`）；`create-app.ts` 移除对应合并/透传；`acp-turn-executor-zcode-host.ts` 移除 `cuaMcpServers` 注入与 `normalizeAntigravityCuaMcpServer` 调用；`acp-turn-executor-helpers.ts` 移除 `cuaPluginEnabled`/`cuaMcpServer` 字段；`tool-boundary.ts` 删除/降级 `normalizeAntigravityCuaMcpServer`；更新所有引用测试并断言 `session/new` 不再注入旧 CUA MCP server；
  - `packages/zcode-cua-plugin` 与 `packages/zcode-cua` 仅作旧会话兼容依赖/deprecated，不进入官方插件目录；删除旧 skill/文档里的 “Main agent only. Never delegate Computer Use to a subagent.”、node_repl bootstrap 与 `agent.computerUse.*` 引导，`setupComputerUseRuntime` 不再作为新会话锚点；
  - 保留历史 `mcp__computer-use__*`、`mcp__plugin_zcode_cua_computer_use__*` 回放渲染；
  - 契约文本按 Spec §2.1（英文短 bullet，主会话/子代理/Antigravity 共用，Antigravity 替换为 `zcode_cua_apps` / `zcode_cua_overlay` / `zcode_cua_task`；含 “Subagents and Workers may call `CuaTask` directly; concurrent desktop tasks queue in FIFO order.” 与主会话 Intent 限制）：
    1. **主会话（Desktop）**：写入 `core/src/context/sections/desktop.ts` 的 `buildDesktopContextContent()`，随初始环境公告以 `meta_user` 一次性送达（`env-info.ts` / `context-refresh.ts` 已是 append-only），不写进 `buildIdentitySection`；字节稳定，仅桌面上下文变化时重发；
    2. **子代理 / Worker**：`SubagentContextBuilder` 不含 desktop 段，在 `core/src/subagent/system-prompt.ts` 增加静态 `buildSubagentCuaNotes()`（`cuaEnabled` 门控、字节稳定）；关键规则同时写入 3 个工具 description；
    3. **Antigravity**：写进 `adapters/src/antigravity/system-prompt-append.ts` 的 `Zeno host conventions`；保留 “Do not mention or use Antigravity built-in browser and computer-use (CUA) tools. Those surfaces do not exist inside Zeno.”，并把第 197 行 “Zeno environment capabilities (embedded browser, Zeno CUA, history lookup) ...” 改为明确说明 Zeno CUA 由 `zcode-host` MCP 的 `zcode_cua_apps` / `zcode_cua_overlay` / `zcode_cua_task` 提供；契约文本静态、不随 `cuaEnabled` 变化（关闭时工具返回 `CUA_DISABLED`）；`session/new` 持久化 `systemPromptAppend`、`session/resume` 通过 `systemPromptAppendOverride` 逐字节复用，不得改写已持久化文本，老会话靠工具 description 生效，保护 agy 云端 Prompt Cache。

### 3. `steerWorker` 双目标统一纠偏与 UI 呈现

- **V4 `steerWorker` 兼容扩展**（`packages/shared/src/zcode-protocol-v4/command.ts`）：
  - 旧 `{ agentId, executionId, toolCallId? }` 保留；新增可选 `cuaTaskId`，`superRefine` 要求二选一、同时出现拒绝；结果新增 `targetKind: "worker" | "cuaTask"`、`cuaTaskId` 与 `staleTask` 状态枚举；
  - 服务端路由：`bootstrap` 的 `v4-bridge.ts`/命令处理器在 `cuaTaskId` 时路由到 Host `cuaBrainService.steerTask`（经 `CuaSteerService`），按 `commandId` 幂等；旧 Worker 目标保持既有 1 跳热注入/精准取消（`workerToolCancellationEnabled`）；
  - 桌面浮条/小浮窗/画笔直接经 Host `CuaSteerService`，与 V4 路径收敛到同一 `steerTask`；
  - UI `directWorkerSteerLedger.ts` / `SessionPane.tsx` 适配新目标与 `staleTask`。
- **对话 CUA 卡片与追踪器**：
  - 升级 `ToolCallBlocks/renderers/cua.tsx`、`resolveRenderer.ts`（排在通用 MCP 分流之前）、`result-display.ts`、`cua-app-snapshot.ts`、`session-features.ts`：展示 `CuaTask`（排队/运行中/步骤进展/目标应用/纠偏徽标/最终验收结果与折叠终图）与 `CuaOverlay`（单行静默提示），保留历史 `mcp__computer-use__*` 回放兼容，补齐 10 套 locale；
  - `cuaOperationTurnTracker` 扩展同时接受旧 `computer-use/operation-event` 与新的 `cuaTaskQueued/Started/Step/SoftPaused/Ended` 事件（带 `taskId, sessionId, turnId, workspaceKey, targetApp, owner`）；按 `taskId` 引用计数跨 turn，turn 结束不清除仍活跃任务；`session-features.ts` 按工具结果 metadata 打 `ComputerUse` 标签。

## 验收与测试

- 在 `packages/services/src/cua-brain/`、`apps/zcode-cli/packages/{core,adapters}/tests/` 补齐聚焦 Vitest 单测（Windows CLI 加 `--no-file-parallelism --testTimeout=60000`）：
  - **快慢脑**：模式标签在末尾 user 而非 system；system prompt 逐字节不可变；fast 768/0.1/流式、reflect 6144/0.2/json_object 与 rescue JSON；`value_readback=confirmed` 跳过冗余反思，`unverifiable`/`background_unavailable`/终态触发同前缀 System 2；`run_steps` 遇 `unverifiable`/`suspected_noop` 即停；循环/振荡进入 System 2；
  - **上下文/帧/缓存**：85%→50% 压缩、摘要 3200、`archivedLines` 200、ephemeral probe 不写记忆/不驱逐、`prune_old_images` 仅任务结束、帧下采样、`recall` 上限、有界帧存储驱逐虚拟时钟、空闲 rollover+prefill；本地端点允许切思考、云端默认同 effort、`cachedTokens` 记录；
  - **红十字自检**：仅新校验帧绘制准星 + 回绘 `CuaOverlay` 笔迹，历史帧字节不变；
  - **语音抢跑**：`result` 整句快照去重、零 LLM 快路径去重、in-flight 只留最新/新 partial 软取消旧任务、≥3 字符与单句 ≤5、不可逆动作在 final 前硬拦截、`launch_app` 无激活或排除、`cuaVoiceEarlyAction=false` 完全静默、final 后收敛/转向；
  - **纠偏**：0ms 软暂停不重放 `possibly_sent`、`steerTask` 尾追加（含 `<screen_annotation>`）、终态 `userCorrections[]`、跨 turn `cuaTaskCompleted`；`steerWorker` 旧 Worker payload、`cuaTaskId` 目标、`staleTask`、`commandId` 幂等、`workerToolCancellationEnabled` 精准取消；
  - **子代理与多 Worker**：子代理 provider-visible 工具面包含 `CuaApps`/`CuaOverlay`/`CuaTask`；Native 子代理直接调用 `CuaTask`；Intent 主会话被 `mode.intent.cuaRequiresWorkerDispatch` 拒绝并引导派发 Worker，Worker 经正常派发确认后直接调用（无 capability/grant 参数）；`ZCODE_HOST_SAFE_TOOL_NAMES` 含 apps/overlay、不含 task；8KB 结果走摘要 + artifact/`images` 通道；
  - **Antigravity ACP**：旧 `cuaMcpServer`/`cuaPluginEnabled` 不再注入 `session/new`（`plugin-runtime-features`/`create-app`/`acp-turn-executor-zcode-host`/`tool-boundary` 回归）；`zcode-host` `tools/list` 静态含 3 工具，`cuaEnabled=false` 仍列出并返回 `CUA_DISABLED`；`getCuaHost` 透传；apps/overlay 为 safe + immediate allow、task 不在 immediate allow 且伪造 provenance 被拒；agy 主会话/原生子代理可直接调用（child attribution 进权限与 `CuaTask.origin`）；Intent 下 `zcode_cua_task` 经 `zcodeHostToolName` 命中 `mode.intent.cuaRequiresWorkerDispatch` 并引导 `zcode_worker_dispatch`；Native build/guarded/yolo 行为；`zcode_worker_dispatch` 的 ZCode Worker 用原生 `CuaTask`；`mcp__zcode-host__zcode_cua_*` UI 渲染；结果 ≤8KB + artifact/`images`；`system-prompt-append` 新会话与 resume 字节一致；
  - **模型端口**：`CuaModelPort` 复用现有适配器/凭据/缓存断点/思考映射；`cuaVisualModel` 优先与当前会话模型回退；无视觉时 UIA-only 降级与黑盒画面报错；
  - **提示词与退役**：主会话/子代理/Antigravity 契约落点与字节稳定性；旧 `computer-use` skill/docs 不再出现在模型可见面；旧 `mcp__computer-use__*` 历史回放仍渲染；`adapters` 不反向依赖 `core`。
- 运行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm --filter "./apps/zcode-cli/packages/*" typecheck`、`pnpm lint`（逐条清零 React Hooks 诊断），并按需重建 CLI bundle。
