# Antigravity ↔ Zeno 板块内聚、插件发现与上下文对齐规格（Prompt Cache 无损）

- Status: `ready-for-agent`
- Date: 2026-12-29
- Scope: `apps/zcode-cli`（`contracts` / `core` / `adapters/antigravity` / `bootstrap` / `zcode-guide-plugin` / `cli/scripts`）
- Non-goals（用户显式确认）:
  - **动态工作流（Dynamic Workflows）不适配**：Antigravity 继续封禁 `CreateWorkflow` 等 11 个工具，并排除 `dynamic-workflows` 技能、不对 Antigravity 展开 `/workflow`。
  - **闲时任务（Off-Peak）不适配**：`OffPeakCreate` / `OffPeakList` 不桥接进 `zcode-host`。

---

## 1. 背景与目标

对照原版 `zai-org/ZCode`（v4.2.0），原生运行路径通过统一的 `ContextBuilder + turn-loop 动态公告总线 + PluginDiscoveryPort + zcode-guide` 将技能、斜杠命令、模式切换、附件、交互视图状态、`@plugin` 引用和官方插件市场串联成一个整体。而外部执行器（Antigravity ACP）路径在分叉演进中出现了三类衔接断裂：

1. **提示词与技能同步互相打架**：
   - `system-prompt-append.ts` 要求 Antigravity 在驱动原生桌面应用前加载 `computer-use` 技能，但 `skills-sync.ts` 仍保留旧的 `"computer-use"` 排除项，把新的 `bundled-skills/skills/computer-use/SKILL.md` 过滤并写进了 `skills.json` 的 `exclude`。
   - `skills-sync.ts` 未排除 `browser-use` 插件里的 `control-browser`、`control-browser-compact`、`web-gui-tester`（指示调用 `mcp__node_repl__js` + `agent.browsers`）和 `dynamic-workflows`（指示调用被 `tool-boundary.ts` 封禁的 `CreateWorkflow`），与 `system-prompt-append.ts` 正面冲突。
   - `/workflow` 命令展开未识别 Antigravity，仍指示模型调用不存在的 `CreateWorkflow`。
   - Intent 提示词中仍引导调用已被封禁的 `ExitPlanMode`；`zcode-host` 的 `governanceMode` 在建会话时写死，切模式后 `zcode_generate_image` 的 `save_to` 守卫读取旧值。
2. **External Turn 绕过原生用户输入与动态上下文管道**：
   - 会话中途切换 Native ↔ Intent 或 Build / Guarded / YOLO 时，Core 权限层实时切换但未给模型发送轮内模式切换提醒。
   - 非图片附件、`conversationQuotes`、`genUiContext`（`<untrusted_gen_ui_state>`）、`@plugin`（`<plugin_reference>`）、`sharedContextRefs`、`replyLanguage`、`outputStyle`、`additionalDirectories` 未接通 External Turn。
3. **“自知 + 查插件”与核心产品板块闭环缺失**：
   - `SearchPlugins` / `SuggestPluginInstall` 仅存在于原生 `ToolRegistry`，`zcode-host` 未桥接，Antigravity 无法检索官方插件市场或触发安装确认卡。
   - **定时任务（Automation）**：`CronList` / `CronCreate` / `CronUpdate` / `CronDelete` / `CronPauseSelf` 未桥接。
   - **跨会话协同（Session Control）**：`ListSessions` / `ReadSession` / `CreateSession` / `ForkSession` / `SendToSession` / `WaitSessions` / `InterruptSession` / `RenameSession`（以及 App 独有 `ListProjects` / `OpenSession` / `SetSessionArchived` / `SetSessionPinned`）未桥接。
   - **群聊/IM 话题附件（`ReadTopicResource`）**：未桥接，飞书/Lark 群话题选 Antigravity 时无法按索引下载历史附件。
   - `zcode-guide` 插件（0.3.0）尚未同步 Zeno 现有架构（Intent/Native、Worker/Worktree、新 `cua_driver` CUA、`zcode_browser_*`、Gen UI、原生生图、统一 `claude-mem`、插件发现、定时任务、跨会话协同、`ReadTopicResource` 与 Antigravity profile 隔离）。

**核心约束：零 Prompt Cache 破坏。**

---

## 2. Prompt Cache 保护不变量（硬约束）

