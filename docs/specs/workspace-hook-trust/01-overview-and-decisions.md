# Workspace Hook 手动 Trust 机制规格（Settings-centered）

> **2026-08-13 持久信任简化修订：** 最新产品语义见
> [`workspace-hook-trust-persistent-only.md`](./workspace-hook-trust-persistent-only.md)。
> Workspace Hook 只保留精确声明的逐条持久 Trust。本文各规范章节已按当前 schema
> 收敛；已废弃的授权状态机不再作为可执行的 NL→Code 输入。

> **交互模型（2026-08 当前事实）：** 发送 prompt 时若存在未信任 Hook，turn 不等待人工审核；
> pending Hook 本轮产生 `HookRunBlocked` 并跳过，聊天底部显示提示条。用户主动进入 Hooks
> 设置后只能逐条建立持久 Trust；已跳过的 SessionStart 不补跑。详细时序见
> [`workspace-hook-trust-soft-gate.md`](./workspace-hook-trust-soft-gate.md)。

| 字段      | 值                                                                                                                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态      | 已实施；当前交互为 persistent-only + soft-gate，静态与自动化检查完成，最终真实 Desktop 人工验收由产品方执行                                                                                                         |
| 日期      | 2026-08-07                                                                                                                                                                                                          |
| 适用范围  | ZCode CLI Runtime、ZCode Protocol v4、Desktop/Web UI、Remote Workspace、Headless CLI                                                                                                                                |
| 主要对象  | workspace/project 级 `zcode.json` 与 `.zcode/config.json` Hooks                                                                                                                                                     |
| 安全基线  | 默认拒绝、显式授权、声明变化按条失效、策略拒绝优先                                                                                                                                                                  |
| 关联文档  | `docs/security/deep-link-project-trust-boundary.md`；`docs/web-remote-control/web-remote-control-architecture.md`；`docs/web-remote-control/task-realtime-sync.md`；`docs/web-remote-control-task-command-queue.md` |
| 交互方案  | `设置 → 钩子 → 工作区` 内完成审核；不使用任务页独立 Trust Dialog                                                                                                                                                    |
| 交互 Demo | `docs/specs/workspace-hook-trust-demo.html`（历史原型，已由 persistent-only 规格取代）                                                                                                                              |
| 人工验收  | `docs/testing/workspace-hook-trust-manual-acceptance.md`；fixture 由 `scripts/create-workspace-hook-trust-uat-fixture.mjs` 生成                                                                                     |

## 1. 摘要

本节摘要描述当前实现；交互和状态以
[`workspace-hook-trust-persistent-only.md`](./workspace-hook-trust-persistent-only.md) 与
[`workspace-hook-trust-soft-gate.md`](./workspace-hook-trust-soft-gate.md) 为准。本文只描述当前
持久 Trust 与 soft-gate 契约，不保留旧交互模型的规范性细节。

安全基线、隔离 discovery、Trust domain、Runtime admission、Desktop/Mobile Review、Remote
route、CLI/Headless、rollout 与 telemetry 已完成，并由 persistent-only 与 soft-gate 收敛为：

- workspace/project Hook 声明由 Runtime discovery 规范化为 immutable snapshot，未 admission 前不能进入可执行路径；
- Desktop 在 `设置 → 钩子 → 工作区` 展示 Hook 配置；未信任行只提供逐条持久“信任”，并将有效运行开关显示为关闭且不可操作；已信任行不显示额外 Trust 状态徽章；
- 无 capable Host、旧客户端、stale generation、snapshot mismatch、Trust store 失败与配置 rebuild 失败均 fail closed；
- Desktop continuous 与 Web/Mobile replayable 共享同一 Runtime review projection；response 绑定 task/run/remoteSession/runtime epoch，敏感命令只做 ACK query、不自动重放；
- Headless 提供 exact status/review/grant/revoke 与 pretrust diagnostics；trusted rollout gate、脱敏 telemetry、安全/远控/用户文档和旧诊断迁移由 Phase 6 完成。

本规格引入独立于普通 Hook 启用状态的 **Workspace Hook Trust Admission**，并明确采用 **Settings-centered** 交互：

1. 从项目配置中发现 Hook，但先不把它转换为可执行 callback；
2. 对当前项目 Hook 声明形成不可变 `HookBundleSnapshot`；
3. 为 bundle 计算 `bundleDigest`，同时为每条 Hook 声明计算 `hookDeclarationDigest`；
4. 持久 Trust 以 `workspace identity + hook declaration digest` 为权限 key，支持逐条审核；
5. 用户可在 `设置 → 钩子 → 工作区` 主动信任；若任一真实 project Hook dispatch 入口发现未审核声明，Runtime **不再停住 turn 或强制跳转设置页**——pending hook 本轮直接跳过（`HookRunBlocked`），turn 立即执行，聊天底部出现常驻提示条（N 个 Hook 待审核 + 去审核/忽略），用户主动点击才打开 Hooks 设置（详见软门禁 spec）；
6. 设置界面对每条未信任声明只提供持久 `Trust`，信任与配置开关保持正交；
7. 关闭设置界面或客户端 attachment 暂时断开不产生安全决定；提示条 dismiss 只是本地隐藏，不落盘；pending admission 可通过 continuous event 或 replayable snapshot 恢复。信任落盘只影响后续自然 Hook 事件，已经跳过的 SessionStart **不补跑**，最早在下一次真实 SessionStart 生效；
8. Hook 声明变化只使受影响的 declaration digest 失效；snapshot/bundle digest 仍用于保证 review 与 execution 一致；
9. 无交互环境默认 fail closed，必须通过显式 CLI 命令预先建立精确 Trust；
10. 企业/托管策略 deny 优先于任何用户授权；
11. 未信任声明的有效运行开关保持关闭且不可操作，展示或信任动作不得改写原始 workspace 配置；信任成功后按真实 `configuredEnabled` 恢复开关；
12. Desktop 使用 `desktop-continuous`，手机 Web 使用 `web-remote-replayable`；二者连接同一 Host/Runtime，审核命令通过可信 attachment 与 owner/stale-run 路由提交。

此设计授权的是 **设置页中展示的当前 Hook 声明**。如果声明能识别出直接入口脚本，授权同时绑定该脚本的当前内容（§12.9，D24）。
授权不覆盖入口脚本再加载的代码，也不覆盖无法识别入口的声明所引用的脚本。

---

## 2. 背景与现状

### 2.1 当前安全修复

`apps/zcode-cli/packages/adapters/src/config/project-config.adapter.ts` 当前分两条隔离路径处理项目 Hooks：

1. `loadProjectConfigFile()` 在检测到 `result.config.hooks` 时产生诊断，并把声明保存在独立 candidate/snapshot side-channel：

```text
config_project_hooks_pending_trust
Project hooks are pending workspace trust and remain blocked
```

