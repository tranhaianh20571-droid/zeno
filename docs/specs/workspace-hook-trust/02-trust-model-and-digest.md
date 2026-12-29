## 10. Trust 状态模型

### 10.1 独立维度

Contracts、服务层和 renderer 对每条 workspace Hook 统一暴露下列七态；其中用户授权只存在
`pending_trust -> trusted_persistent` 一条路径：

```ts
interface WorkspaceHookEffectiveState {
  reviewItemId: string;
  sourceRootEnabled: boolean;
  declarationEnabled: boolean;
  runtimeHooksEnabled: boolean;
  configuredEnabled: boolean;
  editable: boolean;
  trustState:
    | "not_applicable"
    | "pending_trust"
    | "trusted_persistent"
    | "blocked_untrusted"
    | "blocked_policy"
    | "revoked"
    | "stale_digest";
  admissionClass: "not_applicable" | "admitted" | "pending" | "blocked";
  effectiveRunnable: boolean;
  workspaceIdentity?: string;
  bundleDigest?: string;
  hookDeclarationDigest?: string;
  sourcePaths: string[];
  reasonCode?: string;
}
```

`configuredEnabled` 必须由 Runtime discovery/config merger/configured runner 的同一权威 resolver 计算：

```text
sourceRootEnabled     = source hooks.enabled !== false
declarationEnabled    = hook.enabled !== false
runtimeHooksEnabled   = merged hooks.enabled === true
configuredEnabled     = declaration 是否按上述真实语义进入 callback construction
```

Settings 当前使用的 `hooksConfig?.enabled ?? false` 与 Runtime 的 `enabled !== false` 语义不一致，V1 必须消除这条双轨：Trust/UI 展示读取 Runtime discovery evaluation；`hooksService` 只承担受控 mutation 与 compatibility rows，不再自行定义安全状态。

### 10.2 State、Admission 与 Reason 映射

| trustState           | admissionClass   | effectiveRunnable             | reasonCode                           |
| -------------------- | ---------------- | ----------------------------- | ------------------------------------ |
| `not_applicable`     | `not_applicable` | false                         | `workspace_hooks_not_applicable`     |
| `pending_trust`      | `pending`        | false                         | `workspace_hooks_pending_trust`      |
| `trusted_persistent` | `admitted`       | 按 configured/policy/snapshot | `workspace_hooks_trusted_persistent` |
| `blocked_untrusted`  | `blocked`        | false                         | `workspace_hooks_blocked_untrusted`  |
| `blocked_policy`     | `blocked`        | false                         | `workspace_hooks_blocked_by_policy`  |
| `revoked`            | `pending`        | false                         | `workspace_hooks_revoked`            |
| `stale_digest`       | `pending`        | false                         | `workspace_hook_declaration_changed` |

`revoked` 与 `stale_digest` 是用户可读诊断状态，不是第三种可执行授权。Coordinator 必须把它们归一为未 admitted；后续显式 review 可回到 `pending_trust`。

Transient renderer/mobile disconnect、关闭设置、提示条 dismiss 与 review timeout 都不产生新的
Trust state。`blocked_untrusted` 表示 Runtime/Host capability 不可用等 fail-closed 评估结果，不是
用户选择；review timeout 只让 immutable request 过期，pending admission 仍保持。

### 10.3 `effectiveRunnable` 计算

```text
effectiveRunnable =
  configuredEnabled
  AND admissionClass == admitted
  AND current policy permits this grant class
  AND declaration belongs to current immutable snapshot and evaluated admitted set
  AND workspace security revision has been validated
```

对于祖先目录、`zcode.json`、显式 projectConfigPath 或其他 settings service 不能安全回写的 project Hook，`editable=false`。`.agents/settings.json`、`.claude/settings.json` 等 compatibility rows 保持 disabled/read-only，但不进入 Runtime Trust snapshot。

### 10.4 状态转换

