# 02 — transcript 聚合预算与终态缓冲释放

Status: done

Blocked by: None（可立即开始）

关联 Spec：[Antigravity 子代理扫描与临时资源管理](../../specs/antigravity-child-work-resource-management.md)

## 1. 目标

测量并限制单个 Antigravity ACP turn 内 child transcript 的临时内存占用，并在 child finalize 后释放不再使用的大型 transient buffers。

## 2. 范围

生产代码只修改 `apps/zcode-cli/packages/adapters/src/antigravity/` 中的 watcher、projector 及必要的 controller 释放钩子。测试修改 `apps/zcode-cli/packages/adapters/tests/`，并允许扩展 `apps/zcode-cli/packages/bootstrap/tests/antigravity-subagents-steering.test.ts`（或同包新测试）做真实 child-work turn 端到端验收。该票管理 Antigravity 子代理 transcript，不管理 ZCode Worker，不修改 Antigravity 程序、`agy.exe`、ACP 协议、contracts 或持久化 ZCode session 历史。

## 3. 实施要求

1. 保留当前每 child 256 KiB 上限。turn 级聚合预算约束“当前存活、尚未释放的临时字节”，不是整个 turn 累计读取字节；child finalize 后释放的额度可供其他尚未截断的 child 使用。计入 watcher 的未完成行缓冲（partialLine）、单次 poll 读取中的临时文本，以及 projector 尚未收口/释放的 transcript 文本、原始工具参数与 payload；避免同一份文本在多个临时结构中重复完整保留。持久化 session events 不计入且不删除。
2. 用 heap profile 覆盖大量短 child、少量超大 transcript、长时间后台 child、高 fanout、预算耗尽、取消与 session close，确定聚合预算数值。实现中记录测量场景、结果、选定常量与余量，不在缺少测量时任意硬编码；测试可注入较小的 turn 预算。
3. 预算竞争采用按 poll 轮转的公平分配，单个大 child 不能一次耗尽额度。额度不足时准确标记受影响 child 的 transcript 截断；本 turn 内该 child 不再投影 transcript，但状态解析、完成/失败/停止、终态投影以及高优先级 inbox 读取和 `hasPendingWork` 判定继续。offset/行解析保持增量且内容顺序正确，不重复、不跳过。单 child 256 KiB 截断语义保持不变。
4. 截断可见性沿用现有 `transcriptTruncated` 字段（`SubagentStopped`、assistant message metadata、失败/停止的 `error.data`）；内部区分 per-child 与 turn-budget 原因用于日志和测试。确认成功 child 的截断对现有事件消费者可见；现有字段不足时不改 contracts，记录为后续事项。
5. child finalize 且全部事件投影完成后清理：
   - watcher 丢弃该 child 的 `partialLine` 和大文本临时状态，只保留轻量 offset/bytesRead/truncated 等状态关联信息；丢弃非空未完成行时标记截断，避免静默内容损坏。
   - projector 清空 `textSegments`、已完成/未完成工具的原始大文本与 payload，只保留后续 `resolveChildAttribution`、`updateToolCall` 等状态关联所需的轻量 id/role/status 与 launch metadata，并避免重复字符串副本。
   - projector 不跨 poll 保留完整 scan（含所有 child 的 prompt/report/newSteps 和全部 inbox 消息）；跨 poll 只保留轻量摘要，事件 hook 在每次 poll 内同步取得该次 scan。持久化 session events 不删除。
6. turn 完成、取消和 session close 后 controller 清理 timer、等待在途 poll 收口，并释放 watcher/projector/activeTurn 的 transient buffers、映射与 timer 引用。
7. 提供确定性的 transient byte accounting 供测试断言预算上限、公平分配、截断标记与释放；heap profile 作为基准报告，不把易抖动的 `heapUsed` 写成硬断言。

## 4. 验收