2. `normalizeProjectConfig()` 仍从返回的 executable `RuntimeConfigPatch` 中剥离整个 `hooks` 字段；candidate 不会被配置合并器或 configured runner 消费。

该行为修复了以下攻击链：

```text
外部 deep link / 未信任目录
  -> 打开攻击者控制的 workspace
  -> 自动发现项目配置
  -> SessionStart Hook 在 startup 或 resume 路径执行 shell/process
```

因此，新的 Trust 机制不能只在 renderer 设置页增加开关，也不能只在某一个 `turn.ts` 调用点临时判断。安全边界必须位于 **项目 Hook 从配置声明进入可执行 Runtime 之前，并覆盖所有 Hook dispatch 入口**。

### 2.2 设置页与 Runtime 语义不一致

Phase 1 的 Settings Service 与 Runtime Adapter 已复用同一 discovery/canonical resolver，能够展示项目 Hook snapshot、真实 configured gates、source provenance 与 `editable`。Runtime 的 executable patch 仍始终剥离项目 Hook，因此当前 UI 展示的是“已配置但未 admission”的状态，而不是可执行状态。

新模型必须明确区分：

```text
configuredEnabled  Hook 配置是否启用
trustState         当前声明是否通过 Trust admission
effectiveRunnable  本次上下文中是否实际允许执行
```

不能继续使用一个 `enabled` 同时表示“配置启用”和“安全允许执行”。

### 2.3 配置发现不是单文件模型

在 Git worktree 内，项目配置从当前目录向 worktree root 发现：

```text
<dir>/zcode.json
<dir>/.zcode/config.json
```

并按 root 到 cwd 的顺序合并；显式 `projectConfigPath`（目前主要由测试和少数构造链路透传）在 discovery files 之后追加，属于前向兼容能力，不作为 V1 UI 主路径。

**非 Git 目录的现有行为不同：** `getProjectConfigDirectories()` 最终只返回 `cwd`，不会把途中父目录加入发现范围。Snapshot builder 必须复用这一行为，不能自行实现“非 Git 也向父目录扫描”的另一套规则。

因此 discovery snapshot 不能只代表某一个 `.zcode/config.json` 文件，也不能只 hash 最终 UI 展示文本。完整 bundle 必须覆盖真实发现范围、来源、相对顺序和合并结果；逐条 Trust 的 declaration digest 也必须包含该 Hook 的 source、event、matcher、位置和全部已知执行语义。

### 2.4 Draft prewarm 与真实执行时机不同

V4 composer 会提前创建 draft session，但 draft prewarm 不执行 Hook。

`SessionStart` 当前至少有两条真实执行路径：

- `turn.ts` 调用 `runSessionStartHooks("startup", ...)`；
- `resume.ts` 调用 `runSessionStartHooks("resume", ...)`。

`runSessionStartHooks()` 的 matcher source 类型还预留了 `clear` 和 `compact`。虽然当前没有对应独立调用点，未来新增时必须自动继承 admission，不得成为旁路。

本规格不在 draft prewarm 阶段自动打开审核界面。用户可以提前在设置页主动审核；当任何可能 dispatch workspace Hook 的真实入口到达时，Runtime 必须先完成 admission，再允许匹配该 source/event 的项目 Hook 运行。

---

## 3. 术语

### 3.1 Workspace Hook / Project Hook

来源于 workspace 项目配置发现范围内 `zcode.json`、`.zcode/config.json` 或显式 `projectConfigPath` 的 Hook。

本文统一称为 **Workspace Hook**；代码来源枚举建议使用 `project`，以保持与现有 `ConfigScope.Project` 一致。

### 3.2 Hook Bundle

对一个 workspace 本次配置发现得到的、所有与项目 Hook 执行有关的声明进行规范化后的集合。

### 3.3 HookBundleSnapshot

在 admission 之前创建的不可变内存快照。用户看到的摘要、canonical digest 和实际执行必须来自同一个快照。

### 3.3.1 Hook Declaration Digest

对单条 `CanonicalWorkspaceHookEntry` 的执行语义进行 versioned canonical serialization 后计算的 digest。持久 Trust 和逐条 revoke 以该 digest 为内容边界。

如果声明能识别出直接入口脚本（§12.9），脚本的相对路径和内容状态也进入该 digest。
声明不变、只改脚本内容，该条 Trust 同样失效。

`bundleDigest` 仍存在，但用于标识本次完整 snapshot、检测 review/execute 不一致和聚合诊断，不再作为 V1 唯一的持久 Trust 粒度。

### 3.4 Workspace Identity

Trust 的 workspace 维度身份：

- 本地 workspace：使用协议/服务层已有的 canonical `workspacePath` / `workspaceKey`；
- 远程 workspace：保留 `workspaceIdentity` 的 host 命名空间，路径取执行目录 `workspacePath`；
  远程 identity 永远不落入本地命名空间，也不进入受管 worktree 继承；
- 不允许仅用远程机器上的裸 path 作为身份；
- identity 对 Trust 服务应作为 opaque string，不由 Trust 服务自行猜测或重新拼接。

**Trust identity 与 workspaceKey 分离（2026-11-03，D23）：** Trust record 的读写键称为 Trust identity，
由共享 resolver `resolveWorkspaceHookTrustIdentity` 计算。远程 identity 保留 host 命名空间、路径取执行目录；
本地使用执行目录，本地且通过严格校验的 ZCode 受管 worktree 则归一为源仓库中对应的路径
（见 `docs/git/worktree.md`）。不能用调用方自报的其他 identity 查找或写入 Hook Trust。
review binding、command 路由、Security Revision 载体和远控仍按 `workspaceKey` 匹配。

### 3.5 Trust 生命周期

Workspace Hook 的授权只来自 user-owned Trust store 中的精确持久记录。`sessionId`、`taskId`、
`runId`、`reviewFlowId` 与 `interactionId` 只用于把一次审核命令绑定到当前可信 Runtime 快照，
不能扩大 Trust 的作用域。授权是否成立只取决于
`workspace identity + hook declaration digest` 精确记录以及当前 policy/snapshot gate。

compact、resume、fork、new task 与 subagent 均不得生成或继承额外授权；它们只能重新使用同一
workspace identity 下仍匹配当前 declaration digest 的持久记录。受管 worktree 使用源仓库的
record，是 Trust identity 归一（D23）的结果，不是新的授权：record 集合与 digest 都不变，worktree 中
声明一旦变化，仍按条回到 pending。Runtime 重建后必须从 Trust
store bootstrap，并在读取完成前 fail closed。

### 3.6 Trust Record

用户域安全存储中的持久记录，表示某个 `workspace identity + hook declaration digest` 已被用户选择信任。当前产品每次从 Hook 行建立一条精确记录。

### 3.7 Admission

