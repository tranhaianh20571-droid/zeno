# 子代理 / Worker 侧栏底部状态栏与直连打断控制规格

Status: ready-for-agent

## 1. 背景与问题

右侧子代理 / Worker 详情侧栏（`SubagentSessionSidePane.tsx`）此前向 `SessionPane` 硬编码传入 `readOnly` 与 `readOnlyReason="只读"`，`buildSessionComposer.tsx` 遇到 `readOnly` 直接不渲染底部 `ConversationComposer`，导致：
1. 底部只剩一个空洞的「只读」灰框，看不到该 Worker / 子代理自己的模型名称、上下文容量、平均缓存命中率与输出速度（小圆环 `ChatContextUsage` 被整体隐藏）；
2. 对正在运行的 Zeno 原生执行层 Worker，即使在主会话里已经支持 `steerWorker`（直达插话/纠偏）与 `stopSubagent`（停止），在右侧 Worker 详情页中却无法直接输入打断或点停止。

## 2. 唯一状态所有者与边界

```text
子会话 V4 Projection (childSessionId)
  └─ 唯一拥有：子会话 rows.window、usage（上下文容量/缓存命中率）、turnHeader（输出速度/运行态）与当前模型展示
父会话 V4 Projection (rootSessionId)
  └─ 唯一拥有：subagents 运行代次权威事实（agentId、executionId、taskId、status、source）及命令路由入口
        ├─ steerWorker(sessionId=rootSessionId, agentId, executionId, text) ──▶ 运行中原生 Worker 直达插话/纠偏
        └─ stopSubagent(sessionId=rootSessionId, taskId, executionId)       ──▶ 停止运行中原生 Worker
```

- **不新建第二套协议或并行状态**：侧栏直连打断与停止严格复用父会话已有 V4 `steerWorker` 与 `stopSubagent` 命令（经同一 `V4PaneConversationProvider` / `layer` 订阅父会话快照与发命令），不修改 CLI 协议或新增 Worker 通信通道。
- **区分可直连原生 Worker 与外部只读子代理**：
  - **可直连控制条件**：存在 `rootSessionId`，且父会话权威快照中匹配到 `childSessionId` 的**运行中**子代理条目，且其来源不是外部只读代理（如 `source !== "antigravity-acp"`）并具备有效 `agentId` 与 `executionId`。
  - **只读观察态（已结束 Worker、或外部只读子代理如 Antigravity 内置 `research`）**：不显示可提交输入框，仅保留紧凑底部状态栏（模型名 + 上下文/缓存/输出速度小圆环 + 本地化状态/只读标识）。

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

## 4. 验收标准

1. 打开任意正在运行或已结束的 Worker / 子代理侧栏，底部不再只有干瘪的「只读」灰框，能看到模型名及完整可交互的上下文小圆环（容量、缓存命中率、扣首字输出速度）。
2. 打开正在运行的 Zeno 原生 Worker 侧栏，可直接输入文字按 Enter 通过父会话发送 `steerWorker` 纠偏，也可直接点击停止按钮触发 `stopSubagent`；Worker 结束后自动收敛为只读状态栏 + 小圆环。
3. 打开 Antigravity 内置只读子代理（如 `research`）侧栏，显示只读标识与小圆环/模型信息，不误显无效打断输入框。
4. 遵守 `DESIGN.md`（桌面/手机 Web、深浅主题、全量 i18n）与 Oxlint React Hooks 规范（`react/exhaustive-deps`、`react/rules-of-hooks` 零新增违规）。
