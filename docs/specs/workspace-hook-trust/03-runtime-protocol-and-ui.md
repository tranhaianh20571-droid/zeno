## 14. Runtime Admission 架构

### 14.1 分层

```text
Project Config Discovery
  -> Workspace Hook Candidate Bundle
  -> Snapshot + Declaration/Bundle Digests
  -> WorkspaceHookTrustService.evaluate()
  -> Admission Result
  -> admitted project hooks / blocked project hooks
  -> merge with user/plugin/internal hooks
  -> Hook Runtime
```

### 14.2 安全边界

`normalizeProjectConfig()` 不再无条件删除项目 Hook，但也不能直接把它放回普通 merged runtime config。

建议拆分返回值：

```ts
interface ProjectConfigDiscovery {
  // 既有字段
  projectHookCandidates?: WorkspaceHookCandidateBundle;
}
```

项目 Hook 在 admission 前保存在独立通道。普通 `configResult.config.hooks` 只包含已可按既有规则处理的 user/internal Hook；或者 contracts 明确携带 source/admission state，确保 merge 后仍不可执行。推荐前者，因为“候选声明”和“可执行配置”的类型边界更强。

### 14.3 Trust Service Port

```ts
interface WorkspaceHookTrustPort {
  evaluate(input: {
    workspaceIdentity: string;
    bundleDigest: string;
    declarations: Array<{
      reviewItemId: string;
      hookDeclarationDigest: string;
      configuredEnabled: boolean;
    }>;
    policy: WorkspaceHookPolicy;
  }): Promise<WorkspaceHookTrustEvaluation>;

  grantPersistent(input: GrantWorkspaceHookDeclarationsPersistentInput): Promise<void>;
  revoke(input: RevokeWorkspaceHookTrustInput): Promise<void>;
  list(input?: ListWorkspaceHookTrustInput): Promise<WorkspaceHookTrustRecord[]>;
}
```

`evaluate()` 必须是无 UI 的领域判定，并逐条返回 trust/effective state。`stale_digest` 与 `revoked` 必须归一为 `admissionClass=pending`。是否创建 pending review request、是否导航 UI，由 admission coordinator 和 Host 决定。

### 14.4 Admission Coordinator

Coordinator 负责：

1. 接收 immutable snapshot；
2. 读取 managed policy；
3. 逐条查询 persistent record；
4. 通过 `WorkspaceHookAdmissionUpdated` 事件上报 pendingCount；仅在用户主动请求时创建专用 immutable review request；
5. pending hook 本轮直接跳过（`HookRunBlocked`），turn 立即执行；用户主动点击提示条中的「去审核」时通过 `requestWorkspaceHookReview` 命令打开 Hooks 设置；
6. 只接收 `trust_selected` 持久 Trust；
7. 校验 response 与 request snapshot；
8. 原子记录 persistent grant；关闭、超时或断连不记录任何用户安全决定；
9. 返回同一 snapshot 中 admitted declarations 与 blocked diagnostics。

关闭设置页、renderer reload 或 transient attachment disconnect 不调用 decision API；Coordinator 保持 request pending，直到显式决定、安全 timeout、generation supersede、session cancel 或 Runtime 终止。

### 14.5 所有 SessionStart 入口的前置条件

Admission 不能只接在 `turn.ts`。当前共享入口 `runSessionStartHooks(source, ...)` 接受：

```ts
type SessionStartSource = "startup" | "resume" | "fork" | "clear" | "compact";
```

当前真实调用点至少包括：

```text
turn.ts
  -> ensureContextInitialized
  -> runSessionStartHooks("startup")

resume.ts
  -> restore/append resumed state
  -> runSessionStartHooks("resume" | "fork")   // 分叉会话在第一条输入之前打开用 fork

compact-active.ts
  -> runSessionStartHooks("compact")           // 每次 compaction 后
```

推荐把 project Hook admission guard 下沉到 `runSessionStartHooks()` 内部，并位于任何 matcher/runner dispatch 之前：

```text
runSessionStartHooks(source)
  -> ensureWorkspaceHookAdmission(snapshot, source)
  -> resolve admitted/blocked declarations
  -> mark SessionStart decision as consumed for this runtime
  -> dispatch only admitted matching callbacks from the same snapshot
```

这样未来新增 `clear` / `compact` 调用点时会自动继承 gate。禁止只修改 `turn.ts`，否则 `matcher: "resume"` 可以从 `resume.ts` 绕过 admission。

如果 Runtime 在 materialization 时已构造 Hook executor，则 executor 只能接收不可执行 candidate wrapper；在 shared admission guard 完成前不能让任何 SessionStart callback 进入 runner。

### 14.6 其他 Hook event、Security Revision 与 Async Dispatch

