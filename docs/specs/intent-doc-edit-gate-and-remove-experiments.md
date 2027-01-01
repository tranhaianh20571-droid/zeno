# Intent 统一文件编辑授权总卡、移除外部实验区与验收闭环 Spec

Status: ready-for-agent
更新日期：2026-12-31（2026-12-31 修订：将「纯文档白名单总卡」升级为「统一文件编辑授权总卡」，取消扩展名双档与仅限工作区内硬拒、强化原始路径与 `realpath` 双路径项目 `deny` 硬拦截、新增符号链接真实落点/工作区外/权限配置风险标注与 10 语言「文件」文案，并补齐同轮审批/派发工具调用静态防呆）
基线：`fd30c31a`

关联文档：
- [docs/plan-mode-approval-boundary.md](../plan-mode-approval-boundary.md)（Native / Intent 双模式治理与授权浮层总边界）
- [docs/antigravity-permission-governance.md](../antigravity-permission-governance.md)（Antigravity ACP 权限治理）
- [docs/specs/intent-worker-separation-and-antigravity-orchestration.md](intent-worker-separation-and-antigravity-orchestration.md)（Intent 专属 Worker 分离与 Antigravity `zcode-host` 编排）
- [docs/specs/worker-optional-worktree-isolation.md](worker-optional-worktree-isolation.md)（Worker 按需 Worktree 隔离与验收合并）
- [docs/specs/gen-ui-native-visualize-and-shared-sandbox.md](gen-ui-native-visualize-and-shared-sandbox.md)（Gen UI 沙箱与纯文件 Bash 边界）
- 实施工单：
  - [01 — 移除外部实验区与外迁 ExitPlanMode 计划存储](../issues/intent-doc-edit-gate/01-remove-experiments-and-migrate-plan-storage.md)
  - [02 — Intent 文档总卡 Core 授权、物理删除与 Antigravity 桥接](../issues/intent-doc-edit-gate/02-intent-doc-edit-core-and-antigravity-bridge.md)
  - [03 — 文档修改总卡 UI、部分勾选批准与 10 语言本地化](../issues/intent-doc-edit-gate/03-intent-doc-edit-permission-card-ui.md)
  - [04 — 修复 RequestDocEdit 30s 超时与漏传 abortSignal/toolCallId 导致重复弹总卡](../issues/intent-doc-edit-gate/04-fix-doc-edit-timeout-and-abort-signal.md)

---

## 1. 背景与目标

此前 `Intent` 模式通过 `<dataBaseDir>/.zcode/experiments/<workspace-key>/` 外部实验区提供「任意扩展名免审批写/改/删」，带来四个结构性问题：

1. **讨论期仍会“偷跑进入执行态”**：主 Agent 仅被挡在项目源码树外，但手里仍握着无阻力任意文件写盘通道，容易在纯讨论阶段自行在实验区写出整套代码实现，打断思考节奏、浪费 Token 并引发二次搬运；
2. **与 Gen UI 能力重叠且维护面重**：视觉原型/交互示意图已由会话私有、免审批且自带离屏体检与内联渲染的 Gen UI（`::visualize`）承担，外部实验区额外维护 500+ 行右侧栏面板、5 个文件服务接口与 14+ 测试文件；
3. **写正式方案文档受阻**：意图层高频需要直接维护仓库内的 `docs/specs/*.md`、`docs/issues/*.md`、`README.md` 等文档，此前仓库文档被一刀切 `deny`，若派 Worker 写文档则沦为主模型把全文塞进 `prompt` 让 Worker 代抄；
4. **`ExitPlanMode` 隐蔽污染仓库 Git**：`resolveApprovedPlanFilePath` 将 `plan-<sessionId>.md` 写入 `<workspaceRoot>/.zcode/plans/`，而根目录 `.gitignore` 未忽略 `.zcode/`，每次展示方案卡片都会制造未跟踪文件。

本 Spec 收口为一套清晰、克制、双引擎（原生 + Antigravity）一致的最终治理模型：
1. **彻底移除外部实验区**（目录、服务、右侧栏面板、纯文件 Shell 实验区放行与提示词引用）；**Gen UI 独立免审不变**；
2. **引入 Intent 文档修改总卡机制**：主 Agent 讨论期 **0 静默写盘**；允许操作工作区内精确纯文档白名单（`.md` / `.mdx` / `.txt` / `.mmd` / `.mermaid`）的**新建 / 修改 / 删除**，但必须先经总卡一次性申报 `why` + 文件清单及逐项 `how`、获用户批准后执行；
3. **业务代码与工程配置严格归执行层 Worker**（或用户手动切换输入框 `Native` 模式），**绝不对业务代码引入事前文件硬白名单**，不损害 Worker 内部 ReAct 闭环质量；
4. **明确 `ExitPlanMode` 分工并外迁落盘目录至 `<dataBaseDir>/.zcode/plans/`**，根治仓库污染；
5. **明确 Intent 主模型对 Worker 产出的三层验收闭环**，保留现有非只读 Bash 三选项确认但收紧口径，绝不为构建/测试命令开主模型免审后门。

---

## 2. 产品规则

### 2.1 彻底移除外部实验区（保留 Gen UI 独立免审）
- 移除 `<dataBaseDir>/.zcode/experiments/<workspace-key>/` 路径推导、文件服务接口、右侧栏 `WorkspaceFileTree` 的「项目文件 / 实验区」切换及 `WorkspaceExperimentsPanel`、10 语言包对应文案、CLI runtime/tool/permission/adapter 中的 `experimentsDirectory` 透传及提醒文本。
- `classifyIntentAllowedSandboxShellCommand` 仅保留 `genUiOutputDirectory` 分支，彻底移除 `experimentsDirectory` 分支；`PermissionService.checkIntentMode` 与 `evaluateExternalPermission` 仅对 `gen_ui` 保留免审文件写改删。
- **不触碰历史磁盘数据**：不自动删除用户磁盘上历史遗留的 `<dataBaseDir>/.zcode/experiments/` 文件夹，仅停止新创建、挂载与读写放行。
- **Gen UI（`::visualize`）完全不受影响**：继续使用会话私有 `genUiOutputDirectory`，保留免审批写入、纯文件 Shell 放行、写入静态体检、离屏沙箱预检（`InspectGenUi` / `zcode_inspect_gen_ui`）与有界自动修复。

