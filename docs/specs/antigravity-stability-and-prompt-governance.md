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

### 2.7 Antigravity 纯空白回复异常结束防护（2026-12-30 初版，2026-12-31 补全多步工具后空白漏口）

- **根因**：实机转录（含 2026-12-31 `step_index: 684`）证实上游模型不仅在纯对话步，更会在**完成多步只读工具调用（如 `read_file` / `rg`）后的最终 `PLANNER_RESPONSE`** 里消耗思考 token 后仅输出 `"\n"` 并以 `stopReason: "end_turn"` 结束。初版 `acp-turn-executor.ts` 使用 `finalized.response.trim() || finalized.toolCallCount || finalized.hasInteractionOutput` 判定有产出，且 `acp-event-translator.ts` 将几乎所有非 `fs/read_text_file` 请求（含命令与工具调用）都置为 `hasInteractionOutput = true`，导致凡是本轮调用过工具的场景在末步仅吐 `"\n"` 时全被绕过。
- **唯一所有者与状态流转**（`apps/zcode-cli/packages/adapters/src/antigravity/acp-turn-executor.ts`、`acp-event-translator.ts`）：
  - **收窄 `hasInteractionOutput`**：仅在确有直接面向用户的交互卡片/产出（如 `ask_question` / `zcode_request_doc_edit` / `zcode_generate_image` 等非普通只读/命令调用的交互交付）时置 `true`，不再把普通 `terminal/*`、`run_command` 或只读工具调用视为已代替最终文字回复；
  - **按可见助手正文判定**：`end_turn` 结束时，不再用 `finalized.toolCallCount` 豁免空白检查；只要 `finalized.response.trim().length === 0` 且 `!finalized.hasInteractionOutput`（且未被取消、非 slash 命令），即触发自动轻量续写重试（最多 1 次）。

```text
session/prompt 返回 end_turn
  ├─ finalized.response.trim().length > 0 或 hasInteractionOutput（真实面向用户交互交付） ──▶ 正常结束
  └─ finalized.response.trim().length === 0 且 !hasInteractionOutput（哪怕本轮已执行过多步只读/命令工具）
        ├─ 第 1 次命中 ──▶ 同 ACP 会话自动发送 1 次轻量续写重试（提醒基于已完成排查输出最终完整回复，不重放历史图片）
        │                     ├─ 重试产出非空可见正文（或交互交付） ──▶ 正常合并结算
        │                     └─ 仍为空白 / 重试失败 ──▶ 抛出显式可重试错误（CoreErrorType.ModelError, retryable: true）
        └─ 绝不无限循环（最多自动重试 1 次），并记录 warn 诊断日志（含 toolCallCount、空回复长度与重试结果）
```

### 2.8 提示词协作边界、审批说明与子代理语言治理（2026-12-30 第二批收口）

所有改动均为**纯静态规则文本**，不引入动态 locale 拼接、不改变 `tools/list` 工具清单，严守 Prompt Cache 前缀稳定（`session/resume` 复用已持久化 `systemPrompt.append`）：

1. **Intent 模式「先汇报、等确认后再动手」**：
   - 同步更新 Antigravity [system-prompt-append.ts](../../apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts) 与原生 [runtime-reminders.ts](../../apps/zcode-cli/packages/core/src/runtime/helpers/runtime-reminders.ts)（`buildIntentFullReminderBody` 与 `buildIntentSparseReminderBody` 两版口径一致）：
   - 完成有界只读调研后，先在回复中简明汇报根因、改动范围、关键变更与验证计划，**等待用户明确确认后**再调用 `zcode_request_doc_edit` / `RequestDocEdit` 或派发可写 `zcode_worker_dispatch` / `Agent`（若用户在当前消息中已明确授权按既定方案直接执行则可直接推进）。
2. **`run_command` / `Bash` 用途说明清晰化与语言一致**：
   - 升级 `ANTIGRAVITY_TOOL_SUMMARY_LANGUAGE_RULE`，明确覆盖内置 `run_command` 工具 schema 中「2–5 词英文短语」的默认示例：始终以**用户本人消息的自然语言**写一句面向无上下文审批人的清晰说明，讲明**做什么、针对什么目标、是否修改文件**；
   - 同步检查原生 `bash-prompt.ts` 的 `description` 要求，确保与 Intent 审批卡展示预期一致。
3. **子代理 / Worker 派单与汇报语言一致 + 工具名纠偏 + 终态错误名本地化**：
   - 在 `system-prompt-append.ts`（并同步原生子代理派发提示）增加静态规则：调用 `invoke_subagent` / `zcode_worker_dispatch`（或原生 `Agent`）时，`Role`、任务摘要、`Prompt` 均使用用户本人的对话语言，并在 `Prompt` 中明确要求子代理的最终汇报与命令 `toolSummary` 也使用同一语言；
   - 修正 `system-prompt-append.ts` 中对 Antigravity 当前 ACP 工具面实际不存在的 `list_dir` / `find_by_name` / `grep_search` 的硬编码列举，改为「优先使用 `read_file` 及当前会话实际声明的内置文件工具，需要仓库搜索时使用只读 `rg` / `Get-ChildItem`」；
   - UI 展示层将 `child-work-projector.ts` 产出的 `SubagentStopped` / `SubagentFailed` 映射为多语言本地化文案（如中文「子代理已停止」/「子代理执行失败」），不再直接裸露英文错误类名。

### 2.9 只读命令白名单第 1 档扩展（零新增 MCP 工具，2026-12-30 第二批收口）