Admission 完成后，对同一活跃 snapshot 的其他事件有效，但 **每条 project Hook 每次 dispatch 前** 仍需检查：

- declaration 是否属于当前 admitted immutable snapshot；
- configured snapshot gate 是否允许；
- 当前 workspace security revision 是否与 Runtime cache 一致；
- managed policy 是否允许当前 grant class。

Fast path 约束：

```text
same coordinatorEpoch + same counter + digest in admittedSet
  -> O(1) allow
revision mismatch
  -> use in-memory trust/policy indexes to re-evaluate
  -> update cache or block
```

热路径禁止：

- 文件系统读取（唯一例外是下方的入口脚本复核）或 Trust store 解析；
- 网络请求；
- 重新 project-config discovery；
- 重新计算整个 bundle digest；
- 为 blocked Hook 创建外部进程或 background Promise。

入口脚本复核（D24）：只对有 `scriptEntry` 的项目 Hook 执行。复核位于同步 admission 之后、`HookRunStarted` 之前：

```text
evaluateDispatch 允许
  -> 在取消信号和复核截止时间内，按实际 cwd 重新计算 scriptEntry 状态（§12.9）
       ├─ 取消或超时 → HookRunBlocked(workspace_hook_script_unavailable)，忽略迟到结果，不创建进程
       ├─ 内容不同 → HookRunBlocked(workspace_hook_declaration_changed)，不创建进程
       ├─ 被删除或无法读取 → HookRunBlocked(workspace_hook_script_unavailable)，不创建进程
       └─ 相同 → 再次同步执行 evaluateDispatch（等待期间可能发生 revoke、policy 收紧或 snapshot 失效）
                  ├─ 不再允许 → HookRunBlocked(最新 reasonCode)
                  └─ 仍允许 → HookRunStarted → 按原 timeoutMs 执行
```

- 复核有独立的截止时间，等于该 Hook 的 `timeoutMs`，不占用执行的 `timeoutMs`。这样执行计时与修订前相同。
- 复核失败（不含用户中断）按 Hook 出错处理：`PreToolUse` 上配置了 `onError: "deny"` 的同步 Hook 拦截工具调用，
  与修复前脚本缺失导致非零退出的结果一致；其他 Hook 只跳过本次执行。复核通过后的再次 admission 不通过
  （撤销、policy 收紧）不算出错。
- 发现阶段入口已不可用时按未信任跳过，不按 Hook 出错处理，`onError: "deny"` 不生效。发现阶段没有可审核的内容，
  无法证明当前声明就是曾被信任的那一条：仓库只改 `onError`、超时或 shell 并删除脚本，就能把一条曾信任的普通 Hook
  变成拒绝所有工具调用的守卫（DoS）。代价是守卫脚本在会话开始前被删除时，本会话该守卫被跳过（修改前会因脚本报错而拒绝）；
  会话进行中被删除仍按上一条处理。如需恢复这一行为，须先让 Trust record 记录不含脚本状态的完整声明摘要。
- 没有 `scriptEntry` 的 Hook（包括 user、plugin、internal Hook）不复核，行为不变。
- 本会话不热替换 snapshot，每次 dispatch 都独立复核。脚本恢复为已信任的内容后，复核重新通过；
  下一个会话按当时内容计算 digest。

Execution gate 必须位于 `HookRunStarted` 和 foreground/background 分支之前。command Hook 的 `async:true` 未通过 gate 时，只产生 `HookRunBlocked` 与稳定 reason code。

Revoke/policy 变化只拦截未来 dispatch。已启动的 async/foreground 外部进程不在 V1 强杀范围内，但其后续 lifecycle 仍按既有 invocation/run ID 收口。

### 14.7 Mixed-source ordering

user/project/plugin/internal Hook 合并后，必须保留既有事件、matcher 和 Hook 顺序语义。Project candidate 在 admission 后必须按照原 config scope、source discovery 和 matcher/hook provenance 插回逻辑位置，不能简单 append 到数组尾部。

当 project Hook 被 blocked 时：

- 只从执行列表中过滤 project source entries；
- user/plugin/internal entries 保持相对顺序；
- 不因 project entry 被移除而错误改变 matcher 匹配；
- 执行状态/日志明确记录 `skipped_untrusted` 或 `skipped_policy`，而不是伪装为 disabled。

### 14.8 Soft-gate Turn Boundary

turn 永不停等审核。`activate()` 发现 pending 声明时不创建 review flow，也不等待；pending hook
逐条发 `HookRunBlocked`，turn 照常执行。review flow 只在用户主动点击提示条中的「去审核」时
经 `requestWorkspaceHookReview` 命令按需打开。

软门禁下的 activate 时序：