### 2.2 Intent 统一文件编辑边界、双路径 `deny` 与客观风险检测（2026-12-31 升级）
- **取消扩展名双档，统一走单张批量审批卡**：
  - 不再在预检阶段一刀切拒绝 `.html` / `.json` / `.yaml` / `.ts` / 无扩展名等非纯文档文件，也不再一刀切拒绝 `workspaceRoot` 以外路径；凡合法常规文件（文档、独立 `.html` 成品、配置、权限/Hook 配置、小型定点源码修改、工作区外文件、符号链接等），均可经统一文件编辑授权总卡交由用户逐项审阅批准；
  - 讨论期仍坚持 **0 静默写盘**：未走总卡直接调用 `Write` / `Edit` / `MultiEdit` / `ApplyPatch` 在权限层继续一律硬拒绝（`0` 静默落盘、`0` 意外弹窗）；大型/多文件工程源码改动继续在提示词中引导优先派发执行 Worker（`Agent` / `zcode_worker_dispatch`），以保留 Worker 独立自测与大范围变更闭环。
- **结构安全与目标校验（fail-closed，预检阶段拒卡）**：
  - 拒绝空路径、含空字节 `\0`、无法安全解析的路径；
  - 相对路径按 `workingDirectory` 解析为绝对声明路径 `declaredPath`，再经 `resolveRealPathWithMissingTail` 解析出真实落点 `realTarget`；
  - 拒绝目录（`lstat` 为目录、`declaredPath === workspaceRoot`、`realTarget === workspaceRoot` 或符号链接指向目录）、非普通文件（FIFO/socket/设备）；
  - 悬空符号链接：允许 `operation === "delete"` 解除悬空链接本身，拒绝 `operation === "upsert"`（避免经悬空链接意外写入未知落点）；
  - `operation === "delete"` 目标不存在（`lstat` 报 `ENOENT`）直接预检拒卡，不弹空删除卡。
- **项目 `deny` 规则双路径硬拦截（绝不放行、不弹卡）**：
  - 预检阶段（`requestDocEditForRuntime`）与后续写工具执行阶段（`PermissionService.matchesProjectRules(..., "deny", ...)`，覆盖原生与 Antigravity `checkExternalRulePolicy`）均须对**声明路径（原始输入、规范化绝对声明路径、工作区相对路径）与 `realpath` 真实落点（规范化绝对真实路径、工作区相对真实路径，含正反斜杠形式）同时匹配项目 `deny` 规则**；
  - 只要任一路径形式命中项目 `deny` 规则（匹配 `Write` / `Edit` / `MultiEdit` / `ApplyPatch` / `RequestDocEdit` / `*`），直接拒卡并返回明确提示：**该路径命中项目拒绝规则，须先修改或移除对应的 `deny` 规则后方可编辑目标文件**（即使通过符号链接间接指向被 `deny` 文件也绝不放行）；
  - 权限/Hook/MCP/Git 核心配置文件本身**不硬禁**（允许用户明确批准后通过总卡修改 `deny` 规则或配置），但会在卡面以红色 `权限/规则配置` 徽标醒目警示。
- **客观风险与真实落点检测（不轻信模型口述）**：
  - `outsideWorkspace`：`!isContainedWithin(workspaceReal, realTarget)`（即使声明路径位于工作区内、但符号链接指向工作区外，亦标为 `true`）；工作区外文件 `displayPath` 展示规范化正斜杠绝对路径，绝不折叠成模糊的 `../../`；
  - `isSymbolicLink` & `realTargetPath`：目标自身为符号链接（`lstat.isSymbolicLink()`）或祖先目录包含符号链接/Windows 联接点（`normalizeKey(realTarget) !== normalizeKey(declaredPath)`）时，标为 `isSymbolicLink: true` 并附带正斜杠真实落点 `realTargetPath`；
  - `symlinkUnlinkOnly`：`operation === "delete"` 且目标自身为叶子符号链接时标为 `true`，获批删除时仅解除符号链接本身（`removeFile(declaredPath)`），绝不误删外部目标文件；若仅祖先目录为符号链接而叶子为普通文件，则删除经审批的真实文件；
  - `isSecurityConfig`：检查声明路径与 `realTarget`（大小写不敏感），命中 `.zcode/` 或 `.claude/` 下 `settings*.json`、`hooks.json`、`mcp.json`、`.mcp.json`、`permissions*.json`，或工作区根 `.mcp.json`，或 `.git/` 目录内任意文件时标为 `true`。

### 2.3 先报总卡 → 获批 → 执行（「统一文件编辑授权总卡」机制）
- **唯一入口（双引擎同构，工具名与字段顺序冻结保缓存）**：
  - 原生引擎：内置工具 `RequestDocEdit`（常量 `REQUEST_DOC_EDIT_TOOL_NAME = "RequestDocEdit"`）。
  - Antigravity 引擎：`zcode-host` Eager MCP 静态工具 `zcode_request_doc_edit`（在 `session/new` 无条件静态注册，**工具名与入参字段名/顺序不变**，保护云端 Prompt Cache；经 `classifyAntigravityZcodeHostPermission` 严格 provenance 校验后 ACP 侧直通 `allow_once`，**不弹二次 MCP 权限框**，统一由 Zeno Core 弹唯一一张本地化总确认卡）。
  - **模式约束**：仅在 `Intent` 模式下可用；`Native` 模式下调用直接返回可恢复提示（`Native` 模式按会话执行策略直接使用 `Write`/`Edit`，无需走文件总卡），不弹窗、不写状态；子代理（`runtimeScope === "subagent"`）不可用。
- **入参结构（两引擎完全一致，字段顺序不变）**：
  - `reason: string`（必填，顶层整体 `why`：1–2 句，跟随用户对话语言说明本次为什么要改这些文件）；
  - `files: Array<{ path: string; operation: "upsert" | "delete"; summary: string; details?: string }>`（必填，1–20 项）：
    - `path`：目标文件路径（工作区相对路径或绝对路径）；
    - `operation`：模型声明意向（`"upsert"` 表示新建或修改，`"delete"` 表示删除）；
    - `summary`：1–3 句简洁改法或删除原因（跟随用户对话语言）；
    - `details`（可选）：较长改动提纲（UI 默认折叠，不把卡面撑爆）。
- **弹卡前全量预检（任一不合规 → 直接返回可恢复错误，零弹窗零副作用）**：
  1. `reason`、`summary` 非空；`files` 为 1–20 项；按规范化声明路径键与非叶子链接删除的真实落点键去重检查（同一目标重复出现或同时声明 `upsert` + `delete` 直接拒）；
  2. 逐项执行 §2.2 结构校验并查磁盘（`lstat` / `stat`）计算客观事实 `actualAction`（`create` / `modify` / `delete`）及风险元信息（`outsideWorkspace`、`isSymbolicLink`、`realTargetPath`、`symlinkUnlinkOnly`、`isSecurityConfig`）；
  3. **项目 `deny` 双路径优先**：任一申报项的声明路径或 `realpath` 真实落点命中项目 `deny` 规则，立即预检拒绝并标明受限路径与「须先修改 `deny` 规则」引导，绝不弹窗。