```text
session/new (once per ACP session):
  ├─ _meta.antigravity.systemPrompt.append  ──▶ 持久化到 AntigravitySessionBinding.systemPromptAppend
  │   (只含稳定契约、初始模式、静态指令文件、首次 claude-mem 时间线)
  │   session/resume 必须逐字节原样复用，绝不增删或改写！
  │
  └─ zcode-host tools/list                  ──▶ 建会话时按宿主能力静态冻结（Object.freeze schema）
      ├─ 固定常驻工具: handoff, worker(5), doc_edit(1), memory(5)
      ├─ 宿主能力常驻挂件: gen_ui_inspect(1), image_gen(2), browser(6)
      ├─ 延迟工具网关（同构于原生 ToolSearch + DeferredToolCall）:
      │   zcode_tool_search(1) + zcode_call_tool(1)  ──▶ 代理 plugin_discovery(2), cron(5), session_control(8 cli / 12 app), topic_resource(1)
      │   （仅增加 2 个极简常驻 schema，避免每轮多注入 20 个完整 JSON schema；仅当至少一项延迟能力启用时注册）
      └─ 切模式 / 切「插件自动推荐」开关 / 切语言 / 切样式 / 定时执行轮 绝不改 tools/list，绝不改 mcpSignature！

session/prompt (per turn, append-only tail):
  └─ [handoff delta (if needed)]
     + user input (含 conversationQuotes / browserAmbientContext)
     + [non-image attachments]
     + [genUiContext <untrusted_gen_ui_state>]
     + [@plugin <plugin_reference>]
     + [sharedContext import (once if pending)]
     + [mode-switch delta <system-reminder> (ONLY when governanceMode/mode changed)]
     + [replyLanguage delta <system-reminder> (ONLY when set or changed)]
     + [outputStyle delta <system-reminder> (ONLY when set or changed)]
     + [hook contexts / uiPluginModelContext / claude-mem turn recall]
```

不变量清单：
1. **`systemPromptAppend` 不可变**：`session/resume` 复用 `existingBinding.systemPromptAppend`，逐字节一致。
2. **`tools/list` 不可变**：`zcode_search_plugins` / `zcode_suggest_plugin_install` 仅在宿主提供 `pluginDiscoveryPort` 时于 `session/new` 静态注册一次；每轮的「插件自动推荐」开关（`pluginDiscoveryUi`）在 Core `ExternalTurnPluginDiscoveryHost` 执行边界实时门控，不增删工具、不触发 `mcpSignature` 变更、不重建 ACP 会话。
3. **动态状态全部尾追且去重**：模式切换、回复语言、Output Style 在 `AntigravitySessionState` 内按 ACP 会话记录 `lastAnnounced*`；未变化时零追加，变化时仅在当前轮 user prompt 尾部追加 `<system-reminder>`，不回改历史、不重启会话。
4. **冷恢复后模式感知连续**：`session/resume` 恢复旧 ACP 会话时，从 `existingBinding.systemPromptAppend` 解析出初始宣告的 `governanceMode` 与 `executionMode` 作为基线；若当前轮模式与基线不同，首轮自动追加一次模式切换 `<system-reminder>`。

---

## 3. 所有者与模块边界

