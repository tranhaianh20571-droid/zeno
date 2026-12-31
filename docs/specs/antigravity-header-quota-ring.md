# 顶栏 Antigravity 极简额度圆环规格

Status: ready-for-agent

## 1. 背景与目标

在主对话顶部右侧操作栏（黄色文件夹按钮 `WorkspaceEditorButtonGroup` 左侧）新增一个**仅面向 Antigravity 账号**的极简圆形额度指示器与弹出浮层，让用户无需离开当前对话即可一眼掌握当前账号的 5h / 周（7d）额度消耗状况，同时严格守住**零新增常驻进程、零后台定时轮询、单并发串行、5 分钟缓存节流**的内存与进程性能红线。

## 2. 放置位置、显隐与外圈圆环规则

- **位置**：`WorkspaceHeaderActionSection`（`packages/ui/src/WorkspaceHeaderSections/WorkspaceHeaderActionSection.tsx`）中 `WorkspaceEditorButtonGroup` 紧邻左侧；遵守 `DESIGN.md`，同时适配深浅主题与窄屏（移动端远控 `simplifyForNarrowRemote` 可隐藏或保持极简图标不挤压标题）。
- **零存在感隐藏规则**：
  - 当前无已登录 Antigravity 账号（或运行环境不支持 `antigravityAccountService`）时，**不渲染任何触发器、不发起任何额度查询**。
- **当前账号选择规则（唯一口径）**：
  1. 优先匹配当前活跃会话所选用的 Antigravity 账号（通过 `activeProviderId` 对应到已登录账号的 `profileId`）；
  2. 若当前会话未选用 Antigravity（例如在使用第三方中转模型），回落至用户最近在 Antigravity 会话使用过、或账号列表中的默认/首个已登录 Antigravity 账号。
- **外圈实心比例计算（`max(5hUsed%, 7dUsed%)`）**：
  - 对当前选中账号的额度数据（复用 `AntigravityQuotaView.groups` / `windows`）：
    - 若当前活跃会话正使用 Antigravity 某具体模型，优先按模型家族匹配对应配额组（如 `gemini*` 匹配 Gemini 组，`claude*` / `gpt*` 匹配 Claude / GPT 组），取该组 `fiveHour.usedPercent` 与 `weekly.usedPercent` 的**较大值**；
    - 若当前会话非 Antigravity 或无法精确归组，则取该账号所有配额组中 `5h` 与 `7d` 已用比例的最大值；
  - **视觉呈现**：
    - 16px 紧凑 SVG 圆形进度环（与 `ChatContextUsage` 和系统标题栏图标视觉等量级、风格简洁克制）：底轨使用 `stroke-foreground/15`，实心进度弧常态使用 `stroke-foreground/80`（或 `stroke-primary`），当最大消耗比例 `>= 85%` 切为语义色 `stroke-warning`，`>= 98%` 切为 `stroke-destructive`；加载且尚无缓存时显示极简低饱和底环，绝不抖动或占位跳变；
    - 鼠标悬停 Tooltip 一行简洁展示当前账号的关键占比（例如：`Antigravity · 周额度 83%（5h 27%）` 或 `Antigravity · 5h 7%（周 2%）`，自动标出主导窗口）。

## 3. 弹出浮层（简洁美观、只做 Antigravity）

- 点击圆环展开紧凑 Popover（宽约 `300–320px`，`rounded-xl`，`bg-popover` + `border-popover-border` + `shadow-md`，遵循 `DESIGN.md` 深浅主题，**不放充值入口、不放排行榜、不放其他引擎**）：
  - **头部（单行紧凑）**：左侧标题 `Antigravity 额度`，右侧极简更新时间（如「刚刚」/「3 分钟前」）与手动刷新图标按钮（刷新中图标轻量旋转且防重入）；
  - **账号列表（极简卡片）**：
    - 列出全部已登录的 Antigravity 账号，当前活跃/正在使用的账号置顶或带语义主色描边 + 轻背景高亮 + 右侧勾选 `✓`；
    - 每张账号卡首行展示邮箱（单行截断 `truncate`）与套餐徽标（如 `Pro` / `Ultra`，如有）；
    - 下方按组（`Gemini`、`Claude / GPT` 等，复用 `shortAntigravityQuotaGroupName`）每行 2 列展示：
      - 左列：`5h` 已用百分比 + 剩余重置倒计时（`0%` 时省略倒计时保持干净）+ 极细进度条（`h-1` / `h-1.5`，`bg-foreground/15` 轨道，`>= 85%` 用 `bg-warning`）；
      - 右列：`7d（周）` 已用百分比 + 剩余重置倒计时（`0%` 时省略倒计时）+ 极细进度条；
    - 未查询/正在串行拉取的账号展示轻量骨架或极简状态行；单账号报错仅局部展示并支持重试，不影响其他账号展示。