项目 Hook 在进入 Runtime 可执行集合前的安全判定。Admission 与普通工具 permission、Hook 的 enabled 状态是不同维度。

---

## 4. Goals

1. 允许用户明确授权 workspace 当前 Hook 声明，而不是永久屏蔽所有项目 Hook。
2. 默认保持 fail closed，未授权项目 Hook 不得进入可执行路径。
3. deep link、普通文件夹打开、最近 workspace、remote workspace 使用同一 admission 边界。
4. 不在用户只浏览 workspace 或 composer draft prewarm 时打扰用户。
5. 用户未建立 Trust 时仍能继续使用任务，仅跳过 workspace Hook。
6. 项目 Hook 声明变化后自动要求重新授权。
7. UI 在现有 `设置 → 钩子 → 工作区` 中提供逐条 Trust，并以锁定关闭的有效开关表达未信任状态。
8. Headless/automation 有确定、可审计、无隐式提权的行为。
9. Trust 数据不写入项目仓库，避免项目自我声明为可信。
10. 保持 user Hook、plugin Hook、internal Hook 的现有行为和执行顺序语义。
11. 支持显式 revoke，且后续项目 Hook 执行及时停止获得 admission。
12. 形成可扩展的策略接口，允许未来加入 managed deny/allow policy。

---

## 5. Non-goals

1. 不验证完整供应链。只绑定能识别的直接入口脚本内容（§12.9）。入口脚本再加载的文件、解释器、二进制、依赖包和网络资源不在范围内。
2. 不为项目 Hook 建立新的 OS sandbox；Hook 仍使用既有 Hook executor 能力。
3. 不把 Hook Trust 合并进普通工具 permission prompt。
4. 不改变 workspace MCP 的既有信任策略。
5. 不改变项目 subagent profile 的 `permissionMode` 安全边界。
6. V1 不提供“永久信任该 workspace 内以后所有 Hook 变化”。
7. V1 不提供“按整个 Hook event 永久放行”的粗粒度授权；Trust 目标是实际 Hook 声明。
8. V1 不通过环境变量静默创建持久 Trust。
9. V1 不在 workspace 配置文件中写入 trust token、签名或 allowlist。
10. Revoke 不负责终止已经启动的外部 Hook 进程；进程取消属于后续独立能力。
11. 不为了识别脚本入口而解析通用 Shell 语法。无法识别入口的声明保持原有的声明级 Trust，不新增审批或阻断（D24）。

---

## 6. 威胁模型与安全原则

### 6.1 需要防御的场景

- 攻击者通过 deep link 诱导用户打开包含恶意 Hook 的目录；
- 克隆仓库后，首条消息触发 `SessionStart` Hook；
- 项目修改 Hook 配置后继续复用旧 Trust；
- Trust 之后声明不变，只替换 Hook 直接调用的工作区脚本，借旧 Trust 执行新代码；
- 远程 workspace 仅因路径相同而错误复用另一主机的 Trust；
- renderer/UI 被绕过，CLI 或协议调用直接创建 Runtime；
- draft prewarm 在没有明确用户意图时触发授权或执行；
- review 时展示一份配置，批准后执行时重新读取另一份配置；
- 企业策略明确禁止项目 Hook，但本地用户 Trust 将其覆盖。

### 6.2 安全原则

1. **Default deny**：没有明确 admission 结果就不执行项目 Hook。
2. **Runtime-enforced**：判定发生在 Runtime 可执行集合形成之前，不依赖 UI 自律。
3. **Content-bound**：持久 Trust 与当前单条 Hook declaration digest 绑定；bundle digest 用于 snapshot 一致性。
4. **Identity-bound**：Trust 与 workspace identity 绑定。
5. **Policy-first**：managed deny 高于用户 Trust。
6. **Snapshot consistency**：review、digest、执行使用同一不可变快照。
7. **No repository self-trust**：项目内容不能写入或声明自身 Trust。
8. **Explicit automation**：无交互环境只接受显式、可审计的预授权命令。
9. **Graceful refusal**：拒绝 Hook 不等于拒绝使用 workspace。
10. **Honest wording**：UI 必须说明授权的是 Hook 声明，不保证被调用脚本内容不变化。

---

## 7. 最终用户决策树

```mermaid
flowchart TD
    A["发现 workspace/project 配置"] --> B{"是否存在 project Hook candidates?"}
    B -- "否" --> N["无需 Trust；继续 Runtime"]
    B -- "是" --> C["冻结 HookBundleSnapshot Bn"]
    C --> D["解析真实 enabled gates，计算 bundle/declaration digests"]
    D --> E{"Managed policy mode?"}
    E -- "deny" --> P["blocked_policy"]
    E -- "允许评估" --> F["查询 persistent Trust"]
    F --> G{"即将 dispatch 的 enabled Hook 是否全部 admitted?"}
    G -- "是" --> R["激活同一 snapshot 中 admitted Hook"]
    G -- "否" --> H{"是否到达真实 dispatch 入口?"}
    H -- "否：draft/discovery" --> W["pending_trust；不自动打开"]
    H -- "是" --> Q["产生 HookRunBlocked；跳过 pending Hook；turn 继续"]
    Q --> K["投影 pendingCount；会话提示可按需进入 Hooks 设置"]
    K --> L{"用户是否逐条点击 Trust?"}
    L -- "是" --> J["创建/复用 immutable review generation，或走无 session pretrust RPC"]
    J --> M["重验 identity + bundle + declaration，写 persistent record"]
    L -- "否/关闭/断连/超时" --> V["不写 Trust；pending admission 保持"]
    L -- "修改 editable toggle" --> U["原子写配置；generation n superseded"]
    U --> C2["重新 discovery，构建 Bn+1 与 generation n+1"]
    C2 --> F
    M --> G
    R --> Z["与 user/plugin/internal Hook 按 provenance 顺序执行"]
    P --> Z
    Q --> Z
```

### 7.1 Dismiss、断连与终止语义

以下事件不是 Trust decision：

- 关闭或离开设置页；
- desktop renderer reload；
- mobile Web 页面刷新或 replayable attachment 暂时断开；
- 同一 Runtime 仍存活时的 transport gap/reannounce。

这些事件都不写 Trust、不调用通用 `cancel`，pending admission 保持有效，并从 Runtime projection/snapshot 恢复。

只有以下事件终结当前 review generation：

- 用户对精确选中声明提交持久 Trust；
- configured toggle mutation 成功提交后，旧 generation 被 `superseded` 并由新 generation 替换；
- `WORKSPACE_HOOK_REVIEW_TIMEOUT_MS` 到期，仅使 immutable request 过期，不写任何用户决定；
- session 明确取消/删除；
- Runtime/Host 进程终止。进程终止不伪造用户决定；后续 resume 必须重新 discovery/evaluate，并创建新的 interactionId。

### 7.2 审核中 Toggle 的原子替换