```mermaid
stateDiagram-v2
    [*] --> pending_trust: project declaration discovered
    pending_trust --> pending_trust: dismiss / transient reconnect
    pending_trust --> pending_trust: toggle supersedes and rebuilds generation
    pending_trust --> pending_trust: review timeout / close / disconnect
    pending_trust --> blocked_policy: managed deny
    pending_trust --> trusted_persistent: Trust
    pending_trust --> blocked_untrusted: unsupported host / headless
    trusted_persistent --> stale_digest: declaration semantics changed
    trusted_persistent --> revoked: revoke
    stale_digest --> pending_trust: review current declaration
    revoked --> pending_trust: explicit review / next dispatch
    blocked_untrusted --> trusted_persistent: explicit CLI trust
    blocked_policy --> pending_trust: policy removed, next evaluation
```

## 11. 数据模型

### 11.1 HookBundleSnapshot

建议新增纯数据结构，不包含可变 closure：

```ts
interface WorkspaceHookBundleSnapshot {
  schemaVersion: 1;
  workspaceIdentity: string;
  discoveredAt: string;
  sourceFiles: Array<{
    canonicalPath: string;
    baseDir: string;
    discoveryOrder: number;
    configFileKind: "zcode.json" | ".zcode/config.json" | "explicit";
    explicitProjectConfig: boolean;
    editable: boolean;
    hooksRoot: {
      enabled?: boolean;
      timeoutMs?: number;
      maxOutputBytes?: number;
    };
  }>;
  hooks: CanonicalWorkspaceHookEntry[];
  digestAlgorithm: "sha256";
  bundleDigest: string;
}
```

`discoveredAt` 仅用于诊断，不进入任何 digest。`.agents/settings.json` 和 `.claude/settings.json` 等 settings compatibility rows 不进入该 snapshot。

### 11.2 CanonicalWorkspaceHookEntry

字段必须从当前真实 Hook schema 和 runner 解析函数导出，不得臆造 `cwd`、`env` 或单独的 `process` 可执行字段：

```ts
interface CanonicalWorkspaceHookEntry {
  reviewItemId: string; // 仅在当前 snapshot/request 内使用的 opaque ID
  event: HookEventName;
  matcherIndex: number;
  hookIndex: number;
  sourceFileIndex: number;
  sourceRelativePath: string;
  matcher: string | null;

  type: "command" | "process";
  command: string; // 两种类型都使用 command
  args?: string[]; // process only
  async?: boolean; // command only
  shell?: true | string; // command only

  // 使用与 configured-runner 相同的归一结果，而不是同时保存 timeout/timeoutMs 权限语义。
  resolvedTimeoutMs: number;
  resolvedMaxOutputBytes: number;

  // Presentation-only，不进入 declaration digest。
  statusMessage?: string;

  // 能识别的直接入口脚本（§12.9）；识别不到时缺省。进入 declaration digest。
  scriptEntry?: {
    path: string; // 相对执行 cwd 的 POSIX 路径
    state: { kind: "file"; sha256: string } | { kind: "missing" } | { kind: "unverifiable" };
  };

  sourceRootEnabled: boolean;
  declarationEnabled: boolean;
  runtimeHooksEnabled: boolean;
  configuredEnabled: boolean;
  editable: boolean;

  declarationDigestAlgorithm: "sha256";
  hookDeclarationDigest: string;
}
```

字段来源约束：

- `process` 类型的可执行文件来自 `command`，参数来自 `args`；不存在 `process?: string`；
- Hook schema 当前没有 `cwd` 和 `env`；执行 cwd 由 runner 的 workspace/input 提供，不是 declaration 字段；
- command 的 `timeout`（秒）与 `timeoutMs`（毫秒）必须复用 `resolveHookTimeoutMs()` 语义归一为 `resolvedTimeoutMs`；
- source root `timeoutMs` 是单 Hook timeout 的默认输入；
- source/merged root `maxOutputBytes` 解析后的有效值进入 `resolvedMaxOutputBytes`；
- command 的 `async` 和 `shell` 是执行语义，必须进入 canonical form；
- `statusMessage` 只影响呈现，不改变命令执行，明确排除在 declaration digest 之外；
- schema 的 `.passthrough()` 未知扩展字段为 round-trip compatibility，V1 明确不进入 digest；Runtime 不得消费任何未知扩展字段，除非先把它加入受支持 schema、提升 digest schema version 并增加测试。

