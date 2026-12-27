# Antigravity ACP 资源、缓存与 token 核对

状态：研究记录。用户已确认验收 seam、两张独立票、基准驱动的退避候选和显式 transcript 截断。正式要求见 [spec](../../docs/specs/antigravity-child-work-resource-management.md)、[ticket 01](../../docs/issues/antigravity-child-work-resource/01-adaptive-child-work-scan.md) 和 [ticket 02](../../docs/issues/antigravity-child-work-resource/02-transcript-memory-budget-and-release.md)。

## 结论

- 当前没有证据确认 Antigravity ACP 适配层存在持续内存泄漏。进程池定时器会 `unref`，executor 关闭与 session 关闭路径会释放进程、MCP bridge、ZCode Host 与 idle timer。
- 子代理 transcript 有单子代理读取预算，但没有整轮聚合预算。大量子代理时存在内存峰值风险。这不是已复现的泄漏。
- 默认子代理扫描间隔为 50 ms。每轮扫描会重复枚举和检查目录状态，transcript 内容则按 offset 增量读取。这里有性能优化候选，尚无采样证据证明扫描已成为瓶颈。
- ZCode 原生模型路径已有 Anthropic cache-control 标记与 cache read/write token 统计。上游 `upstream/main` 的 v4.2.0 基线也包含这些处理，目前没有发现本仓库相对上游漏掉原生缓存能力。
- Antigravity ACP 请求由 `agy.exe` 执行，ZCode 的 AI SDK cache-control 标记不能直接控制该请求。适配器会解析 ACP `usage_update` 中的 cache read/write 字段，但若 ACP 没有上报，无法从 ZCode 侧判定真实命中率。
- Antigravity 侧历史 handoff 默认最多估算 16,000 tokens，但会按 session binding 使用完整或增量历史，不代表每次请求固定多花 16,000 tokens。见 `handoff-builder.ts:4,131-145` 与 `acp-turn-executor.ts:257-281`。

## 证据

- transcript 默认单子代理预算为 256 KiB，子代理记录扫描上限为 512 个文件，watcher 维护 transcript 与拒绝路径 Map/Set。见 `apps/zcode-cli/packages/adapters/src/antigravity/child-work-watcher.ts:5-7,111-112,367`。
- watcher 在一次 poll 中读取子代理记录、swarm roster 和 inbox。见 `child-work-watcher.ts:141-144`。
- 每轮创建 child-work controller，默认 50 ms 再次扫描，轮次 finally 会停止 polling 并解除活动 turn 引用。见 `acp-turn-executor-helpers.ts:443,487-504` 与 `acp-turn-executor.ts:574-581`。
- ZCode 原生 system context 为 stable 和 dynamic block 放置 ephemeral cache marker。见 `apps/zcode-cli/packages/core/src/context/builder.ts:256,270`。AI SDK adapter 将标记投影到 Anthropic provider options。见 `apps/zcode-cli/packages/adapters/src/model/transform.ts:74-93,626-637`。
- ACP usage parser 识别 `cacheReadTokens`、`cacheWriteTokens` 等字段。见 `apps/zcode-cli/packages/adapters/src/antigravity/acp-event-translator-utils.ts:42-75`。Antigravity executor 只在 ACP translator 提供 usage 时附加到结果。见 `acp-event-translator.ts:629-632,681` 与 `acp-turn-executor.ts:534`。
- 外部 turn 的 `ModelComplete` 事件在没有 usage 时写入零值。见 `apps/zcode-cli/packages/core/src/runtime/methods/external-turn.ts:238`。这会让“ACP 未提供 usage”和“真实 usage 为零”难以区分，具体 UI/统计影响还需核实。
- ZCode 上游树没有 `apps/zcode-cli/packages/adapters/src/antigravity`。ACP 代码属于本仓库适配层，不能与上游逐文件对比。

## 建议顺序

1. 先为 child-work poll 记录扫描耗时、扫描的目录/文件数、活跃子代理数与本轮最大 transcript bytes。用正常 fanout、较高 fanout、长时间后台子代理三种运行场景采样。没有显著开销时保留现状。
2. 若扫描成本明显，再考虑空闲时退避、活跃时维持较快发现，或用文件系统通知作为唤醒提示并保留定期扫描兜底。不要仅凭代码把间隔直接调慢，因为这会改变子代理事件可见延迟。
3. 若高 fanout 实测出现明显 heap 峰值，再设计整轮 transcript 总预算与公平分配策略。优先保留活跃子代理和高优先级事件，并明确哪些记录会截断。聚合预算数值应由测量决定，不在本记录中指定。
4. 不改 ZCode 原生 Anthropic cache marker 或 cache token 汇总逻辑，除非有新的 provider-level 对照证据。
5. 核实 ACP 实际 `usage_update` payload 和 UI 消费路径。若 ACP 常常缺少 usage，优先让外部 turn 将“未上报”保留为未知状态，避免把零值当成真实 token 用量或零命中。这个候选涉及 `packages/core` 通用 external-turn 语义，实施前必须检查 Desktop、CLI 与统计界面的消费者。