审核中的 toggle 不修改旧 immutable snapshot。对于 `editable=true` 的当前 workspace `.zcode/config.json`：

```text
acquire workspace review mutation lock
  -> validate proposed config in memory
  -> atomic write temp + fsync/close + rename
  -> rebuild discovery snapshot Bn+1
  -> mark generation n superseded
  -> atomically install generation n+1
  -> re-evaluate persistent Trust
  -> preserve renderer presentation state
```

约束：

- 旧 interactionId 的迟到 response 返回 `workspace_hooks_review_superseded`，不得写 Trust；
- disable 后的新 snapshot 中该 declaration 不得从旧 enabled snapshot 执行；
- enable 后若 declaration 未 Trust，则进入新 pending generation；
- 如果写入或重建失败，当前任务 fail closed，旧 generation 不可继续执行，UI 显示配置写入/解析错误；
- `bundleDigest` 继续包含 configured gates，不为迁就 UI toggle 削弱 snapshot identity。

### 7.3 没有项目 Hook 的语义

不得创建空 review flow 或无意义 Trust Record。设置页可以展示普通空状态。

## 8. 已采纳的产品与架构决策

### D1. Trust 粒度

**采纳：** `workspace identity + hook declaration digest`，只支持逐条持久 Trust。

辅助标识：`bundleDigest` 用于冻结完整快照、关联 pending request、校验 response 和执行一致性，但不是允许未来 bundle 整体变化的永久授权。

理由：

- 逐 Hook 审核让用户能明确看到自己信任的是哪一条命令；
- 单条 Hook 变化只需要重新审核受影响声明，避免无关 Hook 被整体打回 pending；
- workspace identity 防止相同命令在不同本地/remote workspace 间错误共享 Trust；
- declaration digest 必须包含 event、matcher、source、顺序和所有执行相关字段，防止“看似同名但执行语义不同”的声明复用 Trust；
- 每次 mutation 必须绑定显式选中的精确 declaration；现行 UI 每次只提交当前行。

### D2. 询问时机与承载界面

**采纳：** 信任操作统一发生在 `设置 → 钩子 → 工作区`。任何真实 workspace Hook dispatch
入口发现 pending 声明时，本轮只产生 `HookRunBlocked` 并继续 turn；Host 不阻塞 turn、
不强制打开设置。会话提示条允许用户主动进入同一 Hooks 设置。

当前必须覆盖：

- startup：`turn.ts -> runSessionStartHooks("startup")`；
- resume：`resume.ts -> runSessionStartHooks("resume")`；
- 其他 Hook events 的每次 dispatch；
- 未来接入的 `clear` / `compact` SessionStart source。

推荐把 SessionStart admission 下沉到共享的 `runSessionStartHooks(source, ...)` 前置路径，而不是只在 `turn.ts` 打补丁，从结构上避免 resume/未来 source 绕过。

不采用任务聊天页的独立 Trust Dialog。

理由：

- Trust 是 workspace Hook 的长期安全状态，和 Hook 来源、配置、启停、撤销属于同一设置上下文；
- 打开 workspace 或 draft prewarm 不自动导航到 Hooks 设置；
- Runtime 的强制边界按所有 execution entry point 定义，不按某一产品路径定义；
- 设置页只是决策入口，安全判定仍由 Runtime/Trust Service 强制执行。

### D3. 用户操作集合

**采纳：**

- `Trust`：只持久信任当前 workspace 中当前行的精确 Hook declaration；
- `Enable / Disable`：只修改 configured 状态，不隐式创建或删除 Trust；未信任时有效运行开关显示关闭且不可操作；
- `Revoke`：底层保留精确撤销能力，但当前 Hook 列表不显示撤销按钮；
- 关闭设置、忽略提示、超时或断连均不构成用户决定，也不写负向状态。

V1 不提供 `Always trust this workspace`，也不提供对未来新增 Hook 的 wildcard。

理由：

- 只保留可解释、可审计的逐条持久授权；
- configured toggle 与 Trust 分离，避免“开关一开就执行未知代码”；
- 所有动作都映射到清晰、可测试、可撤销的状态。

### D4. 拒绝后的任务行为

**采纳：** 任务继续，只跳过 project Hook。

理由：

- Hook 通常是增强能力，不应劫持 workspace 的基本可用性；
- 用户可以在不执行未知代码的前提下查看和修改项目；
- 与当前“项目 Hook 被忽略但任务可用”的安全基线兼容。

### D5. 配置变化语义

**采纳：** 重新构建 snapshot；变化后的 declaration digest 不命中旧 Trust，未变化的 declarations 可以继续命中。

细化：

- `command`、process `args`、command `async`/`shell`、归一后的 timeout/max-output、event、matcher、source identity 或语义顺序变化：对应 declaration 需要重新审核；
- 仅 `configuredEnabled` 变化：不删除持久 Trust；重新启用时仍可命中相同 declaration digest，但 effectiveRunnable 仍由 enabled 与 policy 共同决定；
- 新增 Hook：新 declaration 为 pending，不影响未变化 Hook 的持久 Trust；
- 删除 Hook：记录可保留用于审计，但当前状态不再展示为 active；
- 尚未开始真实 turn 的 draft session：失效并重建 snapshot；
- 已开始的活跃 session：保持启动时获准的不可变 snapshot，不热替换磁盘新声明；
- 后续显式 reload/restart：使用新 snapshot 并逐条重新判定。

理由：

- 防止批准后替换命令；
- 降低 bundle 中无关变化导致的重复审核；
- 保持 configured、trusted、effective 三个维度独立。

### D6. Revoke 语义

**采纳：** 支持逐条 revoke 和 workspace 范围批量 revoke。

逐条 revoke：

- 删除目标 `workspace identity + hook declaration digest` 持久 Record；
- 后续尚未开始的目标 Hook execution 立即 blocked。

批量 revoke：

- 删除当前 workspace identity 下指定或全部 declaration records；
- 不强杀已启动的 Hook 进程。

理由：

- 与设置页逐 Hook 状态和操作保持一致；
- 立即阻止未来执行符合用户预期；
- 强杀外部进程需要可靠 process ownership、cancel 和清理合同，超出本规格范围。

### D7. Headless / Bot / Automation

**采纳：** 默认 fail closed，并提供显式 CLI Trust 管理命令。

理由：

- headless 没有可信交互界面，不能自动选择 Allow；
- 通过命令预授权比环境变量更可审计；
- CI 可以显式查看 digest，再决定是否 trust。

### D8. Remote identity

**采纳：** Remote 使用 `workspaceIdentity`，不使用裸 remote path。

理由：

- `/repo` 在不同 remote host/container 中不是同一信任主体；
- 现有协议已经提供远程 workspace identity，应复用而不是再发明一套 host key；
- 本地与远程 Trust 记录天然隔离。