`reviewItemId` 不能由 renderer 解释为权限 key；Runtime 必须通过等待中的 immutable request 将其映射回 declaration digest。

### 11.3 持久 Trust Record

```ts
interface WorkspaceHookTrustStoreFile {
  schemaVersion: 1;
  records: WorkspaceHookTrustRecord[];
}

interface WorkspaceHookTrustRecord {
  workspaceIdentity: string;
  hookDeclarationDigest: string;
  digestAlgorithm: "sha256";
  decision: "trusted";
  grantedAt: string;
  lastUsedAt?: string;
  bundleDigestAtGrant?: string; // 仅诊断，不参与权限匹配
  eventAtGrant: string;
  displayCommandAtGrant: string;
  sourcePathAtGrant: string;
  sourceDiscoveryOrderAtGrant?: number;
  matcherAtGrant?: string | null;
  matcherIndexAtGrant?: number;
  hookIndexAtGrant?: number;
  appVersionAtGrant?: string;
}
```

约束：

- Workspace Hook 的所有用户 Trust 都写入该文件；不存在额外的 task/session 临时 grant；
- 当前 UI 每次只提交精确选中的 declaration；store 的批量底层 API 也必须保持原子性；
- 文件使用用户私有权限创建；
- 更新使用 temp file + fsync/close + atomic rename，或复用已有原子 JSON store；
- 解析失败时 fail closed；
- event/command/source/order/matcher slot 只用于诊断与精确识别 `stale_digest`，不作为权限 key；缺失旧版 slot metadata 时宁可显示 `pending_trust`，不得用模糊 source/event 匹配制造错误 stale 归因；
- 实现必须提供有界 GC/compaction 策略，至少能删除已长期未使用且当前 discovery 不再出现的旧 records；GC 不能删除正在使用或刚建立的 current records。

### 11.4 Security Revision 与宿主级载体

```ts
interface WorkspaceHookSecurityRevision {
  coordinatorEpoch: string;
  counter: number;
}

interface WorkspaceHookWorkspaceSecurityState {
  workspaceIdentity: string;
  revision: WorkspaceHookSecurityRevision;
}
```

该状态位于可信 Runtime/Coordinator 边界。Trust store grant/revoke、policy revision 与 snapshot
失效会递增 revision；dispatch gate 可用它使内存 evaluation cache 失效。revision 不是授权记录，
不能由 workspace 提供，也不能代替精确 Trust store 查询。

### 11.5 Review Flow / Generation

```ts
interface WorkspaceHookReviewFlowState {
  reviewFlowId: string;
  generation: number;
  interactionId: string;
  sessionId: string;
  workspaceIdentity: string;
  bundleDigest: string;
  state: "pending" | "resolved" | "superseded" | "cancelled" | "timed_out";
  supersededByInteractionId?: string;
  createdAt: number;
  deadlineAt: number;
}
```

同一个 settings presentation 可以跨 generation 保持打开，但任何 Trust decision 都必须绑定当前 `interactionId + generation`。旧 generation 不得回写 Trust store。

## 12. Canonical Digest 规则

### 12.1 两层 Digest

V1 使用两层 digest：

1. `hookDeclarationDigest`：持久 Trust 和逐条 revoke 的内容边界；
2. `bundleDigest`：整个 immutable snapshot 的身份，用于 pending request、response 校验、TOCTOU 和诊断。

### 12.2 Hook Declaration Digest 输入

每条 declaration digest 必须包含：