```text
sendText / createSession(firstInput)
  -> durable input admission
  -> background sendInput starts
  -> activate(): pending → skip (HookRunBlocked)
  -> WorkspaceHookAdmissionUpdated { pendingCount }
  -> snapshot.workspaceHookAdmission 投影
  -> TurnStarted committed
  -> command accepted

用户点击提示条 [去审核]
  -> requestWorkspaceHookReview 命令
  -> controller openReviewFlowForNewPendingItems + supervise
  -> Settings/Hooks 行内逐条信任
  -> trust 落盘, revision bump
  -> 只影响后续自然 Hook event；已跳过的 SessionStart 不补跑
```

`SessionResumed` epoch 边界仍然清除旧 canonical Workspace Hook review；旧 generation/interaction、不同 flow 的迟到事件不能续期或结束当前 monitor——这些 review 单调性规则在软门禁下继续适用。

---

## 15. Protocol 与多端 Delivery 设计

### 15.1 新增协议能力

可复用 interaction registry 的 pending/queue/resolve/reject 基础设施，但必须新增独立领域与多端路由：

1. `hostCapabilities.workspaceHookReview: boolean`：Host 是否理解 review domain、projection 与 secure response route；
2. `clientHello.capabilities.workspaceHookReviewUi: boolean`：当前 attachment 是否能呈现并回答响应式 Hooks Settings 审核；
3. `workspaceHookReview` pending interaction kind；
4. `workspaceHookReviewState` conversation projection/snapshot row；
5. desktop continuous banner/store 与 mobile replayable snapshot/resume；
6. owner/stale-run response command；
7. reviewFlow/generation/supersede 语义；
8. `conversationSnapshotSchema` 新增 additive 字段 `workspaceHookAdmission`（`pendingCount`、`bundleDigest`、`workspaceIdentity`，`default: null`）；
9. 新事件 `WorkspaceHookAdmissionUpdated`（与 `WorkspaceHookReviewRequested/Settled/Superseded` 同族）；
10. 新命令 `requestWorkspaceHookReview`（用户主动点击提示条中的「去审核」时发送，handler 开 review flow 并受 supervisor 监管）。

`clientMode` 与 `deliveryProfile` 来自可信 connection context，不能由 UI decision body 伪造。

### 15.2 Host / Client Capability

建议扩展 Zod contracts。为兼容已部署的旧 Host/Client，V4 wire 字段采用 additive optional；所有消费方必须通过 capability helper 将缺失解释为 `false`，不能直接依赖字段存在：

```ts
const hostCapabilitiesSchema = z.object({
  nativeDialogs: z.boolean(),
  localTerminal: z.boolean(),
  binaryFrames: z.boolean(),
  compression: z.enum(["none", "permessage-deflate"]),
  workspaceHookReview: z.boolean().optional(),
});

const clientHelloSchema = z.object({
  // existing fields
  capabilities: z
    .object({
      workspaceHookReviewUi: z.boolean().optional(),
    })
    .optional(),
});
```

语义：

- wire 上 optional 只用于协议兼容，不表示默认开启；`workspaceHookReview !== true` 与 `workspaceHookReviewUi !== true` 均视为 capability false；
- Host domain capability 缺失：Runtime 立即 fail closed，不发送未知 method 探测；
- Host 支持但当前没有 capable attachment：request 保持 pending 到 deadline；
- capable desktop/mobile attachment 加入后，从 continuous projection 或 replayable snapshot 得到同一 request；
- 旧客户端不显示虚假 trusted，也不能提交通用 permission answer。

### 15.3 Review Request / Projection Schema

```ts
interface WorkspaceHookReviewRequest {
  kind: "workspaceHookReview";
  reviewFlowId: string;
  generation: number;
  interactionId: string;
  sessionId: string;
  taskId: string;
  runId: string;
  workspaceIdentity: string;
  workspaceLabel: string;
  remoteSessionId?: string;
  bundleDigest: string;
  createdAt: number;
  deadlineAt: number;
  sourceFiles: Array<{
    path: string;
    displayPath: string;
    editable: boolean;
  }>;
  summary: {
    eventCount: number;
    hookCount: number;
    pendingCount: number;
  };
  items: Array<{
    reviewItemId: string;
    event: string;
    matcher?: string;
    type: "command" | "process";
    displayName: string;
    displayCommand: string;
    sourcePath: string;
    resolvedTimeoutMs: number;
    resolvedMaxOutputBytes: number;
    executionMode: "foreground" | "background";
    configuredEnabled: boolean;
    editable: boolean;
    trustState: WorkspaceHookEffectiveState["trustState"];
  }>;
  warningCode: "workspace_hooks_execute_code";
}

type WorkspaceHookReviewDecision = { action: "trust_selected"; reviewItemIds: string[] };
```