- **用户决策与勾选部分批准**：
  - 总卡展示全部预检通过的文件清单；**不提供** `allowTurn`（允许本轮修改任意文件）或任何持久化「始终允许」选项（`approvalMode: "user-once"`、`optionsPolicy: "doc-edit-batch"`，跳过 `PreToolUse` / `PermissionRequest` Hook 自动代批；v3 legacy 客户端降级为 `"no-always-allow"`）。
  - ≥2 个文件时前端默认全选复选框，允许用户取消勾选部分项后点「批准所选（k / N 个文件）」；1 个文件时隐藏复选框；若全部取消勾选，主批准按钮禁用。
  - **服务端二次校验防篡改**：broker 从 `V4InteractionAnswer.content` 读取 `approvedPaths?: string[]` 时，严格过滤并仅接受本次服务端预检候选集合中的精确路径（绝不信任客户端传入的任何集合外路径）；缺省 `approvedPaths`（如旧客户端/单文件直接点允许）视为批准本次全部候选项；若最终 `approvedPaths` 为空数组，等价于拒绝。
- **获批后的精准双轨执行**：
  1. **被勾选批准的 `delete` 项 → Core 后端直接安全物理删除**：
     - 获批后对每个 `delete` 项再次复核项目 `deny`（双路径）+ 磁盘 TOCTOU 校验（非目录、且真实落点键与预检一致，防批准后被偷偷替换指向别的文件）：
       - 若 `symlinkUnlinkOnly === true`（叶子符号链接）：调用 `fileSystemPort.removeFile(declaredPath)` 仅解除链接本身，绝不删外部目标文件；
       - 否则（普通文件，含符号链接祖先目录内的普通文件）：调用 `fileSystemPort.removeFile(realTargetPath)` 物理删除已批准目标；
     - 删除前若发现已被外部删除（`ENOENT`），按幂等 `already_absent` 记录不崩溃；若遇到文件锁等 IO 错误，在结果中如实上报失败路径与原因，不影响其余已批准项。
  2. **被勾选批准的 `create` / `modify` 项 → 累加写入本轮精确路径内存白名单**：
     - 写入主 runtime 内存态 `intentApprovedDocPaths`（存规范化 `realPathKey`，**同轮多次调用累加合并**，不覆盖同轮先前已批准的文件路径）；
     - 接下来主 Agent 调用原生 `Write` / `Edit` / `MultiEdit` / `ApplyPatch`（或 Antigravity 归一写工具）操作清单内路径时，在先通过项目 `deny` 双路径校验后，`classifyIntentDocMutation` 优先检查全部目标是否合法且全部命中 `intentApprovedDocPaths`（不再受扩展名或工作区边界限制），命中即免重复弹窗放行（`ruleId: "mode.intent.docEditApproved"`；Antigravity 侧仅回传 `allow_once`，绝不回传 `allow_always`）；
     - 同一路径在本轮内可编辑 1 次或多次（如分节多次 `Edit`），均不再弹窗。
  3. **未勾选（被跳过）或整卡被拒绝的项**：
     - 不执行删除、不加入白名单；工具返回结构化结果明确区分 `approvedUpsertPaths`、`deletedPaths`、`rejectedPaths` 与 `feedback`（用户拒绝/修改意见）；
     - 提示词明确约束：**总卡被拒（或部分项被拒）后，禁止在同一轮内未经用户新消息就原地重复硬弹相同申请**，应基于反馈先与用户文字对齐或仅处理已批准项。
- **清零与隔离生命周期**：
  - `intentApprovedDocPaths` **仅存主 runtime 内存，绝不落盘、绝不传给子代理**；
  - 清零时机与 `clearRuntimeIntentCommandRun` / `clearRuntimeIntentWorkerDispatch` 100% 同步：本轮结束（`finally`）、用户中止、异常退出、Native ↔ Intent 切换（`applyRuntimeExecutionState` / `updateConfig`）立即清空，下一轮修改同一文件需重新报总卡确认。
- **已批准任务期后续常规文件修改免重弹（选项 A，2027-01-01 新增）**：
  - **痛点**：同一 Intent 会话内，用户已批准进入执行（批过一次文件修改总卡或可写 Worker 派发）后，后续不改变任务背景/方案/范围的小型收尾修改（例如合入 Worker 后补修 1 行编译错误、同步更新工单索引 `Status: done`）仍每次弹出阻塞总卡，频繁打断用户。
  - **唯一状态所有者**：CLI Core `execution-state.ts` 持有纯内存会话态布尔 `intentTaskDocEditContinuationAuthorized`（与 `branchGeneration` 绑定，**绝不落盘、绝不传给子代理**）。
  - **自动开启条件**：同一 Intent 会话中，用户批准任一次 `RequestDocEdit` / `zcode_request_doc_edit` 总卡（含勾选部分批准且至少选中 1 项），**或**批准任一次可写执行 Worker 派发（原生 `Agent` 或 Antigravity `zcode_worker_dispatch` 单条/批量，含延迟批准回调）时，自动置为 `true`。
  - **免重弹生效判定（全部满足才自动放行）**：
    1. `intentTaskDocEditContinuationAuthorized === true` 且处于 Intent 模式、非子代理；
    2. 全量预检通过且双路径项目 `deny` 规则全部通过（项目 `deny` 永远硬拒）；
    3. 本次申报的全部条目均为工作区内非高危常规 `upsert`：
       - **不含任何 `operation === "delete"`**（删除文件永远弹总卡）；
       - **全部 `!item.outsideWorkspace`**（工作区外文件永远弹总卡）；
       - **全部 `!item.isSymbolicLink`**（符号链接及穿透联接点永远弹总卡）；
       - **全部 `!item.isSecurityConfig`**（`.zcode/`、`.claude/`、`.git/`、`.mcp.json` 等安全/权限/Hook 配置永远弹总卡）。
    - 满足全部条件时，Core **不弹出审批卡**，直接将本次全部项的 `realPathKey` 累加写入本轮 `intentApprovedDocPaths` 并返回 `status: "approved"`（附带明确标记如 `autoApproved: true` 与说明），主 Agent 随即执行 `Write` / `Edit`，过程与改动文件仍在对话流中完整透明可见。
  - **自动收回条件（立即清零并恢复首次弹总卡）**：
    1. 模式切换（`Native ↔ Intent`）；
    2. 会话回退（`branchGeneration` 变更）；
    3. 用户在任意一次 `RequestDocEdit` / `zcode_request_doc_edit` 或 `Agent` / `zcode_worker_dispatch` 确认卡上点了「拒绝」（或全部取消勾选等价拒绝）；
    4. 运行时关闭。
  - **静态提示词对齐与运行时一致收口（零改动 `tools/list` schema 保缓存，2027-01-01 体检收口）**：
    1. **更宽松的「宽进严停」续期边界**：Core 不按每条新用户消息清零 `intentTaskDocEditContinuationAuthorized`；同一已批准任务内，用户顺口补充细节、小修补丁、测试收口、工单状态更新与原 Worker 技术返工继续走免重弹顺滑推进。**仅两类真正的大事必须停下先与用户协商**（严禁私自改 Spec 降级要求或擅自让 Worker 绕过未决冲突）：
       - ① 开启全新独立任务，或涉及**重大架构 / 方案 / 范围决策变更**；
       - ② **执行中发现无法完成刚开始的要求**（如 Worker 反馈字段/协议冲突、底层能力受限、不得不降级功能或破坏既有体验）。
    2. **最直观的结构化呈现（绝不写死单一格式）**：向用户汇报方案、冲突取舍或正式弹卡前摘要时，按内容形态选用**最清晰直观的结构化呈现方式**——对比/清单/影响面优先 Markdown 表格，架构/依赖/调用链/状态机/拓扑优先 Mermaid 图，交互推演/UI 预览/多维方案优先 `::visualize`，简单结论直接用精炼要点；严禁零正文裸弹审批卡或只发纯文本宣称已弹卡/已派发却不调工具。
    3. **运行时一致清理**：同步更新原生 `ExitPlanMode`（`plan-mode-prompts.ts`）中过期的旧 Intent 权限描述（对齐通用文件总卡、YOLO 策略与 `SendMessage` 续接免重弹），删除 Native `runtime-reminders.ts` 中泄漏的幽灵工具名 `zcode_worker_message` 与重复 Gen UI 行，并对齐 `desktop.ts` 中 Antigravity 写文件工具名（`write_file / write_to_file`）。