1. digest schema version；
2. source file 在 workspace namespace 内的 canonical identity；
3. source file discovery order；
4. Hook event；
5. matcher 及 matcherIndex；
6. hookIndex；
7. Hook 类型；
8. `command`；
9. process 的有序 `args`；
10. command 的 `async`；
11. command 的 `shell`（`undefined`、`true`、具体 shell string 必须区分）；
12. 复用 `resolveHookTimeoutMs()` 得到的 `resolvedTimeoutMs`；
13. 真实 runner 使用的 `resolvedMaxOutputBytes`；
14. 未来新增的任何已被 Runtime 消费的执行字段；
15. 识别到直接入口脚本时，追加 `scriptEntry` 的路径和内容状态（§12.9）。识别不到时不追加，digest 与修订前逐字节相同。

明确不存在于当前 Hook declaration schema、不得写入 canonical 模型的字段：

- `cwd`；
- `env`；
- `process` 可执行字段（process 类型同样使用 `command`）。

`configuredEnabled` 及其原始 gates **不进入 declaration digest**。启停是配置状态，不是内容 Trust；用户停用再重新启用完全相同的声明时，不需要仅因开关变化重复 Trust。

语义归一要求：

```text
{ timeout: 30 }
{ timeoutMs: 30000 }
```

在其他字段相同且 resolver 输出相同的情况下，必须产生相同 declaration digest。

### 12.3 Bundle Digest 输入

`bundleDigest` 包含：

- digest schema version；
- source file 集合、file kind 和发现/合并顺序；
- 每个 source 的 hooks root `enabled`、`timeoutMs`、`maxOutputBytes` 原始值；
- 有序的 `{hookDeclarationDigest, sourceRootEnabled, declarationEnabled, runtimeHooksEnabled, configuredEnabled}` 列表；
- 显式 `projectConfigPath` 与自动发现来源区别。

因此 enable/disable、新增、删除、source defaults 或顺序变化都会产生新的 bundle snapshot identity，但不会自动删除未变化 declaration 的持久 Trust。

### 12.4 明确排除项

Declaration digest 不包含：

- `statusMessage`；
- `.passthrough()` 保留的未知扩展字段；
- §12.9 范围以外的文件内容：非入口参数指向的文件、入口脚本再加载的文件、无法识别入口的声明引用的文件、二进制和依赖包。

任何未知扩展字段在被 Runtime 首次消费前，必须：

1. 进入正式 Hook schema/contracts；
2. 定义 canonical 规则；
3. 提升 digest schema version；
4. 增加“字段变化导致重审”的 exhaustive test。

Bundle/declaration digest 都不包含：

- `discoveredAt`；
- UI locale/theme；
- JSON 空白、key 原始排列和格式化；
- user/plugin/internal Hook；
- Trust 状态；
- Hook 执行结果或日志。

### 12.5 Canonical serialization

建议流程：

```text
parse and validate project config files with current schema
  -> preserve source hooks root settings and provenance
  -> resolve real discovery/merge order
  -> normalize command fields, defaults, timeout and output limits with shared runner helpers
  -> preserve matcher/hook order
  -> canonicalize supported execution fields for one Hook
  -> SHA-256 => hookDeclarationDigest
  -> build ordered snapshot descriptor including configured gates
  -> SHA-256 => bundleDigest
```

不得直接依赖普通 `JSON.stringify()` 对未规范化对象的偶然 key 顺序，也不得在 digest builder 复制一套与 runner 不同的 timeout/default 逻辑。

### 12.6 Source path 规则

- source file identity 进入 declaration digest；
- 本地 path 使用 workspace identity resolver 的规范形式；
- remote path 必须在对应 `workspaceIdentity` 命名空间内解释；
- symlink alias 不自动继承另一路径的 Trust，除非现有 resolver 明确归一为同一 identity；受管 worktree 是唯一被明确归一的情况（D23）；
- Windows path 大小写/分隔符规范化复用已有平台规则；
- 非 Git 目录只包含 cwd discovery，不把父目录声明意外纳入 snapshot。

### 12.7 Digest 版本化

