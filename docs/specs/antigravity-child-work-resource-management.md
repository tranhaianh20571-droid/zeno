# Antigravity 子代理扫描与临时资源管理

Status: done

## Problem Statement

Antigravity ACP turn 会读取 Antigravity 子代理的状态和 transcript，再把新步骤投影到 ZCode 会话。当前 watcher 默认每 50 ms 扫描一次，且 transcript 只有单 child 读取上限，没有整轮聚合预算。无变化时可能产生不必要的文件扫描，高 fanout 时也可能保留较多 turn 级临时数据。

目前没有基准数据证明扫描已成为瓶颈，也没有复现持续内存泄漏。目标是在保留事件及时性和安全路径检查的同时，让无变化扫描有界退避，并让高 fanout 下的 transient memory 有明确上限与截断语义。

## Solution

child-work controller 在一次真实 ACP turn 内串行驱动 watcher 和 projector。发现期或发现变化时使用快速扫描。连续无变化时有界退避。turn 内 transcript 临时数据使用聚合预算，预算竞争公平分配。预算耗尽时明确标记 transcript 截断，子代理状态、高优先级消息和终态仍然继续处理。child finalize 后释放不再需要的大型临时缓冲，已经投影到 ZCode session 的持久化事件保留。

## User Stories

1. 作为 Antigravity session 的用户，我希望子代理新输出能较快显示，同时无变化时少做重复文件扫描，从而降低不必要的运行时开销。
2. 作为同时运行多个 Antigravity 子代理的用户，我希望 turn 级 transcript 临时占用有上限并公平分配，从而避免高 fanout 造成突发内存增长。
3. 作为查看子代理结果的用户，我希望预算耗尽造成的 transcript 截断明确可见，而完成、失败、停止和高优先级消息仍然保留。

## Implementation Decisions

- 范围：生产代码只修改 ZCode 自有的 Antigravity ACP adapter（`apps/zcode-cli/packages/adapters/src/antigravity/`）。测试可修改 `apps/zcode-cli/packages/adapters/tests/`，并允许扩展 `apps/zcode-cli/packages/bootstrap/tests/antigravity-subagents-steering.test.ts`（或同包新测试）承载真实 child-work turn 的端到端验收。不得修改 Antigravity 程序、`agy.exe`、ACP 协议定义、contracts/上游镜像代码或 ZCode Worker 的内存管理。
- 单一端到端验收 seam 是一次真实 child-work turn，贯穿 controller、watcher、projector 到 session events。
- 保持单 poll 串行执行、现有安全路径校验和 transcript offset 增量读取。
- 扫描策略保留当前 50 ms 快速发现候选。连续无变化时尝试 100、200、400 ms（2x/4x/8x）有界退避。最终间隔与上限由基准和用户可见终态延迟验收确定，不把 400 ms 固定成产品常量。
  - controller 是扫描间隔的唯一所有者；主 turn 的定时扫描与 prompt 结束后的后台结算循环必须使用同一自适应间隔，不能只改其中一处。
  - 发现新 child、transcript 增长、inbox 变化或 record/swarm 状态变化时，在检测到变化的那次扫描后立即恢复快速间隔。`projector.resolveToolCall` 观察到 Agent launch 工具调用时也立即重置为快速间隔，并在空闲时触发一次即时扫描；存在未绑定 launch 或处于 discovery grace 的发现期保持快速间隔。
  - 观测：通过可注入的 observer/计数器记录每次 poll 耗时、文件/目录操作数、是否变化及变化类别、活跃 child 数和“文件变化→事件投影完成”延迟；不记录 transcript 正文或用户私有内容。默认不逐 poll 输出生产日志，turn 结束只输出一条聚合摘要（debug/指标级别）。
- 保留每 child 当前 256 KiB 读取上限。增加 turn 级 transcript 临时数据聚合预算：
  - 预算约束的是“当前存活、尚未释放的临时字节”，不是整个 turn 累计读取字节；child finalize 后释放的额度可供其他尚未截断的 child 使用。
  - 计入 watcher 未完成行缓冲（partialLine）、单次 poll 读取中的临时文本，以及 projector 尚未收口/尚未释放的 transcript 文本、原始工具参数与 payload；同一份文本避免在多个临时结构中重复保留（如已持久化的 text 不再通过 textSegments 整份累积）。持久化 session events 不计入且不删除。
  - 预算数值由 heap profile（大量短 child、少量超大 transcript、长时间后台 child、高 fanout）和典型 fanout 数据决定；实现中记录测量场景、结果、选定常量与余量，不在缺少测量时任意硬编码。测试可注入较小的 turn 预算。
  - 预算竞争采用按 poll 轮转的公平分配，单个大 child 不能一次耗尽额度。额度不足时准确标记受影响 child 的 transcript 截断；本 turn 内该 child 不再投影 transcript，但状态解析、完成/失败/停止、终态投影与高优先级 inbox 读取及 `hasPendingWork` 判定继续。offset/行解析保持增量且内容顺序正确。单 child 256 KiB 截断语义保持不变。
  - 截断可见性：沿用现有 `transcriptTruncated` 字段（`SubagentStopped`、assistant message metadata、失败/停止的 `error.data`）；内部区分 per-child 与 turn-budget 原因用于日志与测试。确认成功 child 的截断对现有事件消费者可见；现有字段不足时不扩大范围改 contracts，记录为后续事项。
