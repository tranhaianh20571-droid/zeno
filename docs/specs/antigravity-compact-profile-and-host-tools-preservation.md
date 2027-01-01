# Antigravity 切账号与冷恢复 `/compact` 宿主工具、记忆及历史交接防丢失

Status: ready-for-agent

## Problem Statement

用户在 Zeno 桌面端使用 Antigravity 会话时，若先切换了 Antigravity 账号（或从曾跑过 Antigravity 的原生会话切回、或经历应用重启/空闲进程回收），再在首条操作执行 `/compact`，会出现整套宿主能力与会话上下文同时失效的严重故障：

1. **Zeno 宿主工具整体丢失**：`zcode-host` 提供的 Worker 派发（`zcode_worker_dispatch` 等）、纯文档修改总卡（`zcode_request_doc_edit`）、浏览器控制、生图/验图、爬虫/搜图、Gen UI 沙盒验图、延迟工具网关及 `claude-mem` 5 个 `memory_*` 主动检索工具全部从当前会话消失，只剩从环境变量注入的 `cua_driver`，且后续所有普通轮次都会持续复用该残缺 ACP 会话，无法自行恢复。
2. **跨账号历史交接（Handoff）与启动记忆被永久跳过**：切到一个从未建立过绑定的新 Antigravity 账号后执行 `/compact`，系统误把原账号内存态会话当作新账号已有会话，凭空在新账号上新建了一条空白 ACP 会话并直接把 `/compact` 当首条普通消息发出；既缺少 `claude-mem` 启动时间线与 `# Memory` 系统提示段，又在后续普通对话轮复用该空白会话时跳过了历史 Handoff，并最终把这条缺工具、缺历史、缺 `systemPromptAppend` 的脏绑定写入持久化存储。
3. **冷恢复压缩导致 `memory_*` 工具结构性缺失**：即便目标账号已有可恢复绑定，外部压缩请求契约缺少会话任务类型与记忆提示模式透传，使得冷启动压缩时即便补启 `zcode-host`，也会因缺少记忆上下文门控而永久少挂 5 个 `memory_*` 工具。

## Solution

将 Antigravity 原生 `/compact` 收口为「**严格同账号只恢复不新建 + 与普通对话轮完全同源的宿主工具与记忆初始化**」：

- **严格按目标账号判定可压缩性**：执行 `/compact` 前，仅承认目标 Antigravity 账号自身未损坏的持久化绑定或属于同一账号的存活内存会话；严禁跨账号借用其他账号的内存态会话标识，也不得因此销毁原账号的存活进程与宿主服务。目标账号无可压缩会话时，安全返回「无需压缩（跳过）」，不启动新进程、不建空白会话。
- **压缩路径绝不回退新建空白会话**：`/compact` 只允许复用当前存活会话或恢复已有未损坏绑定；若底层会话恢复失败，立刻中止压缩、清理失效绑定与内存状态并返回跳过，绝不降级创建新的空白 ACP 会话，也不遗留未落库的内存会话 ID，保证用户下一条普通消息能干净新建会话并完整触发历史 Handoff 与启动记忆注入。
- **冷恢复 `/compact` 与普通对话轮共用同一套 `zcode-host` 与 `claude-mem` 初始化路径**：扩展外部压缩请求契约透传会话任务类型与记忆提示模式，使冷启动或跨账号恢复执行 `/compact` 时，在 `session/resume` 之前即启动完整的 `zcode-host` 宿主 MCP 服务（挂齐静态工具集、懒加载宿主回调及受统一门控的 5 个 `memory_*` 工具），避免后续复用该会话时丢失任何宿主能力。

## User Stories

