# 子代理 / Worker 侧栏底部状态栏与直连打断控制规格

Status: ready-for-agent

## 1. 背景与问题

右侧子代理 / Worker 详情侧栏（`SubagentSessionSidePane.tsx`）此前向 `SessionPane` 硬编码传入 `readOnly` 与 `readOnlyReason="只读"`，`buildSessionComposer.tsx` 遇到 `readOnly` 直接不渲染底部 `ConversationComposer`，导致：
1. 底部只剩一个空洞的「只读」灰框，看不到该 Worker / 子代理自己的模型名称、上下文容量、平均缓存命中率与输出速度（小圆环 `ChatContextUsage` 被整体隐藏）；
2. 对正在运行的 Zeno 原生执行层 Worker，即使在主会话里已经支持 `steerWorker`（直达插话/纠偏）与 `stopSubagent`（停止），在右侧 Worker 详情页中却无法直接输入打断或点停止。

## 2. 唯一状态所有者与边界

```text
子会话 V4 Projection (childSessionId)
  └─ 唯一拥有：子会话 rows.window、usage（上下文容量/缓存命中率）、turnHeader（输出速度/运行态）与当前模型/思考档位展示
父会话 V4 Projection (rootSessionId)
  └─ 唯一拥有：subagents 运行代次权威事实（agentId、executionId、taskId、status、source）及命令路由入口
        ├─ steerWorker(sessionId=rootSessionId, agentId, executionId, text) ──▶ 运行中原生 Worker 直达插话/纠偏
        ├─ stopSubagent(sessionId=rootSessionId, taskId, executionId)       ──▶ 停止运行中原生 Worker
        └─ switchSubagentModelConfig(sessionId=rootSessionId, childSessionId, provider, model, thought)
                                                                            ──▶ 切换原生子代理模型与思考强度（运行中下一步生效 / 已结束下次续接生效）
```

- **统一父会话命令路由**：侧栏直连打断、停止与切模均经父会话（`rootSessionId`）V4 命令通道进入父 runtime，复用同一 `V4PaneConversationProvider` / `layer` 与远端 workspace 身份透传（不要求子会话另建独立 `ZCodeApp` 入口）。
- **区分可控制原生子代理与外部只读子代理**：
  - **直连打断 / 停止条件**：存在 `rootSessionId`，且父会话权威快照中匹配到 `childSessionId` 的**运行中**子代理条目，且其来源不是外部只读代理（如 `source !== "antigravity-acp"`、非 `sess_subagent_antigravity_*`）并具备有效 `agentId` 与 `executionId`。
  - **模型 / 思考强度切换条件**：存在 `rootSessionId`、`controlsAvailable === true`、且当前子代理属于 **Zeno 原生子代理**（非外部 Antigravity 只读代理；**运行中与已结束状态均允许切换**）。
  - **外部只读子代理（如 Antigravity 内置 `research`）**：不显示可提交输入框，也不显示可点击模型切换器，仅保留只读状态栏（模型名 + 上下文/缓存/输出速度小圆环 + 本地化只读标识）。

## 3. UI 交互与呈现规则

1. **所有子代理 / Worker 侧栏底部统一展示紧凑状态栏**（取代原先仅显示「只读」两字的灰框）：
   - 左侧：显示当前子会话状态（运行中 / 已完成 / 只读）与模型标签（从子会话快照 / `modelSelectionDisplayView` 解析）；
   - 右侧：复用主输入框同款 **`ChatContextUsage` 小圆环**，直接消费子会话自己的 `snapshot`（含上下文容量、平均缓存命中率与扣除首字后的纯吐字输出速度/会话均速），点击或悬停可正常查看完整弹层信息（桌面端与手机 Web 均可用，深浅主题一致）。
