## 21. 改动范围

### 21.1 Config Discovery / Adapters

主要位置：

- `apps/zcode-cli/packages/adapters/src/config/project-config.adapter.ts`
- `apps/zcode-cli/packages/adapters/src/config/config-factory.ts`
- `apps/zcode-cli/packages/adapters/src/config/config-merger.ts`
- `apps/zcode-cli/packages/adapters/src/config/schema.ts`
- `apps/zcode-cli/packages/adapters/tests/config.test.ts`

改动：

- 取消“解析后直接删除 project hooks”的最终形态；
- 保留 candidate 声明、source path、baseDir、发现顺序和 diagnostics；
- 新增 immutable snapshot、declaration digest 和 bundle digest builder；
- canonical builder 逐项映射真实 schema：`command`、process `args`、command `async`/`shell`、归一 timeout/max output；
- `.passthrough()` 未知字段不进入 digest，且 Runtime 不得消费；
- `configuredEnabled` 与 declaration digest 分离，并保留 source-root / declaration / merged-runtime 三层 gate；
- 防止 candidate 在 admission 前混入 executable runtime hooks；
- 在产生当前诊断的 `loadProjectConfigFile()` 路径中，将 `config_project_hooks_ignored` 迁移为 pending/blocked diagnostics；`normalizeProjectConfig()` 继续只负责隔离 executable patch。

### 21.2 Contracts / Provenance

主要位置：

- `apps/zcode-cli/packages/contracts/src/hooks/index.ts`
- `apps/zcode-cli/packages/core/src/hooks/display-metadata.ts`
- Hook lifecycle / product projection contracts

改动：

- `HookSourceKind` 增加 `project`，`HookConfigSource.kind` 同步增加 `project`，并修改 `buildHookExecutionDescriptor()` 的 source 推导与 `clientVisible`；
- 增加 `reviewItemId`、declaration digest、bundle digest、workspace identity、trust/admission state、skip reason；
- 增加 Settings-centered review request/result schema；
- 扩展 lifecycle/projection，使 project Hook 对客户端可见；
- 复用现有 `HookRunStarted`、`HookRunCompleted`、`HookRunFailed`、`HookRunBlocked`，并为 untrusted/policy/revoked 建立稳定映射。

### 21.3 Trust Domain / Persistence

建议模块：

```text
apps/zcode-cli/packages/contracts/src/interfaces/workspace-hook-trust.port.ts
apps/zcode-cli/packages/adapters/src/security/workspace-hook-trust.adapter.ts
apps/zcode-cli/packages/core/src/hooks/workspace-hook-admission.ts
```

改动：

- per-declaration evaluate/grant persistent/revoke/list；
- 用户域原子 JSON store；
- schema version、损坏恢复、record migration 和有界 GC；
- workspace security revision `{coordinatorEpoch,counter}` 与内存 Trust/policy indexes；
- 宿主进程级 `WorkspaceHookTrustCoordinator`，持有 persistent index、policy snapshot 和 security revision；
- 接入 Phase 2 选定的 managed policy provider。

### 21.4 Runtime

主要位置：

- `apps/zcode-cli/packages/core/src/runtime/methods/hooks.ts`
- `apps/zcode-cli/packages/core/src/runtime/methods/turn.ts`
- `apps/zcode-cli/packages/core/src/runtime/methods/resume.ts`
- `apps/zcode-cli/packages/core/src/hooks/configured-runner-input.ts`
- `apps/zcode-cli/packages/core/src/hooks/runner.ts`
- Hook registry/executor/session runtime 构建链路

改动：

- 在共享 `runSessionStartHooks(source, ...)` 前置路径接入 activation admission，覆盖 startup、resume 及未来 clear/compact；
- `turn.ts` 与 `resume.ts` 不再各自承担唯一安全边界；
- 从 immutable snapshot 中逐条激活 admitted callbacks；
- 每次 project Hook execution 前走 O(1) security revision fast path；revision mismatch 时只用内存 index 重新 evaluate；
- async/background runner 必须在创建 fire-and-forget dispatch 之前通过 gate，未 admitted 时不能创建 Promise、进程或后台生命周期；
- blocked project Hook 产生明确 lifecycle/status；
- 活跃 snapshot、partial admission 与 reload 语义；
- 已启动 async/background Hook 与 revoke 的“不强杀”边界；
- admission activation 只等待 Trust store bootstrap；turn `AbortSignal` 不参与人工 review，review flow 按显式命令、deadline 与 Runtime lifecycle 独立收敛。

### 21.5 Protocol / Bootstrap

主要位置：