- child finalize 且全部事件投影完成后释放：
  - watcher 丢弃该 child 的 `partialLine` 和大文本临时状态，只保留轻量 offset/bytesRead/truncated 等状态关联信息；若丢弃时存在非空未完成行，标记截断以避免静默内容损坏。
  - projector 清空 `textSegments`、已完成或未完成工具的原始大文本/payload，只保留后续 `resolveChildAttribution`、`updateToolCall` 等状态关联所需的轻量 id/role/status 与 launch metadata，并避免重复字符串副本。projector 不跨 poll 保留完整 scan（含所有 child 的 prompt/report/newSteps 和全部 inbox 消息）；跨 poll 只保留轻量摘要，事件 hook 在每次 poll 内同步取得该次 scan。持久化 session events 不删除。
- turn 完成、取消和 session close 时 controller 清理 timer、等待在途 poll 收口，并释放 watcher/projector/activeTurn 对 transcript、projection 和 timer 的引用。
- 不引入 `fs.watch` 作为唯一唤醒机制。跨平台通知可丢失的风险尚无证据值得承担。

## Testing Decisions

- 使用 CLI adapter 当前测试入口（`apps/zcode-cli/packages/adapters` 的 `vitest tests`），覆盖 controller、watcher、projector 和 session event 的外部行为；确定性逻辑测试用注入 clock/scheduler/observer，不依赖真实等待。
- 真实 child-work turn 端到端验收放在 `apps/zcode-cli/packages/bootstrap/tests/`（扩展现有 `antigravity-subagents-steering.test.ts` 或新增同包测试），复用 mock ACP agent + 临时 profile/workspace + 真实 ZCodeApp，确认文件发现、transcript 增量投影、终态、取消和 session close 的顺序，以及 controller→watcher→projector→session events 链路。
- 扫描基准：固定 50 ms 为基线，比较 50 ms 快速发现与无变化时 100/200/400 ms 退避候选，测量无变化、高 fanout、transcript 持续增长下的 poll 次数、文件操作、单 poll 耗时和可见延迟。候选需同时满足：无变化窗口扫描负载相对基线下降 ≥ 30%；状态/终态/transcript 追加的可见延迟 p95 ≤ 250 ms 且最大值 ≤ 500 ms；观察到 Agent launch 后的 child 发现延迟 p95 ≤ 100 ms。若 400 ms 上限不满足延迟门槛则下调上限；若固定 50 ms 基线没有构成实际瓶颈或退避收益不足，保留原策略并报告测量数据。
- 内存验收：用确定性的 transient byte accounting 断言预算上限、公平分配、截断标记、终态/高优 inbox 不受阻、finalize 释放和取消/close 后引用释放（WeakRef/显式计数）；heap profile 场景覆盖大量短 child、少量超大 transcript、长时间后台 child、高 fanout、预算耗尽、取消与 session close，作为基准报告而非依赖易抖动的 `heapUsed` 硬断言。
- 跨平台：同一套测试在 Windows、macOS、Linux 运行；测试使用 Node 标准跨平台路径 API，不依赖平台特有 shell。当前环境只执行当前平台时，交付说明需列出已执行平台与未执行平台及原因。

## Out of Scope

- 不改变 ZCode 原生模型 prompt-cache marker 或 cache token 汇总逻辑。
- 不推算 Antigravity provider 的缓存命中率或账单 token。
- 不把 Antigravity child transcript 预算应用到 ZCode Worker。
- 不删除已经投影并持久化到 ZCode session 的消息。

## Further Notes

- ZCode 原生 Anthropic cache-control 与 token 统计已存在，上游 v4.2.0 也包含对应路径。Antigravity 的实际 provider 请求由 `agy.exe` 执行，ACP 没有上报 cache usage 时，ZCode 不能区分未命中与未上报。
- 研究记录与实现交接见 [.scratch/antigravity-resource-cache-audit/assessment-and-handoff.md](../../.scratch/antigravity-resource-cache-audit/assessment-and-handoff.md)。
- 独立实施票如下，两票互不阻塞。
  - [01 自适应 child-work 扫描与延迟基准](../issues/antigravity-child-work-resource/01-adaptive-child-work-scan.md)
  - [02 transcript 聚合预算与终态缓冲释放](../issues/antigravity-child-work-resource/02-transcript-memory-budget-and-release.md)