任何会改变 canonical 语义的实现修改必须提升 schema version。版本变化后旧 Trust 默认不命中，并在设置页显示需要重新审核。

例外：新增的 digest 输入只在有值时追加，缺省时 payload 与旧版本逐字节相同，且旧 Trust 本来就不覆盖它表达的内容。
这时不提升 schema version：有该输入的声明 digest 自然改变，旧 Trust 不再命中；没有该输入的声明保持原 digest。
`onError: "deny"` 与 `scriptEntry`（D24）都按此规则处理。

### 12.8 重要限制

能识别直接入口的声明已经绑定入口脚本内容（§12.9），例如：

```json
{
  "type": "command",
  "command": "./scripts/session-start.sh"
}
```

中 `./scripts/session-start.sh` 的内容变化会改变 declaration digest。以下变化仍不会改变 digest：

- 无法识别入口的声明（例如管道、`&&`、`cd` 前缀、引号、解释器启动选项、`npx`/`npm run` 等包装命令）引用的脚本；
- 入口脚本再加载的文件（`source`、`import`、`require` 等）；
- 非入口参数指向的文件。

因此 UI 用语仍必须是：

```text
Trust / 信任当前 Hook 声明
```

不得使用“信任当前所有 Hook 代码”“已验证脚本未变化”等表述。

### 12.9 直接入口脚本绑定（D24）

识别只看声明本身，不执行 shell，不读取参数指向的文件。识别结果是可选的 `scriptEntry`。

**入口识别：**

| 声明类型                           | 入口                                                                                                                                                      |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `process`                          | `command` 是脚本路径时取 `command`（Windows 上须带扩展名）；`command` 是受支持的解释器且 `args[0]` 是脚本路径时取 `args[0]`                               |
| `command`（`shell` 缺省或 `true`） | **仅 macOS / Linux**。命令按 ASCII 空格与 tab 切分后，第 1 个 token 是脚本路径时取它；第 1 个 token 是受支持的解释器且第 2 个 token 是脚本路径时取第 2 个 |
| `command`（自定义 `shell` 字符串） | 不识别                                                                                                                                                    |

- 受支持的解释器按名字精确匹配，不带路径：`sh`、`bash`、`zsh`、`node`、`python`、`python3`、`ruby`、`perl`。
  解释器后面的第一个参数以 `-` 开头（启动选项、`-c`、`-m`）时不识别。
- command 字符串中，除下面的目录变量前缀外，只要出现安全字符集 `[A-Za-z0-9_./@+=:,-]` 以外的字符
  （引号、`$`、`%`、`;`、`|`、`&`、`<`、`>`、反引号、括号、`*`、`?`、`~`、`\`、换行、NBSP 等非 ASCII 空白），整条不识别。
  只按 shell 默认分词使用的 ASCII 空格与 tab 切分，其余空白字符留在 token 内被拒绝，保证识别结果与 shell 的分词一致。
- 脚本路径允许以目录变量开头。process 写法用 `${ZCODE_PROJECT_DIR}/`（Runtime 按文本展开为 cwd，作为单个 argv）；
  command 写法只接受 `"$ZCODE_PROJECT_DIR"/`（由 shell 在引号内展开，cwd 含空格或元字符也不会被拆开）；两者都含对应的
  `CLAUDE_PROJECT_DIR` 写法。command 中未加引号的 `$VAR/`、文本替换的 `${VAR}/` 与 `"${VAR}"/` 不识别：前者会被 shell
  按空格拆开，后两者替换进命令后 cwd 中的 `"`、`$`、反引号仍会被 shell 解释。去掉前缀后按相对 cwd 处理。
- 直接执行位置（第 1 个 token 或 process `command`）的路径必须含 `/` 或带目录变量前缀；裸名字走 PATH 查找，不识别。
  解释器后面的脚本可以是裸文件名，但必须带扩展名（`bash hook.sh`）；无扩展名的名字可能是子命令（`node inspect x.js`
  加载的是 `x.js`），不识别。