修订（2026-11-13，CR-01）：Trust 键为 `<identity 的 host 部分>:<执行目录>`，由 `remoteWorkspaceTrustIdentity` 计算。
调用方 identity 中的路径不参与授权，与执行目录不一致或含 `..` 时都不会退回本地裸路径，
不同 host 也不会因为执行目录相同而共用记录。host 部分的真实性仍由连接层负责，本规则不校验。
带 `remote:` 前缀但无法解析的 identity 原样作为键，同样不进入本地或受管 worktree 分支。
会话审核命令的远程 target 必须等于本会话的 workspaceKey，并按本会话执行目录解析，其他远程 key 判为 snapshot mismatch。

### D9. Trust 持久化位置

**采纳：** 独立用户域安全存储，不写 workspace，不随普通设置同步。

建议逻辑位置：

```text
~/.zcode/security/workspace-hook-trust.json
```

实际路径必须通过现有用户数据目录/CLI storage root resolver 生成，不能在业务代码中直接硬编码 `$HOME`。

理由：

- workspace 内容不能自我建立 Trust；
- 普通设置同步到另一台机器会扩大授权范围；
- 独立 schema、文件权限、原子写入和迁移更容易审计。

### D10. 企业策略优先级

**采纳：** `managed deny > user trust > default deny`。

理由：

- 管理策略必须能建立不可被本地用户覆盖的组织安全边界；
- 用户 Trust 只在策略允许用户决策时生效；
- 即使已有 Trust Record，policy deny 也必须显示为 blocked，而不是 trusted。

### D11. 持久 Trust 生命周期

**采纳：** Workspace Hook 的唯一授权事实是 user-owned store 中的精确持久 Trust；
session/task 生命周期不会创建或继承授权。

- 当前 session、compact、resume、fork、new task 与 subagent 都不创建新的授权种类；
- Runtime bootstrap 从 Trust store 加载记录，并以 security revision 使内存 evaluation 失效/刷新；
- declaration digest 变化后旧记录不再授权新声明；
- 页面关闭、进程内 session 关系或 attachment 生命周期都不能扩展 Trust；
- Trust store 尚未 ready 或加载失败时一律 fail closed。

### D12. 审核期间的 Configured Toggle

**采纳：** 保留可编辑 toggle；toggle 成功提交后，旧 review generation 被 supersede，并对原子写入后的配置重建 snapshot 与 pending request。

采用 `reviewFlowId + generation + interactionId`：

- `reviewFlowId` 表示用户看到的连续审核流程；
- 每个 immutable bundle 使用递增 `generation` 和新的 `interactionId`；
- UI 可以保留窗口、滚动和展开状态，但安全响应只对当前 generation 有效；
- persistent Trust 仍按 declaration digest 复用，configured gates 仍进入 bundle digest。

不采用“从 bundle digest 删除 configuredEnabled”，因为这会让 bundle 无法准确表示本次可执行集合；也不采用 V1 全程冻结 toggle，因为设置页正是用户理解和修正 Hook 配置的主要入口。

### D13. Desktop / Mobile 多端交互边界

**采纳：** Desktop 与手机 Web 连接同一个 Host/Runtime，均实现响应式 `设置 → 钩子 → 工作区` 审核 UI；delivery 与恢复语义按可信 attachment 区分。

- Desktop：`clientMode=desktop-continuous`，通过 direct continuous projection 更新提示条与 Settings store；
- Mobile Web：`clientMode=web-remote-replayable`，从 conversation snapshot/resume 恢复 pending review；
- pending review 对同 task 的 capable 在线客户端可见，但不阻塞 turn；
- 任一经过认证且声明 UI capability 的 attachment 可提交决定；
- response 经 owner/lease/stale-run 路由到唯一 Runtime，必须携带 workspace identity、remote session、task/session、run、interaction generation 等关联信息；
- relay 与 desktop main 只透传/路由，不持有 Trust、snapshot 或 pending review 业务状态；
- 多端并发 decision 只接受当前 generation 的第一次有效提交。

旧或不支持该 UI 的客户端只能展示兼容提示，不能自动回答；若没有 capable client，request 等待到安全 deadline 后 blocked。

### D14. Execution Gate 与 Security Revision

**采纳：** 新增宿主级、workspace-scoped 的 security revision，gate 只走内存快路径。

- 每个宿主进程创建随机 `coordinatorEpoch`；
- 每个 workspace identity 维护单调 `counter`；
- persistent Trust grant/revoke、policy revision 变化时递增；
- Runtime admitted cache 保存最近验证 revision；
- revision 相同且 declaration 在 admitted set 内时 O(1) 放行；
- revision 不同则用内存中的 Trust/policy index 重新 evaluate，禁止在 dispatch 热路径读取磁盘、网络或重新 discovery；
- 未通过时在 `HookRunStarted` 与 background dispatch 前产生 blocked lifecycle。

### D15. Soft-gate Activation 契约

> turn 永不停等审核；pending hook 本轮跳过（`HookRunBlocked`），turn 立即
> 执行；review flow 由用户主动点击提示条中的「去审核」经 `requestWorkspaceHookReview` 命令按需打开。
>
> **当前 `activate()` 契约：** 只等待 Trust store bootstrap 与内存评估完成；发现 pending
> declaration 时不创建或等待人工 review，本轮在执行边界产生 `HookRunBlocked` 后跳过。
> 用户随后可通过提示条主动开启 review flow，该操作不恢复或补跑已经跳过的 Hook 事件。

### D16. Review 单调性单一裁决函数（收敛漂移）

同一套 review 单调性规则（同 flow 按 generation 单调；equal generation 视为幂等
replay/corrupt 拒收；跨 flow 属于 Runtime 换代，需要 epoch 边界裁决）由 shared 纯函数统一。
当前镜像消费方只有 bootstrap product projection（事件回放）与 renderer review store（binding
展示）；prompt-turn observer 已随软门禁删除。

**采纳：** 裁决与应用分层，单一裁决函数放 shared（`workspace-hook-review-monotonicity`），三个镜像消费方共用：

```text
裁决（纯函数，单一来源）：输入 current {reviewFlowId, generation, interactionId}
                          与 candidate 同构三元组，输出：
  no_current            -> 无当前权威，candidate 接管
  same_flow_advance     -> 同 flow 更高 generation，接受
  same_flow_replay      -> 同 flow 同 generation 且同 interactionId，幂等 replay
  same_flow_conflict    -> 同 flow 同 generation 但 interactionId 不同，违反 controller 单调性
  same_flow_stale       -> 同 flow 更低 generation，迟到事件
  cross_flow            -> 不同 flow，Runtime 换代；由调用方按 own epoch 证据裁决

应用（各消费方保留）：projection cross_flow -> drop（等待 onSessionResumed 清空）
                     store        cross_flow -> 接受（新 Runtime 权威覆盖旧 binding）
                     replay/conflict/stale  -> 两方一致忽略
```

