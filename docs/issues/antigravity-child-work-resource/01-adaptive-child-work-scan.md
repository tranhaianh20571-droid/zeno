# 01 — 自适应 child-work 扫描与延迟基准

Status: done

Blocked by: None（可立即开始）

关联 Spec：[Antigravity 子代理扫描与临时资源管理](../../specs/antigravity-child-work-resource-management.md)

## 1. 目标

为 Antigravity ACP child-work watcher 建立可重复的扫描成本和状态可见延迟基线，并在证据支持时将固定高频扫描调整为有界自适应退避。

## 2. 范围

生产代码只修改 `apps/zcode-cli/packages/adapters/src/antigravity/` 中的 controller/watcher/projector。测试修改 `apps/zcode-cli/packages/adapters/tests/`，并允许扩展 `apps/zcode-cli/packages/bootstrap/tests/antigravity-subagents-steering.test.ts`（或同包新测试）做真实 child-work turn 端到端验收。不得修改 Antigravity 程序、`agy.exe`、ACP 协议定义、contracts/上游镜像代码或 ZCode Worker。

## 3. 实施要求

1. 通过可注入的 observer/计数器记录：每次 poll 耗时、扫描文件/目录操作数、是否观察到变化及变化类别、活跃 child 数、从文件变化到事件投影完成的延迟。日志和指标不得记录 transcript 正文或用户私有内容；默认不逐 poll 输出生产日志，turn 结束时输出一条聚合摘要（debug/指标级别）。
2. 保持单 poll 串行执行，不能因退避策略新增并发扫描。controller 是扫描间隔的唯一所有者：主 turn 的定时扫描和 prompt 结束后的后台结算循环都必须消费同一个自适应间隔。
3. 有新 child、transcript 增长、inbox 变化或 record/swarm 状态变化时恢复快速扫描。`projector.resolveToolCall` 观察到 Agent launch 工具调用时立即重置为快速间隔，并在空闲时触发一次即时扫描；存在未绑定 launch 或处于 discovery grace 的发现期保持快速间隔。连续无变化时使用有界退避。50 ms 快速间隔和 100/200/400 ms（2x/4x/8x）阶梯为候选值，最终阶梯与上限由实际延迟/文件操作基准确定，不把 400 ms 固定成产品常量。
4. 取消、完成、session close 均清理 timer、等待在途 poll 收口，并释放 controller 对 timer/poll chain 的引用；确定性测试使用注入 clock/scheduler，不依赖真实等待。
5. 保持现有 transcript 追加、状态变化、高优先级 inbox（读取与 `hasPendingWork` 判定）和取消路径语义不变；高优先级 inbox 当前不投影为 session event，不在本票新增该行为。

## 4. 验收

- 正常与高 fanout 场景都可重复测量 poll 次数、文件操作、单 poll 耗时和终态可见延迟；交付包含固定 50 ms 基线 vs 退避候选的对比数据。
- 相较固定 50 ms 基线，候选需同时满足：无变化窗口扫描负载（poll 次数/文件操作）下降 ≥ 30%；状态/终态/transcript 追加的可见延迟 p95 ≤ 250 ms 且最大值 ≤ 500 ms；观察到 Agent launch 后的 child 发现延迟 p95 ≤ 100 ms。若 400 ms 上限不满足延迟门槛则下调上限；若固定 50 ms 基线没有构成实际瓶颈或退避收益不足，保留原扫描策略并报告测量数据，不强行引入退避。
- transcript 追加、状态变化、高优先级 inbox 和取消路径保持原语义。
- 确定性测试覆盖变化重置、发现期快速扫描、launch 即时唤醒、单 poll 串行、取消/完成/session close 清理 timer 并等待在途 poll。
- 按 `apps/zcode-cli/packages/adapters` 当前测试入口（`vitest tests`）运行相关回归，并在 `apps/zcode-cli/packages/bootstrap/tests/` 的真实 child-work turn 测试中覆盖 controller→watcher→projector→session events；不假定全仓统一单测入口。
- 同一套测试面向 Windows、macOS、Linux；当前环境只执行当前平台时，交付说明列出已执行与未执行平台及原因。

## Comments

### 2026-12-27 实施完成

- 生产改动（仅 `apps/zcode-cli/packages/adapters/src/antigravity/`）：
  - 新增 `child-work-controller.ts`：controller 是扫描间隔唯一所有者（`schedulePoll` / `pauseScheduledPolling` / `runPoll` / `stopPolling`），主 turn 定时扫描与 prompt 结束后的后台结算循环共用 `getPollIntervalMs()`；`pollChain` 保证单 poll 串行；`stopPolling` 清理 timer、等待在途 poll 收口、释放 poll chain 引用并调用 `projector.close()`，取消/完成/session close 都会经 `finally` 收口。
  - 退避策略：无变化时 50 → 100 ms（`MAX_IDLE_INTERVAL_STEP = 1`）；`changeKinds` 覆盖 `new_child` / `transcript_growth` / `inbox` / `state`；变化或存在未绑定 launch 时恢复 50 ms；`projector.resolveToolCall` 观察到新 launch 时立即重置并触发一次即时扫描，发现期扫描不推进退避阶梯。
  - 观测：`watcher.lastPollMetrics`（durationMs / fileOperations / transientBytes）、`scan.changeKinds` 与可注入 `childWorkObserver`；turn 结束只输出一条 debug 聚合摘要（含截断原因计数），不逐 poll 打生产日志，不含 transcript 正文。
- 基准（`.scratch/antigravity-resource-cache-audit/scan-benchmark.json`，Node v24.19.0 / Windows，8 与 32 child）：
  - 无变化 32 child：822 文件操作/poll，单 poll p95 约 52–75 ms；8 child：222 文件操作/poll，p95 约 15–23 ms（多次运行，含一次并发负载下的偏高样本）。
  - 100 ms 候选：扫描负载下降 50%，可见延迟 p95 约 147–170 ms、最大约 154–177 ms；200 ms：p95 约 242–265 ms（贴近或超过 250 ms 门槛，缺少跨平台余量）；400 ms 超过门槛。采用 50/100 ms，上限 100 ms。
  - transcript 持续增长（`growth`）：8/32 child 每 poll 每 child 追加 313 B，32 child poll p95 约 56–79 ms，`changeKinds` 仅 `transcript_growth`，保持 50 ms 快速扫描。
- 确定性测试（`apps/zcode-cli/packages/adapters/tests/antigravity-child-work-resource.test.ts`）：退避与 100 ms 上限、变化重置、发现期快速扫描、launch 即时唤醒、单 poll 串行、`stopPolling` 清理 timer 并等待在途 poll。
- 真实 turn 验收（`apps/zcode-cli/packages/bootstrap/tests/antigravity-subagents-steering.test.ts`）：session close（live background child）取消 turn 并回收进程；既有 child 投影/取消/大 transcript 用例通过。
- 验证：adapters / bootstrap typecheck 通过；改动文件 oxlint 无新增告警（`acp-turn-executor.ts` 833 行为既有登记超限）；oxfmt --check 通过；`pnpm architecture:check --changed` 通过；3 个资源测试文件 14 tests 通过；bootstrap 文件 6/7 通过（1 个既有权限 `toolName` 断言失败，与本票无关）。
- 平台：仅在 Windows 执行；macOS/Linux 未执行（本机无对应环境，测试只用 Node 跨平台 API，待 CI 覆盖）。