| 职责 | 唯一所有者 | 契约 / 边界 |
| --- | --- | --- |
| 技能同步与排除清单 | `adapters/antigravity` (`skills-sync.ts`) | 放行 `computer-use`；排除 `control-browser`、`control-browser-compact`、`web-gui-tester`、`dynamic-workflows` 与 Antigravity 冲突内建技能 |
| `/workflow` 命令针对外部执行器分流 | `bootstrap` (`create-app.ts` + `input-facade.ts`) | 依据生效 `modelSelection` 判断 `externalTurnExecutor.supportsSelection`；对 Antigravity 不展开 `CreateWorkflow`、不激活原生工作流工具 |
| External Turn 动态上下文装配 | `core` (`external-turn-context.ts` + `external-turn.ts` + `turn.ts`) | 单一纯/半纯构建器，统一复用 `withConversationQuotes`、`attachGenUiContext` 格式、`promptAttachmentInputForResolvedAttachment`、`buildPluginReferenceReminderBody`、`readReplyLanguage` |
| ACP 会话级去重尾注（模式/语言/样式） | `adapters/antigravity` (`acp-turn-executor.ts` + `system-prompt-append.ts`) | `AntigravitySessionState` 持有最近宣告快照；仅在增量变化时拼接到本轮 prompt 尾块 |
| `zcode-host` 实时治理模式读面 | `adapters/antigravity` (`zcode-host-mcp-server.ts`) | `getGovernanceMode?: () => "native" \| "intent"` 惰性读取每轮最新治理态，`zcode_generate_image` 实时生效 |
| 插件市场检索与安装确认（唯一状态机） | `core` (`external-turn-plugin-discovery.ts`) + `bootstrap` (`plugin-discovery-port.ts`) | `ExternalTurnHost.pluginDiscovery` 复用 `runtime.pluginDiscoveryPort`、V4 `pluginInstall` 卡片、存储锁与安全重载；`adapters` 只做静态 MCP schema 与 provenance 校验 |
| 插件跳过持久化 & 遥测归因 | `bootstrap` (`plugin-discovery-port.ts` + `conversation-telemetry-facts.ts`) | 同时识别原生名（`SearchPlugins`/`SuggestPluginInstall`/`CronCreate`）与 `zcode-host` 包装名（`mcp__zcode-host__zcode_call_tool` 包裹 `zcode_search_plugins`/`zcode_suggest_plugin_install`/`zcode_cron_create` 及直呼形态） |
| 延迟网关 UI 卡片投影（单一解包口） | `packages/ui` (`v4/toolCallRowAdapter.ts` + `v4/ConversationTurnGroup.tsx` + `v4/conversationTurnRenderUnits.ts` + `ToolCallBlocks/resolveRenderer.ts`) | 统一在 `toolCallRowToLegacyNode` 将 `mcp__zcode-host__zcode_tool_search` 与 `mcp__zcode-host__zcode_call_tool`（20 项延迟工具）解包为规范原生工具名与 `arguments` 并剥离 `mcp_tool` 展示壳，复用既有 `ToolSearchToolCallBlock`、`SessionToolCallBlock`、`CronCreateAutomationCard` 与轮尾 `CronDelete` 撤销语义（`desktop-continuous` 与 `web-remote-replayable` 同源生效） |
| Intent 模式编排类写权限与外部审批兜底 | `core` (`permission/service.ts` + `runtime/methods/external-turn-worker-shared.ts`) | `checkIntentMode` 对主会话专属编排能力（`CronCreate/Update/Delete`、`CronPauseSelf` 与 8 项写 `session_control.*`）在 `runtimeScope !== "subagent"` 且校验工具名与 `permissionName` 同源匹配后走项目规则 / Build 确认（`CronPauseSelf` 免弹窗自暂停），打破「主会话被拒、子代理禁调」死锁；`requestWorkerPermission` 完整透传 `ToolEntry` 权限元数据并在缺注册表项时 fail-closed（`readOnly: false, needsApproval: true`） |
| 定时任务桥接 | `core` (`external-turn-automation.ts`) + `adapters/antigravity` (`zcode-host-cron-tools.ts`) | 复用 `runtime.automationPort`、`Cron*InputSchema` 与 `permissionBroker`；执行轮硬拒 `create/update/delete` 且 `pause_self` 仅认注入的 `automationId` |
| 跨会话协同桥接 | `core` (`external-turn-session-control.ts`) + `adapters/antigravity` (`zcode-host-deferred-tools.ts`) | 复用 `runtime.sessionControlBinding` 与 `@zcode/session-control/contracts` `modelFacing` schema；写操作经 `permissionBroker` 确认并保留 `retryOf` → `requestId` 幂等语义 |
| 群聊/IM 话题附件桥接 | `core` (`external-turn-topic-resource.ts`) + `adapters/antigravity` (`zcode-host-deferred-tools.ts`) | 复用 `readTopicResourceFromSession` 授权与托管落盘逻辑；`zcode_read_topic_resource` 经 `zcode_tool_search` / `zcode_call_tool` 按需暴露 |
| Zeno 使用与自诊断指南 | `apps/zcode-cli/packages/zcode-guide-plugin` (v0.3.1) | 同步升版四处声明（`plugin.json`、`package.json`、`official-plugin-definitions.ts`、`sea-official-plugin-assets.mjs`），触发旧缓存自动重种 |

---

## 4. 关键契约设计

### 4.1 `ExternalTurnPluginDiscoveryHost`（`@zcode/contracts`）