- 去掉目录变量前缀后，脚本路径只接受 `[A-Za-z0-9_./-]`，且不能为空、以 `/` 开头或含 `..` 段。`KEY=val cmd` 赋值前缀、
  Windows 盘符相对路径 `C:x`、NTFS 备用数据流 `x:y` 等写法都在集合外。其后的参数（如 `--log=out.log`）仍按上面的安全字符集检查。
- **Windows 上 `command` 类型一律不识别入口**，回到声明级信任。`cmd.exe` 把 `/` 当开关、先在 cwd 查找同名 `.cmd`/`.bat`、
  按 PATHEXT 补扩展名、展开 `%VAR%`、把 `,` `=` 当分隔符，识别结果无法保证与实际执行的文件一致。需要内容绑定时改用 process 写法，
  例如 `{ "type": "process", "command": "node", "args": [".zcode/hook.js"] }`。Windows 上 process 直接执行的路径须带扩展名，
  否则同样会按 PATHEXT 补全。判定平台是 Hook 实际执行的机器；远程工作区的 Settings 也在远端计算，两侧一致。
- **维护约束**：识别规则只能收窄，不能为兼容更多写法而加入新的 shell 语法近似。发现识别结果与实际执行不一致的写法时，
  把它移出识别范围（回到声明级信任），而不是补充规则。
- 不识别的声明没有 `scriptEntry`，按原有声明级 Trust 处理（D24）。
- **未绑定提示**（2026-12-02，ZP-20261110-06 复测）：没有 `scriptEntry` 的 project Hook，设置页在该行命令下方显示一行说明
  “只信任这条命令本身，不检查它调用的脚本；脚本被修改后不会要求重新信任。改成按相对路径直接调用工作区脚本可绑定脚本内容
  （Windows 上须用 process 写法）”，信任前后都显示。指引按“能被识别的写法”给，不按类型给：process 类型也可能识别不到入口
  （如绝对路径的解释器、解释器启动选项），只说“改用 process”会让已是 process 的用户改不出效果（MR 评审 SG-01）。
  识别规则不放宽：安全组复测认可 process 写法的绑定，指出 Windows 上默认的 command 写法得不到保护、
  授权时也看不到这个差异；按命令文本推断入口封不住 `cmd.exe` 的解析（见上方维护约束），所以把差异告诉用户，而不是补识别规则。
  该提示只由 Settings 快照里 `scriptEntry` 是否存在派生（`workspaceHook.scriptUnbound`），不新增按钮、审核状态或 Trust 字段，
  也不改变 Admission。有 `scriptEntry` 的条目（含入口不可用）不显示它。

**内容状态：** 路径按 `cwd + "/" + path` 打开，不做词法归一，让解析结果与子进程打开文件时一致（符号链接按操作系统语义跟随）。

| 状态           | 条件                                                                 |
| -------------- | -------------------------------------------------------------------- |
| `file`         | 普通文件，流式读取完成；记录内容 sha256                              |
| `missing`      | `ENOENT` / `ENOTDIR`                                                 |
| `unverifiable` | 目录、FIFO 等非普通文件，读取出错，超过单文件 16 MiB，或超过读取预算 |

- 只有 `file` 状态可以建立 Trust 和派发。`missing` 与 `unverifiable` 的条目称为**入口不可用**：
  - Admission 固定为 blocked，reason `workspace_hook_script_unavailable`，不进入 pending trust 计数，即使存在匹配 record 也不放行；
    Trust store 损坏时原因按 store 报告（`workspace_hooks_blocked_untrusted`），store 优先；
  - 设置页该行开关锁定关闭，不显示“信任”按钮，改为说明“入口脚本不存在或无法读取”（5 种语言）；
  - Review response、Settings 预信任和 `zcode hooks trust` 选中入口不可用的条目时整条命令拒绝，不写 Trust store；
    `--all-current` 只要包含入口不可用的条目也整体拒绝，并列出这些条目。