1. As a Zeno desktop user who switches from Antigravity Account A to a fresh Antigravity Account B and runs `/compact` before sending a message, I want `/compact` to safely report that there is nothing to compact on Account B instead of creating an empty session, so that my first real message on Account B cleanly creates a session with full historical handoff, startup memory timeline, and all Zeno host tools.
2. As a Zeno desktop user who switches from Antigravity Account A to Account B and runs `/compact` when Account B has no binding, I want Account A's live process and host service to remain undisturbed until a real turn switches profiles, so that switching back to Account A does not pay an unnecessary cold restart.
3. As a Zeno desktop user who switches back to an Antigravity account that already has an existing session binding and immediately runs `/compact`, I want the resumed ACP session to mount the full `zcode-host` MCP server (including Worker dispatch, doc-edit gate, browser, image generation, web crawl, Gen UI inspect, deferred gateway, and `memory_*` tools), so that my subsequent turns have every Zeno capability intact.
4. As a Zeno desktop user who restarts Zeno or returns to a session after its idle `agy.exe` process was reclaimed by the process pool and immediately runs `/compact`, I want the cold-resumed session to preserve all Zeno host tools and `claude-mem` query tools on the very next turn, so that process recycling or app restarts never silently break Intent Worker dispatch or memory tools.
5. As a Zeno desktop user whose previous Antigravity binding became broken (for example after an invalid thinking signature, rewind, or native `/compact`) and who runs `/compact` on Antigravity before sending a new message, I want `/compact` to recognize the broken binding and return skipped instead of creating a half-initialized empty session, so that the next normal message rebuilds cleanly from canonical history.
6. As a Zeno desktop user whose persisted Antigravity ACP session file on disk disappeared or fails `session/resume` during `/compact`, I want `/compact` to abort without falling back to `session/new` and without leaving an unpersisted session ID in memory, so that the subsequent normal message automatically performs a clean rebuild with full handoff and complete host tools.
7. As a Zeno desktop user running in Intent mode after a cold-resumed `/compact`, I want dispatching execution Workers and requesting batch document edits on the following turn to work normally via lazy host getters bound to the active turn, so that `/compact` never leaves `zcode-host` wired to dead or missing host callbacks.
8. As a Zeno desktop user with `claude-mem` enabled in a main session, I want a cold-resumed `/compact` to evaluate the exact same memory gate (main task type + `claude-mem` prompt mode + enabled state) as a regular turn before starting `zcode-host`, so that the 5 `memory_*` tools are not permanently omitted for the rest of the live session.
9. As a Zeno desktop user running a subagent or workflow session on Antigravity, I want `/compact` to respect the same memory gate and refrain from mounting `memory_*` tools or emitting memory lifecycle events, so that subagent/workflow isolation invariants remain intact.
10. As a Zeno desktop user switching from Native models back to Antigravity (whether the session has never used Antigravity, previously used Antigravity without native `/compact`, or previously ran native `/compact`), I want `/compact` on Antigravity to behave predictably without ever creating a tool-less session or corrupting `antigravity:session_bindings`.
11. As a Zeno desktop user switching within Native models or from Antigravity to Native, I want existing native tool projection, MCP refresh, and external binding invalidation on native `/compact` to remain unaffected, so that cross-engine switching stays consistent in both directions.

## Implementation Decisions

### 1. 唯一所有者与事件时序

- **状态唯一所有者**：`AntigravityAcpTurnExecutor` 是每个 ZCode 会话当前存活 Antigravity 进程（`manager`）、`zcode-host` 宿主 MCP 句柄、同步桥与内存态 `acpSessionId` 的唯一所有者；`AntigravitySessionBindingsStore`（落盘于既有 `runtime/antigravity_session_bindings`）是跨账号持久化绑定与 `systemPromptAppend` 快照的唯一所有者。
- **跨层契约扩展（Core ↔ Contracts ↔ Adapters）**：
  - 扩展 `ExternalTurnCompactRequest` 增加可选字段 `taskType` 与 `memoryPromptMode`（与 `ExternalTurnExecutionRequest` 口径一致）。
  - Core 手动压缩入口在调用外部执行器 `compactSession` 时透传当前会话的 `taskType` 与 `memoryPromptMode`。