```ts
export interface ExternalTurnPluginDiscoveryHost {
  search(input: SearchPluginsInput, signal?: AbortSignal): Promise<SearchPluginsOutput>;
  suggest(
    input: SuggestPluginInstallInput,
    signal?: AbortSignal,
    toolCallId?: string,
  ): Promise<SuggestPluginInstallOutput>;
  isEnabledForTurn(): boolean;
}
```

- 挂载到 `ExternalTurnHost.pluginDiscovery?: ExternalTurnPluginDiscoveryHost`。
- `ExternalTurnExecutionRequest` 新增可选只读字段：
  - `replyLanguage?: string | null`
  - `outputStyle?: { readonly name: string; readonly prompt: string } | null`
  - `additionalDirectories?: readonly string[]`
  - `pluginDiscoveryUi?: boolean`

### 4.2 `zcode-host` 插件发现工具

- 工具名：
  - `zcode_search_plugins`（只读、安全自动放行；入参 `{ query: string, cursor?: string }`；响应上限 24 KB）
  - `zcode_suggest_plugin_install`（ACP 侧经 provenance 校验直通 `allow_once`，避免与 Zeno `pluginInstall` 确认卡双弹窗；入参 `{ pluginId: string, reason: string, reconsider?: boolean }`；响应上限 8 KB）
- 权限与门控语义：
  - 仅在 `options.pluginDiscoveryEnabled === true` 时静态注册进 `zcode-host`。
  - 每轮执行时由 Core 检查 `pluginDiscoveryUi === true`、非 `subagent_child`、以及项目规则 `deny`（匹配 `SearchPlugins` / `SuggestPluginInstall`）。关闭时 fail-closed 返回明确不可用消息，绝不弹出安装卡片、绝不改动安装状态。
  - `zcode_suggest_plugin_install` 确认安装成功后沿用原生 `pluginDiscoveryPort` 的 `confirmPluginInstall` + `withPluginStorageLock` + `requestPluginSessionReload`。

### 4.3 External Turn 动态上下文格式（全部复用原生契约）

1. **引用回复 / 机器人来源**：`withConversationQuotes(input, options?.intent?.conversationQuotes, options?.intent?.botGroupSource)`。
2. **非图片附件**：遍历 `resolvedAttachments`，图片走 ACP `images` 块；非图片附件（`file` / `inline_text` / `resource_link` / 本地 `pdf` / `video` 路径引用）转成带 `<system-reminder>` 的有界文本附件段（复用 `promptAttachmentInputForResolvedAttachment` 与 `buildPromptAttachmentReminderBodies`，文件工具名按外部语义描述，不虚构 `Read` 工具调用）。
3. **交互视图状态**：`options?.intent?.genUiContext` 非空时，按 `attachGenUiContext` 同一转义格式输出 `<untrusted_gen_ui_state>`。
4. **`@plugin` 引用**：当 `inputVisibility !== "model-only"` 时，对 `displayInput` 调用 `extractPluginReferences` + `buildPluginReferenceReminderBody`，解析 live skills、enabled plugin MCP servers（过滤 `isForbiddenZCodeServerNameForAntigravity` 同类非法项）与 live plugin subagents，输出 `<system-reminder>\n<plugin_reference>...\n</plugin_reference>\n</system-reminder>`。
5. **共享上下文导入**：若本轮包含 `sharedContextRefs` 且本 ACP 会话尚未发送，将持久化 `shared_context` 正文作为本轮上下文附带。
6. **模式切换 / 回复语言 / Output Style 增量**：
   - 模式变化：比较 `(governanceMode, executionMode)` 与上次宣告值；变化时在当前轮 prompt 尾追加 `<system-reminder>`，内含最新 `renderPermissionRules(...)`（Intent ↔ Native / Build / Guarded / YOLO）。
   - 回复语言：首次有值或值变化时追加 `# Language`（复用 `buildLanguageReminderBody` 语义）；从有值清空为 `null` 时追加一次清除提醒。
   - Output Style：首次有值或内容变化时追加 `# Output Style: <name>`；清空时追加一次重置提醒。

### 4.4 Intent 模式编排类写权限与外部审批边界（2026-12-29 修正）