## 4. 内存与进程性能红线（唯一架构约束）

```text
UI (Zustand / 模块级共享 Quota Store，仅存最新轻量 JSON 快照，单窗口 1 份)
  ├── 平时收起态：仅对「当前活跃 1 个账号」发起至多 1 次请求（in-flight 去重 + 5 min 缓存）
  ├── 展开 Popover：对缺失/过期账号按 concurrency = 1 严格串行拉取（绝不并发起多进程）
  ├── 禁用 setInterval 后台轮询；零新增常驻子进程
  ▼ RPC
Host AntigravityAccountService（唯一进程调度所有者）
  └── AntigravityQuotaProbe（5 min 节流缓存 + 短命 `agy usage --json` 跑完即退并清理临时目录）
```

1. **零新增常驻进程**：完全复用 Host 单例 `AntigravityAccountService` 与 `AntigravityQuotaProbe`（`packages/provider-node/src/antigravity/quota-probe.ts`），短命 `agy usage --json` 命令执行完毕立即退出并删除 `zcode-antigravity-quota-*` 临时目录，空闲常驻内存 0 MB。
2. **零后台 `setInterval` 轮询**：绝不在前端或后端开启定时轮询定时器。仅在以下三个低频时机触发：
   - 顶栏首次挂载且存在已登录 Antigravity 账号时：仅按需读取**当前这 1 个账号**（若缓存未过期直接命中，0 进程）；
   - 当前会话切换为另一个 Antigravity 账号、或 Antigravity 会话刚结束一轮且距该账号上次查询已超过 5 分钟节流窗口时：最多静默触发当前这 **1 个账号** 1 次查询（5 分钟内重复切会话/发消息 100% 命中缓存，0 子进程）；
   - 用户显式点击圆环展开浮层（仅补查尚无缓存的其余账号，**严格单并发串行 `concurrency = 1`**）或显式点击浮层「刷新」按钮（仅刷新时允许对已超最短防抖间隔如 15s 的缓存按需串行重查）。
3. **全局共享状态 + In-Flight 去重**：
   - 在 `packages/ui/src/store/`（或 `packages/ui/src/hooks/`）维护单一轻量内存缓存（按 `profileId` 存储最近 `AntigravityQuotaView` 与 `inFlight` Promise），与设置页 `AntigravityAccountsSection` 共享或同步，切会话/重渲染绝不重复发起 RPC。
   - 若 Host 侧需支持手动强制刷新（清除 5 分钟缓存），仅通过显式 `force?: boolean` 参数在手动点击「刷新」按钮时触发，并在服务端设置最小防刷冷却（如 15s），避免连续狂点反复拉起进程。

## 5. 验收标准

1. 无已登录 Antigravity 账号时，顶栏文件夹按钮左侧不渲染圆环且产生 0 次 `readQuota` 调用。
2. 有已登录 Antigravity 账号时，顶栏文件夹按钮左侧展示极简 16px 圆环；外圈实心弧严格等于当前账号 `max(5hUsed%, 7dUsed%)`（例如 5h 27%、周 83% 时实心显示 83%，5h 7%、周 2% 时实心显示 7%），且 `>= 85%` / `>= 98%` 正确呈现语义预警色。
3. 点击圆环弹出紧凑极简浮层（仅含 Antigravity 账号），高亮当前使用账号并展示 `Gemini` / `Claude / GPT` 的 5h 与 7d 进度条与倒计时（0% 省略倒计时），深浅主题均清晰美观。
4. 性能与进程验证：无任何 `setInterval` 轮询；切换会话/重复打开浮层命中 5 分钟缓存不重复拉起进程；多账号展开严格串行（并发度 = 1）；单账号查询失败不阻塞其他账号。
5. 全量 10 套 i18n 词条补齐；通过 `pnpm typecheck`、`pnpm lint`（React Hooks 0 新增诊断）与 `pnpm architecture:check --changed`（0 新违规）。