```mermaid
sequenceDiagram
    participant CORE as Core Runtime (executeManualCompact)
    participant EX as AntigravityAcpTurnExecutor
    participant DB as AntigravitySessionBindingsStore
    participant ZH as zcode-host HTTP MCP
    participant AGY as agy.exe (目标 profile)

    CORE->>EX: compactSession(selection, taskType, memoryPromptMode, ...)
    EX->>DB: bindings.get(sessionId, targetProfileId)
    alt 目标 profile 无有效未损坏绑定 且 内存态非同 profile 存活会话
        EX-->>CORE: { compacted: false, reason: "nothing_to_compact" }
        Note over EX: 不销毁旧 profile 状态、不启进程、不建空会话
    else 目标 profile 存在可复用 live 会话或可恢复绑定
        EX->>EX: #sessionStateFor(sessionId, targetProfileId) + #ensureProcess()
        EX->>EX: 统一解析 claudeMem 门控上下文
        EX->>ZH: 共享辅助入口确保启动 zcode-host (含全套静态工具 + state 懒 getter + memory_*)
        EX->>AGY: ensureAntigravityAcpSession(allowCreate: false)
        alt 命中 reused-live 或 session/resume 成功
            EX->>AGY: setConfigOption + prompt("/compact ...")
            AGY-->>EX: usage_update + promptResult
            EX-->>CORE: { compacted: true, usage, contextUsed, contextWindowSize }
        else session/resume 失败（禁止回退 session/new）
            EX->>EX: 清空内存 state.acpSessionId 并标记该 profile 绑定为 broken
            EX-->>CORE: { compacted: false, reason: "nothing_to_compact" }
        end
    end
```

### 2. 严格同账号可压缩判定（消除跨账号误判）

- `compactSession` 在调用 `#sessionStateFor` 之前，必须按目标 `resolved.profileId` 校验是否真正存在可压缩对象：
  - 持久化绑定有效：`Boolean(existingBinding?.acpSessionId && !existingBinding.broken)`；
  - 或内存存活会话同源：`existingState?.profileId === resolved.profileId && Boolean(existingState.acpSessionId)`。
- 两者皆否时立即返回 `{ compacted: false, reason: "nothing_to_compact" }`，**在 `#sessionStateFor` 之前提前返回**，绝不顺手拆除其他账号仍可复用的进程与 `zcode-host`。

### 3. 压缩链路禁止回退 `session/new`

- `ensureAntigravityAcpSession` 增加显式控制参数 `allowCreate?: boolean`（默认 `true` 以保持 `executeTurn` 语义；`compactSession` 必须传 `false`）。
- 当 `allowCreate === false` 且既没有可复用的同 profile live `acpSessionId`、又无法通过 `tryResumeAntigravitySession` 恢复持久化绑定时：
  - 绝不调用 `manager.newSession()`；
  - 清除该 `state` 的内存 `acpSessionId` / `configOptions` / 模型缓存，避免半残状态泄漏到下一轮 `executeTurn`；
  - 若持久化绑定曾记录过无法恢复的 `acpSessionId`，按该 `profileId` 精确作废（置 `broken: true`），确保下一轮普通消息干净走 `session/new` + Full Handoff，而不重复尝试失败的 resume；
  - `compactSession` 安全返回 `{ compacted: false, reason: "nothing_to_compact" }`。

### 4. `executeTurn` 与 `compactSession` 共享 `zcode-host` 与 `claude-mem` 初始化

- 在 `AntigravityAcpTurnExecutor` 内抽取单一共享初始化方法，封装 `resolveAntigravityClaudeMemTurnContext` 与 `ensureAntigravityZcodeHostServer` 调用（含 `getGovernanceMode`、`getWorkerHost`、`getDocEditHost`、`getPluginDiscoveryHost`、`getAutomationHost`、`getSessionControlHost`、`getTopicResourceHost`、`readImageAttachment`、`getCuaHost`、`getCuaOrigin`、`sessionEntryStorage` 与 `claudeMem`）。
- `executeTurn` 与 `compactSession` 均通过该唯一入口确保 `state.zcodeHost` 就绪后再调用 `ensureAntigravityAcpSession`。
- 由于所有动态宿主句柄均通过闭包读取 `state.*` 字段，`compactSession` 冷启动创建的 `state.zcodeHost` 在后续 `executeTurn` 更新 `state.activeHost` / `state.workerHost` / `state.docEditHost` 等字段后自动生效，不产生陈旧闭包或重复启动，同时保护 `zcode-host` 静态工具清单（含 `memory_*`）与服务端 Prompt Cache 一致性。
- 复用进程时若检测到此前有 live 进程但 `state.zcodeHost` 尚未初始化，同样在 `ensureAntigravityAcpSession` 前补齐并避免复用缺 `zcode-host` 的 ACP 会话。