2. **原生运行中 Worker 侧栏直连打断与停止**：
   - 当满足「可直连控制条件」时，在状态栏上方或一体化紧凑底部容器内提供：
     - **直连插话输入框**（支持 Enter 发送、Shift+Enter 换行，发送中禁重入防重复提交），提交后通过父会话发送 `steerWorker`（附带当前 `agentId` / `executionId`），并在发送中/已受理/目标已结束时给出轻量本地化状态反馈（复现 `directWorkerSteer` 语义）；
     - **停止按钮**（调用父会话 `stopSubagent` 停止该运行中 Worker，防重复点击）。
   - 当 Worker 变为终态（completed / failed / stopped）后，自动收起打断输入框与停止按钮，平滑收敛为「紧凑状态栏 + 小圆环」，不残留无效表单。
3. **非子代理的普通目录失效只读（`worktreeAvailable === false`）保持不变**：继续按原有 `readOnlyReason` 展示目录不可用提示，不影响既有工作区失效契约。

## 3.1 子代理侧栏实时切换模型与思考强度（2026-12-31 裁决）

### 状态所有者与时序

```mermaid
sequenceDiagram
    participant UI as SubagentSidePaneFooter (UI)
    participant GW as V4 Gateway / model-config handler
    participant Parent as Parent AgentRuntime (subagent.ts)
    participant Child as Child AgentRuntime / SessionStore
    participant Proj as Child V4 Projection

    UI->>GW: switchSubagentModelConfig(sessionId=rootSessionId, childSessionId, provider, model, thought)
    GW->>GW: 校验非 Antigravity ACP + ensureProviderClientReady + 合法思考档位
    GW->>Parent: switchSubagentModelConfig({ childSessionId, modelSelection })
    alt 子运行时仍存活 (ownedRuntimes 命中)
        Parent->>Child: setSessionModelSelection + persistRuntimeModelSelection + recordPendingModelChange + emitModelSelected
        Child-->>Proj: ModelSelected（立即刷新侧栏模型与思考档位）
        Note over Child: 运行中 subagent_child 在当前流式步完成后，<br/>下一个模型步自动读取新 sessionModelSelection 重建 loopState.model
    else 子运行时已结束 (已落盘历史子会话)
        Parent->>Child: 持久化 SESSION_ENTRY_MODEL_SELECTION + 追加 ModelSelected 事件
        Child-->>Proj: ModelSelected（刷新侧栏展示）
        Note over Parent: 下次 SendMessage / zcode_worker_message 恢复该子代理且未显式指定 model/effort 时，<br/>优先沿用子会话持久化选型，不被默认 profile 覆盖
    end
```

### 协议与运行时契约

1. **V4 命令（`packages/shared/src/zcode-protocol-v4/command.ts`）**：
   - 新增命令 `switchSubagentModelConfig`：载荷 `{ childSessionId: string; provider: string; model: string; thought: string }`（空 `thought` 允许跨模型切换时补目标模型默认思考档位；同模型切换时必须传非空合法档位，否则按校验失败拒绝）；
   - 目标 `envelope.sessionId` 为父会话 `rootSessionId`（保留远端 `workspaceIdentity` / `remoteSessionId` 透传语义）；
   - 若目标选型与子会话当前权威选型完全一致，返回 `V4CommandNoopError(CONFIG_UNCHANGED)`；
   - **严格拦截 Antigravity ACP 模型**：在命令处理层与 Core 统一复用 `assertWorkerModelAllowed` / `isAntigravityAcpProvider` 拒绝将子代理切换为 Antigravity ACP 模型，给出清晰错误。
2. **存活子运行时「下一步即生效」**：
   - 父 runtime 的 `subagentPort` / `ownedRuntimes` 按 `childSessionId` 定位存活的 `childRuntime`（校验归属当前父会话，绝不越权修改无关会话）；
   - 切换成功后同步更新 `childRuntime.setSessionModelSelection(nextSelection)`、持久化 `SESSION_ENTRY_MODEL_SELECTION`、记录 `recordPendingModelChange` 并经 `emitModelSelected` 扇出到子会话事件流（立即更新子侧栏 V4 `config.provider` / `config.model` / `config.thought`）；
   - 在 `apps/zcode-cli/packages/core/src/runtime/methods/turn.ts`（及其多步模型循环）中，对 `taskType === "subagent_child"` 的普通循环：每进入**下一模型步（model step）之前**检查 `this.getSessionModelSelection()` 是否与当前 `loopState.model` 不一致（模型 ID、Provider 或 `reasoningLevel` 任一变化）；若已变化，基于最新 `sessionModelSelection` 调用 `createTurnModel` 刷新 `loopState.model` 并按需刷新上下文前缀与工具契约投影，使**正在流式输出的那一步安全跑完后，紧接着的下一模型步立刻采用新模型与新思考强度继续执行**（不强杀、不中断、不丢失上下文）。