core flow registry 是 mutation 契约 owner（supersede/validate 语义），不强制改用本函数；新增
镜像消费方时必须消费本函数。事件 order（sequenceNumber）由 product projection 保持，store
的连接生命周期仍归 store。

**暴露路径约束（2026-08-07 修订，2026-08-10 扩列）：** 直连 subpath 白名单：`@zcode/shared/workspace-hook-review-monotonicity`（裁决函数）、`@zcode/shared/workspace-hook-mutation`（`WorkspaceHookMutationError`/原子写 API，2026-08-10 起 review controller 直连）。全部消费方必须直连声明的 subpath；`workspace-hook-discovery` barrel **禁止 re-export 上述模块**。根因：D16 首版经 discovery barrel 的 `export *` 暴露，packages/ui 的 Desktop 构建链解析该 re-export 边失败，App 重启后无法打开；且 barrel 会形成“同一 API 双暴露路径”，漂移回潮无法被 import 处发现。cli SEA/esbuild 打包侧（`packages/cli/scripts/build.mjs`）必须为**每个** subpath 声明精确 alias——esbuild 按前缀改写，漏声明会被通用 `@zcode/shared` 改写为 `src/index.ts/<subpath>`（文件当目录）导致 pack 失败；alias 顺序由 `build.test.mjs` 锁定。**新增 subpath 三处同步清单：package.json exports / 消费方 import / build.mjs 精确 alias。**

**toggle 错误归属约束（2026-08-10，TR27）：** controller.toggle 的 catch 必须按 `WorkspaceHookMutationError.code` 透传（`snapshot_mismatch` ≠ `config_write_failed`）——mismatch 发生在写盘之前，报成“写入失败”会诱导无效重试并掩盖真实原因（UAT 实测：配置写入路径无故障，用户看到的全是误报）。telemetry 的 toggle_failure 必须携带 errorMessage 原文。

### D17. Hook 配置 schema 单一来源（2026-08-07 修订：re-export 受双 zod 实例阻断）

`adapters/config/schema.ts` 的 hooksSchema 副本与 `shared/workspace-hook-config.ts` 逐字段等价。曾尝试三项收敛，均被依赖现实阻断：

- re-export shared schema：两个 pnpm workspace 解析出**物理不同的 zod 实例**（adapters 4.4.3 / shared 4.3.6，lockfile 分区），shared schema 嵌入本包 `ZCodeConfigFileSchema` 组合后，dts 引用 foreign zod 内部类型触发 TS2742（"not portable"）；
- 显式 `typeof` 注解：可命名 re-export 的四个 const，但组合 schema（ZCodeConfigFileSchema）的推断类型仍携带 foreign 引用，注解传染到输出类型循环（TS2502/2456）；
- 统一 zod 版本（^4.4.3）：需要滚动根 pnpm-lock 且 shared 的全部 protocol schema 依赖 zod strict/passthrough 语义，minor 升级存在行为漂移风险与合并成本——**否决，除非产品级决策**。

**采纳（当前落地）：** 副本保留，但位置降级为“配置文件装载诊断专用”——运行时权威校验一律走 shared schema（discovery / trust 装配 / settings service 入口全部 import shared）；`project-config.adapter` 的 `workspaceHooksConfigSchema.parse(hooks)` 保留为**类型桥**（`HooksRuntimeConfigPatch` 与 `WorkspaceHooksConfig` 是两个领域类型，禁止改成 as 断言）；双 builder digest parity 哨兵（services 侧）锁定装配一致。**重审条件：统一 zod 实例后删除副本改 re-export。**

### D18. Runtime Admission 权威

**采纳：** Runtime admission 只依赖当前 immutable snapshot、持久 Trust index、managed policy
和 workspace security revision。task/session 生命周期不创建任何授权记录，也不扩展 Trust
作用域。`InMemoryWorkspaceHookPolicyProvider` 的可变 API（set/clear policy + subscribe revision
链路）仍是 managed policy 扩展点，不属于用户 Trust 状态。

### D19. 持久 Trust 展示语义统一

Settings 静态快照与 Runtime review item 统一使用 persistent-only schema。用户可授权状态只有
`pending_trust -> trusted_persistent`；其他 blocked/revoked/stale 状态是安全评估结果，不是另一种
用户授权。

**采纳：** 未信任行只显示逐条“信任”按钮和锁定关闭的有效运行开关；持久信任成功后按钮
消失。UI 不展示 Trust 状态 badge 或运行预期 badge；Settings 行只根据静态 snapshot 与持久
Trust store 呈现事实。

### D20. Runtime / Settings digest parity 测试职责

services 侧 `workspaceHookDigestParity.test.ts` 实为“Settings builder 自一致”校验（两侧都是 hooksService 装配公式的镜像），不覆盖 Runtime；Runtime 入口的 parity 由 adapters 侧 `tests/workspace-hook-digest-parity.test.ts` 以真实 `createConfig` 产物（Runtime 层级含 Default/user/project/env/cli）对比 Settings 装配公式。当前两 builder 收敛（Default/env/cli 层对 hooks 为 no-op 幂等项），任何一侧层级或 merge 语义变动由 adapters 侧转红。

### D21. Dismiss 不改变 Trust

提示条 dismiss 只是 renderer 本地隐藏，key 为 `sessionId + bundleDigest`；关闭设置、超时或
断连也不写 Trust。撤销只删除精确持久记录并回到 pending admission。产品若未来需要
workspace 级“不要再提示”能力，应作为可见、可撤销的用户偏好另行设计，不得扩展 Trust
状态机或使用模糊 source/event 权限键。managed 组织级黑名单继续由 `blocked_policy` 表达。

### D22. Settings 只展示可证明的持久事实

`hooksService.readPersistentWorkspaceHookTrustDigests` 只读取 user-owned Trust store；这是设计边界，
不是缺失运行态查询。Settings 只根据静态 snapshot 判断当前 declaration 是否已持久信任，
不得新增 task/session 授权查询，也不展示“将会运行/不会运行”等跨越 policy、configured gate
和未来事件的推导徽章。

### D23. 受管 worktree 继承源仓库 Trust（2026-11-03）

**采纳：** 本地 ZCode 受管 worktree 通过严格校验后，Trust identity 归一为源仓库中对应的路径，
直接命中源仓库已有的 Trust record，不需要重新审核。

**解析规则**（`resolveWorkspaceHookTrustIdentity`，唯一实现位于 `packages/shared`）：