- **未批先写的硬拒绝分流与同轮弹卡/派发静态防呆**：
  - `Intent` 模式下主 Agent 跳过总卡直接调用 `Write` / `Edit` / `MultiEdit` / `ApplyPatch`：
    - 若目标全部未获批且均属工作区内传统文档扩展名（`.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`） → 权限层直接 `deny`（`ruleId: "mode.intent.docEditApprovalRequired"`，`reasonCode: "intentDocEditApprovalRequired"`），提示先调 `RequestDocEdit` / `zcode_request_doc_edit`；
    - 若目标含其他未获批文件（源码、`.html`、配置或工作区外文件） → 继续直接 `deny`（`ruleId: "mode.intent.directProjectMutationDenied"`），错误信息同时说明：交互预览走 Gen UI 目录、定点/独立文件修改先走 `RequestDocEdit` / `zcode_request_doc_edit` 批量审批卡、大型多文件代码改动委派执行层 Worker（`execution Worker`）；**绝不自动降级为静默写入或普通单文件弹窗**；
  - 同步在原生轮内 `<system-reminder>`（`runtime-reminders.ts`）与 Antigravity `system-prompt-append.ts` 更新防试探写规则并新增 **1 句同轮防呆约束**：一旦已获授权进入执行，必须在写完简短摘要的**同一轮**直接发起 `RequestDocEdit` / `zcode_request_doc_edit` 或 `Agent` / `zcode_worker_dispatch` 工具调用，严禁只发纯文本宣称“请批准下方卡片/正在弹卡/已派发”却不带任何工具调用收尾。

### 2.4 非只读 Bash 确认收紧与 Worker 验收闭环
- **保留非只读 Bash 三选项确认（`allowOnce` / `allowTurn` / `deny`），收紧提示词口径**：
  - 机制与 UI 不变（默认选中 `allowOnce` 单条确认、仅 `allowTurn` 授予本轮、本轮结束收回、与 Worker 派发授权严格隔离）；
  - 提示词口径从“运行实验区原型”改为**“仅限必要的一次性诊断、检查或验收复跑，绝不借命令修改项目文件”**；
  - **绝不为构建/测试/Lint 命令（`pnpm typecheck`、`pnpm lint`、`vitest` 等）开主模型免审白名单**（其本质均执行项目脚本，无法安全证明只读）。