### 5. 与既有 Spec 的口径衔接

- 本 Spec 补强并细化 `antigravity-usage-and-compaction.md` §2.3 中「Antigravity 原生 `/compact`」的账号隔离、禁止回退新建与宿主工具/记忆保持规则，不改变用量归一化口径与外部压缩时间线事件结构。

## Testing Decisions

- **好测试标准**：仅验证可观测外部行为（ACP RPC 序列 `resumeSession` / `newSession` / `prompt`、传入 `mcpServers` 列表与 `zcode-host` `tools/list` 工具集合、持久化绑定状态、Handoff 注入与后续普通轮调用宿主工具结果），不耦合内部私有辅助方法名或实现细节。
- **优先沿用的高层测试 Seams（无需新增测试基础设施）**：
  1. **Adapters Antigravity 执行器集成 Seam**（prior art：`antigravity-usage-and-compact` 与现有 `AntigravityAcpTurnExecutor` 假进程管理器 / 内存 `sessionEntryStore` 集成测试）：直接驱动 `AntigravityAcpTurnExecutor.executeTurn` 与 `compactSession`，覆盖：
     - 账号 A 跑过普通轮 -> 切到无绑定的账号 B -> 调 `compactSession` 返回 `nothing_to_compact`、不杀账号 A 进程、不建空会话 -> 随后在账号 B 调 `executeTurn` 正常走 `newSession`、挂载 `zcode-host` 并携带 Full Handoff；
     - 账号存在 `broken: true` 绑定时调 `compactSession` 返回 `nothing_to_compact`；
     - 账号存在持久化绑定但冷启动（新 executor 实例或进程回收后）直接调 `compactSession`：`resumeSession` 收到的 `mcpServers` 必须包含 `zcode-host`，且当开启 `claude-mem` 主会话门控时 `zcode-host` 的 `tools/list` 必须包含 `memory_*` 工具，随后紧接 `executeTurn` 可正常使用 `workerHost` / `docEditHost` 等懒加载宿主能力；
     - `compactSession` 遇到 `resumeSession` 失败时不调用 `newSession`、不残留内存 `acpSessionId`、作废失效绑定并返回 `nothing_to_compact`，紧接 `executeTurn` 正常重建并注满 Handoff。
  2. **Core 手动压缩编排 Seam**（prior art：Core runtime 手动 `/compact` 外部执行器测试）：验证 `executeManualCompact` 调用 `externalExecutor.compactSession` 时正确透传 `taskType` 与 `memoryPromptMode`，并在收到 `{ compacted: false, reason: "nothing_to_compact" }` 时正确发出 `Skipped` 时间线事件且不作废其他账号绑定。
- **常规仓库门禁**：执行相关 CLI Vitest 测试套件、`pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`。

## Out of Scope

- 不修改 `agy.exe` 自身二进制行为或 ACP 上游协议本身。
- 不改变「原生 → Antigravity 且目标账号从未建过绑定时 `/compact` 返回跳过」的产品语义（不在 Antigravity `/compact` 里代跑原生 LLM 摘要压缩）。
- 不改造已有原生模型 `/compact`、原生工具投影或 Antigravity 普通切账号 Handoff 预算裁剪算法。
- 不处理已历史落盘在旧 SQLite 中的单个脏会话自动数据迁移（用户切回健康账号、撤回/编辑触发作废或新建会话即可恢复）。

## Further Notes

- 2027-01-01 现场故障复盘已由本机运行日志与 SQLite 持久化记录双重证实：切账号后立刻 `/compact` 导致跨账号误判、漏挂 `zcode-host`、漏解析 `claudeMem` 且偷偷 `session/new` 建出空白会话，继而污染了后续轮次与 `session_bindings`。
- 同步排查确认：单原生会话、原生 ↔ 原生切换、以及 Antigravity → 原生切换均由 `AgentRuntime` 动态投影工具与 `initializeMcp()` 驱动，且原生 `/compact` 已通过 `invalidateExternalTurnBindings` 主动清理旧 Antigravity 绑定，不具备此类外部会话冻结导致的工具丢失风险；而「原生切回曾跑过 Antigravity 的会话并先发 `/compact`」共享同一根因，将随本 Spec 一并根治。