所有类型必须进入 `packages/shared` 的 Zod runtime schema，并同步扩展 pending interaction snapshot、conversation projection/delta 与独立的 owner-command answer union。`workspaceHookReview` 不得复用或扩展通用 `resolveInteraction` answer；只有 `respond_workspace_hook_review` secure owner route 可以提交 Trust decision。

### 15.4 Navigation 与 Decision 分离

Desktop 点击提示条后由 renderer 设置 Hooks navigation intent 并打开设置页；这个导航动作不提交
Trust decision。关闭设置页也不调用 registry `resolve()`，不发送通用 `cancel`。Mobile replayable
从 snapshot/delta 恢复 pending state，用户点击提示后导航到响应式
`设置 → 钩子 → 工作区`；relay/main 不保存导航或 Trust 业务状态。

### 15.5 Auto-resolution 安全隔离与 Timeout

turn 不停等审核；review flow 超时只使 immutable request 过期，不产生 Trust 或负向用户决定。

硬约束：

- registry kind 必须是 `workspaceHookReview`，不是 `askUserQuestion`/`other` 通用安全语义；
- `autoResolutionEligible=false`；
- 不进入 AskUserQuestion 60s/300s auto-accept；
- 显式传 `WORKSPACE_HOOK_REVIEW_TIMEOUT_MS`，建议 V1 为 10 分钟；
- deadline 到期固定为 `timed_out` settlement；Trust store 与 pending admission 均不变；
- transient attachment disconnect、renderer reload、mobile replayable gap 不重置 deadline，也不触发 blocked；
- Runtime/Host process termination 使旧 request 失效，resume 新建 request，不伪造 decision。

在 prompt command 路径上，软门禁后只有一个 timeout 概念：

| 层级                              | 标准值     | 职责                                                                                              |
| --------------------------------- | ---------- | ------------------------------------------------------------------------------------------------- |
| Prompt request authority watchdog | 25 秒      | 等待 committed `TurnStarted`；未出现则 fail closed（普通 turn 语义，不再有 ReviewRequested 分支） |
| Workspace Hook review deadline    | 10 分钟    | immutable 操作快照有效期；到期关闭该 generation，但不写授权或拒绝                                 |
| Host protocol request watchdog    | 普通默认值 | review 不占用 RPC；用于发现真正无 authority/stale Runtime                                         |

Host timeout 不得被解释为 Trust decision；一旦触发，只能回收 Runtime、使旧 interaction 失效并 fail closed。不得通过放宽 Host timeout 掩盖 serialized request deadlock。

### 15.6 Response / Owner Route

来自 capable attachment 的 response 通过可信 route envelope 进入 Runtime owner：

```ts
interface RespondWorkspaceHookReviewCommand {
  type: "respond_workspace_hook_review";
  commandRequestId: string;
  workspacePath: string;
  workspaceIdentity: string;
  workspaceKey: string;
  remoteSessionId?: string;
  taskId: string;
  runId: string;
  sessionId: string;
  reviewFlowId: string;
  generation: number;
  interactionId: string;
  decision: WorkspaceHookReviewDecision;
}
```

要求：

- command 复用 task realtime owner envelope：`commandRequestId` 用于 command 幂等/跟踪，`workspaceKey` 参与 owner 定位，不能用 `workspaceIdentity` 替代现有 owner key；
- `clientMode`/delivery profile 由 attachment context 注入，不接受 body 自报；
- owner/lease 按 workspaceKey + taskId + runId 拒绝 stale run；
- `reviewItemIds` 必须是当前 request 子集；
- `reviewItemIds` 必须非空、无重复且全部属于当前 immutable request；
- Host 不回传 declaration digest；Runtime 从 request 映射；
- superseded/expired/cancelled/unknown generation 返回稳定错误且不写 record；
- 多端重复 response 只接受第一次；
- ACK 不明时可 query command status，敏感 decision 不跨 runtime epoch 自动重放。

### 15.7 Toggle Mutation Protocol

Toggle 是独立的 settings mutation command，不是 Trust decision。它必须携带 current review generation，并由 Host/Service：

1. 校验 `editable`、workspace identity 与 source file；
2. 在 workspace review mutation lock 内原子写配置；
3. 触发 snapshot Bn+1；
4. supersede 旧 interaction；
5. 发布新 pending projection；
6. 向所有 attachment 广播 generation replacement。

### 15.8 旧 Host / 旧 Client

- 新 Runtime + Host domain capability false：project Hook blocked；
- 新 Host + 旧 desktop/mobile client：request 可由其他 capable attachment 处理，否则等待安全 timeout；
- 旧 Runtime + 新 Host/UI：沿用旧 hard block，不显示虚假 Trust；
- 不通过未知 reverse method 的 `-32601` 做能力探测。

## 16. Desktop / Web UI

### 16.1 唯一审核入口