- 确定性断言：高 fanout 压测的 transient byte accounting 不超过 turn 预算且不随 child 数无限增长，turn 结束后归零/释放；heap profile 报告覆盖指定场景。
- 单 child 256 KiB 上限仍生效；聚合预算超额时截断状态可见（含成功 child 的现有事件字段）且内容顺序正确、无重复/跳过；预算竞争公平轮转。
- 预算耗尽不阻止终态、高优先级 inbox 读取/`hasPendingWork` 和取消收口。
- child finalize 后大缓冲已解除引用（显式计数或 WeakRef 验证），后续 `resolveChildAttribution`/`updateToolCall` 与状态投影仍正常；projector 不跨 poll 保留完整 scan。
- 取消、turn 完成和 session close 后 watcher/projector transient buffers 与 timer 均可释放。
- 在 `apps/zcode-cli/packages/adapters` 当前测试入口及 `apps/zcode-cli/packages/bootstrap/tests/` 的真实 child-work turn 测试中覆盖 controller→watcher→projector→session events；Windows、macOS、Linux 相关 CLI adapter 回归通过，当前环境只执行当前平台时在交付说明列出未执行平台及原因。

## Comments

### 2026-12-27 实施完成

- 生产改动：
  - 新增 `child-work-transcript-tail.ts`：turn 级 transcript 临时字节预算所有者。预算约束“当前存活、尚未释放的临时字节”（watcher `partialLine` + 同 poll 读取的 `scanAllowance` 预留 + projector `lastText` / pending tool `inputBytes`）；`allocateBudgets` 按 poll 轮转公平分配；单 child 256 KiB 上限保持不变。
  - 额度不足或为 0 时标记 `transcriptTruncated` 并记录内部原因 `turn-budget` / `child-budget` / `partial-line-release`；本 turn 内该 child 不再读取/投影 transcript，但状态、终态、高优先级 inbox 与 `hasPendingWork` 继续返回；已截断 child 不再重复 stat/open transcript。
  - `child-work-watcher.ts`：终态 child 投影后 `release` 丢弃 `partialLine`（非空时标记 `partial-line-release`），只保留轻量 offset/bytesRead/truncated；`close()` 清空映射与扫描游标。
  - `child-work-projector.ts`：`textSegments` 改为只保留 `lastText`；finalize 时清空 `pendingToolCalls` 与 `lastText`；`#latestScan` 改为 `#summarizeScan` 轻量摘要，不跨 poll 保留 `newSteps` / `parentMessages` / `unreadHighPriorityMessages`，事件 hook 在每次 poll 内同步拿到完整 scan；`close()` 清空 launches/maps 并关闭 watcher。
  - `acp-turn-executor.ts`：`finally` 始终 `stopPolling()`，取消/完成/session close 后释放 timer、watcher、projector 与 activeTurn 的 transient 引用。
- 常量与测量（`.scratch/antigravity-resource-cache-audit/child-work.heapprofile.json`，Node v24.19.0 / Windows）：
  - 每 child 256 KiB 不变；turn 预算 4 MiB。8×220 KiB child 单次 poll 解析 scan 的 heap delta 约 1.8 MB（多次运行约 1.7–2.0 MB），4 MiB 留约 2x 余量，其中一半由 `scanAllowance` 约束同 poll 解析与投影叠加。
  - 场景覆盖：128 短 child、8×220 KiB、32 fanout、单 250 KiB、预算耗尽（64 KiB 预算下 8/8 标记 `turn-budget`，peakTransient=65536）、长时间后台追加、取消/session close（close 后 watcher/projector transient 归零）。
- 确定性测试（`apps/zcode-cli/packages/adapters/tests/antigravity-child-work-resource.test.ts`）：预算上限与公平轮转、单 child 256 KiB 截断、tight budget 多 poll 增量读取顺序正确无重复/跳过、终态与高优 inbox 不受阻、finalize 释放 lastText 与 pending tool payload、`updateToolCall` / `resolveChildAttribution` 后续可用、projector 不跨 poll 保留完整 scan。
- 真实 turn 验收（`apps/zcode-cli/packages/bootstrap/tests/antigravity-subagents-steering.test.ts`）：紧 turn 预算下成功 child 的 `SubagentStopped` 仍带 `transcriptTruncated: true` 且终态完成；既有 256 KB 单 child 上限用例通过；session close 用例通过。
- 截断可见性：成功 child 通过 `SubagentStopped.transcriptTruncated` 与 assistant message metadata `antigravitySubagent.transcriptTruncated` 可见；失败/停止另写入 `error.data.transcriptTruncated`；未改 contracts。
- 验证：同票 01；3 个资源测试文件 14/14 通过；bootstrap 6/7（1 个既有无关失败）。
- 平台：仅在 Windows 执行；macOS/Linux 未执行（本机无对应环境，待 CI 覆盖）。
