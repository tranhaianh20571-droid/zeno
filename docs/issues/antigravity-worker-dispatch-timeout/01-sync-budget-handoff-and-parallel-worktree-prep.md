# 01: 修复 `zcode_worker_dispatch` 批量 Worktree 派发 3 分钟 MCP 超时假失败并并行化隔离目录准备

**Parent:** [Antigravity 权限治理（两段式永不过时审批）](../../antigravity-permission-governance.md) & [Worker 按需受管 Worktree 隔离最小闭环](../../specs/worker-optional-worktree-isolation.md)

**What to build:** 彻底消除 Antigravity 模式下批量（或单条）`zcode_worker_dispatch` 携带 `isolation: "worktree"` 时因审批等待 + 多个 Worktree 串行准备总耗时超过 `agy.exe` 3m0s MCP 硬超时而出现的「前端报错 `context deadline exceeded`、后台 Worker 却全部偷偷跑起」假失败问题，同时显著缩短多路隔离 Worktree 启动耗时：

1. **Core 全链路同步预算与慢启动 `launching` 异步交接**：
   - 在 `apps/zcode-cli/packages/core/src/runtime/methods/external-turn-workers.ts` 与 `external-turn-worker-batch.ts` 中，自进入 `dispatch` / `dispatchBatch` 即记录 `requestStartedAt`，将 `syncBudgetMs`（默认 `EXTERNAL_MCP_APPROVAL_SYNC_HANDOFF_MS = 150_000`，支持 `runtime.config.externalApprovalSyncTimeoutMs` 注入短毫秒做确定性测试）作为**审批等待 + 批准后 `execute()` 的统一同步总预算**；
   - 用户在同步窗口内点击批准后，将 `execute()` 与剩余预算 `Math.max(0, syncBudgetMs - elapsed)` 竞态：
     - 剩余预算内完成（共享目录派发或快速 Warm 复用）→ 原样同步返回 `status: "launched"`；
     - 剩余预算耗尽时 `execute()` 仍在准备 Worktree → 在到达 `agy.exe` 3m0s 死线前主动返回 `{ status: "launching", message: ... }`（`ExternalTurnWorkerDispatchResult` / `ExternalTurnWorkerBatchDispatchResult` additive 状态，**零改动 `tools/list` schema 与静态提示前缀**），同时让 `execute()` 经 `runtime.trackResidencyBlockingWork` 在后台完成全部 Worker 启动与 `Agent` part 持久化；若后台启动期间出现失败或同步结束，通过 `notifyDeferredExternalApproval` 发送 `<task-notification>` 唤醒主会话；
   - 在 `apps/zcode-cli/packages/adapters/src/antigravity/acp-turn-executor.ts` 与 `zcode-host-worker-tools.ts` 中，对 `status === "launching"` 同样标记 `translator.markInteractionOutput()` 并做有界序列化，避免误触发空白续写重试或截断异常。
2. **Host 侧缩小 `enqueueBySource` 串行临界区，并行准备各独立 Worktree 目录**：
   - 在 `packages/services/src/managed-worktree-tasks/worker-worktree-service.ts` 中，将 `enqueueBySource(source.sourceRoot, ...)` 收窄为仅包裹共享源仓元数据与池分配临界区（活跃/进行中幂等检查、`batchBaselines` 采样与缓存、`warmPool.take` + `resetWorktreeToWarm` 或 `allocateLocation` + `createDetachedWorktree`，以及释放锁前预钉住 `inFlight` 槽位与相同 `(sessionId, agentId, executionId)` 并发防重）；
   - 将仅操作各自独立目录的重耗时步骤（`applyDirtyChanges`、`copyIncludedFiles`、`ensureWorkerSlotDependencies` 离线安装、`computeTreeOid`、`writeSlotMarker` 与 `records.set`）移出 `enqueueBySource` 锁并行执行；
   - 确保 `inFlight` 期间 `isWorktreePinned()` 返回 `true`（防 `warmPool.evict()` 或设置页误删），且异常回滚时清理 `inFlight` 占位并安全回收目录（涉及 `git worktree remove` 的源仓元数据清理仍受锁或安全串行保护）。

**Blocked by:** 无（不阻塞首波；随 Wave 2 并行实施，注意与批次 A 票 02 若同时改动 `acp-turn-executor.ts` 时走 worktree 隔离）

**Status:** done

验收标准：

- [ ] Core 确定性计时测试（复用 `apps/zcode-cli/packages/core/tests/external-worker-batch-and-turn-grant.test.ts`）：当审批耗时接近 `syncBudgetMs` 后批准、或批准后 `subagentPort.launch()` 慢于剩余同步预算时，单条与批量 `zcode_worker_dispatch` 均在预算到期前返回 `status: "launching"`（不无限挂起），后台 `execute()` 继续完成全部 Worker 启动与 `Agent` part 持久化，且启动失败时发出后台 `<task-notification>`
- [ ] 当审批 + 启动总耗时在同步预算内完成时，单条与批量 `zcode_worker_dispatch` 保持原样同步返回 `status: "launched"`，零行为回归
- [ ] `zcode_worker_dispatch` 工具 `tools/list` schema 与 Antigravity 静态系统提示前缀保持逐字节不变，`status === "launching"` 不触发空白续写重试
- [ ] Host 服务回归测试（复用 `packages/services/test/workerWorktreeService.test.ts`）：同批次并发 `acquire()` 多个隔离 Worktree 时，各自独立的 `applyDirtyChanges` / `installDependencies` 并行推进而不互相串行阻塞；同 `(sessionId, agentId, executionId)` 并发重复 `acquire()` 幂等复用不双建目录；`inFlight` 准备中的目录被 `isWorktreePinned` 保护不被淘汰或误删；失败回滚不留无主占位
- [ ] CLI 相关 Vitest 套件、`packages/services/test/workerWorktreeService.test.ts`、`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 全部通过