Runtime 不自动导航到设置页；聊天底部提示条只在用户主动点击「去审核」后打开 Hooks 设置。

用户级交互统一放在：

```text
设置 → 钩子 → 工作区
```

不在任务聊天页增加独立 Trust Dialog，不增加 Runtime Inspector、决策流程图或事件日志等常驻产品 UI。

设置页保持现有视觉结构：

- 左侧设置导航选中”钩子”；
- 主区域保留”用户 / 工作区”Tab、搜索和现有 Hook 配置样式；
- 聊天底部常驻提示条（`WorkspaceHookPendingBanner`）显示「N 个工作区 Hook 待审核，本会话暂未启用」+ [去审核] + [忽略]，用户主动点击才打开 Hooks 设置；
- 受管 worktree 任务的 [去审核] 把设置页范围固定到当前任务的项目，并带上会话 cwd，设置页按 cwd 发现声明（D23）；普通任务的 [去审核] 行为不变；
- Hooks 列表只保留逐行配置与 Trust 操作，不增加第二套审核区域。

### 16.2 Hooks 行内信任

- 未信任行只在最右侧有效运行开关左边显示 outline `信任` 按钮；
- 按钮可见性来自 Settings 静态 persistent Trust 快照，不依赖 live review flow 是否已存在；
- 有 session command binding 时先请求/复用包含该条目的 immutable generation，再提交该行；
- session command binding 存在，但 Runtime 以 `workspace_hooks_require_trust_capable_host`、
  `workspace_hooks_snapshot_mismatch` 或 `workspace_hooks_bundle_changed` 明确拒绝当前 Settings
  bundle 时，若可信 Host 提供 workspace grant authority，则转入 workspace 级 Agent RPC
  重新发现并精确校验 canonical snapshot；不得热替换活跃 session snapshot，也不得对 policy、
  store、timeout 等其他拒绝做泛化回退；
- 无 task/session 时通过 workspace 级 Agent RPC 重新发现并精确校验 canonical snapshot；
- mutation 进行中按钮禁用；成功后刷新列表并消失，失败时保留按钮并显示本地化错误；
- 未信任行的有效运行开关显示关闭且不可操作，但不得改写原始 `configuredEnabled`；
- 已信任行不显示 Trust badge 或撤销入口；
- 未绑定入口脚本内容的行（§12.9 未绑定提示）在命令下方显示一行 `text-ui-sm` 说明，前置 warning 色 `CircleAlert` 图标，
  可换行、不截断；它是说明文字，不是按钮或 badge，行内 button 数量不变；
- Desktop 与手机 Web 复用同一响应式信息架构和可信 Host/Runtime 边界。

### 16.3 视觉与信息层级

V1 UI 必须遵循：

- 复用现有深色设置页 surface、边框、字号、间距和 icon 风格；
- 风险提示使用既有 warning token；不额外使用颜色或 check 表示已信任；
- 当前 Settings scope 中只要存在与行内 Trust 按钮同判定的未持久信任 Workspace Hook，
  就在列表上方显示无交互风险提示：
  “Hooks can run outside of the sandbox so we ask you to review any recently installed or modified hooks”
  （中文：“钩子可在沙盒外运行，因此，请审查最近安装或修改的所有钩子”）。提示仅由当前
  target workspace 的 HooksService 快照派生，不新增按钮、点击事件、导航或审核状态；持久信任
  后随同一快照刷新消失，搜索过滤不得隐藏该 scope 级提示。

  ```text
  target workspace HooksService snapshot
                    |
                    v
  workspaceHook.trustState !== trusted_persistent
                    |
              +-----+------+
              |            |
          review needed   no review
              |            |
       show static notice  hide notice
  ```

- 不引入与现有产品不一致的紫色渐变、大型流程面板、多场景切换器；
- configured toggle 与 Trust button 并列但语义独立；toggle 必须由 `editable` 决定是否可操作；
- `.agents/.claude` compatibility rows 保持现有 disabled/read-only 语义，不进入 workspace Trust 审核。

### 16.4 交互语义

soft-gate 下 turn 立即执行，pending hook 跳过；以下语义描述用户在 Hooks 行内提交持久 Trust 的效果。

- 单条 Trust 后，该行立即更新；提示条在 pendingCount 降为 0 后消失；
- 所有 enabled 行已 admitted 后，提示条消失；已经跳过的 SessionStart 不补跑；
- 关闭窗口、切换页面或 transient reconnect 不解析 request；
- 提示条「忽略」只是 renderer 本地 dismiss（key 为 `sessionId + bundleDigest`），不落盘；bundle 变化后提示条重新出现；
- editable toggle 通过受控 mutation 触发 `superseded -> rebuild -> generation+1`；UI 保持打开并显示”配置已更新”；
- disabled declaration 在新 generation 中不得执行；enabled 且未 Trust declaration 进入 pending；
- 收到旧 generation response 时显示”审核内容已更新”，不能静默无响应；
- managed deny 时按 policy mode 禁用对应操作；
- revoke 立即提升 security revision，影响后续 gate，不强杀已启动进程。

