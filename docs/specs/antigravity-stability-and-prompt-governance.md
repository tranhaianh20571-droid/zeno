# Antigravity 稳定性、提示词治理、PowerShell 只读与排队附件鉴权 Spec

> **状态**：2026-12-30 制定并实施。

## 1. 背景与根因

基于本机日志与源码实证，收口以下 5 类高影响体验缺陷与提示词治理缺口：

1. **Antigravity Hook 误拉起新桌面窗口 + 子代理 1 秒自动停止**
   - 打包态桌面端中 `process.execPath` 指向 `Zeno.exe`（Electron 可执行文件），`builtin-guardrail-hook.ts` 与 `hook-shim-deployer.ts` 直接将其写入 `hooks.json` 命令而未设置 `ELECTRON_RUN_AS_NODE=1`，导致每次 `invoke_subagent` 命中 `PreToolUse` hook 时拉起新 `Zeno.exe` 桌面进程。
   - `packages/desktop/src/main/index.ts` 在 `!app.requestSingleInstanceLock(...)` 时仅调用异步 `app.quit()`，未阻断后续 `app.whenReady()` 初始化，允许被误拉起实例进入主初始化甚至建窗。
   - `child-work-projector.ts` 的 `#pollOnce()` 在未绑定子代理超时判定中漏判 `projection.toolStatus === "pending" || projection.toolStatus === "running"`，在 `1000ms` 宽限期到期后即强行 `#finalizeLaunch`，造成子代理卡片「弹一下 1 秒自动停」。

2. **Antigravity 回答结束后永久卡在「工作中」**
   - `agy.exe` 在强停/取消时不会将 `subagents/*.json` 的 `state` 从 `SUBAGENT_STATE_ALIVE` 改写为终态，仅向父 `messages/` 写入 `sender: "system"` 的全体停止通知。
   - `child-work-watcher.ts` 未识别该系统级全体停止通知，将历史僵尸记录永久视为 `running`；`acp-turn-executor.ts` 在 `end_turn` 后因 `hasPendingBackgroundWork()` 永真而无法退出挂起循环。

3. **Antigravity 过度调用工具不收敛 & Intent 执行前缺少总结引导**
   - 原版 `zai-org/ZCode` 通过 `ACT_DONT_REDERIVE_PROMPT` + 60 秒 `silent_turn_reminder` 约束模型在信息充足时立刻收口行动；Antigravity 适配层 `system-prompt-append.ts` 缺少对应静态收敛规则与工具合并调用规则。
   - Intent 模式（含原生 `runtime-reminders.ts` 完整/精简两版与 Antigravity `system-prompt-append.ts`）缺少「在最终执行前先简明总结本次要做什么」的显式引导。

4. **PowerShell 只读分类误判常见安全命令**
   - `powershell/tokenizer.ts` 将 `$`、`{`、`}` 一刀切记入 `forbidden`，导致 `Get-ChildItem "$env:APPDATA"` 与 `... | Where-Object { $_.Name -notmatch 'foo' }` 等无副作用只读命令频繁触发授权确认。

5. **编辑排队消息时附件缩略图 `fault.attachment.previewRefNotAuthorized`**
   - `v4-gateway.ts` 的 `resolveReadableMediaAttachment` 仅校验 `rows.window`，漏掉了 `queue.items` 中的待发送附件以及刚被回退到输入框的会话附件，导致缩略图读取被拒并降级为通用占位图标。

---

## 2. 产品规则、唯一所有者与边界

### 2.1 Antigravity Hook 与 Electron 单实例锁

- **Hook 唯一命令构造点**：`builtin-guardrail-hook.ts` 与 `hook-shim-deployer.ts`。
  - 当 `execPath` 并非独立 `node` 二进制（例如 Electron 宿主 `Zeno.exe` / `Electron`）或统一为 Node 执行模式时，在 hook 命令中显式注入 `ELECTRON_RUN_AS_NODE=1`：
    - Windows：`cmd.exe /d /s /c "set ELECTRON_RUN_AS_NODE=1&& "<execPath>" "<scriptPath>" ..."`（或同构无弹窗安全封装，确保仅以 Node 模式运行脚本、不启动 Electron GUI）。
    - POSIX：`ELECTRON_RUN_AS_NODE=1 '<execPath>' '<scriptPath>' ...`。
  - 纯 `node` / `node.exe` 可执行文件保持简洁或统一携带 `ELECTRON_RUN_AS_NODE=1`（对纯 Node 无副作用，确保单路径无分叉）。
- **Electron 单实例守卫**（`packages/desktop/src/main/index.ts`）：
  - `!gotTheLock` 时标记 `singleInstanceDenied = true` 并调用 `app.quit()`；
  - `app.whenReady().then(...)` 入口首行检查 `if (!gotTheLock) return;`，确保次实例绝不初始化窗口、Host、RPC 或写 `setting.json`。

### 2.2 子代理生命周期与 `end_turn` 收敛