- **唯一所有者**：`apps/zcode-cli/packages/core/src/tool/handlers/powershell/{tokenizer,readonly}.ts` 与 `bash-readonly-policy-*.ts`（纯静态策略，不新增任何 MCP 工具，避免 `tools/list` schema 膨胀）。
- **允许范围（严格 fail-closed）**：
  1. **`rg` 纯只读输出参数补全**（`RG_SAFE_FLAGS`）：补齐 `-o`/`--only-matching`、`-q`/`--quiet`、`-U`/`--multiline`、`--multiline-dotall`、`-b`/`--byte-offset`、`--column`/`--no-column`、`--heading`/`--no-heading`、`--color`/`--colors`、`--vimgrep`、`-a`/`--text`、`-M`/`--max-columns`/`--max-columns-preview`、`--files-without-match`、`-0`/`--null`、`-p`/`--pretty`、`--stats`、`--trim`、`--passthru`、`--no-messages`；**继续严禁 `--pre` / `--pre-glob`**（可执行外部预处理器命令）。
  2. **PowerShell 双引号非求值字符与全只读 `&&` 串联**：双引号 `"..."` 内仅拦截真正发生求值或转义的 `$`（已受控放行的纯 `$env:<IDENT>` 读取除外）和反引号 `` ` ``，放行普通字面正则/标点字符（`{ } [ ] & < > @ # ::`）；支持 `&&` 串联，当且仅当拆分后的每一段均独立通过只读判定时整条判为只读。
  3. **PowerShell 高频只读 cmdlet 白名单补充**：追加 `Get-Command`（`gcm`）、`Get-FileHash`、`Get-Process`（`gps`）、`Get-NetTCPConnection`、`Group-Object`（`group`）、`ConvertTo-Json`、`ConvertFrom-Json`、`Split-Path`、`Join-Path`、`Compare-Object`；继续拒绝 `ForEach-Object`/`%`、`iex`/`icm`、`Invoke-WebRequest`/`Invoke-RestMethod`、`Start-Process` 及所有写删改状态 cmdlet。
  4. **Windows 与 Git 只读外部程序细节**：
     - `netstat` 补齐 `-o`（PID）与 `-p`（协议，支持 Windows `netstat -ano`）；
     - 新增只读 `tasklist`（允许本地只读查询参数，严禁 `/S`、`/U`、`/P` 远程凭据/目标参数）；
     - `git status` 的 `--porcelain` 改为 `optionalString`（支持 `--porcelain=v1`/`v2`），`git diff` 补 `-U`/`--unified`，`git branch` 补 `--format`（走既有 `gitRevisionFormatCommandIsDangerous` 校验）；
     - `READONLY_EXACT_ARGV_COMMANDS` 补全常见只读版本查询：`git --version`、`pnpm -v`/`--version`、`npm -v`/`--version`、`rg -V`/`--version`、`tsc --version`、`rustc --version`、`cargo --version`、`go version`、`gh --version`、`python -V`/`python3 -V`。
  5. **安全底线不变**：`node -e`、`python -c`、`curl`/`wget`、任意 `pnpm <script>`、重定向 `>`/`>>`、`$(...)`、反引号、写删命令继续拦截确认。

---

## 3. 验收与回归测试

- `apps/zcode-cli/packages/adapters/tests/`：
  - Hook 命令包含 `ELECTRON_RUN_AS_NODE=1`（Windows & POSIX）；
  - `child-work-projector` 在 `toolStatus === "running"` 且超过 `discoveryGraceMs` 时不提前 finalize；
  - `child-work-projector` 在 `#finalizeLaunch` 后忽略后续迟到轮询步（不发 `TurnComplete` 后事件或新增运行态工具分片），且在 `lastText` 为空时将 `child.report` 落盘为子会话 assistant 文本分片；
  - `child-work-watcher` 在存在 `system` 全体停止通知时将历史 `SUBAGENT_STATE_ALIVE` 收敛为 `stopped`，`acp-turn-executor` 不再在 `end_turn` 挂死；
  - `acp-turn-executor` 空白回复防护测试：首轮仅返回 `"\n"` 且无工具产出时自动续写重试 1 次并返回有效正文；连续两次空白时抛出 `retryable: true` 错误且不无限循环；
  - `system-prompt-append` 校验 Intent / Native 提示词包含收敛回答、工具合并、Intent 汇报等确认后再动手、升级版 `toolSummary` 规则、子代理/Worker 语言一致规则，且不再硬编码不存在的 `list_dir`/`find_by_name`/`grep_search`。
- `apps/zcode-cli/packages/core/tests/`：
  - PowerShell & Bash 只读回归测试：覆盖 `$env:APPDATA` 放行、`$env:FOO=1` / `$(...)` 拒绝、`Where-Object { $_.Name -notmatch 'foo' }` 放行、`Where-Object { $_.Delete() }` / `ForEach-Object { ... }` 拒绝；新增覆盖 `rg -o` / 双引号正则 `rg -n "foo[0-9]+"` / 只读 `&&` 串联 / `Get-NetTCPConnection` / `netstat -ano` / 只读 `tasklist` / `git status --porcelain=v1` / `git --version` 放行，以及 `rg --pre` / `tasklist /S host` / 双引号内 `"$(rm x)"` / 混合读写 `git status && rm -rf a` 拒绝；
  - `runtime-reminders` 测试校验 Intent 完整版与精简版均包含先汇报、等确认后再动手引导。
- `apps/zcode-cli/packages/bootstrap/tests/`：
  - V4 排队消息附件 `attachmentRead` 鉴权通过（不再抛 `fault.attachment.previewRefNotAuthorized`），跨 session 仍拒绝；
  - `subagent-session-query` 校验 Antigravity 单消息子代理（含工具调用、无 `outputFile`）在冷启动/跨进程查询中返回真实终态（`success` / `failed` / `cancelled`）而非 `lost`，并兼容 `invoke_subagent` 工具名。