- **问题根因**：`CronCreate/Update/Delete` 与 8 项写 `session_control.*`（`CreateSession`/`ForkSession`/`SendToSession`/`InterruptSession`/`RenameSession`/`OpenSession`/`SetSessionArchived`/`SetSessionPinned`）按产品边界仅允许主会话调用（`subagent_child` / `runtimeScope === "subagent"` 硬拒绝）；但 `PermissionService.checkIntentMode` 此前缺少它们的分支，导致 Intent 主会话被 `mode.intent.directExecutionDenied` 硬拒并引导派发 Worker，构成死锁；此外 `CronPauseSelf` 在 Intent 定时执行轮也落入拒绝。
- **权限规则**：
  - 仍严格位于 `readOnlyVerify`、`alwaysAsk`、`disallowedTools`、项目 `deny` / `ask` 之后；
  - 仅在 `context.runtimeScope !== "subagent"` 且 `context.toolName` 与 `capability.permissionName` 精确配对（`CronCreate`→`automation.create`、`CronUpdate`→`automation.update`、`CronDelete`→`automation.delete`、`CronPauseSelf`→`automation.pause`、以及 8 项写会话工具→对应 `session_control.<method>`）时生效，防第三方工具冒名；
  - `CronPauseSelf`（`sideEffectScope === "workspace" && riskLevel === "low" && !destructive && !needsApproval`）返回 `allow`（`tool.automationPauseSelf.preapproved`）；
  - 其余 11 项编排类写工具先检查项目 `allow` 与 `allowedTools`，未命中则委托 `checkBuildMode` 触发用户确认（`ask`），不经 `mode.yolo` 跳过，且子代理始终保持硬拒绝。
- **外部写审批统一兜底（`requestWorkerPermission`）**：
  - 优先读取 `runtime.registry.get(toolName)`，允许调用方传入受控内置 `fallbackEntry`；存在时完整透传 `metadata`（含 `alwaysAsk` / `allowedInPlanMode` / `userApprovalRule` / `requiresUserInteraction` / `disallowedToolsAlwaysApply`）、`permissionCapabilityGroup`、`resolvePermissionCapability`、`permission` 与 `resolvePermissionRulePolicy`；
  - 当既无注册项又无 `fallbackEntry` 时，一律 **fail-closed** 回退为 `{ readOnly: false, destructive: false, sideEffectScope: "workspace", riskLevel: "medium", needsApproval: true }`，绝不回退为只读免审。

### 4.5 延迟网关 UI 原生卡片投影与 `CronCreate` 遥测归因（2026-12-29 补齐）

- **唯一解包点（UI 侧 `packages/ui/src/v4/toolCallRowAdapter.ts`）**：
  - 数据库 `part.tool` 与协议流保留 `mcp__zcode-host__zcode_tool_search` / `mcp__zcode-host__zcode_call_tool` 原始记录（兼容 `plugin-discovery-port.ts` 跨轮跳过记忆与既有历史记录）；
  - `toolCallRowToLegacyNode` 对 `mcp__zcode-host__zcode_tool_search`（含裸名/单下划线形态）规范为 `toolName = "ToolSearch"`、`kind = "ToolSearch"`，剥离 `mcp_tool` display，直接复用 `ToolSearchToolCallBlock`；
  - 对 `mcp__zcode-host__zcode_call_tool`（`input.name` 命中 20 项白名单 `zcode_*` 延迟工具）及直呼 `mcp__zcode-host__zcode_<deferred>`，解包为规范 PascalCase 原生工具名（如 `CronCreate`/`CronUpdate`/`CronDelete`/`ListSessions`/`ReadSession`/`SendToSession`/`WaitSessions`/`SearchPlugins`/`SuggestPluginInstall`/`ReadTopicResource` 等）与 `input = input.arguments ?? {}`，剥离 `mcp_tool` display，并在输出为 MCP `content:[{type:"text",text}]` 封装时透明拆出文本正文；
  - `conversationTurnRenderUnits.ts` 对 `inputStreaming` 期的 `zcode_call_tool`（目标 `name` 尚未就绪）与 `DeferredToolCall` 同等隐藏，避免半截参数闪烁裸 MCP 卡；
  - `ConversationTurnGroup.tsx` 的 `resolveCronAutomationTurnCards` 统一消费 `toolCallRowToLegacyNode` 解包后的 `toolName` 与 `input`，使 `zcode_cron_create` / `zcode_cron_update` 正常提升轮尾 `CronCreateAutomationCard`，且同轮 `zcode_cron_delete` 正常撤销对应卡片；
  - `resolveRenderer.ts` 对直接传入的 `mcp__zcode-host__zcode_tool_search` 亦补齐 `ToolSearchToolCallBlock` 兜底。
  - **delivery 一致性**：`desktop-continuous`（实时流）与 `web-remote-replayable`（冷恢复快照）共享同一 V4 `ToolCallRow` → `toolCallRowToLegacyNode` 路径，无双份投影逻辑。