- `packages/shared/src/zcode-protocol-v4/transport.ts`
- `packages/shared/src/zcode-protocol-v4/snapshot.ts`
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/interaction-broker.ts`
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/interaction-registry.ts`
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server-operations.ts`
- `packages/shared/src/zcode-protocol-v4/command.ts` 或实际 owner-command schema
- conversation projection/delta/snapshot contracts
- 对应 protocol contracts/method registry

改动：

- 在 V4 `hostCapabilities` 增加 `workspaceHookReview: boolean`，在 `clientHello` 增加 `capabilities.workspaceHookReviewUi`；
- 增加独立 `workspaceHookReview` pending interaction kind/payload，不复用 permission/userInput/askUserQuestion；
- registry 对该 kind 永久禁用 AskUserQuestion auto-resolution；
- 调用 broker 时显式传 `WORKSPACE_HOOK_REVIEW_TIMEOUT_MS`；timeout 只使当前 immutable request 过期；
- conversation continuous snapshot/delta 与 replayable snapshot 都投影 review/admission 状态；
- renderer 本地导航与 Trust decision 分离；dismiss 不调用 resolve/cancel；
- workspace/bundle/reviewItem 关联与响应校验；
- Host domain capability 缺失或安全 timeout 时 fail closed；transient attachment disconnect 通过 reannounce/snapshot 恢复；
- owner/lease/stale-run review response command 与 remote/headless 结果传播；
- `prompt-turn.ts` 不观察 review 事件；committed `TurnStarted` 继续作为普通 prompt request authority；review flow 由用户主动通过 `requestWorkspaceHookReview` 命令按需打开；
- `conversationSnapshotSchema` 新增 additive 字段 `workspaceHookAdmission`（`default: null`），以及新事件 `WorkspaceHookAdmissionUpdated`。

### 21.6 Services / Desktop Host

主要位置：

- `packages/services/src/zcode-agent/zcodeAgentService.ts`
- `packages/services/src/hooks/hooksService.ts`
- Desktop main ↔ renderer request/event bridge
- task realtime owner/lease/stale-run route
- mobile replayable attachment / projection bridge
- `packages/ui/src/lib/settingsNavigation.ts`
- tab/settings store navigation integration

改动：

- renderer 的提示条通过现有 settings intent 本地导航到 `设置 → 钩子 → 工作区`；
- 页面打开、关闭与提示条 dismiss 都不作为 Trust decision；
- 提供逐条 effective trust state；
- 提供 `trust_selected`、revoke、toggle 与无 session workspace pretrust API；
- settings 操作与等待中的 Runtime request 同步；
- 多窗口 request 去重与状态广播；
- 对不可安全回写的 source 返回 `editable=false`；
- Settings mutation 使用原子写，并在 review mutation lock 内触发 generation supersede/rebuild；
- 对齐 `hooks.enabled` 默认语义，删除 Settings 与 Runtime 的双重解释；
- prompt-capable v4 command 的 request authority 只有 committed `TurnStarted`；prompt 不阻塞等待审核，继续使用默认 protocol timeout；
- 监听 Process Manager 的 current-runtime `unavailable` 生命周期，立即 identity-guarded invalidation service active client 和 runtime-scoped sync/cache。

### 21.7 UI

主要位置：

- `packages/ui/src/store/hooksStore.ts`
- `packages/ui/src/settings/HooksSection.tsx`
- `packages/ui/src/settings/HooksList.tsx`
- `packages/ui/src/settings/useWorkspaceHookInlineTrust.ts`
- `packages/ui/src/v4/composer/useDraftSessionPrewarm.ts`

改动：

- 不新增任务页独立 Trust Dialog；
- 在 `SessionPane` 的 `conversationBottomDock` 新增 `WorkspaceHookPendingBanner` 常驻提示条（`role="status"`、border/bg-surface、主操作[去审核]+次操作[忽略]），显示条件为 `snapshot.workspaceHookAdmission?.pendingCount > 0` 且未被忽略；
- [去审核] = `setPendingSettingsSectionIntent("hooks")` + `openSettingsTab()` + 经 `findWorkspaceHookCommandBinding` 发送 `requestWorkspaceHookReview` 命令；
- [忽略] = renderer 本地 dismiss，key 为 `sessionId + bundleDigest`；bundle 变化后提示条重新出现；
- 删除 `V4InteractionDialogs.tsx` 的强制跳转（`presentedWorkspaceHookReviewInteractions` Set + `setPendingSettingsSectionIntent/openSettingsTab`）；保留 store connect/upsert/clear；
- `chatLoadingVisibility.ts`：`workspaceHookReview` 不再是 chat-loading blocker；
- `SessionPane` 的 `blockingInteractionId` 推导必须排除 `workspaceHookReview`；
- 删除独立 settings review panel、批量选择与状态徽章；
- 未信任行只在有效运行开关左侧显示逐条 `信任`；无 session 时走 workspace Agent pretrust RPC；
- 未信任开关显示关闭且锁定，不改写原始配置；信任成功后按真实 configured 状态恢复；
- 祖先 `zcode.json`、上游 `.zcode/config.json`、显式 projectConfigPath 等不可安全回写来源显示只读 toggle 与 `Open source config`；
- `.agents/.claude` compatibility rows 保持 disabled/read-only，且不进入 Trust snapshot；
- draft pending/invalidation、policy deny、execution status 和 provenance；
- Desktop 与手机 Web 均实现响应式审核 UI，复用现有设置页 design tokens，避免独立视觉系统。

### 21.8 CLI

主要位置：

- `apps/zcode-cli/packages/cli/src/*`

改动：

- status/review/grant/revoke 命令；
- declaration digest 与 guarded `--all-current`；该 CLI 能力不扩展 review decision schema；
- TTY 与 non-TTY 行为；
- structured diagnostics/JSON output；
- 无 Trust 时 fail-closed skip；
- 明确显示 startup/resume 等 source 与 blocked reason。

### 21.9 Docs / Security

改动：

- 更新 `docs/security/deep-link-project-trust-boundary.md`、`docs/web-remote-control/web-remote-control-architecture.md`、`docs/web-remote-control/task-realtime-sync.md` 与 task command queue 文档；
- 用户文档解释 configured、Trust、effective 的区别；
- 说明唯一 UI 入口是 `设置 → 钩子 → 工作区`；
- CLI automation 示例；
- 安全限制、脚本内容不进入 digest、unknown extension fields 不被 Runtime 消费的说明。

---

## 22. 兼容性与迁移

### 22.1 默认行为

升级后，没有 Trust Record 的 workspace 项目 Hook 仍不执行。因此相对当前版本不存在静默扩大执行权限。

### 22.2 Project Hook diagnostic migration

Phase 1 已在 `loadProjectConfigFile()` 检测到合法 project hooks 时生成 `config_project_hooks_pending_trust`，同时保留 candidate side-channel；`normalizeProjectConfig()` 仍只负责从 executable patch 中剥离 hooks。后续 admission 阶段继续在前者/Trust evaluation 中细分 blocked diagnostics，不把安全归因放进 normalize 阶段。

迁移状态与后续建议：

- discovery 成功且尚未判定：`config_project_hooks_pending_trust`（Phase 1 已启用）；
- 用户/无 Host block：`config_project_hooks_blocked_untrusted`；
- policy block：`config_project_hooks_blocked_policy`；
- 旧 code 可以短期保留 alias，日志/telemetry 逐步迁移。

### 22.3 Trust store 首次创建与保留

- 没有文件等价于空 store；
- 不从现有 Hooks enabled 设置推断 Trust；
- 不从最近打开 workspace 历史推断 Trust；
- 不自动迁移任何 project 为 trusted；
- stale/orphaned records 可为审计短期保留，但必须有有界 GC/compaction，且具体阈值在实现前固化。

### 22.4 旧 Host / 旧 CLI

- Host domain capability 扩展 V4 hello 的 `hostCapabilities.workspaceHookReview`；client UI capability 扩展 `clientHello.capabilities.workspaceHookReviewUi`；
- 新 Runtime + capability false/缺失的旧 Host：project Hook blocked，并输出 `workspace_hooks_require_trust_capable_host`；
- 新 Runtime 不发送未知 reverse method 来依赖 `-32601` 探测支持；
- 旧 Runtime + 新 Host：沿用旧 Runtime 的 hard block，不显示虚假 trusted；
- CLI/Headless 若没有交互 capability，只能使用预先建立的精确 persistent Trust，否则 fail closed skip；
- 旧 mobile/desktop attachment 不回答 review；同 Runtime 可等待其他 capable attachment 或安全 timeout。

---

## 23. 可观测性与诊断

### 23.1 Reason codes

权威稳定 code（必须与 contracts schema 同步）：

```text
workspace_hooks_no_enabled_hooks
workspace_hooks_not_applicable
workspace_hooks_pending_trust
workspace_hooks_trusted_persistent
workspace_hooks_blocked_untrusted
workspace_hooks_blocked_by_policy
workspace_hooks_policy_requires_pretrust
workspace_hook_declaration_changed
workspace_hooks_bundle_changed
workspace_hooks_require_trust_capable_host
workspace_hooks_interaction_timeout
workspace_hooks_trust_store_corrupt
workspace_hooks_snapshot_mismatch
workspace_hooks_review_superseded
workspace_hooks_config_write_failed
workspace_hooks_config_unreadable
workspace_hooks_config_rebuild_failed
workspace_hooks_revoked
workspace_hooks_unknown_execution_field
workspace_hooks_feature_disabled
workspace_hook_script_unavailable
```

### 23.2 Hook lifecycle / Product projection

执行状态复用现有 Hook lifecycle：

```text
HookRunStarted
HookRunCompleted
HookRunFailed
HookRunBlocked
```

要求：

- project source 必须在 `display-metadata.ts` / projection 的 `clientVisible` 判定中显式可见；
- `skipped_untrusted`、`skipped_policy`、`skipped_revoked` 映射为 `HookRunBlocked` + 稳定 reason code，而不是伪装成 `HookRunFailed`；
- state/admission/reason 使用 §10.2 的唯一映射表；
- 未通过 async gate 的 Hook 只产生 blocked lifecycle，不产生 started/background-dispatch；
- `hookInvocationId` / `hookRunId` 沿用现有关联模型；
- user/plugin/internal Hook 的现有 projection 行为保持不变。

### 23.3 日志安全

- 可记录 event、source path、digest 前缀、decision、reason code；
- 默认不要把完整 command/args 或其中疑似 token、URL query、header、credential 的片段上报 telemetry；
- 持久 Trust 写入、revoke、policy deny 应有 audit-friendly 本地日志；
- telemetry 不上传完整 workspace path，除非符合现有隐私规范。

### 23.4 Metrics

可选指标：

- declaration pending -> persistent Trust 转化；
- stale declaration digest 次数；
- headless blocked 次数；
- Host unsupported 次数；
- 设置页离开、interaction timeout 与 Trust 转化；
- project Hook executed/skipped/failed；
- startup/resume blocked 分布；
- async Hook 在 dispatch 前被 gate 拦截次数；
- review generation superseded/config rebuild failure 次数；
- desktop continuous 与 mobile replayable 的 pending restore/decision 分布；
- stale-run/old-generation response 拒绝次数。

所有指标必须使用匿名/聚合字段，不上传完整 Hook 命令。

---

## 24. 测试矩阵

### 24.1 Config / Digest / Settings Alignment

| ID    | 场景                                                                                                                           | 预期                                                                                                                                                     |
| ----- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CFG01 | command Hook                                                                                                                   | 生成 project candidate、declaration digest 和 bundle digest，不进入 executable hooks                                                                     |
| CFG02 | process Hook                                                                                                                   | `command` 为 executable，`args` 保序进入 digest；无独立 `process` 字段                                                                                   |
| CFG03 | command `async` 变化                                                                                                           | declaration digest 变化                                                                                                                                  |
| CFG04 | command `shell` 在 undefined/true/string 间变化                                                                                | declaration digest 变化                                                                                                                                  |
| CFG05 | `{timeout:30}` 与 `{timeoutMs:30000}`                                                                                          | resolver 结果相同时 declaration digest 相同                                                                                                              |
| CFG06 | effective timeout 改变                                                                                                         | declaration digest 变化                                                                                                                                  |
| CFG07 | root `timeoutMs` / `maxOutputBytes` 改变                                                                                       | effective declaration 与 bundle digest 按归一结果变化                                                                                                    |
| CFG08 | command/matcher/event/source identity/order 变化                                                                               | 对应 declaration digest 变化                                                                                                                             |
| CFG09 | 仅 `statusMessage` 变化                                                                                                        | declaration digest 不变                                                                                                                                  |
| CFG10 | `.passthrough()` unknown 字段变化                                                                                              | digest 不变；Runtime 不消费该字段                                                                                                                        |
| CFG11 | 新增 Runtime 消费字段但 canonical schema 未更新                                                                                | exhaustive test 失败，禁止发布                                                                                                                           |
| CFG12 | source-root / declaration / merged-runtime enabled 组合                                                                        | `configuredEnabled` 与 Runtime 真实语义一致                                                                                                              |
| CFG13 | 仅 configured gates 变化                                                                                                       | declaration digest 不变，bundle digest 变化                                                                                                              |
| CFG14 | Settings `hooks.enabled` 缺省                                                                                                  | 与 Runtime `enabled !== false` 的权威 resolver 一致                                                                                                      |
| CFG15 | root 与 cwd 多配置文件                                                                                                         | source 顺序、provenance 与 digest 稳定                                                                                                                   |
| CFG16 | 祖先 `zcode.json` / 上游 `.zcode/config.json`                                                                                  | 进入 snapshot；Settings row `editable=false`                                                                                                             |
| CFG17 | `.claude/.agents` compatibility Hook                                                                                           | disabled/read-only，不进入 Trust snapshot/pending count                                                                                                  |
| CFG18 | 非 Git workspace                                                                                                               | 只扫描 cwd，不纳入父目录                                                                                                                                 |
| CFG19 | JSON 空白/key 排列变化                                                                                                         | digest 不变                                                                                                                                              |
| CFG20 | 无效 schema                                                                                                                    | 不创建 executable snapshot，诊断并 fail closed                                                                                                           |
| CFG21 | symlink/用户自建 worktree                                                                                                      | 遵循 identity/source 规则，不扩大 Trust                                                                                                                  |
| CFG26 | 受管 worktree，源仓库已信任同一份已提交声明                                                                                    | Trust identity 归一为源仓库并直接命中，无需重新审核（D23）                                                                                               |
| CFG27 | 受管 worktree 的反向链接缺失、指向其他 checkout 或经 symlink 逃出                                                              | 校验失败，Trust identity 退回 worktree 路径，不继承                                                                                                      |
| CFG28 | 在 worktree 中撤销 Trust                                                                                                       | 源仓库与其他 worktree 同时失效，各 runtime 的 Security Revision 提升                                                                                     |
| CFG29 | 源仓库有未提交的 Hook 修改                                                                                                     | worktree 中只有未包含该修改的那一条回到 pending                                                                                                          |
| CFG22 | explicit `projectConfigPath`                                                                                                   | 标记显式来源并进入 digest                                                                                                                                |
| CFG23 | Settings atomic write success                                                                                                  | temp + flush/close + rename 后 watcher 只看到完整 JSON                                                                                                   |
| CFG24 | Settings atomic write failure                                                                                                  | 原文件保持可解析；不安装新 review generation                                                                                                             |
| CFG25 | project candidate admitted 后合并                                                                                              | 按原 scope/discovery/matcher provenance 插回，不简单 append                                                                                              |
| CFG30 | 已信任 `bash ./x.sh`、`./x.sh`（command 写法仅 macOS / Linux）或 process `node` + `x.js`，只改脚本内容                         | declaration digest 变化，该条回到 `stale_digest`；重新信任后恢复（D24）                                                                                  |
| CFG31 | 只改非入口参数指向的数据文件                                                                                                   | digest 不变，Trust 保持                                                                                                                                  |
| CFG32 | 管道、`&&`、`cd` 前缀、引号、解释器启动选项、`npx`、自定义 shell                                                               | 不识别入口；digest 与修订前逐字节相同，不新增阻断                                                                                                        |
| CFG33 | 入口含 `..`、绝对路径或裸名字                                                                                                  | 不识别入口                                                                                                                                               |
| CFG34 | process `${ZCODE_PROJECT_DIR}/x.sh`、command `"$ZCODE_PROJECT_DIR"/x.sh`（仅 macOS / Linux）；command 未加引号或 `${VAR}` 写法 | 前两者识别入口，按相对 cwd 处理；后者不识别                                                                                                              |
| CFG35 | 入口不存在                                                                                                                     | 状态 `missing`；admission blocked(`workspace_hook_script_unavailable`)，不计入 pending；设置页不显示“信任”；Review/Settings/CLI 授权整体拒绝，不写 store |
| CFG36 | 入口为目录、FIFO、超大文件、读取出错或超时                                                                                     | 状态 `unverifiable`，行为同 CFG35；不阻塞 discovery                                                                                                      |
| CFG38 | 入口原本不存在，之后被创建                                                                                                     | 下一次 discovery 按实际内容生成新 digest，该条变为 pending，由用户首次信任                                                                               |
| CFG39 | 已信任的入口被删除或变为不可读                                                                                                 | 下一次 discovery 为入口不可用，即使旧 record 存在也不放行                                                                                                |
| CFG40 | Windows 上的 command 声明；Windows 上无扩展名的 process 直接执行；解释器后无扩展名的裸名字（`node inspect x.js`）              | 不识别入口，digest 与修订前相同，声明级信任                                                                                                              |
| CFG37 | Settings、CLI Runtime、toggle 重建、CLI trust 计算同一声明                                                                     | `scriptEntry` 与 digest 一致（D20 parity）                                                                                                               |

### 24.2 Review Generation / Trust Evaluation

| ID   | 场景                                                            | 预期                                                                                                                                     |
| ---- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| TR01 | 无记录、capable Host                                            | 创建 reviewFlow generation 1，并投影 Settings review                                                                                     |
| TR02 | 单条 Trust                                                      | 仅目标 declaration 写 record；其他行 pending                                                                                             |
| TR03 | 多条 pending，信任其中一条                                      | 只提交显式 `reviewItemIds`；不得隐式授权其他行                                                                                           |
| TR04 | 应用重启后 resume                                               | persistent record 可命中；旧 interaction 无效                                                                                            |
| TR05 | child Runtime                                                   | 按自身 workspace identity/declaration digest 重新 evaluate                                                                               |
| TR06 | 无 task/session 的 Settings pretrust                            | Agent 重验 canonical snapshot 后逐条落盘；不创建隐藏 task                                                                                |
| TR07 | 关闭设置或 dismiss                                              | 不写用户决定；未 admitted Hook 保持 pending 并在 dispatch 时跳过                                                                         |
| TR08 | Dismiss / desktop reload                                        | request 保持 pending，不写 record                                                                                                        |
| TR09 | mobile attachment disconnect/reconnect                          | deadline 不重置；从 replayable snapshot 恢复同一 generation                                                                              |
| TR10 | 安全 timeout                                                    | immutable request 过期；Trust 与 pending admission 均不变                                                                                |
| TR11 | toggle disable pending item                                     | 原子写；旧 generation superseded；新 snapshot 不执行该 item                                                                              |
| TR12 | toggle enable untrusted item                                    | 新 generation 出现 pending item                                                                                                          |
| TR13 | toggle 后旧 Trust response 到达                                 | 返回 `workspace_hooks_review_superseded`，不写 record                                                                                    |
| TR14 | toggle write 成功、rebuild 失败                                 | project Hook fail closed；发布 config rebuild error                                                                                      |
| TR15 | Trust 与 toggle 并发                                            | flow lock 串行化；只有当前 generation 的首次有效 commit 生效                                                                             |
| TR16 | 一个 declaration 变化                                           | 仅该行 `stale_digest/admission=pending`；其他 record 命中                                                                                |
| TR17 | revoke                                                          | 状态 `revoked/admission=pending`，不写负向用户决定                                                                                       |
| TR18 | workspace identity 改变、digest 相同                            | 不命中                                                                                                                                   |
| TR19 | managed deny + records                                          | blocked_policy，所有授权操作 disabled                                                                                                    |
| TR20 | `allow_trusted_only` + existing record                          | persistent record 可运行                                                                                                                 |
| TR21 | `allow_trusted_only` + no record                                | blocked_policy；新建 Trust disabled                                                                                                      |
| TR22 | Trust store 损坏                                                | fail closed，有诊断，不阻止 workspace 基本使用                                                                                           |
| TR23 | response session/workspace/generation 不匹配                    | 拒绝，不写 record                                                                                                                        |
| TR24 | stale/orphan record GC                                          | 不删除 current/active record；store 有界                                                                                                 |
| TR25 | response 的 bundle digest 与当前 admission snapshot 不一致      | `workspace_hooks_snapshot_mismatch`，不写 record（授权不得经 replaceSnapshot 落到新 bundle；D5 watcher 前置防线）                        |
| TR26 | review pending 期间 policy 收紧为 deny/allow_trusted_only       | grant 显式拒绝 `workspace_hooks_blocked_by_policy`，不得误报 trust_store_corrupt                                                         |
| TR27 | toggle 时 mutation 前置校验失败（bundle 已变/discovery 读败）   | 透传 `workspace_hooks_snapshot_mismatch`，不得误报 `config_write_failed`；telemetry 带 errorMessage                                      |
| TR28 | 活跃 session 的 immutable snapshot 无法审核当前 Settings bundle | 仅对 require-capable-host/snapshot-mismatch/bundle-changed 转入 workspace pretrust；Agent 重验 exact digest，当前 session 不热加载新声明 |

### 24.3 Runtime / Security Revision / TOCTOU

| ID   | 场景                                              | 预期                                                                                                               |
| ---- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| RT01 | startup SessionStart project Hook                 | admission 完成前绝不执行                                                                                           |
| RT02 | resume SessionStart，含 matcher resume            | 共享 guard；未 Trust 不执行                                                                                        |
| RT03 | future clear/compact 接入共享方法                 | 自动继承 guard                                                                                                     |
| RT04 | review 后普通磁盘变化                             | 只执行已 admitted immutable snapshot，不重读 B                                                                     |
| RT05 | 审核中受控 toggle                                 | 只能等待/执行新 generation snapshot                                                                                |
| RT06 | partial Trust                                     | 只激活 admitted project Hook；其余逐条产生 HookRunBlocked                                                          |
| RT07 | project blocked + user/plugin/internal            | 非 project Hook 相对顺序保持                                                                                       |
| RT08 | project source descriptor                         | `HookConfigSource.kind=project`，clientVisible=true                                                                |
| RT09 | revoke 后下一 event                               | security revision 变化，目标 `skipped_revoked`                                                                     |
| RT10 | policy revision 变化                              | security revision 变化，下一 gate 重新 evaluate                                                                    |
| RT11 | revision fast path                                | 不读文件/网络、不 discovery、不重算 bundle；O(1) membership check                                                  |
| RT12 | revision mismatch                                 | 只查询宿主内存 Trust/policy index                                                                                  |
| RT13 | async 未通过 gate                                 | 不创建 background Promise/进程，只产生 HookRunBlocked                                                              |
| RT14 | async 通过后 revoke                               | 已启动进程不强杀；后续 dispatch blocked                                                                            |
| RT15 | draft prewarm                                     | 不自动打开审核、不运行 project Hook                                                                                |
| RT16 | snapshot/request mapping 不一致                   | fail closed，禁止批准 A 执行 B                                                                                     |
| RT17 | child 使用不同 workspace identity                 | 不复用父 Runtime evaluation cache，重新判定                                                                        |
| RT18 | Coordinator process epoch 变化                    | 所有旧 runtime evaluation cache 无效                                                                               |
| RT19 | 25 秒内无 committed `TurnStarted`                 | 单一 latch 进入 timeout/uncertain、请求 abort、RPC 立即 fail closed（普通 turn 语义，不再有 ReviewRequested 分支） |
| RT20 | dispatch 遇到 pending declaration                 | 发出 `HookRunBlocked`，turn 继续，不创建 review flow                                                               |
| RT21 | review deadline 到期                              | immutable request 过期；pending admission 与 Trust store 均不变                                                    |
| RT22 | 当前行 Trust 成功                                 | record 只影响后续自然 Hook event                                                                                   |
| RT23 | turn 收到 abort                                   | 结束当前 turn，不生成任何 Trust decision                                                                           |
| RT24 | 新 generation + 旧 settled 迟到                   | 旧 interaction 不结束、缩短或延长新 generation                                                                     |
| RT25 | Runtime 在 pending 时重启                         | 提示条/review 清除，新 flow 可从 generation 1 接管；旧 input 正常执行完毕或 discarded                              |
| RT26 | queued input 在 pending 时                        | turn 立即执行，queue item 在 `TurnStarted` commit 后正常移除                                                       |
| RT27 | cold resume 发送 prompt                           | turn 立即执行，pending hook 跳过，提示条出现                                                                       |
| RT28 | timeout 与迟到 TurnStarted projection commit 竞态 | 共用单一不可逆 latch；首个终态胜出，迟到 commit/timeout 都是 no-op                                                 |
| RT29 | queue authority timeout / commit 状态不确定       | reservation 保持 promoting；禁止 release、自动重放或生成第二次 promotion                                           |
| RT30 | 同 flow、同 generation、不同 interaction          | projection 与 renderer store 都忽略冲突事件，不替换当前 authority                                                  |
| RT31 | review notification 与 projection commit 乱序     | 按 canonical `sequenceNumber` 收敛；Settled/Resumed 不被迟到 Requested 反转                                        |
| RT32 | 会话中替换已信任 Hook 的入口脚本                  | 下一次 dispatch 复核不同，`HookRunBlocked(workspace_hook_declaration_changed)`，不创建进程                         |
| RT33 | 入口复核通过                                      | 实际 argv、cwd、shell 与修订前相同；按原 timeoutMs 执行                                                            |
| RT34 | 复核等待期间 revoke 或 policy 收紧                | 复核返回后重验 admission，阻断                                                                                     |
| RT35 | 复核期间取消或超时                                | `HookRunBlocked(workspace_hook_script_unavailable)`，不创建进程，迟到结果被忽略                                    |
| RT36 | 会话中删除已信任的入口或使其不可读                | 下一次 dispatch `HookRunBlocked(workspace_hook_script_unavailable)`，不创建进程                                    |
| RT37 | 无 `scriptEntry` 的项目 Hook 及 user/plugin Hook  | 不复核，行为与修订前相同                                                                                           |

### 24.4 Protocol / Desktop Continuous

| ID   | 场景                                           | 预期                                                                             |
| ---- | ---------------------------------------------- | -------------------------------------------------------------------------------- |
| PD01 | Host domain capability true                    | 可创建 domain request 与 projection                                              |
| PD02 | Host domain capability false/缺失              | 不发未知 method；project Hook blocked                                            |
| PD03 | desktop capable attachment                     | continuous projection 更新提示条；只有用户点击才打开 Hooks Settings              |
| PD04 | desktop renderer reload                        | Runtime request 保持；重连后恢复同一 generation                                  |
| PD05 | `workspaceHookReview` kind                     | 不伪装 permission/userInput/askUserQuestion                                      |
| PD06 | 超过 AskUserQuestion 300 秒                    | 不 auto-accept；直到独立 deadline                                                |
| PD07 | 离开 Hooks Settings                            | 不 resolve Trust；pending admission 保持                                         |
| PD08 | 提示条 dismiss                                 | 只更新 renderer 本地隐藏状态，不调用 decision API                                |
| PD09 | client body 伪造 clientMode                    | 忽略/拒绝；使用 connection context                                               |
| PD10 | Zod schema                                     | request/projection/decision/command runtime validation 全覆盖                    |
| PD11 | prompt 触发 pending Hook                       | turn 立即执行；review flow 仍需用户显式请求                                      |
| PD12 | current Runtime unavailable                    | service active client 立即失效；下一命令不得命中 disposed client                 |
| PD13 | 任意普通 RPC 卡死                              | 使用默认 protocol watchdog；不因 Workspace Hook review 全局放宽                  |
| PD14 | Runtime 重启后旧 review + 新 flow generation 1 | SessionResumed 清旧 projection；新 flow 接管 renderer store                      |
| PD15 | cold-resume 首条 prompt 遇到 pending Hook      | prompt 立即执行，pending hook 跳过，提示条出现                                   |
| PD16 | request watchdog 先于 projection commit 结束   | command 保持 failed/uncertain；迟到 commit 不得把终态翻回 accepted               |
| PD17 | 不同 flow Requested 未经过 SessionResumed      | 视为 stale/error event；不能覆盖当前 canonical review authority                  |
| PD18 | renderer command client 换代                   | 旧 disconnect/effect 不得清除或覆盖新 binding；Settings 不得复用 disposed client |

### 24.5 Mobile Web Replayable / Owner Route

| ID   | 场景                               | 预期                                                          |
| ---- | ---------------------------------- | ------------------------------------------------------------- |
| PR01 | mobile capable attachment          | 从 conversation snapshot 恢复 pending review                  |
| PR02 | gap/resync                         | 完整 snapshot apply 后恢复权威 generation，不 merge stale row |
| PR03 | mobile refresh                     | 不创建独立 Runtime/Host，不解析为 blocked                     |
| PR04 | desktop/mobile 同时 decision       | owner route 只接受当前 generation 第一次有效响应              |
| PR05 | stale runId / wrong task/workspace | owner/lease 拒绝                                              |
| PR06 | remote workspace route             | 全程携带 workspaceIdentity + remoteSessionId                  |
| PR07 | mobile decision ACK 不明           | query command status；不自动重发敏感 payload                  |
| PR08 | Runtime logEpoch/进程更换          | 旧 decision 不重放；resume 创建新 review                      |
| PR09 | old mobile client                  | 不回答 review；其他 capable client 或 deadline 处理           |
| PR10 | mobile gap                         | 不暂停 desktop continuous sibling                             |
| PR11 | blocking projection                | 不被普通 owner-only 内容过滤吞掉                              |
| PR12 | relay/main inspection              | 不持有 Trust/review snapshot 业务状态                         |

### 24.6 CLI / Headless

| ID    | 场景                                | 预期                                                      |
| ----- | ----------------------------------- | --------------------------------------------------------- |
| CLI01 | non-TTY 首次运行                    | pending Hook skipped，输出 bundle/declaration digest 指引 |
| CLI02 | status --json                       | 输出 identity、bundle、items、state、reason code          |
| CLI03 | grant 精确 digest                   | 后续仅该 declaration 命中                                 |
| CLI04 | TTY index 选择 + digest 校验        | index 仅作选择器，最终校验 digest                         |
| CLI05 | all-current + 正确 bundle           | 为当前 configured items 分别写精确 persistent records     |
| CLI06 | all-current + stale bundle          | 拒绝，不写 record                                         |
| CLI07 | revoke exact/all                    | 删除目标 records并提升 security revision                  |
| CLI08 | remote identity 缺失 / 环境变量旁路 | fail closed                                               |
| CLI09 | resume 且无 persistent Trust        | Hook skipped；不会创建其他授权状态                        |

### 24.7 Deep Link Regression

| ID    | 场景                             | 预期                                    |
| ----- | -------------------------------- | --------------------------------------- |
| SEC01 | deep link 打开恶意目录           | open confirmation 保留；Hook 仍需 Trust |
| SEC02 | 确认打开但未 dispatch            | 不执行、不自动打开审核                  |
| SEC03 | 首次 dispatch 未建立 Trust       | Hook 不执行，任务继续                   |
| SEC04 | UNC/network deep link            | filesystem probe 前拒绝                 |
| SEC05 | Host domain capability false     | fail closed                             |
| SEC06 | deep link 后 resume              | 仍经过 shared admission guard           |
| SEC07 | deep link + mobile remote attach | 不绕过 identity/replayable/owner route  |

## 25. 分阶段实施计划

### Phase 0：Contracts 与安全测试先行

- 固化 source kind、snapshot、两层 digest、state/admission/reason 映射；
- 固化 reviewFlow/generation/supersede、Host/Client capability、continuous/replayable projection 与 owner response schema；
- 真实 Hook schema exhaustive lock；
- 增加 startup/resume/async/auto-resolution/replayable/toggle race 的先红安全测试；
- 为当前 hard block 建立 golden tests。

**退出条件：** schema exhaustive、startup+resume、AskUserQuestion 隔离、旧 generation 不写 Trust、mobile replayable 不绕过 owner route 的测试均存在；project candidate 仍不可执行。

#### Phase 0 实现记录（2026-08-06）

已完成：

- 新增 `workspace-hook-trust` contracts，固化 trust state、admission class、reason code、两层 digest 输入与 immutable bundle snapshot；
- 以当前 Adapter 的真实 Hook Zod schema 建立 exhaustive field manifest/golden test，新增执行字段时必须显式更新 Trust canonicalization；
- V4 protocol 新增独立 `workspaceHookReview` request/decision/response target contracts，并固化 reviewFlow、generation、interaction、workspace/session/run 与 review item 子集校验；
- V4 Host/Client capability 采用“wire optional，missing = false”的向后兼容策略；当前 Host/UI 不宣告 `true`，避免 production admission/UI 尚未接通时产生虚假支持；
- Desktop continuous delta 与 Mobile replayable snapshot 使用同一 pending interaction schema；该 kind 禁止携带 AskUserQuestion `autoResolution`；
- interaction registry 新增 `workspaceHookReview` kind，禁止继承或注入 AskUserQuestion 60/300 秒倒计时；
- task realtime owner command 新增 `respond_workspace_hook_review`，复用 `commandRequestId + workspaceKey + taskId + runId` 的既有 owner/lease/stale-run envelope；本阶段只固化 schema，实际 handler 留到 Phase 5；
- Hook lifecycle provenance 接受 `sourceKind=project` 且保持 client-visible；Settings 审核 UI 尚未接通，因此现有通用 Dialog、通知与 session permission/userInput 徽标均不得降级呈现该 request；
- startup、resume、async project Hook hard-block golden tests 已建立；Phase 0 当时的实现仍由 `normalizeProjectConfig()` 剥离 project hooks，尚未保留 candidate，也未生成 executable callback。Phase 1 已在不改变 executable hard block 的前提下补充隔离 candidate/snapshot side-channel。

Phase 0 安全结论：

- project Hook 继续 default deny，当前行为与修复前基线相比没有扩大执行面；
- 旧 Host/Client、缺失 capability、未知 generation、remote identity 不完整均 fail closed；
- 本阶段不得被解释为“用户已经可以 Trust workspace Hook”；真实 discovery candidate、Trust store、Settings UI、Runtime admission 与 response handler 仍分别属于后续 Phase。

### Phase 1：Discovery Snapshot、Digest 与 Settings 对齐

- 保留 project Hook candidates；
- 实现 versioned digests 与 immutable provenance；
- 复用 timeout/max-output resolver；
- 将 Runtime discovery resolver 作为 Settings configured state 权威来源；
- `.agents/.claude` compatibility rows 与 Trust snapshot 隔离；
- `.zcode/config.json` 原子 mutation primitive。

**退出条件：** Settings 与 Runtime 对 `hooks.enabled` 默认值、source、editable、configured gates 完全一致；unknown passthrough 不被 Runtime 消费；项目 Hook 仍不执行。

#### Phase 1 实现记录（2026-08-06）

已完成：

- 新增 Node-only `@zcode/shared/workspace-hook-discovery` subpath，CLI Adapter 与 Settings Service 共用配置路径发现、Hook schema、configured gate、timeout/max-output 归一与 digest/snapshot builder；主 `@zcode/shared` browser-safe 入口不导出 Node-only 实现；
- 自动发现继续遵循现有 root-to-cwd 语义，支持 `zcode.json`、`.zcode/config.json` 与末尾追加的显式 `projectConfigPath`；非 Git workspace 只扫描 cwd，不自行扩大父目录发现范围；
- `loadProjectConfigFile()` 将合法 project Hook 声明保存在独立 `hookCandidate` 通道，并产生 `config_project_hooks_pending_trust`；`normalizeProjectConfig()` 继续从 executable patch 剥离 `hooks`，candidate 不进入 `mergeConfigs()`、configured runner 或 callback construction；
- 实现 versioned `hookDeclarationDigest` 与 `bundleDigest`：declaration digest 覆盖 source identity/order、event、matcher/order、command/process args、command async/shell、resolved timeout 与 max output；`statusMessage`、unknown passthrough 和 configured gates 不进入 declaration digest；configured gates 与 source root 原始值进入 bundle digest；
- snapshot 通过 contracts schema 二次校验并深冻结；JSON 空白与 key 排列不影响 digest，`timeout`/`timeoutMs` 经相同 resolver 归一后语义等价；
- configured gate 固化为 `sourceRootEnabled = source.enabled !== false`、`declarationEnabled = hook.enabled !== false`、`runtimeHooksEnabled = merged hooks.enabled === true`，三者共同决定 `configuredEnabled`；仅 gate 变化保持 declaration digest 不变并改变 bundle digest；
- Core configured runner 复用同一 `resolveWorkspaceHookTimeoutMs()` 与 `resolveWorkspaceHookMaxOutputBytes()`，避免 Trust canonicalization 和真实 runner 的数值边界分叉；
- Settings `loadHooks()` 返回同一 canonical `workspaceHookSnapshot`，Hook row 暴露 `configuredState`、`workspaceHook` 与 `editable`；只有当前 workspace 的 `.zcode/config.json` 可编辑，ancestor config、`zcode.json` 和显式配置只读；
- `.agents/.claude` compatibility rows 保持 disabled/read-only，不进入 Trust snapshot、bundle digest 或 pending 数量；保存设置时只写 user config 与当前 workspace `.zcode/config.json`，不会把只读 ancestor/project 声明复制到当前文件；
- 新增 `.zcode/config.json` 原子 mutation primitive：同目录 temp file 写入、`fsync`、`close` 后 atomic rename；rename 前失败时保留原文件并清理 temp file；
- 本地 Phase 1 identity 暂沿用现有 `workspaceIdentity?.trim() || workspacePath` 语义，并明确不调用 `realpath`。

Phase 1 安全结论：

- project Hook 仍为 default deny；Phase 1 只让声明可发现、可比较、可展示，没有扩大 executable surface；
- candidate snapshot 与 executable Runtime config 是两条隔离通道；当前 `result.config.hooks.events` 不包含 project Hook，startup/resume/async hard block 继续成立；
- unknown passthrough 只可被解析保留，不进入 digest 且不得被 Runtime 消费；新增任何 Runtime 执行字段仍必须先更新 contracts、canonicalization、schema version 与 exhaustive tests；
- 当前 Host/UI capability 继续保持 false；Trust store、managed policy、security revision、Runtime admission、review flow 和 response handler 尚未实现；
- 因此 Phase 1 不得被解释为 production workspace Hook Trust 已启用，进入 Phase 2/3 前仍保持 hard block。

### Phase 2：Trust Domain、Policy 与 Security Revision

#### Phase 2 实施决策（2026-08-06 冻结）

- **分层**：纯 Trust evaluation、Policy 与 security revision 位于 `@zcode/core`，dispatch fast path 只读内存；文件路径、锁、原子 JSON 与损坏恢复位于 `@zcode/adapters`；contracts 只承载 versioned data schema。
- **Trust store 路径**：使用受信任的 user CLI storage root 下 `security/workspace-hook-trust-v1.json`。只读取 user config 的 `storage.dir`；不得使用 project config、workspace 文件、环境变量或 `resolveWorkspaceStorageDir()` 覆盖安全记录位置。
- **并发与原子性**：单进程 mutation 串行化；跨进程使用同目录 `wx` lock file，持锁后重新读取 current store，再以 temp file `write -> fsync -> close -> rename` 提交精确 persistent grant 或 revoke，避免 lost update 和部分写入。
- **权限**：security 目录使用 user-only mode，store/temp/lock 文件使用 `0600`；权限设置失败不得退化为宽松写入。
- **损坏恢复**：schema/JSON 损坏时把原文件原子移动为 `.corrupt-<timestamp>`，当前加载返回空索引与 `workspace_hooks_trust_store_corrupt`，所有 admission fail closed；只有后续新的显式 Trust mutation 才创建干净 store。
- **GC**：保留当前 discovery digest、近期使用/授权记录，并同时施加 max-record 上限；GC 与 mutation 同一原子事务，不删除 current 或刚建立记录。
- **Policy**：仓库当前没有满足 Runtime/Remote 所有权要求的通用 managed-settings provider，因此 V1 采用专用只读 `WorkspaceHookPolicyProvider`。默认内建 policy 为 `user_decides`；provider 读取/校验失败转为 fail-closed deny snapshot，workspace 文件不能成为 policy 来源。
- **Security revision**：宿主级 coordinator 为每个 workspace identity 持有 `{coordinatorEpoch,counter}`；persistent Trust mutation、revoke 与 policy revision 变化都提升 counter。dispatch gate 只比较内存 revision，不进行文件、网络、discovery 或 digest 重算。
- **Revoke**：persistent Trust 可按精确 declaration 撤销；revoke 不强杀已启动进程，但立即提升 revision 并阻止后续 dispatch。

- per-entry persistent grants 与 exact revoke；
- workspace security revision 与内存 Trust/policy indexes；
- managed-settings policy provider，完整实现三种 mode；
- 原子 Trust store、损坏恢复、GC、并发写测试。

**退出条件：** persistent Trust、policy hot update、revoke cache invalidation 均可在无 UI 情况下稳定工作，dispatch gate 不需要 I/O。

#### Phase 2 实现记录（2026-08-06）

已完成：

- contracts 新增 versioned Trust store、record、managed policy 与 security revision schema；store schema 拒绝重复 `workspaceIdentity + hookDeclarationDigest` key；
- Trust record 只从 immutable snapshot 与 opaque `reviewItemId` 构造，renderer 不能提交 digest、command 或 provenance；record 保存 source/order/matcher slot 仅用于诊断和精确 `stale_digest` 识别，不改变权限 key；
- Core 新增宿主级 `WorkspaceHookTrustCoordinator`，内存维护 persistent index、revoke markers、policy snapshot 和 per-workspace security revision；
- 实现 `deny > allow_trusted_only > user_decides(persistent > pending)` 的同步 evaluation；policy provider 读取/校验失败转换为 fail-closed deny；`allow_trusted_only` 禁止新建 persistent Trust；
- policy hot update、persistent record replacement 和 revoke 都提升 workspace revision；`validateSecurityRevision()` 为纯内存 O(1) fast path，不进行文件、网络、discovery 或 digest 计算；
- revoke 可清除内存 persistent index并立即使旧 revision 失效；revoke marker 显示 `revoked`，精确同 slot 旧 record 显示 `stale_digest`；
- Adapters 新增 user-only `FileWorkspaceHookTrustStore`，默认路径为可信 user CLI storage root 下 `security/workspace-hook-trust-v1.json`；相对 `storage.dir` 绑定 user home，不能随 workspace cwd 漂移；
- store mutation 使用进程内队列与跨实例 `wx` lock，持锁后重读 current store，再以 temp `write -> fsync -> close -> rename` 原子提交；persistent grant、revoke、touch 与 compact 不会产生部分记录或 lost update；
- security 目录强制 `0700`、store/temp/lock 强制 `0600`；rename 前失败保留原 store 并清理 temp/lock；
- JSON/schema 损坏时原子备份为 `.corrupt-<timestamp>`，加载返回空记录与 corrupt 状态，evaluation fail closed；只有后续显式 Trust mutation 才创建干净 store；
- GC 保留 current digests 和近期记录，并在不删除 current records 的前提下应用 max-age/max-record 上限。

Phase 2 安全结论：

- Phase 2 建立了可供多个 Runtime 共用的内存安全域和持久化 adapter，但尚未把 project candidate 插入 executable Hook runner；
- 当前 Runtime admission、review response handler 与 Host/UI capability 仍未启用，因此 project Hook 继续 hard block；
- 后续 Phase 3 必须只从当前 immutable snapshot 构造 admitted callbacks，并在每次 dispatch 前校验 coordinator revision。

### Phase 3：Runtime Admission 与 Hook Lifecycle

- shared `runSessionStartHooks(source)` activation admission；
- per-dispatch security revision gate；
- provenance-preserving mixed-source insertion；
- async/background dispatch 前 gate；
- project source client-visible lifecycle/projection。

#### Phase 3 冻结实施决策（2026-08-06）

1. **异步 Trust store bootstrap 不改变同步 App 构造契约**
   - `createZCodeApp()` 继续同步返回；Bootstrap 创建一次 `workspaceHookTrustReady` Promise，异步完成 user-only Trust store 路径解析与 `load()`；
   - Promise 只在首次 activation admission 前等待。加载成功后 persistent records 与 store status 一次性灌入宿主级 coordinator；加载失败转换为 `corrupt/fail-closed` 内存状态，不阻断 user/plugin/internal Hook 和主任务；
   - 每次 Hook dispatch 禁止等待该 Promise、读取文件、访问网络、重新 discovery 或重新计算 digest。

2. **Core 使用显式 Runtime admission port，不依赖 Adapter**
   - `AgentRuntimeDeps` 只接收 Core 定义的 `WorkspaceHookRuntimeAdmissionPort`；
   - Bootstrap 负责把 immutable snapshot、Trust coordinator 与 readiness Promise 组合成 port；
   - Core Hook runner 只消费 admission port 的同步 per-entry decision，不直接读取 Trust store 或 project config。

3. **Callback 只从 immutable snapshot materialize**
   - Phase 3 不把 project config 重新并回 `RuntimeConfigPatch`，也不在批准后重读磁盘；
   - snapshot entry 被逐字段转换为现有 configured Hook callback 所需的受支持字段，使用 snapshot 内已经归一的 `resolvedTimeoutMs`、`resolvedMaxOutputBytes`、command/process args、async/shell 与 provenance；
   - `reviewItemId -> hookDeclarationDigest` 映射只存在于 Runtime admission 实例，renderer/Host 仍不能构造可执行 callback。

4. **Shared activation 与 per-dispatch gate 分工**

```text
createZCodeApp (sync)
  -> create coordinator
  -> start workspaceHookTrustReady (async store load)
  -> construct Runtime with immutable snapshot + admission port

runSessionStartHooks(startup|resume|fork|clear|compact)
  -> await admission.activate(source)
  -> evaluate current snapshot from in-memory indexes
  -> cache {admittedSet, securityRevision}
  -> dispatch matching registrations

for each project registration
  -> gate before HookRunStarted
  -> revision equal + digest admitted: O(1) allow
  -> revision changed: synchronous in-memory snapshot re-evaluation
  -> denied/pending/revoked/policy: emit HookRunBlocked only
  -> allowed: create foreground callback or async/background Promise
```

5. **Blocked lifecycle 不伪装失败，也不阻断主任务**
   - 未 Trust、policy deny、revoke、corrupt store 与 stale snapshot 的 enabled project Hook 产生 client-visible `HookRunBlocked`；
   - `descriptor.sourceKind=project`，`errorCode` 使用稳定 `WorkspaceHookReasonCode`，`outcome=blocked`；
   - admission block 不设置 Hook 输出层的 `preventContinuation`，因此只跳过 project Hook，user/plugin/internal Hook 与主任务继续；
   - gate 必须位于 `HookRunStarted`、stdin temp file、ExecutionPort 调用和 async Promise 创建之前。

6. **Mixed-source ordering**
   - 现有 executable registrations 的相对顺序保持不变；
   - 对每个 event，project registrations 按 snapshot 的 source discovery / matcher / hook 顺序插入到最后一个 user registration 之后、首个 internal/plugin registration 之前；
   - mailbox 等 Runtime 后注册 internal Hook 继续位于 configured registrations 之后；
   - blocked project registration 只贡献自己的 `HookRunBlocked`，不会重排或吞掉相邻来源。

7. **Phase 3 暂不创建交互 request**
   - 本阶段只接通 pre-trusted persistent records 与 Runtime enforcement；pending 项默认 blocked-and-continue；
   - review flow 只提供带外持久 Trust mutation，不得让 `activate()` 等待人工 decision；该扩展不得改变 per-dispatch gate 与 snapshot materialization 边界。

**退出条件：** startup/resume/async 无法绕过；fast path 无文件/网络/discovery；blocked project source 可见且不影响其他 Hook 顺序。

#### Phase 3 实现记录（2026-08-06）

已完成：

- Core 新增 `WorkspaceHookRuntimeAdmissionPort` 与 snapshot-bound admission 实例；首次 `activate(startup|resume|clear|compact)` 等待一次 Bootstrap readiness，之后 per-dispatch 只比较内存 security revision 和 exact digest set；
- `runSessionStartHooks()` 在 runner/null-runner 判断之前调用 admission，startup/resume 共用同一 guard，未来 clear/compact 调用点自动继承；
- configured runner 只从 immutable `WorkspaceHookBundleSnapshot` materialize project callback，使用 snapshot 内归一后的 timeout/max-output、command/process args、async/shell 和 source path，批准后不重读磁盘；
- project-only workspace 即使普通 merged `runtimeConfig.hooks.enabled=false` 仍会创建 gated runner；未 Trust 项不进入 ExecutionPort；
- `InMemoryHookRunner` 在 `HookRunStarted`、stdin temp file、ExecutionPort 和 background Promise 之前执行同步 admission gate；blocked async Hook 不产生后台任务；
- pending/revoked/policy/corrupt/mismatch 使用稳定 reason code 产生 `HookRunBlocked`，descriptor 保持 `sourceKind=project` 与 client-visible；只跳过 project entry，不阻断主任务；
- mixed-source registrations 按 user → project → internal/plugin 插入，原有来源相对顺序与 mailbox 后注册顺序不变；
- Bootstrap 新增异步 user-only Trust store bootstrap：`createZCodeApp()` 保持同步，首次 SessionStart activation 等待 store load；失败转为内存 fail-closed，不影响其他来源 Hook；
- 单元与 Bootstrap 集成测试覆盖 pending startup、exact persistent、revoke revision、policy hot deny、snapshot mismatch、blocked async、mixed-source 顺序、startup/resume shared guard，以及真实 Trust store pretrust 后执行。

Phase 3 安全结论：

- production Runtime 已不能从 project config executable merge、resume 或 async 分支绕过 Trust；
- 每次 project dispatch 都经过 snapshot identity + security revision gate，fast path 无外部 I/O；
- Phase 3 独立交付时 pending 项采用 blocked-and-continue；Phase 4 已在 capable Desktop Host 上接入专用 Review Flow，旧/无能力 Host 仍保持该 fail-closed 行为。

### Phase 4：Review Flow、Atomic Toggle 与 Desktop UI

#### Phase 4 冻结实施决策（2026-08-06）

1. **Review 权威状态归 Runtime security handle，不归 renderer / Settings Service**
   - Core 新增纯领域 `WorkspaceHookReviewFlowRegistry`，只管理 `reviewFlowId + generation + interactionId`、deadline、current immutable snapshot 和 first-valid-decision；
   - Bootstrap 的 `WorkspaceHookRuntimeSecurity` 组合 registry、Trust coordinator、user-only Trust store 与受限 review/toggle/revoke controller；
   - UI、Host、`IHooksService` 均不能直接获得 coordinator/store，只能提交 opaque `reviewItemId` 与当前 generation target。

2. **Activation 不等待 review，旧/无能力 Host 继续 fail closed**
   - `WorkspaceHookRuntimeAdmission.activate()` 只完成 store readiness 与内存 evaluate；enabled pending declarations 本轮直接跳过；
   - review generation 只在用户主动请求时创建/复用；deadline 到期不写 Trust 或负向决定；
   - Host capability 缺失时不探测未知 method，保持 blocked-and-continue。

3. **Desktop continuous 使用专用 SessionEvent / projection，不复用通用 Dialog**
   - 新增 workspace Hook review requested/resolved/superseded/config-error lifecycle event，由 conversation projection 映射为 `pendingInteractions[kind=workspaceHookReview]`；
   - Desktop renderer 从 continuous snapshot 得到当前 generation；软门禁下不再自动导航，改为聊天底部常驻提示条，用户主动点击「去审核」才打开 `设置 → 钩子 → 工作区`；关闭设置、切 tab 或 renderer reload 均不发送 decision；
   - `V4InteractionDialogs` 继续明确跳过该 kind，Settings 面板通过小型 workspace review store 消费 projection，不复制 Runtime 权威状态。

4. **Decision 使用独立 v4 command，不走 `resolveInteraction`**
   - 新增 `respondWorkspaceHookReview` command，payload 必须包含 `workspaceIdentity + bundleDigest + reviewFlowId + generation + interactionId` 与 decision；
   - handler 只调用 `ZCodeApp.respondWorkspaceHookReview()` 受限 API；Runtime registry 校验 session/workspace/bundle/current generation 后才提交；
   - unknown、resolved、superseded、expired 或 snapshot mismatch 返回稳定 reason，绝不写 store；同 generation 多端并发只有第一份 commit 成功。

5. **Toggle 只允许改变当前 snapshot 中 editable declaration 的 configured gate**
   - 当前 Runtime runner 为 snapshot 中所有 declaration 预注册 callback；是否 configured/trusted 由 dispatch gate 从 admission 当前 snapshot 判定；
   - callback 的可执行字段仍绑定 declaration digest。toggle 不改变 declaration digest，因此可安全复用；手工编辑 command/args 导致 digest 变化时旧 callback 立即 mismatch 并 blocked；
   - V1 review controller 不借 toggle API 新增、删除或改写 declaration 内容，这些变化由下一次 Runtime materialization 处理。

6. **Atomic toggle 与 generation swap 顺序固定**

```text
generation n + bundle Bn
  -> acquire workspace mutation lock
  -> rebuild disk snapshot and require digest == Bn
  -> validate editable reviewItemId and mutate only enabled gate
  -> temp write -> fsync -> close -> atomic rename
  -> invalidate Bn admission + mark generation n superseded
  -> rebuild immutable snapshot Bn+1
  -> admission.replaceSnapshot(Bn+1)
  -> atomically publish generation n+1
```

- rename 前失败保留 generation n；rename 成功后 generation n 永不恢复；
- rename 成功但 rebuild 失败时 admission 进入 fail-closed invalidated 状态并发布 configuration-error，旧 response 和旧 callback 都不能执行。

7. **Trust/revoke 的提交顺序与回滚边界**
   - persistent Trust：先由 store 原子 grant，成功后把 store 返回 records 应用到 coordinator 并提升 revision；store 失败不改变内存 admission；
   - revoke persistent：先由 store 原子 revoke，成功后更新 coordinator revoked state；
   - 每次 mutation 后重新 evaluate current snapshot，并只从同一 snapshot 的 exact digest set 激活。

8. **Capability 与 Settings 状态合并**
   - Phase 4 只有在 dedicated command handler、continuous projection 与 Settings UI 同时可用时，Desktop Host 才宣告 `workspaceHookReview=true`，Desktop renderer 才宣告 `workspaceHookReviewUi=true`；missing 始终解释为 false；
   - Settings 主动打开时仍通过现有 discovery snapshot 展示 configured 三层 gate，并叠加 exact persistent record；若当前 Runtime 有 pending generation，以 Runtime projection 的 trust/effective state 覆盖静态结果。

- 专用 pending interaction 与独立 timeout；
- reviewFlow/generation registry；
- Desktop continuous admission/review projection 与行内 Trust；
- workspace mutation lock、atomic toggle、supersede/rebuild；
- Desktop Hooks Settings 逐条 persistent Trust 与配置开关流程；
- old Host/client fail-closed。

**退出条件：** toggle 后旧 response 永不写 Trust、disabled Hook 不从旧 snapshot 执行，关闭窗口/reload 保持 pending。

#### Phase 4 实现记录（2026-08-06）

已完成：

- Core 新增 Runtime-owned `WorkspaceHookReviewFlowRegistry`，实现 pending generation 复用、独立 deadline、first-valid-decision、superseded/stale response 拒绝、dismiss/close 无决定与 timeout fail-closed；
- `WorkspaceHookRuntimeAdmission` 支持按需 review port 与动态 snapshot replacement/invalidation；activation 不等待 review，无 review port 时继续 blocked-and-continue；
- Bootstrap 组合单例 Trust store、coordinator、admission、review controller 与 mutation port；Review lifecycle 先落 `SessionEventStore` 再进入 projection；
- persistent Trust 采用 store-first、memory-second 顺序；关闭、超时或断连不创建授权记录；
- 共享层新增 exact declaration digest helper 与原子 `.zcode/config.json` toggle primitive，只允许修改 reviewed snapshot 中 editable declaration 的 `enabled` gate，并执行 temp write → fsync/close → atomic rename；
- Bootstrap 新增 process-global workspace mutation lock，在锁内执行 disk rebuild、`Bn` exact compare、原子写与 `Bn+1` rebuild；并发旧 bundle mutation 在首个 commit 后被拒绝；
- toggle write commit 后旧 admission 立即 invalidated，旧 generation superseded；rebuild 失败发布 configuration-error，旧 callback 和旧 response 均不能恢复执行；
- Contracts/Protocol v4 新增 `WorkspaceHookReviewRequested/Settled/Superseded` SessionEvent、专用 pending projection，以及 `respondWorkspaceHookReview`、`toggleWorkspaceHookReviewItem`、`revokeWorkspaceHookTrust` 三条独立命令；不复用通用 Dialog 或 `resolveInteraction`；
- Desktop continuous Host 与 renderer 分别声明 `workspaceHookReview` / `workspaceHookReviewUi` capability；missing capability 始终按 false 处理；
- Renderer 通过 continuous conversation snapshot 注册 review request；软门禁下不再自动导航，改为常驻提示条，用户主动点击「去审核」才打开 `设置 → 钩子 → 工作区`；关闭设置、切页和 renderer reload 不产生 Trust decision；
- Settings 列表实现行内逐条 persistent Trust 与 editable toggle；删除独立面板、批量操作、状态徽章与当前 UI 的 revoke 入口；
- 普通 Hooks Settings discovery 只读叠加 exact persistent Trust record；未信任行显示“信任”与锁定关闭的有效运行开关；
- Settings 主动打开且没有 pending generation 时，可通过独立 session command channel 提交 `workspaceIdentity + current bundleDigest + hookDeclarationDigest` exact revoke；Runtime 只接受当前 immutable snapshot 中存在的 digest，stale bundle 或 snapshot 外 digest 均 fail closed；若 revoke 发生在 pending review 中，Runtime supersede 旧 generation 并发布更新后的 `revoked` projection；
- UI 保持原有 Settings 风格，只使用 `text-ui-*` 与语义 token，不创建独立 Trust Dialog；相关 controller/renderer 文件保持单文件不超过 400 行。

验证覆盖：

- Core review/admission：pending 复用、timeout、first-valid、stale/superseded、snapshot replacement、command/args change、disabled/enabled callback 复用与 fail-closed；
- Bootstrap：selected Trust、无 pending exact revoke、revoke generation refresh、atomic toggle、process-global lock、rebuild failure、Desktop capable request → decision → settled event；
- Protocol/projection：dedicated command schema、session/target mismatch、stable rejection reason、requested/settled/superseded pending interaction；
- Shared/Services/UI：原子写完整性、approve-A/mutate-B 拒绝、persistent Trust discovery alignment、renderer generation store、command channel stale cleanup 与 Settings revoke action。

Phase 4 安全结论：

- renderer/Settings Service 仍不持有 Trust store 或 coordinator；所有 Trust/revoke/toggle mutation 最终由当前 Runtime security handle 校验并提交；
- review decision、toggle 与 revoke 都绑定 immutable snapshot identity；旧 generation、旧 bundle 与未知 digest 无法改变 Trust；
- configured gate 与 Trust gate 继续独立，disabled declaration 即使已 Trust 也不会执行；revoke 提升 security revision，只影响后续 dispatch，不强杀已经启动的进程；
- Desktop capable 路径支持带外行内 Trust；old Host/client、UI capability 缺失与 transient disconnect 不会自动授权或阻塞 turn。

### Phase 5：Mobile Replayable / Remote / CLI

- conversation snapshot/delta 中的 review projection；
- responsive mobile Hooks Settings；
- client capability、owner/lease/stale-run response route；
- replayable gap/resync、ACK query、runtime epoch change；
- CLI status/review/grant/revoke；
- remote workspaceIdentity + remoteSessionId。

**退出条件：** desktop-continuous 与 mobile-replayable 使用同一 Runtime 权威状态；手机刷新不改变 admission；多端并发只接受一个 decision；CI 可预审精确 declarations。

#### Phase 5 实现记录（2026-08-06）

已完成：

- `workspaceHookReview` active command target 扩展为 `sessionId + taskId + runId + remoteSessionId? + workspaceIdentity + bundleDigest + reviewFlowId + generation + interactionId`；Runtime registry 对 task/run/remote/snapshot/generation 做同一处 fail-closed 校验，wrong task、stale run、wrong remote session 与 runtime restart 前的旧 command 均不能写 Trust；
- protocol session 的 `runId` 改为每次 Runtime 创建生成的新 epoch token；restart/resume 后旧 interaction 不会因相同 sessionId 被误接纳；task realtime owner-command 兼容 schema 同步携带 bundle digest，但 relay/main 仍不复制 Trust store、snapshot 或 review registry；
- `web-remote-replayable` Host 与 Desktop 一样显式宣告 review domain capability；ClientHello 继续以 `workspaceHookReviewUi=true` 独立宣告 UI 能力，旧 Client omission 仍等价于 false；body 中的 clientMode/delivery profile 仍会由 trusted connection facade 清除并覆盖；
- Mobile/Web 从现有 conversation snapshot/delta 的 `pendingInteractions[kind=workspaceHookReview]` 恢复同一 request；gap/resync、refresh 与 attachment 重建只重建 renderer subscription，不 settle Runtime request；first-valid-decision 仍由 Runtime registry 保证；
- Hooks Settings 行内 Trust 支持窄屏布局；Desktop/Web 仍共享同一组件、i18n 与语义 token；
- static exact revoke 在 remote workspace 上携带并校验 `remoteSessionId`；同 path、不同 identity 或 remote session 不共享 Trust；
- renderer pending-command registry 将 review/toggle/revoke 作为 sensitive digest 记录：网络 ACK 不明时可通过 `commands/query` 对账，但 localStorage 不保存原始 Trust decision，也不会跨 runtime epoch自动重发；
- 新增 `zcode hooks trust status|review|grant|revoke`：输出 bundle/declaration digest 与稳定 reason code；exact grant 校验当前 digest；`--all-current` 强制 exact bundle digest 并写入逐条 records；revoke 支持 exact/all；没有 `--yes` 或环境变量旁路；
- Headless project Hook 未 Trust 时保持 Hook skipped、任务继续，并在 stderr（JSON 模式为 structured `workspaceHookTrust` 字段）输出 workspace identity、bundle、pending declaration digests 与 pretrust 命令；
- Trusted embedder 在独立 App 路径可通过 `ZCodeAppOptions.workspaceHookPolicy` 注入静态 managed policy；Protocol Host 必须持有 `WorkspaceHookPolicyProvider`，并将同一实例注入 session Runtime 与无 session Settings pretrust。两者均不从 workspace/project 文件解析，`deny`/`allow_trusted_only` 仍高于 user persistent Trust；
- Workspace Hook CLI/discovery 新路径使用 async read/access/stat；Trust store mutation 继续复用锁、temp write、fsync 与 atomic rename。

Phase 5 路由决策说明：

- 规格早期建议所有 response 强制绕行旧 task-realtime owner bus。当前 V4 架构已把 Desktop/Web/Mobile 写路径统一到 connection-scoped `sendConversationCommandV4 -> CLI CommandInbox`，旧 bus 只保留兼容 schema；因此正式实现不在 main/relay 再建一份 Trust owner state，而是由 trusted connection 选择唯一 CLI Runtime，再由 immutable request 的 task/run/remote/generation target 做最终 owner/stale-run admission。
- 保留 task-realtime owner-command schema 是为了旧 relay 兼容与 wire contract 完整性；安全权威始终只有 CLI Runtime registry。这避免在 main、relay 和 Runtime 之间复制 lease/review 状态，同时仍满足 stale owner response fail closed。

Phase 5 安全结论：

- Desktop 与 Mobile/Web 只拥有同一 Runtime request 的两个 presentation/command attachment；刷新、gap 与多端并发不会创建第二份 Trust authority；
- remote route、runtime epoch、bundle/generation 与 decision item subset 任一不匹配均拒绝，且拒绝发生在 store mutation 之前；
- CLI/Headless 只能精确信任当前 declaration 或 exact bundle，不能用路径 wildcard、`--yes`、环境变量或 repository 内容自我授权；
- managed policy 来源仍是 trusted bootstrap/embedder port；项目文件无法改变 policy mode 或 policy revision。

### Phase 6：Docs、Telemetry 与 Rollout

- 更新安全、远控架构和用户文档；
- metrics/reason codes/generation diagnostics；
- feature flag、灰度、回滚演练；
- 删除或迁移旧 `config_project_hooks_ignored` 文案。

**退出条件：** 默认行为、回滚路径、Desktop/Mobile 回归与用户诊断可验证。

#### Phase 6 实现记录（2026-08-06）

- `ZCodeAppOptions.workspaceHookTrustEnabled` 成为 trusted bootstrap rollout gate；通用 App 缺省为 false，ZCode Protocol 的 Desktop/Web/Mobile workspace Host 在受信边界显式传 true；workspace/project 配置和环境变量不能设置该值。
- flag 关闭时 Runtime 仍保留 project Hook snapshot/blocked lifecycle，但不创建 Trust store adapter、不读取已有 records、不创建 review request，所有 dispatch 返回 `workspace_hooks_feature_disabled`；Trust 文件原样保留。
- flag 开启时沿用 Phase 3-5 admission；managed `deny` 继续高于 persistent Trust，并通过 security revision 在下一次 dispatch gate 生效。
- 使用现有 `Logger` Port 增加稳定 `workspace_hook.*` 结构化 telemetry：review created、selected persistent Trust、timeout、stale/superseded、snapshot mismatch、policy blocked、Trust store failure、toggle/write/rebuild failure 与 feature disabled。
- telemetry 只记录 reason/action/generation、workspace identity 的 SHA-256 短摘要，以及 bundle/declaration digest 短摘要；不记录 command、脚本内容、source path、Trust payload 或 response body。Runtime admission 对可重复的 policy/store/mismatch 事件做有界去重，避免按 Hook 高频刷生产日志。
- Headless diagnostics 保留真实 Runtime block reason；rollout-off 输出 `workspace_hooks_feature_disabled`，而不是被 CLI 静态 status 覆盖成 pending。
- 删除运行时代码中的旧 `config_project_hooks_ignored` code/i18n mapping；discovery 统一使用 `config_project_hooks_pending_trust`，Runtime lifecycle 再给出具体 blocked reason。
- 更新 `docs/security/deep-link-project-trust-boundary.md`、`docs/web-remote-control/web-remote-control-architecture.md`、`docs/hooks-runtime-contract.md`，新增 `docs/workspace-hook-trust-user-guide.md`。

#### Phase 6 最终验收记录（2026-08-06）

- Bootstrap 聚焦回归：5 个测试文件、19 个测试通过；覆盖 review registry/controller/mutation、Runtime admission 与 Trust CLI domain。
- CLI/Headless 聚焦回归：`hooks trust` 4 个测试通过；headless pending-trust 与 rollout-off diagnostics 2 个测试通过。
- Phase 0-5 相关回归保持通过：Contracts 1 个文件/6 个测试、Adapters 4 个文件/76 个测试、Core 4 个文件/26 个测试、Shared/Services/UI 9 个文件/66 个测试。
- 类型与构建检查通过：Shared、Contracts、Adapters、Core、Bootstrap、CLI、Services、UI；Bootstrap 在 telemetry helper 拆分后再次完成 build。
- 变更范围 lint 与 `git diff --check` 通过。验证环境为 Node `v22.22.2`，仓库声明的 Node `24.14.0` 仅产生 engine warning，不影响上述结果。
- 实际 CLI smoke 已完成：`status → pending_trust`、exact `grant → trusted_persistent`、exact `revoke → pending_trust`；grant 使用 status 返回的当前 declaration digest，未使用 wildcard 或隐式授权。
- 最终 Desktop 启动审计发现 CLI esbuild 的通用 `@zcode/shared` alias 会错误吞掉新增 Node-only subpath；已为 `@zcode/shared/workspace-hook-discovery` 增加精确 alias，`pnpm --dir apps/zcode-cli/packages/cli build:desktop-agent` 重新通过。
- 新增无害 UAT fixture generator 与逐步人工验收清单；真实 Desktop 中的逐条 Trust、toggle 与 digest-change 操作由产品方手工执行，不以 UI 自动化替代最终验收。
- 未将既有、与 Workspace Hook Trust 无关的 core 全量基线失败计入本 Phase 退出条件；本 Phase 的退出判断以列出的聚焦回归、类型/构建、lint 和 CLI smoke 为准。

Phase 6 安全结论：关闭 rollout gate 是可逆的 hard block，不会把 flag 解释为 Trust，也不会删除用户记录；开启 gate 后仍必须经过 managed policy、exact digest、snapshot/generation 与 owner route 校验。

## 26. Rollout 与回滚

### 26.1 Feature flag

使用 trusted runtime feature flag 控制“是否允许进入用户 Trust 流程”。通用 App 工厂默认 false；ZCode Protocol workspace Host 当前在 trusted bootstrap 边界显式开启：

```text
workspaceHookTrustEnabled = false
  -> 保持当前 hard block
workspaceHookTrustEnabled = true
  -> 使用本规格 admission
```

该 flag 不能代表“自动信任”，也不能由 repository 或环境变量设置。

### 26.2 回滚

出现安全问题时：

- 关闭 feature flag；
- Runtime 恢复 hard block project Hook；
- 保留 Trust store 但不读取；
- 不删除用户记录，避免修复后无故丢失选择；
- managed emergency deny 可立即覆盖所有记录，并在下一次 execution gate 生效。

### 26.3 数据迁移

Trust store schema 升级失败时：

- 备份原文件；
- fail closed；
- 提示用户重新审核；
- 不尝试宽松解析未知字段后继续执行；
- digest canonical 语义版本变化时，旧 record 可保留用于审计但默认不命中；不得仅以“minor version”为由自动复用，除非有可验证 migration proof。

---

## 27. 风险与缓解

| 风险                                | 影响                             | 缓解                                                                       |
| ----------------------------------- | -------------------------------- | -------------------------------------------------------------------------- |
| 用户误以为脚本内容已验证            | 过度安全感                       | 明确只 Trust 当前声明；脚本依赖不进 digest                                 |
| snapshot 与 execution 不一致        | 批准 A 执行 B                    | immutable snapshot + generation mapping                                    |
| toggle 后仍执行旧 enabled snapshot  | 违反显式 Disable                 | atomic mutation；旧 generation superseded；只能等待/执行新 snapshot        |
| 旧 generation 迟到 response         | 错误写 Trust                     | generation/interaction 校验；稳定 superseded error                         |
| declaration digest 漏字段           | 语义变化不重审                   | canonical exhaustive tests                                                 |
| resume/未来 source 绕过             | 未授权执行                       | shared SessionStart guard                                                  |
| async 在 gate 前启动                | 未授权后台执行                   | gate 位于 HookRunStarted/background dispatch 前                            |
| gate 每次读取磁盘                   | 热路径性能/竞态                  | security revision O(1) fast path + 内存 indexes                            |
| 通用 interaction 自动 accept        | 静默授权                         | 独立 kind；永久关闭 auto-resolution；timeout 只使 request 过期             |
| renderer/mobile 暂断被误判为拒绝    | 不一致任务行为                   | transient disconnect 保持 pending；snapshot/reannounce 恢复                |
| replayable 语义扩散到 desktop       | 桌面主链路复杂化                 | clientMode/deliveryProfile 边界；desktop 只走 continuous projection        |
| mobile 绕过 owner/stale-run         | 响应错误 Runtime                 | owner/lease + task/run/workspace/generation 校验                           |
| 为手机创建独立 Runtime              | identity/grant 分叉              | 强制 shared-host attachment                                                |
| relay/main 持有 review 状态         | 架构越层/恢复分叉                | 只透传与路由，业务状态留在 CLI Runtime                                     |
| Settings/Runtime enabled 默认不一致 | UI 误导                          | 单一 discovery resolver 权威                                               |
| Settings 配置非原子写               | watcher 读取部分 JSON            | temp + flush/close + atomic rename                                         |
| project source 被归为 internal      | blocked/executed 状态不可见      | 扩展 HookSourceKind/HookConfigSource/display metadata                      |
| 多端/多窗口冲突                     | 重复 decision                    | flow lock；当前 generation first-valid-wins                                |
| Trust store 增长                    | 磁盘/审计噪声                    | 有界 GC/compaction                                                         |
| remote identity 不稳定              | 错误复用                         | workspaceIdentity + remoteSessionId                                        |
| revoke 后已启动进程继续             | 预期差                           | 明确不强杀；security revision 阻止后续 dispatch                            |
| 旧 Host/Client 不支持               | 卡死或假成功                     | 双层 capability；其他 capable client 或安全 timeout                        |
| command 暴露 secret                 | UI/telemetry 泄漏                | sanitizer；不上传完整命令                                                  |
| Runtime 重启留下 zombie review      | 新 flow decision 永远 stale      | SessionResumed 清旧 review；projection 单一权威；generation 仅同 flow 比较 |
| Runtime 崩溃后静默 replay input     | 重复执行或跨 epoch 继承 decision | 旧 input 不自动 replay，用户显式重发                                       |

## 28. 开放问题

以下问题不改变已经确定的安全语义，但实现前需固化工程参数：

1. **CLI 最终命名**：`zcode hooks trust ...` 或更短命名；TTY 可以使用 index 选择，但最终必须校验 digest。
2. **本地 workspace identity 的长期规范化**：Phase 1 暂沿用现有 `workspaceIdentity?.trim() || workspacePath`，且不调用 `realpath`；在 Trust store 落地前仍需决定是否引入 versioned identity resolver 与可验证 migration。
3. **Trust store 跨 Desktop/CLI storage root 的最终统一**：Phase 2 已实现 user CLI storage root 下 `security/workspace-hook-trust-v1.json`，且 project 不能覆盖；Desktop Host 接入时需确认是否复用同一路径或通过受信任 storage provider 映射到同一设备域。
4. **审核 timeout 最终值**：当前建议 10 分钟；数值可调整，但到期只让 immutable request 过期，不写用户决定，reconnect 不重置。
5. **Trust Record GC 参数**：last-used 阈值、审计保留期、最大记录数与手动清理命令。
6. **command/args 脱敏规则**：token、URL query、header、credential 等 sanitizer 的黄金用例。
7. **Managed policy 外部来源接线**：Phase 2 已冻结并实现专用只读 provider 接口与 fail-closed 语义；Phase 5 前仍需将组织策略来源接入该 provider。
8. **Security revision 后续优化**：Phase 2 已采用 per-workspace global counter；完成 Runtime 基准后再评估 per-declaration revision，V1 不因此削弱 gate。
9. **无 capable client 的提示**：Desktop 系统通知、mobile banner 或仅 task pending row 的具体产品文案。
10. **配置写成功但 snapshot rebuild 失败的恢复入口**：提供“打开源文件/重试解析”还是自动 watcher retry；无论选择哪种都保持 fail closed。
11. **是否提供 `--require-workspace-hooks`**：automation 在任一 required Hook skipped 时是否主动失败。
12. **设计稿归档**：将用户提供的设计截图或内部设计链接纳入可复核的设计附件。
13. **无 session pretrust 生命周期**：只读 Agent control plane 的空闲回收时间与失败反馈可以优化，但不得创建隐藏 task 或绕过 Agent canonical snapshot 重验。

## 29. 验收标准

本功能只有同时满足以下条件才完成：

1. 未 Trust project Hook 在 Desktop、CLI、Remote、deep link、startup、resume 均不能执行；
2. activation guard 位于共享 `runSessionStartHooks(source)`，每次 dispatch 还有 security revision gate；
3. digest 与真实 schema 一致，timeout alias 归一，unknown passthrough 不被 Runtime 消费；
4. `workspaceHookReview` 永不进入 AskUserQuestion auto-accept；独立 timeout 不写 Trust 或负向决定；
5. review、digest、execution 使用同一 immutable generation，禁止批准 A 执行 B；
6. editable toggle 使用原子写，旧 generation superseded，新 generation 重建；disabled Hook 不得从旧 snapshot 执行；
7. superseded/expired/stale response 不写 Trust，并返回可见 reason；
8. Settings 与 Runtime 使用同一 configured resolver，顶层 enabled 默认语义一致；
9. 祖先/显式来源只读，compatibility Hooks 不进入 Trust snapshot；
10. `HookSourceKind`、`HookConfigSource`、display metadata 支持 client-visible project source；
11. Desktop `desktop-continuous` 不使用 replayable 恢复语义；renderer reload 保持 Runtime pending request；
12. Mobile `web-remote-replayable` 从 snapshot/resume 恢复 pending review，不创建独立 Runtime/Host；
13. mobile/remote response 经过 owner/lease/stale-run，并校验 workspaceIdentity、remoteSessionId、task/run/generation；
14. transient attachment disconnect 不解析 request，不重置 deadline；Runtime restart 使旧 interaction 失效；
15. Desktop 与手机 Web 都能在响应式 `设置 → 钩子 → 工作区` 完成逐条持久 Trust；旧客户端不能自动回答；
16. 多端并发只接受当前 generation 的首次有效 decision；
17. persistent Trust 只命中 workspace identity + declaration digest；每次 UI 操作只信任当前行；
18. `WorkspaceHookReviewDecision` 只接受非空、无重复的 `trust_selected.reviewItemIds`；
19. `deny/user_decides/allow_trusted_only` 三种 policy mode 行为符合 §19.1；
20. security revision fast path 无文件、网络、discovery 或 bundle 重算；
21. async 未过 gate 不创建后台 dispatch；revoke 不强杀已启动进程但阻止后续 dispatch；
22. `stale_digest`、`revoked` 均归一为 pending admission；关闭、超时、dismiss 不产生用户决定；
23. project Hook lifecycle 对客户端可见，blocked reason 映射稳定且 pretrust 协议不透传底层错误文本；
24. 无交互 Host fail closed，并提供精确 CLI diagnostics；无 task/session 的 Settings Trust 经 Agent 重验且不创建隐藏 task；
25. deep link UNC/网络路径与 workspace confirmation 防线不回退；
26. 回归覆盖多配置、worktree、symlink、draft/live、partial admission、resume、async、toggle race、desktop reconnect、mobile gap/resync、owner route、subagent 与 revoke；
27. turn 不等待 review；pending Hook 本轮 `HookRunBlocked`，聊天提示只引导带外审核；
28. Trust 只影响未来自然 Hook event；已跳过的 SessionStart 不补跑；
29. Runtime unavailable 后 Service 不再缓存/复用 disposed protocol client，下一命令可获得新 Runtime；
30. Runtime restart 清除旧 canonical review，新 flow generation 1 可接管；旧授权命令不自动 replay；
31. Renderer 重连后，旧 command client 的 cleanup/effect 不得删除或覆盖新 command/review binding，Settings decision 必须发送给当前 client。

## 30. 结论

本规格选择的是 **逐条声明绑定、workspace 绑定、默认拒绝、Settings-centered 持久信任、immutable review generation、Runtime 双层 admission，以及 Desktop continuous / Mobile replayable 共用同一 Runtime 权威状态** 的模型。软门禁下 turn 不等待审核，pending Hook 本轮跳过、提示条常驻、用户主动逐条信任，授权只影响未来自然事件。

它在不撤销现有 deep-link 安全修复的前提下，让 Desktop 与手机 Web 用户在响应式 `设置 → 钩子 → 工作区` 中审核 workspace Hook。Runtime 冻结 snapshot、校验 generation/digests、持有 pending request 和 security revision；Host/relay 只负责 capability、projection、presentation 与 owner route。审核中的 toggle 通过原子写和 supersede/rebuild 保证用户 Disable 后不会继续执行旧 snapshot。

V1 有意不提供信任未来变化的 workspace wildcard、不验证脚本依赖闭包、不允许 headless 静默放行，也不引入与现有设置风格割裂的独立安全页面。