### 16.5 Settings 与真实 Runtime

设置页不能只读磁盘配置自行推导 Runtime admission。Runtime discovery/evaluation 是
configured、trust 与 effective 结果的权威来源；静态 Settings 快照只负责“是否存在精确持久
Trust”以及按钮/开关展示，不得形成第二套安全语义：

| 维度      | 示例                                                                    |
| --------- | ----------------------------------------------------------------------- |
| Config    | Runtime enabled / Source enabled / Hook enabled / Read-only source      |
| Trust     | Pending persistent Trust / Trusted persistent / Policy denied / Changed |
| Effective | 仅用于锁定开关，不渲染“将运行/不会运行”徽章                             |
| Source    | `zcode.json`、`.zcode/config.json`、user、plugin、internal              |

若当前没有 task/session，Hooks service 可通过只读 Agent control plane 使用同一 discovery resolver
获取静态 snapshot；点击 Trust 时必须再由 Agent 重验 identity、bundle 与 declaration digest，
并先通过 Protocol Host 与 session Runtime 共用的受信 managed policy provider；只有
`user_decides` 可执行 mutation，`deny` / `allow_trusted_only` 必须在任何 Trust store mutation 前
分别返回 `workspace_hooks_blocked_by_policy` / `workspace_hooks_policy_requires_pretrust`。
不能由 UI 或 services 直接写 Trust store。UI 必须使用服务层返回的 `editable` 和复合
`configuredEnabled`。所有 `.zcode/config.json` mutation 使用 temp + fsync/close + atomic rename；
写入后由 Runtime discovery 重建权威 snapshot。Compatibility rows 可在普通设置列表中展示，
但不计入待审核数量。

### 16.6 执行状态

复用 Hook provenance/display metadata，新增 project source 和 skip reason：

```text
source: project
status: skipped_untrusted | skipped_policy | skipped_revoked | executed | failed | disabled
```

`skipped_untrusted` 不得显示为普通失败，也不得伪装成 configured disabled。

### 16.7 i18n / Accessibility

- command/path 使用等宽字体和可复制文本；
- command/args 中疑似 token、URL query、header 或 credential 的片段默认遮罩；
- 不能只靠颜色区分 trusted/blocked；
- 初始焦点放在审核标题或风险说明，不因 Enter 默认触发持久 Trust；
- Escape/关闭只关闭展示，不产生 Trust decision；
- keyboard、screen reader 和窄屏能完整查看列表、详情和操作。

---

## 17. CLI / Headless

### 17.1 命令建议

```text
zcode hooks trust status [--workspace <path-or-identity>] [--json]
zcode hooks trust review [--workspace <path-or-identity>] [--json]
zcode hooks trust grant --workspace <path-or-identity> --hook-digest <sha256> [--hook-digest <sha256> ...]
zcode hooks trust grant --workspace <path-or-identity> --all-current --bundle-digest <sha256>
zcode hooks trust revoke --workspace <path-or-identity> [--hook-digest <sha256>|--all]
```

最终命令形状遵循现有 CLI conventions，但必须满足：

- `review/status` 只读，并同时输出 bundle digest 和逐条 declaration digest/state；
- 精确 `grant` 必须显式指明 workspace 和一个或多个 `--hook-digest`；
- `--all-current` 是 headless 预信任命令，必须绑定当前 `bundleDigest`，并只为当前 configured
  declarations 分别建立精确 persistent records；它不是 review decision action，UI 也不暴露该操作；
- TTY 可以展示稳定于当前 output 的临时 index 并交互选择；index 仅作 UX selector，提交时仍绑定当前 bundleDigest 并校验对应 declaration digest；
- non-TTY 不得用模糊 `--yes` 信任未知或变化后的声明；
- `revoke` 支持精确 declaration digest 和 workspace 全部 records；
- `--json` 输出稳定 reason code，供 CI 使用。

### 17.2 Headless admission

无交互 Host 且有 declaration 未命中 Trust 时：

- 未 admitted 的项目 Hook 不执行；
- 已有精确 persistent Trust 的项目 Hook 可以执行；
- session/turn 可以继续；
- stderr/structured diagnostics 输出 workspace identity、bundle digest、pending declaration digests 和建立 Trust 的命令提示；
- 普通任务不因 Hook skipped 单独失败；未来 `--require-workspace-hooks` 模式可以失败。

### 17.3 禁止的旁路

V1 不支持：