```text
agy.exe ──▶ tool_call(invoke_subagent) ──▶ child-work-projector (toolStatus=pending/running)
                                                 │
         不因 1000ms 宽限期强行 finalize ◀────────┘ (仅当 toolStatus 已终态且超过宽限期未绑才收口)
                                                 │
agy.exe ──▶ messages/system 强停通知 ────▶ child-work-watcher ──▶ 早于通知的 ALIVE 子代理收敛为 stopped
                                                 │
agy.exe ──▶ end_turn ───────────────────▶ acp-turn-executor ──▶ 只等待本轮真实活跃子代理，无活跃即刻结算
```

- **Projector 唯一收口条件**（`child-work-projector.ts`）：
  - `#pollOnce()` 中未绑定 `LaunchProjection` 的超宽限收口必须满足 `projection.toolStatus !== "pending" && projection.toolStatus !== "running"`，与 `hasPendingBackgroundWork()` 口径完全一致。
- **Watcher 僵尸收敛规则**（`child-work-watcher.ts`）：
  - 读取 `subagents/*.json` 时记录文件 `mtimeMs`；解析父 `messages/*.json` 中 `sender === "system"` 且正文表明全部子代理已被停止（如 `All your subagents and background tasks have been stopped`）的最新通知时间戳 `globalStopTimestampMs`。
  - 当子代理 `recordState` 为 `SUBAGENT_STATE_ALIVE` / `RUNNING` 且无后续重新指示（`instructedAt <= globalStopTimestampMs`），且其文件修改时间早于或等于该全局停止通知时间（允许小幅时钟容差）时，`#resolveChildStatus()` 判为 `"stopped"`。
- **Executor 历史隔离**（`acp-turn-executor.ts`）：
  - 每轮 `executeTurn` 开始前记录历史已存在的僵尸/终态 `childId` 水位（或 `hasPendingBackgroundWork()` 仅等待本轮发起或本轮状态发生进展的活跃子代理 + 未读高优回调消息），杜绝上一轮残留记录锁死后续新轮 `end_turn`。

### 2.3 提示词治理（静态缓存安全）

- **Antigravity 静态宿主段**（`system-prompt-append.ts`）：
  - 移植原版 ZCode `ACT_DONT_REDERIVE_PROMPT`（信息充足立即作答/行动、不重复推演、给推荐而非穷举、保留对齐/审批豁免）。
  - 补充 **Efficiency & Tool Batching** 静态规则：
    - 独立只读查询单轮并行发出；优先使用内置文件工具而非 `run_command`；
    - 同类只读 shell 检查可合并，但禁止将只读查询与写操作混拼在一条命令中以免失去只读免授权；
    - 拿到核心证据立即收敛作答，不进行无止境静默工具循环；用户要求直接回答时下一轮零工具直接输出。
  - **Intent 模式**：限定主代理只做定位根因/方案所需的最小只读调研；**在最终执行前（派发可写 Worker 或提交 `zcode_request_doc_edit` 前）先简明总结本次要做什么**。
  - **Native 模式**：纯问答/排查拿到确凿根因即直接回复；修改任务批量读完文件后合并编辑（`edit_file` `Edits[]` / 跨文件并行）与合并验证命令。
- **原生核心 Intent 提醒**（`apps/zcode-cli/packages/core/src/runtime/helpers/runtime-reminders.ts`）：
  - `buildIntentFullReminderBody` 与 `buildIntentSparseReminderBody` 同步补充「在最终执行（派发可写执行 Worker 或提交批量文档审批）前，先简明总结本次要做什么」，保证首轮和后续精简提醒口径一致。
- **原生 Bash 工具提示**（`bash-prompt.ts`）：
  - 补充一句话提示：合并同类检查命令时不要将只读查询与写操作混在一条命令中，以免整条命令失去只读免授权。

### 2.4 PowerShell 只读分类安全扩展

- **唯一所有者**：`apps/zcode-cli/packages/core/src/tool/handlers/powershell/tokenizer.ts` 与 `readonly.ts`。
- **允许范围（严格 fail-closed）**：
  1. **纯环境变量读取参数**：`$env:<IDENT>`（仅 ASCII `[A-Za-z_][A-Za-z0-9_]*`），仅允许作为**白名单只读 cmdlet 或白名单只读外部程序的参数**（支持裸写或双引号路径拼接如 `"$env:APPDATA\foo"`）；禁止 `$env:X = ...` 赋值、禁止作命令名、禁止 `$()` 子表达式、禁止任意其他 `$var` 展开或 `.Method()` 成员调用。
  2. **纯字面量单条件 `Where-Object` / `where` / `?` 脚本块**：仅允许形如 `{ $_.<PropPath> <comparisonOp> <literal> }` 或 `{ $PSItem.<PropPath> <comparisonOp> <literal> }`（支持 `-and` / `-or` 连接不超过 4 个同类纯字面量属性比较，`<PropPath>` 仅字母数字下划线与 `.`，`<comparisonOp>` 限于既有 `WHERE_COMPARISON_OPERATORS`，`<literal>` 仅单引号/双引号字面量、数字、`$true` / `$false` / `$null`）。严禁括号调用、方法调用 `(...)`、赋值 `=`、管道、分号、嵌套 `{}`、`ForEach-Object`。