```text
输入 { workspacePath, workspaceIdentity? }
  ├─ 合法远程 identity                          → <identity 的 host>:<workspacePath>，到此结束（CR-01）
  ├─ 带 remote: 前缀但无法解析的 identity     → 原样返回，到此结束（不进入本地命名空间）
  ├─ 其他自报 identity                          → 忽略，按以下本地规则计算
  ├─ 不在受管根目录 <root>/<bucket>/<name>/ 下 → 返回 workspacePath
  └─ 以下全部成立 → 返回 <源仓库 toplevel>/<relative(worktree 根, workspacePath)>
       1 <worktree 根>/.git 是普通文件，内容为 gitdir: <common>/worktrees/<id>
       2 <common>/worktrees/<id>/gitdir 解析后指回 <worktree 根>/.git（反向链接）
       3 <common>/worktrees/<id>/commondir 解析后等于 <common>
       4 <common> 的父目录 <源仓库 toplevel> 存在，且 <源仓库 toplevel>/.git 就是 <common>
       5 以上所有路径按 realpath 比较；Windows 按平台规则规范化大小写与分隔符
     任一条不成立 → 返回 workspacePath（不继承），只记 debug 日志
```

- 文件读取全部异步，通过调用方注入的只读文件端口完成。CLI 遵守 adapter 边界，不在业务模块中直接使用 `fs`。
- 校验失败时只是"不继承"，退回 worktree 自己的路径作为身份，不会产生额外授权。
- 只覆盖 ZCode 受管 worktree。用户自建的 linked worktree 与 symlink 仍按 CFG21 处理，不扩大 Trust。

**语义：**

- 源仓库与它的所有受管 worktree 共用同一组 record。在 worktree 中授予或撤销 Trust，对源仓库和其他 worktree 同时生效。因此 worktree 的审核行要写明："信任将同时作用于源仓库 <路径> 及其 worktree"。
- Settings 审核入口（2026-11-18，ZP-20261110-06）：Settings 行的 workspace key 仍是项目，发现目录跟随 Runtime。从 worktree 任务点「去审核」时，导航意图带上会话 cwd；钩子设置页在该项目范围下调用 `loadHooks({ workspacePath: cwd, workspaceIdentity: 项目 key })`，与 Runtime 得到同一 bundle、declaration digest 与 reviewItemId，行内「信任」因此走会话审核通道。该说明放在列表上方的审核风险提示中（§16.3），只在按 worktree 发现且有待审核行时显示。该模式只允许信任，不提供配置写操作，也不被其他项目的审核绑定自动切换范围；手动切换范围或经侧栏重新进入时丢弃 cwd。详见 `docs/git/worktree.md` §7.3。
- declaration digest 规则不变。source 路径本来就是相对 workspace 根目录计算的（`packages/shared/src/workspace-hook-digest.ts` 的 `normalizeRelativeSourcePath`），所以同一份已提交的配置，在源仓库和 worktree 中得到相同的 digest。源仓库里尚未提交的 Hook 修改不会出现在 worktree 中，两边 digest 不同，worktree 中的这一条回到 pending。
- 企业 policy（D10）同样按 Trust identity 评估。
- 一次 Trust 变更会提升该 Trust identity 下所有 runtime 的 Security Revision。Runtime 侧要登记 `Trust identity → workspaceKey[]` 映射，确保源仓库的变更能通知到 worktree 的 runtime。
- CLI 的 snapshot builder 与 `hooksService` 的 Settings 路径必须调用同一个 resolver。D20 的 digest parity 测试要补上 worktree 场景，验证两侧得到同一个 Trust identity。

**理由：** worktree 里已提交的配置与源仓库同源。反向链接校验保证任意目录都无法冒充源仓库，因为攻击者必须能写入源仓库的 `.git` 目录才能做到。如果不继承，每新建一个 worktree，用户都要把同样的 Hook 重新审核一遍。

### D24. Trust 绑定直接入口脚本内容（2026-11-13）

**背景：** 声明 `bash .zcode/hook.sh` 被信任后，只替换 `.zcode/hook.sh` 的内容，declaration digest 不变，
旧 Trust 继续放行新脚本（ZP-20261110-06）。

**采纳：**

- 能识别直接入口脚本的声明（规则见 §12.9），把入口的相对路径和内容状态加入 declaration digest。
  内容变化后，下一次 discovery 得到新 digest，该条回到 `stale_digest`，用户在设置页或 CLI 重新信任后恢复。
- 入口脚本不存在或无法读取完整内容时，没有可供审核的内容：拒绝建立 Trust，也拒绝派发
  （reason `workspace_hook_script_unavailable`）。文件出现后按实际内容生成 digest，由用户首次信任。
  “脚本不存在时命令预期会失败”不作为放行依据。
- 每次 dispatch 前，在实际执行 cwd 下复核同一个入口。已信任的脚本被删除、无法读取或内容变化时，本次
  `HookRunBlocked`，不创建进程（§14.6）。所以会话进行中替换或删除脚本也不会执行。
- 无法识别入口的声明保持原有的声明级 Trust：digest 不变，不复核，不阻断，不新增逐次审批。
  这是已知限制，写在 §12.8 和用户文档中。
- Runner 的启动方式不变。command Hook 仍交给 shell，process Hook 仍按 argv 执行。识别结果只用于
  digest 和复核，不改写执行内容。
- 只绑定入口位置。其他参数（日志、状态、数据文件）不读取，也不进入 digest。Hook 写自己的数据文件不会使 Trust 失效。
- 能识别入口的现有声明在升级后 digest 改变，需要重新信任一次。不能识别的声明不受影响。

**未采纳：**

| 方案                                  | 理由                                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| 无法识别入口时禁止持久 Trust          | 等于为现有 Hook 新增逐次审批或阻断，超出工单要求（重新授权）；也会迫使实现解析通用 Shell 语法 |
| Runner 改为按识别出的脚本计划启动     | 改动执行语义和兼容面，曾导致解释器参数、变量展开和路径语义的多轮返工                          |
| 识别命令中所有像路径的参数            | 会误绑定日志、状态等数据文件，Hook 写文件后 Trust 自行失效                                    |
| hash 整个 `.zcode/` 目录              | 无关文件变化也要求重新信任；目录外的脚本仍不覆盖                                              |
| 只在会话开始时绑定，dispatch 时不复核 | 会话中 `git pull` 或 Agent 改写脚本后，后续 Hook 执行新代码                                   |

**剩余风险：** 无法识别入口的声明、入口脚本再加载的文件、工作区外的文件，以及复核完成到子进程打开文件之间的窗口，
都不在保证范围内。审核行仍只展示声明，用语保持 §12.8。

---

## 9. 未采纳方案与决策理由