## 两项适配层优化的推荐方案

### 扫描

- 保留现在串行 poll 和安全路径检查，不用固定 50 ms 频率无限扫描。
- 发现期与最近一次 scan 有状态变化时用 50 ms 快速间隔。连续无变化时退避到 100、200、400 ms，400 ms 作为建议上限。任何新 child、transcript 增长、inbox 变化或状态变化都立即重置到快速间隔。
- 当前代码中的 `runPoll` 会串行化 scan。退避状态应由 child-work controller 单独持有，不能用额外并发 scan，也不能以 sleep 掩盖 scan 正在进行的问题。
- 400 ms 只是实现候选。用高 fanout 场景验证 child 发现和终态呈现延迟后再定。若用户可见延迟不可接受，应保留更快上限。暂不引入 `fs.watch`，跨平台 watch 的丢事件和重建复杂度目前没有收益证据。

### 内存

- 保留 256 KiB 单 child 上限，同时增加本 turn 的累计 transcript 读取/暂存预算。预算要基于 heap profile 和典型 fanout 选择，不能照搬 512 × 256 KiB 的理论上限，也不要在没有测量时硬编码一个凭感觉的总值。
- 分配时按活跃 child 轮转，避免早发现的单个大 transcript 吃完预算。预算耗尽后显式标记对应 child 的 transcript 截断，并继续读取状态/高优先级 inbox，不能因为文本预算耗尽而漏掉完成、失败或停止事件。
- child finalize 后释放 projector 中不再需要的大文本段和原始 tool payload，只保留后续状态关联所需的轻量 ID/status。已经写入 ZCode 会话的持久化事件不清理。
- 压测覆盖大量短 child、少量超大 transcript、长时间后台 child 与取消路径，确认堆内存回落、终态完整以及 cancel/close 后 watcher/timer 不再持有引用。

## 交给实现模型的话术

请在仓库根目录 `G:\有趣的小项目\zcode-antigravity` 开始。先完整读取以下三份文件再改动：

- `docs/specs/antigravity-child-work-resource-management.md`，正式需求规格，当前 `Status: ready-for-agent`。
- `docs/issues/antigravity-child-work-resource/01-adaptive-child-work-scan.md`，扫描优化实施票，当前 `Status: ready-for-agent`，`Blocked by: None`。
- `docs/issues/antigravity-child-work-resource/02-transcript-memory-budget-and-release.md`，内存优化实施票，当前 `Status: ready-for-agent`，`Blocked by: None`。

这里的 `ready-for-agent` 按仓库 `docs/agents/issue-tracker.md` 的约定表示规格已足够明确，可以开始实施。两张票互不阻塞，可以在同一轮实现。只修改本仓库自有的 Antigravity ACP 适配层及其 CLI adapter 回归测试。不要修改 `agy.exe`、Antigravity 程序或其源码、ACP 协议定义、ZCode 上游镜像代码，也不要修改 ZCode Worker 的内存策略。

扫描票要求以固定 50 ms 为基线，验证 50 ms 快速发现、无变化时尝试 100/200/400 ms 退避的候选方案。有变化立即恢复快速间隔。最终间隔与上限必须由扫描成本和子代理状态可见延迟的基准决定。如果固定 50 ms 没构成实际瓶颈，就保留原策略并报告数据。

内存票要求保留每 child 256 KiB 上限，用 heap profile 确定本 turn 聚合预算并公平分配。预算耗尽时明确标记 transcript 截断，但仍处理 child 状态、终态和高优先级消息。child finalize 后释放不再需要的大文本和原始 payload，保留已投影并持久化的 ZCode session events。

两张票都用一次真实 child-work turn 做端到端验收，覆盖 controller、watcher、projector 到 session events。验证取消、session close 及 Windows/macOS/Linux 行为。当前工作区有既存未提交改动，开始前先检查 `git status`，只保留并兼容与本票相关的改动，不恢复或覆盖其他工作。ZCode 原生 cache marker 与 token 统计不在这两张票范围内。

缓存与 token 方面先不要改 ZCode 原生 prompt caching。原生路径已经有 Anthropic cache-control 标记，上游 v4.2.0 也具备对应实现。请通过真实 ACP `usage_update` 样本核实 Antigravity 是否上报 cache read/write token。若未上报，修复目标应是区分未知与零值，并先检查所有 `ModelComplete` 与 usage 消费者；不要在 ZCode 侧推算 Antigravity 的真实缓存命中率或 token 账单。

比较 Antigravity 与原生 ZCode token 前，应固定相同任务、历史长度、模型/账号、工具策略和输出上限，并保存 ACP 实际上报的 input/output/cache read/cache write。Antigravity 的内部 system prompt 与 provider 序列化由 `agy.exe` 控制，ZCode handoff 也按 full/delta 生成，因此单看 UI 的总 token 或缓存百分比不能证明哪条路径更省。

## 范围说明

本记录基于当前工作区静态阅读，没有运行 heap profile、ACP provider 对照或压力测试。当前工作区有未提交改动，本次只新增本记录，没有修改 ACP 适配源码。