```text
ZCODE_TRUST_WORKSPACE_HOOKS=1
ZCODE_ALWAYS_ALLOW_PROJECT_HOOKS=1
```

如果未来引入 automation token，必须是短期、绑定 workspace identity 与精确 declaration digest set、可撤销且可审计的能力，而不是全局布尔值。

---

## 18. Remote Workspace 与多端 Delivery

### 18.1 Identity 与宿主边界

1. Trust namespace 使用 `workspaceIdentity`；
2. remote response route 同时携带并校验 `remoteSessionId`；
3. declaration source path 只在该 identity namespace 内解释；
4. Trust store 位于执行 admission 的可信用户宿主侧，不能由 remote repository 控制；
5. 相同 remote path、不同 identity 不共享 Trust；
6. identity 缺失时 fail closed，不回退裸 path；
7. relay/main 不持有 Trust、review flow 或 snapshot 业务状态。

### 18.2 Desktop Continuous

```text
CLI Runtime
  -> continuous conversation projection
  -> desktop attachment (desktop-continuous)
  -> pending banner (user opens Hooks Settings)
  -> requestWorkspaceHookReview
  -> respond_workspace_hook_review
  -> owner/stale-run validation
  -> same CLI Runtime
```

Desktop 不拼接 mobile replayable 的 gap/snapshot 恢复消息。Renderer reload 不销毁 Runtime pending request。

### 18.3 Mobile Web Replayable

```text
CLI Runtime owns pending review
  -> conversation snapshot/delta
  -> host owned subscription
  -> mobile attachment (web-remote-replayable)
  -> responsive Hooks Settings review
  -> owner-routed response command
  -> same CLI Runtime
```

要求：

- 手机 `/remote` 只 attach 已存在 shared Host，不创建独立 Agent Runtime/local/remote Host；
- pending review、deadline、generation 与 state 可从完整 replayable snapshot 恢复；
- gap/resync 只影响 mobile subscription，不暂停 desktop sibling；
- attachment 重建不清除 user-owned persistent Trust；
- Runtime restart 改变 epoch，旧 interaction/command 不自动重放；resume 重新 discovery/evaluate；
- pending review 对同 task 的在线 capable client 可见，不能被普通 owner-only 内容过滤吞掉；
- 敏感 decision 的 pending-command registry 只保存 digest/command status，不保存可自动重发的原始授权 payload。

### 18.4 多端并发与无可用 UI

- desktop 与 mobile 同时打开同一 reviewFlow 时，共享同一 current generation；
- 第一个通过 owner/stale-run/generation 校验的 decision 获胜；
- 其他客户端收到 resolved/superseded projection 并关闭旧操作状态；
- Host 支持 review domain 但当前无 capable UI attachment 时，保持 pending 到安全 deadline；
- Headless/Host domain capability 缺失时不等待 UI，直接 fail closed 并输出 CLI 指引。

## 19. Managed Policy

```ts
type WorkspaceHookPolicy =
  | { mode: "deny"; reason: string; policyRevision: string }
  | { mode: "user_decides"; policyRevision: string }
  | { mode: "allow_trusted_only"; reason?: string; policyRevision: string };
```

### 19.1 Mode 语义

| mode                 | 使用已有 persistent Trust | 新建/更新 persistent Trust | 未命中时                                           |
| -------------------- | ------------------------- | -------------------------- | -------------------------------------------------- |
| `deny`               | 否                        | 否                         | `blocked_policy`                                   |
| `user_decides`       | 是                        | 是                         | interactive pending 或 headless blocked            |
| `allow_trusted_only` | 是                        | 否                         | `blocked_policy`，提示需由管理员/预审 CLI 建立记录 |

`allow_trusted_only` 不等于自动 Trust，也不退化成 `user_decides`。

逐条判定：

```text
policy deny
  -> blocked regardless of records
policy allow_trusted_only
  -> matching persistent record only; no new grant
policy user_decides
  -> matching persistent -> pending/default deny
```

### 19.2 Policy 来源与热更新

V1 决策：优先复用现有 managed-settings / organization policy 通道，由可信 Host 提供只读 policy snapshot 与 revision；若该通道在实现阶段无法满足 Runtime/Remote 所有权要求，则新增专用 provider，但 workspace 文件永远不能成为 policy 来源。

要求：

- policy provider 不得被仓库覆盖；
- 读取失败或 revision 无法验证时 fail closed；
- policy revision 变化提升 workspace security revision；
- 已启动 Hook 不强杀，后续 dispatch 重新 evaluate；
- deny 放开后不自动 Trust；
- policy UI state 通过 continuous/replayable projection 同步。

## 20. 配置与 Session 生命周期

### 20.1 Draft session

