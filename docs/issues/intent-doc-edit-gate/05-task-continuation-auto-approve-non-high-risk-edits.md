# 05: Intent 已批准任务期后续常规文件修改免重弹审批卡（选项 A）

**Parent:** [Intent 统一文件编辑授权总卡、移除外部实验区与验收闭环](../../specs/intent-doc-edit-gate-and-remove-experiments.md)

**What to build:** 对齐 Intent 模式下 Worker 续跑免重弹（`worker_resume_ok`）的体验，消除同一已批准任务在后续收尾阶段（例如合入 Worker 后补修 1 行编译报错、同步更新工单状态文档等未改变任务背景的修改）仍每次反复弹文件修改确认卡的打断感，同时严守讨论期 0 静默写盘与 4 条高危安全硬红线：

1. **会话级任务延续免弹状态（`apps/zcode-cli/packages/core/src/runtime/execution-state.ts` 唯一所有者）**：
   - 新增纯内存状态 `intentTaskDocEditContinuationAuthorized`（绑定当前 `branchGeneration`，绝不落盘、绝不传给子代理）；
   - 当用户在同一 Intent 会话内批准任一次 `RequestDocEdit` / `zcode_request_doc_edit` 总卡（至少批准 1 项），或批准任一次可写执行 Worker 派发（原生 `Agent` 或 Antigravity `zcode_worker_dispatch` 单条/批量，含延迟批准）时自动开启；
   - 切模式（`Native ↔ Intent`）、会话回退（`branchGeneration` 递增）、用户拒绝任一次文件总卡或 Worker 派发卡、或运行时关闭时立即清零收回。
2. **Core `requestDocEditForRuntime` 精确免弹门控与 4 条硬红线（`apps/zcode-cli/packages/core/src/runtime/methods/doc-edit.ts`）**：
   - 仍先执行完整预检与双路径项目 `deny` 规则硬拦截；
   - 当 `intentTaskDocEditContinuationAuthorized` 为开启态且本次全部申报项满足 **无 `delete`、无 `outsideWorkspace`、无 `isSymbolicLink`、无 `isSecurityConfig`** 时，跳过 `permissionBroker` 弹窗，直接将全部 `realPathKey` 写入本轮 `intentApprovedDocPaths` 并返回 `status: "approved"`（保持 `approvedUpsertPaths` 完整供主 Agent 随后 `Write`/`Edit`）；
   - 任一项命中 `delete`、`outsideWorkspace`、`isSymbolicLink` 或 `isSecurityConfig`，或项目 `deny`、或尚未开启任务执行态时，继续严格走既有总卡审批或硬拒逻辑。
3. **双引擎静态提示词同步（零修改 `tools/list` schema 保护 Prompt Cache）**：
   - 同步更新 `apps/zcode-cli/packages/core/src/runtime/helpers/runtime-reminders.ts`（含其引用的 Intent 提醒文本模块）与 `apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts`：
     - 明确已批准任务期间不改变任务背景/方案/范围的后续常规文件修改会经 `RequestDocEdit` / `zcode_request_doc_edit` 自动免弹放行；若任务背景或设计决策改变仍须先与用户对齐；
     - **新增审批前结构化摘要与不抢弹卡引导**：① 当用户提出新需求、纠正或小幅补充修改且尚未明确授权执行时，本轮仅停下来输出清晰结构化总结（优先用 Markdown 表格整理变更点、影响范围与最终方案；复杂 UI/状态/多维方案善用 `::visualize` 或 Mermaid）等待确认，严禁顺手在同轮抢弹审批卡；② 用户明确确认后发起 `RequestDocEdit` / `zcode_request_doc_edit` 或可写 `Agent` / `zcode_worker_dispatch` 弹审批卡前，必须先在同轮正文用 Markdown 表格（或适合时的 `::visualize`）清楚总结目标文件/Worker 分工、核心改动与验证计划，再调用工具，严禁零正文直接裸弹审批卡。

**Blocked by:** 无（与批次 B 票 04 文件完全互斥，可并行实施）

**Status:** done

验收标准：

- [ ] 讨论期首次调用 `RequestDocEdit` / `zcode_request_doc_edit` 仍强制弹出审批卡（0 静默写盘）
- [ ] 用户批准一次文件修改总卡或可写执行 Worker 派发（含原生 `Agent` 与 Antigravity 单条/批量 `zcode_worker_dispatch`）后，后续同 Intent 会话内（跨普通轮与后台续跑轮）再次申报工作区内非高危常规 `upsert` 修改时，不再弹出审批卡并直接返回 `approved`、写入本轮 `intentApprovedDocPaths` 放行 `Write`/`Edit`
- [ ] 即使已开启免重弹，只要申报包含 `delete`、工作区外路径（`outsideWorkspace`）、符号链接（`isSymbolicLink`）或安全/权限配置（`isSecurityConfig`），仍强制弹出审批卡；命中项目 `deny` 规则仍直接硬拒不放行
- [ ] 切模式（`Native ↔ Intent`）、会话回退（`branchGeneration` 变化）或用户拒绝审批卡后，免重弹状态立即清零，下次常规文件修改恢复弹总卡
- [ ] `RequestDocEdit` / `zcode_request_doc_edit` 的 `tools/list` schema 零变化；双引擎静态提示词同步落实「续跑免重弹边界」与「提修改不抢弹卡 + 正式弹卡前必先用 Markdown 表格 / `::visualize` 清晰总结」引导；Core 与 Adapters 既有回归测试补齐上述场景，CLI `contracts`/`core`/`adapters` 类型检查、Oxlint 与 `pnpm architecture:check --changed` 全部通过