- **Intent 主模型验收 Worker 产出的三层闭环**：
  1. **Worker 自证交付（执行层职责）**：可写 Worker 完工前自行运行常规 `typecheck` / `lint` / 目标测试，并将真实命令与关键结果写入回报（隔离 Worktree 缺依赖时按 [worker-optional-worktree-isolation.md §2.4](worker-optional-worktree-isolation.md#24-windows--monorepo-依赖目录边界避免空壳自测陷阱) 标明待合入后复验）；
  2. **主模型静态验收与拍板（0 弹窗畅通）**：主模型用只读工具（`Read` / `Grep` / `Glob` / 只读 `git diff` / `git status` / `WorkerWorktree(action="diff")`）审代码改动与架构边界，必要时免审派发 `read_only: true` 只读 Worker 做跨模型独立审阅；不达标直接 `SendMessage` / `zcode_worker_message` 打回原位返工，达标则合入；
  3. **按需动态复验（低频兜底）**：当多路 Worktree 合入主目录后需跑总集成验证、或主模型怀疑 Worker 自测不充分时，经现有三选项命令确认卡由用户确认一次亲自复跑，或派发验证 Worker。

### 2.5 `ExitPlanMode` 分工收紧与持久化路径外迁
- **明确分工（不再与文档总卡打架）**：
  - **走普通聊天回复**：日常探讨、短方案对比、以及**刚通过文档总卡落盘写完仓库 `.md` 之后**（禁止把刚写进文件的全文再重复塞进 `ExitPlanMode` 卡片刷屏）；
  - **仅在两类明确场景调用 `ExitPlanMode`**（原生引擎）：① 触发带 `review_gate` 的规划 Skill；② 用户明确要求先在对话流里审阅一份完整方案卡片、且此时**不打算新建/修改仓库 `.md` 文件**；
  - `ExitPlanMode` 的只读 `artifacts` 允许根收窄为：`workspaceRoot` + `genUiOutputDirectory`（移除已废弃的 `experimentsDirectory`）。
- **持久化路径外迁止血**：
  - `resolveApprovedPlanFilePath`（`apps/zcode-cli/packages/core/src/runtime/helpers/plan-file-continuity.ts`）不再写入 `<workspaceRoot>/.zcode/plans/plan-<sessionId>.md`；
  - 改为写入 **`<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md`**（复用确定性工作区身份键 `workspaceIdentity?.trim() || workspacePath` 与 `<dataBaseDir>` 解析，绝不进入项目 Git 工作区）；
  - **向后兼容读取**：`readApprovedPlanFileReferenceEntry` 优先读取新路径，未命中时静默回退只读检查历史旧路径 `<workspaceRoot>/.zcode/plans/plan-<sessionId>.md`（只读不新写），确保老会话升级后 compact 续传不断裂。

### 2.6 `RequestDocEdit` 审批等待不设墙钟超时与取消透传不变量（2026-12-26 缺陷收口）
- **根因证据**：原生 `RequestDocEdit` 在 `PermissionService` 直接放行（`mode.intent.docEditRequest`），把总卡弹窗放在 `handler` 内执行，但此前 `requestDocEditToolEntry` 错误配置了 30 秒固定超时（`timeoutMs: 30_000` / `timeout: { defaultMs: 30_000, maxMs: 30_000 }`），且 `runtime-tools.ts` 调用 `requestDocEditForRuntime` 时漏传 `context.abortSignal` 与 `context.toolCallId`。当用户阅读长 `details` 超过 30 秒时，`ToolDeadline` 抛出 `recoverable: true` 的 `TOOL_TIMEOUT` 触发模型重试再弹新卡，同时旧挂起总卡因未收到 `abortSignal` 无法撤回而残留为僵尸卡，表现为「30 秒超时 + 过一会儿重复弹出多张总卡」，且事件 `toolCallId` 与真实工具行脱节。
- **强制不变量**：
  1. **不设 `ToolDeadline` 墙钟超时**：`requestDocEditToolEntry` 必须声明 `timeout: { kind: "none" }`（移除 `timeoutMs: 30_000` / `defaultMs` / `maxMs`，对齐 `Agent`、`Escalate`、`PluginDiscovery` 等内部等待人工/异步确认的工具）；人工审批等待上限统一由 `permissionTimeoutMs` 与取消信号控制；
  2. **完整透传 `abortSignal`、`toolCallId` 与 `traceContext`**：`ToolExecutionContext.requestDocEdit` 接收 `{ input, abortSignal, toolCallId, traceContext }`（或由 `requestDocEditToolHandler` 传入 `(parsed.data, { abortSignal: context.abortSignal, toolCallId: context.toolCallId, traceContext: context.traceContext })`），确保任意取消、打断或主输入框新消息抢占都能立刻中止挂起的 `permissionBroker.requestPermission`、发出 `PermissionResolved(deny)` 清理挂起总卡，并让 `PermissionRequested` / `PermissionResolved` 与对话流真实工具行 `id` 精确匹配；
  3. **清理无效前置重复预检**：移除 `runtime-tools.ts` 中因 `PermissionService` 直接 `allow` 而白跑磁盘 `precheckDocEditRequest` 的冗余 `resolveDocEdit` 接线（或仅保留测试显式需要时才调用），保证每次 `RequestDocEdit` 只做一次磁盘预检。

### 2.7 Antigravity `zcode_request_doc_edit` 取消透传与两段式永不过时续跑（2026-12-31）
- **背景**：`agy.exe` 内部 Go MCP 客户端对单次 `tools/call` 存在 `3m0s: context deadline exceeded` 硬超时，此前 `zcode-host-doc-edit-tools.ts` 未透传 HTTP 断连 `signal`，导致 3 分钟后工具报错且界面残留“点了批准无反应”的僵尸卡。
- **规则（完整架构与时序见 [docs/antigravity-permission-governance.md](../antigravity-permission-governance.md)「Antigravity `zcode-host` 审批去僵尸卡与两段式永不过时」）**：
  1. **HTTP 取消信号透传**：`ExternalTurnDocEditHost.requestDocEdit` 新增可选 `{ signal?: AbortSignal }`，由 `zcode-host-doc-edit-tools.ts` 与 `acp-turn-executor.ts` 全链路透传；在同步窗口内若遭遇停止或意外断连，立即 abort `permissionBroker` 并发出 `PermissionResolved(deny)` 关闭卡片，消灭僵尸卡。
  2. **2 分 30 秒两段式交接（不超时）**：同步等待达到 `EXTERNAL_MCP_APPROVAL_SYNC_HANDOFF_MS`（默认 150,000 ms，早于 `agy.exe` 3 分钟超时 30 秒）仍待用户审阅时，Core 主动解绑 HTTP/单轮取消信号、将挂起卡登记到会话级 `deferredExternalApprovals` 并**保持总卡打开不关闭**，向 `agy.exe` 返回干净的 `{ status: "awaiting_user_approval", requestId, message }` 结束本轮（不改 `tools/list` schema 与系统提示）。
  3. **延迟批准安全落盘与单次续跑轮白名单**：任意时间后用户点击批准（或勾选部分批准），Core 先复核 `!shuttingDown`、`branchGeneration` 未变更且仍在 `Intent` 模式，按服务端候选集过滤后直接执行获批 `delete`（再次 `realpath` 校验），将获批 `approvedUpsertKeys` 记入 `pendingContinuationDocEditGrants`（绑定 `branchGeneration`），再通过 `enqueueBackgroundTaskNotification` 自动唤醒会话；仅该 `background_task` 续跑轮在 `runExternalTurn` 清零旧授权后一次性消费该白名单（该续跑轮结束/中止/切模式再次清零）。若用户发起了普通新消息、切换模式、回退会话或关闭运行时，自动取消全部延迟挂起卡并清空未消费白名单，绝不跨轮泄漏。

---

## 3. 状态所有者与事件顺序

### 3.1 唯一状态所有者

| 状态 / 职责 | 唯一所有者 | 生命周期与边界 |
| --- | --- | --- |
| 本轮已批准文档路径集合 `intentApprovedDocPaths` | CLI Core `AgentRuntime`（`execution-state.ts` 唯一读写入口） | 纯内存 `Set<string>`（存 `realpath` 规范化路径，Windows 统一小写键）；同轮多次总卡累加合并；turn 结束 / 中止 / 异常 / 切模式立即清空；绝不落盘、绝不传给子代理。 |
| 延迟审批登记 `deferredExternalApprovals` 与单次续跑文档白名单 `pendingContinuationDocEditGrants` | CLI Core `AgentRuntime`（`execution-state.ts` 唯一读写入口） | 纯内存；仅用于 Antigravity `zcode-host` 满 150s 交接后的永不过时审批；受 `branchGeneration` 保护，普通新消息 / 切模式 / 回退 / 运行时关闭立即取消并清空；绝不落盘、绝不传给子代理。 |
| 文档总卡工具与物理删除执行 | CLI Core `RequestDocEdit` handler + `ExternalTurnDocEditHost` | 预检校验、磁盘 `stat` 判定 `create`/`modify`/`delete`、服务端二次校验 `approvedPaths`、获批 `delete` 项直调 `fileSystemPort.removeFile`。 |
| Antigravity 桥接与去重直通 | `apps/zcode-cli/packages/adapters/src/antigravity/`（`zcode-host-doc-edit-tools.ts` + `zcode-host-permission-policy.ts`） | 无状态 MCP 桥接；静态注册 `zcode_request_doc_edit`；ACP 侧 `verified` 后直通 `allow_once`，不弹二次框。 |
| 挂起总卡展示与部分勾选交互 | V4 `ProductProjection` + `packages/ui/src/IntentDocEditPermissionBlock.tsx` + `PermissionDialog.tsx` | 展示状态由 V4 snapshot 唯一驱动；未提交勾选状态仅组件局部态，提交时经 `V4InteractionAnswer.content.approvedPaths` 送回 broker。 |
| `ExitPlanMode` 临时计划文件 | CLI Core `plan-file-continuity.ts` | 落盘于 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md`，绝不写入 `workspaceRoot`。 |

### 3.2 事件顺序图

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 (Desktop / Mobile)
  participant MA as 主 Agent (Native 或 Antigravity)
  participant CORE as Zeno Core (RequestDocEdit / PermissionService)
  participant FS as 文件系统 (workspaceRoot)

  Note over MA,CORE: 讨论期：未批先调 Write/Edit 改 docs/*.md → Core 直接 deny (mode.intent.docEditApprovalRequired) 引导走总卡
  MA->>CORE: RequestDocEdit / zcode_request_doc_edit({ reason, files })
  Note over CORE: 1) 校验 Intent 模式 & 非子代理 & 1-20 项去重<br/>2) 校验全路径 realpath ∈ workspaceRoot 且扩展名 ∈ {.md,.mdx,.txt,.mmd,.mermaid}<br/>3) 查磁盘 stat 计算真实 create / modify / delete<br/>4) 校验项目 deny 规则（任一失败直接报错，零弹窗）

  CORE->>U: 弹唯一本地化「文档修改总卡」(docEdit, optionsPolicy="doc-edit-batch", 无 allowTurn)
  Note over U: 查看整体 why + 清单徽标(新建/修改/红标删除) + 已有文件可点开预览 + 逐项 how<br/>≥2 个文件可取消勾选部分项

  alt 用户点击「批准（所选 k 个文件）」
    U->>CORE: resolveInteraction(allowOnce, content: { approvedPaths })
    Note over CORE: 服务端校验 approvedPaths ⊆ 本次候选集合
    loop 获批的 delete 项
      CORE->>FS: 二次校验 realpath + 扩展名后 removeFile() 直接物理删除
    end
    Note over CORE: 获批的 create/modify 项累加写入 runtime.intentApprovedDocPaths
    CORE-->>MA: 返回 { status, deletedPaths, approvedUpsertPaths, rejectedPaths }
    MA->>CORE: Write / Edit (仅针对 approvedUpsertPaths)
    CORE-->>MA: realpath + 白名单 + 精确集合命中 → allow (mode.intent.docEditApproved; ACP 仅回 allow_once)
    MA->>FS: 落盘文档修改（同文件多次 Edit 均不再弹窗）
  else 用户点击「拒绝」（可附意见）或全未勾选
    U->>CORE: resolveInteraction(deny, freeText?)
    CORE-->>MA: 返回 { status: "denied", feedback }（零删除、白名单不变；禁止同轮原地重复硬弹）
  end

  Note over CORE: turn 结束 / 中止 / 异常 / Native↔Intent 切换 → clearRuntimeIntentApprovedDocPaths() 清零
```

---

## 4. 接口与协议契约

### 4.1 共享纯函数与常量（`@zcode/shared` / `@zcode/contracts`）
- **白名单常量与校验函数**（单一事实源，Core 原生与外部权限共用）：
  - `INTENT_DOC_EDIT_ALLOWED_EXTENSIONS = [".md", ".mdx", ".txt", ".mmd", ".mermaid"] as const`；
  - `INTENT_DOC_EDIT_MAX_FILES = 20`；
  - `isIntentDocEditAllowedExtension(filePath: string): boolean`（取 `extname(filePath).toLowerCase()` 比对）。
- **外部计划目录推导**（取代原 `packages/shared/src/managed-worktree/experiments.ts`，可置于 `packages/shared/src/managed-worktree/plans.ts` 或复用 `workspaceKey` 哈希逻辑）：
  - `resolveWorkspacePlansDir({ dataBaseDir?, workspaceKey })` → `<dataBaseDir>/.zcode/plans/<workspace-slug>-<hash12>`；
  - 彻底删除 `packages/shared/src/managed-worktree/experiments.ts` 及其导出。
- **`ExternalTurnHost` 扩展（`@zcode/contracts`）**：
  - `ExternalTurnHost` 新增可选 `docEdit?: ExternalTurnDocEditHost`：
    - `requestDocEdit(input: RequestDocEditInput): Promise<RequestDocEditOutput>`（复用与原生 `RequestDocEdit` 完全同源的 Core 执行函数）。
- **`PermissionOptionsPolicy` 扩展**：
  - 新增 `"doc-edit-batch"`；`buildProtocolPermissionOptions` 对该策略仅产出 `[allowOnce, deny]` 两个选项（无 `allowTurn`、无 `allowAlways`、无 `permissionUpdates`）；`toLegacyPermissionOptionsPolicy("doc-edit-batch")` 返回 `"no-always-allow"`。

### 4.2 V4 协议（`packages/shared/src/zcode-protocol-v4/snapshot.ts`）
- Additive 新增结构化上下文（旧客户端忽略，向后兼容；2026-12-31 增补 5 个可选风险与真实落点字段）：
  ```ts
  export const DOC_EDIT_ACTUAL_ACTIONS = ["create", "modify", "delete"] as const;
  export const docEditActualActionSchema = z.enum(DOC_EDIT_ACTUAL_ACTIONS);

  export const permissionDocEditItemSchema = z.object({
    /** 规范化绝对路径（供点击预览与勾选回传精确匹配）。 */
    path: z.string(),
    /** 展示路径（工作区内相对 workspaceRoot 正斜杠路径；工作区外为规范化正斜杠绝对路径）。 */
    displayPath: z.string(),
    /** 后端查磁盘算出的客观动作，不轻信模型口述。 */
    action: docEditActualActionSchema,
    /** 模型填写的 1–3 句改法/删除概要。 */
    summary: z.string(),
    /** 可选长改动提纲（UI 默认折叠）。 */
    details: z.string().optional(),
    /** additive：真实落点位于 workspaceRoot 之外（含符号链接指向工作区外）。 */
    outsideWorkspace: z.boolean().optional(),
    /** additive：路径本身或祖先目录包含符号链接 / Windows 联接点。 */
    isSymbolicLink: z.boolean().optional(),
    /** additive：存在符号链接 / 联接点时的规范化正斜杠真实落点绝对路径。 */
    realTargetPath: z.string().optional(),
    /** additive：删除目标自身为叶子符号链接（仅解除链接本身，不删除外部目标文件）。 */
    symlinkUnlinkOnly: z.boolean().optional(),
    /** additive：目标（含真实落点）命中权限/Hook/MCP/Git 核心规则配置文件。 */
    isSecurityConfig: z.boolean().optional(),
  });

  export const permissionDocEditContextSchema = z.object({
    /** 顶层整体为什么要改（why）。 */
    reason: z.string(),
    /** 工作区根目录（收进标题旁 ? 浮层展示）。 */
    workspaceRoot: z.string(),
    /** 1–20 条经过预检的文件清单。 */
    items: z.array(permissionDocEditItemSchema).min(1),
  });
  ```
- `permissionRequestPayloadSchema` additive 新增 `docEdit: permissionDocEditContextSchema.optional()`。
- **V4 应答与 Broker（`interaction-broker.ts`）**：
  - `PermissionBrokerResult` 新增可选 `approvedDocPaths?: readonly string[]`；
  - 当 `optionsPolicy === "doc-edit-batch"` 且用户选择 `allowOnce` 时，从 `answer.content` 解析 `approvedPaths`（若存在且为 `string[]` 则清洗后透传，否则缺省表示全选）；`deny` 永远不附带 `approvedDocPaths`。

### 4.3 UI 总卡呈现规范（`packages/ui/src/IntentDocEditPermissionBlock.tsx` + `PermissionDialog.tsx`）
- 严格遵守 `DESIGN.md`（`text-ui-*` 字号、`min-w-0` 防溢出、桌面与手机 Web 布局一致、10 套语言包全覆盖）：
  - **限高滚动**：在 `PermissionDialog` 中纳入与 `IntentCommandRunPermissionBlock` / `WorkerDispatchPermissionBlock` 相同的 bounded 决策卡限高 `max-h-[min(56dvh,32rem)]`（标题 + `why` + 清单滚动区在上，操作按钮与拒绝反馈固定在下）；
  - **标题与 `?` 浮层**：单文件标题「确认修改文件 / 确认新建文件 / 确认删除文件」，多文件标题「确认变更 {count} 个文件」（收起胶囊与 T4 并发排队摘要同步本地化，10 套语言包由「文档」统一改为「文件」）；标题右侧 `?` `Popover` 展示固定规则（仅放行本次获批路径、删除项获批立即删除且叶子符号链接仅解除链接、写改项仅本轮有效结束自动收回、清单外禁止直改且命中项目 `deny` 规则须先调整规则）及 `workspaceRoot`；
  - **顶层 `why`**：清晰展示 `docEdit.reason`；
  - **文件清单项**：
    - ≥2 条时左侧带复选框（默认全选，局部状态随 `interactionId` 隔离/重置），1 条时隐藏复选框；
    - 操作徽标：`新建`（中性/成功浅标）、`修改`（信息/中性浅标）、`删除`（`text-destructive` 红色强警示标）；
    - **风险徽标**（紧随操作徽标之后按需显示）：
      - `outsideWorkspace === true` → 琥珀预警徽标 `工作区外`；
      - `isSymbolicLink === true` → 琥珀预警徽标 `符号链接目标`；
      - `isSecurityConfig === true` → 红色高警示徽标 `权限/规则配置`；
    - `displayPath` 等宽展示、文件名视觉突出；对 `action !== "create"`（即 `modify` / `delete` 的已存在文件）支持点击触发只读文件预览（优先传 `item.realTargetPath ?? item.path`，复用现有右侧预览打开通道，绝不打断挂起弹窗）；
    - **符号链接真实落点提示框**：当 `item.isSymbolicLink && item.realTargetPath` 时，在路径行下方展示醒目提示框：普通写改或祖先链接删除显示 `真实修改位置 → <realTargetPath>`；叶子符号链接删除（`action === "delete" && item.symlinkUnlinkOnly`）显示 `链接指向 → <realTargetPath>（仅删除符号链接，不删除目标文件）`；
    - `summary` 直接展示，`details` 非空时提供独立可折叠「展开详细改动说明」（每项折叠互不联动）；
  - **底部按钮**：
    - 主按钮：1 条时「批准」，多条全选时「批准全部（{count} 个文件）」，部分勾选时「批准所选（{selected} / {total} 个文件）」，0 条勾选时禁用主按钮；
    - 拒绝按钮：「拒绝」（支持下方反馈输入框附修改意见）；
    - 无任何「始终允许 / 允许本轮修改任意文件」按钮。

---

## 5. 移除外部实验区完整清理范围

- `packages/shared`：删除 `src/managed-worktree/experiments.ts`、`src/managed-worktree/index.ts` 导出、`src/test-ids.ts` 中 `TID_WORKSPACE_FILE_TREE_MODE_EXPERIMENTS` 与 13 个 `TID_WORKSPACE_EXPERIMENTS_*`。
- `packages/services` & `packages/web`：删除 `IFileService` 与 `fileService.ts` 的 5 个 `*WorkspaceExperiments*` 方法及 `packages/web/src/main.tsx` 对应 5 个桩。
- `packages/ui` & `architecture-policy.yaml`：删除 `WorkspaceExperimentsPanel.tsx`、`WorkspaceFileTree.tsx` 中的 `"files" | "experiments"` 切换入口、10 套语言包中 `workspaceFileTree.*.experiments*` / `workspaceExperiments.*` 键及 `architecture-policy.yaml` 对应条目；按 `architecture-policy.yaml` 规范登记新增模块（如 `IntentDocEditPermissionBlock.tsx`、`zcode-host-doc-edit-tools.ts`）。
- `apps/zcode-cli`（`contracts` / `core` / `adapters` / `bootstrap`）：移除所有 `experimentsDirectory` 透传、推导、`mode.intent.experimentWrite` / `mode.intent.experimentShellWrite` 分支及实验区提示文案；更新所有引用实验区的单测。
- `packages/desktop/test/e2e`：删除废弃的 `packages/desktop/test/e2e/workspace/files/workspace-experiments-panel.test.ts`（并核查其余 E2E 无残留依赖）。

---

## 6. 验收场景与回归矩阵

1. **外部实验区彻底清理**：代码库内无 `experimentsDirectory` 运行时逻辑、无右侧栏「实验区」tab、无 `IFileService` 实验区方法；`pnpm architecture:check --changed` 0 新增违规、`pnpm typecheck` 与 `pnpm lint` 全通过；Gen UI 读写、静态体检、纯文件 Bash 放行与离屏预检全回归通过。
2. **统一文件编辑校验、双路径 `deny` 与风险标注（2026-12-31 升级）**：
   - 允许任意常规文件（含 `.md`、`.html`、`.json`、`.ts`、无扩展名、工作区外文件、符号链接、`.zcode/settings.json` / `hooks.json` / `.git/*` 权限配置）进入单张批量审批卡；获批后对清单内任意类型文件连续 `Write` / `Edit` 均免重复弹窗放行（`mode.intent.docEditApproved`）；
   - 目录、空字节、非普通文件、悬空符号链接 `upsert`、`operation: "delete"` 指向不存在文件、重复路径或超 20 项仍在弹卡前预检拒绝，零弹窗、零删除、零白名单写入；
   - **双路径 `deny` 拦截**：项目 `deny` 规则命中原始路径或符号链接解析后的 `realTargetPath` 时，预检直接拒卡并明确提示须先修改 `deny` 规则，且后续 `PermissionService.checkPermission` / `checkExternalRulePolicy` 同样拒绝；
   - **风险标注与安全删除**：工作区外文件标 `outsideWorkspace: true` 且展示绝对路径；符号链接/联接点标 `isSymbolicLink: true` + `realTargetPath`（越出工作区同时标 `outsideWorkspace: true`）；权限/Hook/MCP/Git 配置标 `isSecurityConfig: true`；删除叶子符号链接（`symlinkUnlinkOnly: true`）仅解除链接本身、不删除外部目标文件。
3. **磁盘客观动作核验**：模型对已存在 `docs/a.md` 申报 `upsert` → 总卡 `action` 必须为 `"modify"`；对不存在 `docs/new.md` 申报 `upsert` → `"create"`；对已存在 `docs/old.md` 申报 `delete` → `"delete"`。
4. **总卡批准双轨执行与部分勾选**：
   - 申报 3 个文件（1 新建、1 修改、1 删除），用户取消勾选第 2 项仅批准新建 + 删除：Core 立即物理删除第 3 项，仅将第 1 项写入 `intentApprovedDocPaths`；返回结果准确列出 `deletedPaths`、`approvedUpsertPaths`、`rejectedPaths`；
   - 客户端伪造不在候选集合内的 `approvedPaths` 时，服务端严格过滤拒绝，绝不越权删文件或写白名单；
   - 批准后对第 1 项连续 `Write` + 多次 `Edit` 全部 0 弹窗放行（`ruleId: "mode.intent.docEditApproved"`）；尝试写未勾选的第 2 项触发 `mode.intent.docEditApprovalRequired` 硬拒绝。
5. **同轮累加、轮末清零与隔离**：
   - 同轮第二次调用总卡批准第 4 个 `.md` 后，第 1 与第 4 个路径均保留在 `intentApprovedDocPaths`；
   - 本轮结束、用户中止、异常或切 Native ↔ Intent 后立即清零，下一轮修改同一文档须重新走总卡；
   - 子代理（`runtimeScope === "subagent"`）不继承 `intentApprovedDocPaths` 且不能调用 `RequestDocEdit`；项目显式 `deny`/`ask` 规则永远优先于本轮文档白名单。
6. **未批先写分流与防试探**：
   - 未经总卡直接 `Write`/`Edit` 仓库 `.md` → 直接 `deny`（`mode.intent.docEditApprovalRequired`），不弹单文件确认窗，错误信息引导先调用总卡工具；
   - 直接 `Write`/`Edit` 仓库 `.ts`/`.html` → 继续 `deny`（`mode.intent.directProjectMutationDenied`）引导派 Worker；
   - 原生与 Antigravity 提醒/提示词均同步防试探规则与 Worker 验收闭环口径，且 `Native ↔ Intent` 切换保持原生 `system[0..2] + tools` 前缀逐字节一致、`agy` `session/resume` `systemPrompt.append` 逐字节一致。
7. **Antigravity 双引擎同构**：
   - `zcode-host` 静态工具清单包含 `zcode_request_doc_edit` 且 schema 运行期字节不变；
   - 经 `classifyAntigravityZcodeHostPermission` 严格 provenance 校验后 ACP 侧直通 `allow_once`（伪造 server/tool 仍 fail-closed），由 Core 弹唯一一张文档总卡；
   - 获批后 `agy.exe` 调用 `write_file`/`edit_file` 修改清单内 `.md` 时，Core 放行且 ACP 仅回传 `allow_once`（绝不回传 `allow_always`）；获批 `delete` 项已由 Core 直接删除，无需 `agy` 跑 `Remove-Item`。
8. **`ExitPlanMode` 外迁与分工**：
   - 调用 `ExitPlanMode` 将计划写入 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md`，项目 `workspaceRoot/.zcode/plans/` 零新建文件、零污染 Git；
   - 历史仅存在旧路径 `<workspaceRoot>/.zcode/plans/plan-<sessionId>.md` 的会话在 compact 时仍可只读回退恢复；
   - `artifacts` 拒绝原实验目录路径，仅接受 `workspaceRoot` 与 `genUiOutputDirectory` 内合法文件。
9. **总卡 UI 与 10 语言本地化**：
   - `IntentDocEditPermissionBlock` 正确渲染顶层 `why`、单/多文件标题与 `?` 浮层、`新建`/`修改`/红标 `删除`、可折叠 `details`、已存在文件点击只读预览、≥2 项默认全选复选框与动态按钮计数、0 勾选禁用主按钮、拒绝附带反馈、限高 `max-h-[min(56dvh,32rem)]` 内滚动与收起胶囊；
   - 10 套语言包（zh-CN、en-US、ja-JP、ko-KR、es-ES、hi-IN、id-ID、pt-BR、ru-RU、tr-TR）全量补齐，无英文协议诊断句泄露；
   - Oxlint（含 `react/exhaustive-deps` 与 `react/rules-of-hooks`）零新增错误与告警。
10. **`RequestDocEdit` 审批不超时与取消不留僵尸卡（§2.6）**：
    - `requestDocEditToolEntry` 解析出的 `resolveTimeoutMs(...) === undefined`（`timeout: { kind: "none" }`），使用虚拟时钟推进超过 30 秒（如 120 秒）仍在等待用户操作总卡时不触发 `TOOL_TIMEOUT`；
    - 当 `context.abortSignal` 在挂起总卡期间触发中止时，立刻向 `permissionBroker` 传递 abort、发出 `PermissionResolved(decision: "deny")` 收口挂起交互、不残留僵尸卡，且发出的 `PermissionRequested` / `PermissionResolved` 事件的 `toolCallId` 与真实工具调用 `id` 完全一致；
    - 总卡挂起等待期间，该步骤的 reasoning 行保持运行态（扫光 + 本地化「等待确认」+ 持续计时），交互解决后恢复完成态并保留累计耗时，不再冻结成已完成的「思考 · 持续了 N 秒」（`docs/chat/reasoning-streaming-auto-collapse.md`）。