- **遥测归因（`conversation-telemetry-facts.ts`）**：
  - `ConversationTelemetryFactNormalizer` 在 `ToolCallScheduled` 时记录 `mcp__zcode-host__zcode_call_tool`（`input.name === "zcode_cron_create"`）与 `mcp__zcode-host__zcode_cron_create`；在对应 `ToolCallResult` 完成时提取 `automationId`（兼容纯 JSON 字符串与 MCP `content` 文本块封装），与原生 `CronCreate` 完全一致。

---

## 5. 验收场景

1. **技能冲突消除**：同步后 `skills.json` 包含 `bundled-skills/skills/computer-use/SKILL.md`，`exclude` 不再包含 `"computer-use"`；同时 `control-browser`、`control-browser-compact`、`web-gui-tester`、`dynamic-workflows` 被排除。
2. **`/workflow` 与 `ExitPlanMode` 一致性**：Antigravity 会话发送 `/workflow ...` 不展开 `CreateWorkflow`、不激活原生工作流工具；Intent append 不再诱导调用 `ExitPlanMode`。
3. **热切模式 + Cache 无损**：同一 ACP 会话先在 Native 跑一轮，再切到 Intent 跑第二轮：不触发新 `session/new`，`systemPromptAppend` 与 `tools/list` 零变化，第二轮 prompt 尾部注入 Intent 切换 `<system-reminder>`，且 `zcode_generate_image` 的 `save_to` 实时按 Intent 拦截。
4. **External Turn 全上下文**：同一测试验证 `conversationQuotes`、`genUiContext`、文本/文件路径非图片附件、`@plugin` `<plugin_reference>`、`replyLanguage` 首次与变更/清除增量、`outputStyle` 增量全部准确送达，且未变化轮次不重复注入。
5. **Antigravity 插件发现与安装确认闭环**：
   - `pluginDiscoveryEnabled: true` 时 `zcode-host` 静态暴露 `zcode_search_plugins` 和 `zcode_suggest_plugin_install`；
   - `pluginDiscoveryUi: false` 时 `tools/list` 不变（保 Cache），但调用 fail-closed 返回不可用且不触发确认卡；
   - `pluginDiscoveryUi: true` 时可检索官方目录、通过 ACP 校验直通免双弹窗、触发唯一 `PluginInstallRequested` / `PluginInstallResolved` 卡片、并在跳过后通过 `readSkipped` 跨轮记住跳过态。
6. **`zcode-guide` 0.3.1 同步**：四处版本一致，SEA/official-plugin 测试与全部受影响 CLI 测试通过；根目录 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 通过。
7. **Intent 模式定时任务与跨会话协同闭环 + 外部审批 fail-closed**：
   - 使用真实 `PermissionService` + 真实 `ToolRegistry`，Intent 模式下主会话调 `CronCreate`/`CronUpdate`/`CronDelete` 与写 `session_control.*` 进入用户确认（`ask`）并在批准后执行成功，不再被 `mode.intent.directExecutionDenied` 拒死；`CronPauseSelf` 在定时执行轮免确认放行；
   - `subagent_child` / `runtimeScope: "subagent"` 调定时任务与跨会话控制仍保持硬拒；项目 `deny`/`ask`/`allow` 规则继续优先生效；
   - `requestWorkerPermission` 在 `registry.get(toolName)` 未命中且无 `fallbackEntry` 时严格 fail-closed（Build 要求审批 / Intent 拒绝，绝不静默放行），且透传 `alwaysAsk`。
8. **Antigravity 延迟网关 UI 卡片与 `CronCreate` 遥测**：
   - `zcode_tool_search` 渲染 `ToolSearchToolCallBlock`，`zcode_session_list`/`read`/`send`/`wait` 渲染 `SessionToolCallBlock`，`zcode_cron_create`/`update` 正常渲染轮尾 `CronCreateAutomationCard` 且同轮 `zcode_cron_delete` 正确撤销；其余延迟工具展示解包后的原生名与参数、不再落入通用 MCP JSON 卡片；
   - `ConversationTelemetryFactNormalizer` 对 `mcp__zcode-host__zcode_call_tool({ name: "zcode_cron_create" })` 终态准确提取 `automationId`。