3. **已结束子会话持久化与续接优先**：
   - 若目标 `childSessionId` 当前无存活 `childRuntime`（已结束，但属于该父会话且在 `sessionStore` 中存在），仍允许切换：校验目标模型与思考档位后，直接将新 `ModelSelection` 写入该子会话的 `SESSION_ENTRY_MODEL_SELECTION` 并向子会话事件流写入 `ModelSelected`（经父 runtime 的 `notifyEventSinks` 同步推送给已打开的子侧栏）；
   - 当后续通过 `SendMessage` / `zcode_worker_message` 恢复该已结束子会话（`request.resumeFromStore === true`）且调用方未显式传入本次 `requestedModel` / `requestedReasoningEffort` 时，`subagent.ts` **优先沿用**该子会话已持久化的 `SESSION_ENTRY_MODEL_SELECTION`（仅在目标模型合法且非 Antigravity ACP 时生效），不再被默认 profile 模型覆盖回去。
4. **UI 交互（`packages/ui/src/v4/session-pane/SubagentSidePaneFooter.tsx` + 10 套语言包）**：
   - 原先只读的 `modelLabel` 升级为紧凑可点击的**模型 + 思考强度选择器**（复用 `MiniWindowModelPicker` 的紧凑下拉风格与 `thoughtLevelLabelId` 词条映射，避免与主窗重量级工具栏重复造轮子）：
     - 触发器紧凑展示当前模型名 + 思考档位徽标 + 下拉箭头（窄侧栏下 `min-w-0 truncate` 不挤压状态徽标与右侧 `ChatContextUsage` 小圆环）；
     - 下拉面板顶部展示当前模型支持的思考强度选项（支持单点快速调整思考强度），下方提供搜索框与按供应商分组的**原生 API 模型列表**（自动过滤掉所有 Antigravity ACP 供应商与未启用/不可用模型）；
     - 切换中显示轻量 loading 态防重入；切换成功后运行中提示「已切换，将在下一步生效」，已结束提示「已切换，下次续接生效」；失败显示本地化错误提示并回落权威快照值；
     - 外部只读子代理（如 Antigravity `research`）或 `controlsAvailable === false` 时退回只读纯文本展示，不出现可点下拉触发器。

## 4. 验收标准

1. 打开任意正在运行或已结束的 Worker / 子代理侧栏，底部不再只有干瘪的「只读」灰框，能看到模型名及完整可交互的上下文小圆环（容量、缓存命中率、扣首字输出速度）。
2. 打开正在运行的 Zeno 原生 Worker 侧栏，可直接输入文字按 Enter 通过父会话发送 `steerWorker` 纠偏，也可直接点击停止按钮触发 `stopSubagent`；Worker 结束后自动收敛为只读状态栏 + 小圆环。
3. 打开 Antigravity 内置只读子代理（如 `research`）侧栏，显示只读标识与小圆环/模型信息，不误显无效打断输入框或可点模型选择器。
4. 打开正在运行的原生 Worker 侧栏，点击底部模型/思考强度选择器切换模型或调整思考档位：列表中不出现 Antigravity ACP 模型，底部显示立即更新，当前一步完成后下一模型步实际使用新模型/新思考强度继续执行。
5. 打开已结束的原生 Worker 侧栏切换模型或思考档位：持久化落库并即时更新展示；后续对该 Worker 发 `SendMessage` 续接（未显式传新模型）时，实际使用刚切换的新模型与思考强度。
6. 遵守 `DESIGN.md`（桌面/手机 Web、深浅主题、全量 10 套 i18n）与 Oxlint React Hooks 规范（`react/exhaustive-deps`、`react/rules-of-hooks` 零新增违规）。