| 决策点            | 未采纳方案                                  | 未采纳理由                                                                                                           | 后续可重审条件                                          |
| ----------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Trust 粒度        | 永久信任整个 workspace                      | 后续新增或替换 Hook 会自动获得执行权，授权范围随项目内容增长                                                         | 有签名策略、受控仓库身份或发布者策略                    |
| Trust 粒度        | 仅按 digest、跨 workspace 信任              | 相同声明可在不同 workspace/remote 中复用，缺少项目身份边界                                                           | 存在全局发布者签名和可信 publisher identity             |
| Trust 粒度        | 只按完整 bundle 做 all-or-nothing Trust     | 任一无关 Hook 变化都会使全部 Trust 失效；无法支持逐条审查与 revoke                                                   | 产品重新明确要求极简 bundle-only 模型                   |
| Trust 粒度        | 按整个 Hook event 放行                      | 同一 event 下可能有多个不同命令，授权对象过宽                                                                        | 有受控 event policy 且禁止任意命令                      |
| 交互位置          | 任务聊天页独立 Trust Dialog                 | 与 Hook 配置、来源、toggle、revoke 分离；产生第二套管理入口，且不符合现有设置设计                                    | 任务页必须支持无法进入设置的特殊 Host                   |
| 交互位置          | 单独的 Runtime Inspector / 决策流程页       | 信息密度和视觉改动过大，不符合现有设置产品风格                                                                       | 仅作为内部调试工具，不作为用户界面                      |
| 询问时机          | 打开 workspace 立即自动打开审核             | 仅浏览目录就被打扰，此时不一定会创建任务或执行 Hook                                                                  | 产品要求进入 workspace 前统一完成代码信任               |
| 询问时机          | Draft prewarm 时自动打开审核                | prewarm 是性能优化，不应产生用户可见安全副作用                                                                       | prewarm 被重新定义为显式用户动作                        |
| 询问时机          | 每次 Hook 执行前询问                        | 高频打扰，改变 Hook 时序，难以处理 non-interactive event                                                             | 引入高风险 Hook 分级且确有逐次确认需求                  |
| 用户选项          | `Always trust this workspace`               | 忽略未来声明变化，风险表达不诚实                                                                                     | 引入明确警告、仓库签名或 managed policy                 |
| 拒绝行为          | 阻止整个 session 创建/首个 turn             | Hook 不是 workspace 基础功能；会迫使用户执行未知代码才能使用项目                                                     | Hook 被定义为项目启动硬依赖并有安全替代流程             |
| 拒绝行为          | 静默当作无 Hook                             | 用户难以理解项目自动化为何没有运行                                                                                   | 仅用于明确兼容模式并保留可见诊断                        |
| 配置变化          | 活跃 session 热加载新 Hook                  | 新命令未经过批准，容易产生 review/execute 不一致                                                                     | 新 snapshot 重新 admission 后才允许显式热加载           |
| Revoke            | 只删除记录，不影响活跃 Runtime 的后续事件   | 用户点击 revoke 后 Hook 仍继续获得 admission                                                                         | 无                                                      |
| Revoke            | 强杀所有已启动 Hook 进程                    | 缺少统一、安全的进程归属与清理保证                                                                                   | Hook executor 拥有可靠 process-group cancellation       |
| Headless          | 未信任时自动临时放行                        | automation 会成为绕过交互安全边界的通道                                                                              | 仅在 managed policy 控制的封闭环境                      |
| Headless          | 环境变量永久信任                            | 容易由父进程或 CI 模板静默扩权，审计弱                                                                               | 受保护的短期签名 token                                  |
| Remote            | 仅按 remote path                            | 不同主机或 container 的相同路径会冲突                                                                                | 永远不建议；至少需要 host/workspace identity            |
| 持久化            | 写入 `.zcode/config.json`                   | 仓库可以提交自我信任                                                                                                 | 永远不建议                                              |
| 持久化            | 复用普通 settings store 并云同步            | 授权可能扩散到未审核机器，安全记录与偏好混合                                                                         | 有设备绑定、加密和跨设备授权设计                        |
| Digest            | 只 hash command 字符串                      | 忽略 event、matcher、timeout、source、顺序等执行语义                                                                 | 无                                                      |
| Digest            | hash 整个配置文件原始字节                   | 无关格式或非 Hook 设置变化会重复询问，多文件合并语义不清                                                             | 产品希望任何项目字节变化都重审                          |
| Digest            | hash Hook 引用脚本的依赖闭包                | 依赖闭包不可完整枚举，容易制造虚假安全感；只绑定能识别的直接入口脚本（D24、§12.9）                                   | 有受限执行模型或可验证依赖图                            |
| 交互基础设施      | 复用普通 tool permission 类型               | Trust 生命周期、持久化和摘要结构不同，容易混淆安全概念                                                               | 可复用 broker/queue，但不复用领域事件类型               |
| 审核中 toggle     | 从 bundle digest 删除 configured gates      | bundle 无法表示真实可执行集合，削弱 review/execute identity                                                          | 只有 bundle 不再承担 snapshot identity 时               |
| 审核中 toggle     | 整个 pending 期间冻结所有 toggle            | 实现简单但阻断用户在审核入口直接修正配置                                                                             | 若 supersede/rebuild 实现无法在 V1 安全落地             |
| 多端交互          | 手机端永远只读、只能回桌面决定              | 与现有 blocking permission/elicitation 的多端 owner route 不一致，也不满足移动端 UI 约束                             | 产品明确禁止移动端做持久安全决定                        |
| 多端交互          | 为手机单独创建 Agent Runtime/Host           | 破坏 shared-host 与 workspace identity 边界                                                                          | 更新远控架构并完成独立安全评审                          |
| Digest 版本       | 执行语义 minor 变化继续命中旧 Trust         | 旧 record 只有 digest，通常无法证明新字段默认值与旧授权等价                                                          | 有可验证 migration proof 和旧 canonical 数据            |
| 策略优先级        | 用户 Trust 覆盖 managed deny                | 破坏组织策略权威                                                                                                     | 永远不建议                                              |
| Prompt transport  | 仅让 review decision command 绕过串行队列   | 形成隐藏优先级旁路，仍不能保证 readState/subscribe/createSession 路由完整，复杂且难证明                              | protocol 正式提供有序的 control lane                    |
| Prompt transport  | 把所有普通 protocol request 改为并发        | 破坏现有 command FIFO、session gate、幂等与 projection 时序假设                                                      | 完成全协议并发语义重构与验证                            |
| Runtime admission | 将 `activate()/review` 改为 fire-and-forget | background Hook dispatch 可能越过尚未完成的 admission，直接破坏 fail-closed execution gate                           | 永远不建议                                              |
| Crash recovery    | Runtime 重启后静默重放 pending input        | 可能重复执行用户输入或在新 epoch 中错误继承旧 decision；当前 ledger 没有可恢复 hold 状态                             | 增加 durable held state、flow 重建和 ACK reconciliation |
| Client lifecycle  | 仅依赖 `client.onClose` 清理 service cache  | request-timeout recycle 可先 dispose protocol client，而 service 仍缓存旧引用，下一次命令直接报 `client is disposed` | transport close 与 manager lifecycle 被证明严格同序     |

---