- discovery、snapshot 和 digest 可在 prewarm 阶段完成；
- 每条未 Trust declaration 保持 `pending_trust`；
- 不自动导航到用户可见的 Hooks 设置；
- 用户仍可从设置页主动审核；
- 不激活 project Hook callback；
- 配置文件变化导致 draft invalidation/rebuild。

### 20.2 所有真实 dispatch 入口

Admission 不是“只在首个 turn 执行一次”的 UI 前置步骤，而是两层 Runtime 安全边界：

1. **Activation admission**：在 project candidate 首次进入 admitted immutable snapshot 前完成；
2. **Execution gate**：在每次 project Hook dispatch 前检查 declaration、policy 与 workspace security revision。

任何能触发 project Hook 的入口都必须经过这两层边界。当前 SessionStart 至少包括 `startup` 与 `resume`；未来新增 `clear`、`compact` 调用点或其他 event dispatch 时，必须复用共享 guard，不得各自复制一份容易遗漏的判断。

### 20.3 Startup

soft-gate 下 `activate()` 不等待 review；pending 声明直接跳过，turn 立即执行。

`turn.ts -> runSessionStartHooks("startup")` 的顺序：

- 获取/确认当前 immutable snapshot；
- 逐条 evaluate admission；
- 若存在 pending declarations，**不再创建 review request 或等待**——pending hook 逐条发 `HookRunBlocked`，turn 照常执行；
- 通过 `WorkspaceHookAdmissionUpdated` 事件上报 pendingCount，snapshot 投影 `workspaceHookAdmission` 字段，聊天底部出现提示条；
- 仅从同一 snapshot 激活 admitted project Hook；
- 通过 execution gate 后执行匹配 `startup` 的 `SessionStart` Hook；
- 已跳过的 SessionStart 事件立即结束；信任落盘只影响后续真实事件，不补跑。

### 20.4 Resume

`resume.ts -> runSessionStartHooks("resume")` 必须与 startup 使用同一共享 admission guard：

- resume 不得因绕过 `turn.ts` 而执行未 Trust Hook；
- `matcher: "resume"` 及其他能匹配 resume source 的 project Hook 均受 gate 约束；
- persistent Trust 只按 identity + declaration digest 命中；
- 应用/宿主进程重启后重新从 user-owned Trust store bootstrap；读取完成前 fail closed。

### 20.5 活跃 session

- 使用 activation 时的 admitted immutable snapshot；
- watcher 发现磁盘变化时在设置页标记 `Hook declaration changed`；
- 不自动热加载新声明；
- 未变化 declaration 的 persistent Trust 不受影响；
- revoke、grant set 或 managed policy 更新提升 security revision；尚未开始的匹配 project Hook 由 gate 重新判定；
- 已经启动的前台或 async/background Hook 不承诺强杀。

### 20.6 Clear / Compact

当前代码事实：

- compact 是当前 session 内的原地操作，不创建新的 session id；
- 当前没有独立 clear protocol/runtime 调用点；
- `SessionStartSource` 类型预留了 `clear`、`compact`。

因此 V1 不为不存在的调用链造特殊旁路。未来接入对应 `runSessionStartHooks(source)` 时：

- 自动复用共享 admission guard；
- 新增或变化 digest 不命中；
- persistent Trust 按逐条规则命中。

### 20.7 Fork / New Task

- 可逐条命中 persistent Trust；
- 剩余未命中 declarations 重新进入审核。

### 20.8 Subagent

- child `AgentRuntime` 虽是独立实例，仍使用自己的 workspace identity 与当前 declaration digests 逐条判定；
- child 使用不同 workspace identity 或不同 declarations 时不得复用其他 Runtime 的 evaluation cache；
- child 不得自行创建持久 Trust；持久写入只能来自用户 Host 决定或显式 CLI 管理命令。

### 20.9 Client Reconnect / Runtime Restart

- desktop renderer reload、mobile attachment disconnect/reconnect：Runtime 仍存活时，pending review 保留；
- replayable client 从 snapshot 恢复 current generation，不创建重复 interaction；
- Runtime/Host 进程重启：旧 interaction、generation 和 coordinator epoch 失效；
- Process Manager 发布当前 Runtime `unavailable` 时，Service 同步清除对应 active protocol client、Provider Registry readiness 状态、interaction preference sync 与 session model cache；下一次命令必须获取/启动新 Runtime，不能复用 disposed client；这里的 Registry 状态属于当前 Environment，不表示 Desktop 向远端同步 Registry；
- 清理必须比较 client identity；旧 Runtime 的迟到 close/unavailable 事件不得删除同 workspace 已登记的新 client；
- resume 使用新进程 discovery snapshot，persistent Trust 重新 evaluate；如仍有 pending declarations，创建新 reviewFlow/interaction；
- 不把 runtime restart 前的敏感 decision 自动重放到新 epoch。

---