- **继续拦截**：`$(...)`、`ForEach-Object` / `%`、方法调用、变量赋值、`&`/`iex`/`icm`、`node -e`/`python -c`、`>` / `>>` 重定向。

### 2.5 V4 附件预览鉴权覆盖排队项与回退草稿

- **唯一所有者**：`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts`（`resolveReadableMediaAttachment`）。
- 除 `rows.window` 中的 `userInput` / `assistantText` 外，同步授权当前会话 `snapshot.queue.items` 中排队消息携带的 `AttachmentRef`（仅限 `isPreviewableMaterial` 或对应可预览附件），以及同一会话刚刚通过 `recallUserQuery` 回退到输入框草稿的 `AttachmentRef`（按 sessionId 有界缓存，跨会话严禁读取）。

### 2.6 Antigravity 子代理目录与子会话投影兼容

```text
Antigravity child-work-projector
  ├─ #pollOnce: projection.finalized 时直接跳过（阻断 TurnComplete 后迟到写入与 v4.assistantConservation 告警）
  └─ #finalizeLaunch: lastText 为空但 child.report 非空时，先落盘文本 part 再发 ModelComplete / TurnComplete
        │
        ▼ (SQLite 单条 assistant 消息：metadata.antigravitySubagent + finish/time.completed)
subagent-session-query & transcript-hydration
  ├─ lastChildOutcome 识别 Antigravity 单消息子代理终态（含 tool part 时仍按 finish/completed 判 success/cancelled/failed）
  ├─ antigravityBackground（metadata.source === "antigravity-acp" && metadata.background === true）以 childOutcome 终态与结束时间为准，冷启动不再被降级为 lost 进而被 V4 过滤
  └─ SUBAGENT_TOOL_NAMES 兼容原始 invoke_subagent 工具名
        │
        ▼
UI (useSessionSubagents + SubagentDirectorySidePane)
  ├─ useSessionSubagents 合并在途期间到达的 refreshKey 更新（pendingRefreshRef），不静默丢弃
  └─ SubagentDirectorySidePane 合并 RPC 分页列表与 V4 快照 subagents.ended 预览，消除「已结束 · N」下空白列表
```

- **唯一所有者**：
  - 子会话转录与终态写入：`apps/zcode-cli/packages/adapters/src/antigravity/child-work-projector.ts`；
  - 目录冷/热查询归类：`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/subagent-session-query.ts` 与 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/transcript-hydration.ts`；
  - 侧栏目录数据刷新与兜底展示：`packages/ui/src/hooks/useSessionSubagents.ts` 与 `packages/ui/src/app-shell/SubagentDirectorySidePane.tsx`。

---

## 3. 验收与回归测试

- `apps/zcode-cli/packages/adapters/tests/`：
  - Hook 命令包含 `ELECTRON_RUN_AS_NODE=1`（Windows & POSIX）；
  - `child-work-projector` 在 `toolStatus === "running"` 且超过 `discoveryGraceMs` 时不提前 finalize；
  - `child-work-projector` 在 `#finalizeLaunch` 后忽略后续迟到轮询步（不发 `TurnComplete` 后事件或新增运行态工具分片），且在 `lastText` 为空时将 `child.report` 落盘为子会话 assistant 文本分片；
  - `child-work-watcher` 在存在 `system` 全体停止通知时将历史 `SUBAGENT_STATE_ALIVE` 收敛为 `stopped`，`acp-turn-executor` 不再在 `end_turn` 挂死；
  - `system-prompt-append` 校验 Intent / Native 提示词包含收敛回答、工具合并与 Intent 执行前总结引导。
- `apps/zcode-cli/packages/core/tests/`：
  - PowerShell 只读回归测试：覆盖 `$env:APPDATA` 放行、`$env:FOO=1` / `$(...)` 拒绝、`Where-Object { $_.Name -notmatch 'foo' }` 放行、`Where-Object { $_.Delete() }` / `ForEach-Object { ... }` 拒绝；
  - `runtime-reminders` 测试校验 Intent 完整版与精简版均包含执行前总结引导。
- `apps/zcode-cli/packages/bootstrap/tests/`：
  - V4 排队消息附件 `attachmentRead` 鉴权通过（不再抛 `fault.attachment.previewRefNotAuthorized`），跨 session 仍拒绝；
  - `subagent-session-query` 校验 Antigravity 单消息子代理（含工具调用、无 `outputFile`）在冷启动/跨进程查询中返回真实终态（`success` / `failed` / `cancelled`）而非 `lost`，并兼容 `invoke_subagent` 工具名。