- `missing` 与 `unverifiable` 仍进入 digest（只记状态类型，不记错误细节），保证它们的 digest 与任何 `file` 状态的 digest 不同。
- 文件出现或恢复可读后，下一次 discovery 按实际内容生成 `file` 状态和新 digest，该条变为 pending，由用户首次信任。
- 读取全部使用异步 IO。discovery 阶段所有入口共用 5 秒截止时间；到期时调用方不再等待，未完成的入口记为 `unverifiable`，迟到结果被忽略，迟到打开的文件句柄照常关闭（stat/open 本身不响应取消，只发取消信号不足以结束等待）。
  同时读取的入口最多 8 个，避免大量 Hook 一次打开过多文件（EMFILE）。`handle.stat()` 这类无法取消的挂起调用
  会占用句柄直到操作系统返回，数量受同一上限约束。
- Settings（`hooksService`）、CLI Runtime（`createConfigWithPluginMigrations`）、审核中的 toggle 重建和
  `zcode hooks trust` 必须调用同一个 shared 函数，在 workspace 根目录下计算 `scriptEntry`，保证 digest parity（D20）。
  同步的 `createConfig` 不读文件，能识别入口的条目一律记为 `unverifiable`，因此按入口不可用处理，不会退回无 `scriptEntry` 的旧 digest。
- 受管 worktree（D23）中入口路径相对 cwd 记录。脚本已提交且内容相同时，源仓库与 worktree 得到同一 digest。

**dispatch 复核：** 有 `scriptEntry` 且已通过 admission（因此 snapshot 记录必为 `file`）的项目 Hook，每次 dispatch 前在实际执行 cwd 下按同一规则重新计算内容状态（流程见 §14.6）：

- 重新计算结果为 `file` 且 sha256 与记录相同：继续；
- 结果为 `file` 但 sha256 不同：阻断，reason `workspace_hook_declaration_changed`；
- 结果为 `missing` 或 `unverifiable`（脚本被删除、无法读取）：阻断，reason `workspace_hook_script_unavailable`。

---

## 13. 防止 TOCTOU 与 Review Generation Race

基本链路：

```text
发现配置
  -> 解析/规范化
  -> 创建 immutable HookBundleSnapshot Bn
  -> 计算 bundleDigest 与 declaration digests
  -> 创建 review generation n
  -> 设置页展示 Bn 摘要
  -> response 通过 interactionId/generation 映射回 Bn
  -> 仅从 Bn 构造 admitted callbacks
```

禁止：

```text
读取 A -> 展示 A -> 用户批准 -> 再从磁盘读取 B -> 执行 B
```

实现要求：

1. snapshot 创建后深冻结或转换为不可变 DTO；
2. executable Hook 必须由 snapshot 派生；
3. pending request 保存 `workspaceIdentity + bundleDigest + reviewItemId -> hookDeclarationDigest`；
4. Host response 只引用 opaque `reviewItemId`，不能提交或覆盖 digest；
5. response 校验 workspace identity、reviewFlowId、generation、interactionId、bundleDigest；
6. unknown、expired、superseded、cancelled 或 stale response 一律拒绝；
7. 当前 immutable Runtime snapshot 不被普通 watcher 热替换；
8. 审核中的受控 toggle 是唯一 V1 原地重建入口，必须走 workspace mutation lock 与原子 generation swap；
9. toggle mutation 成功后 Bn 永久 superseded，当前任务只能等待/执行 Bn+1；
10. 多窗口/多端并发 decision 与 toggle 按同一 flow lock 串行化，第一份对当前 generation 的有效 commit 获胜。

错误恢复：

- 原子写前 validation 失败：保留 generation n，配置不变；
- 原子写成功但 discovery/build 失败：generation n 标记 superseded，project Hook fail closed，创建 configuration-error projection；
- renderer 在 swap 中断线：Runtime 仍完成或回滚 mutation，客户端重连后从 snapshot 得到权威 generation；
- Runtime 进程重启：旧 interaction/generation 全部失效，resume 从新 discovery 开始。
