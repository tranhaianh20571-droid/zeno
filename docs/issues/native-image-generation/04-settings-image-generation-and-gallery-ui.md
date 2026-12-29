# 04: 设置页独立「图片生成」配置、两级可用性检测（含测 GIF）与「图片库」批量管理

Status: done
Spec: [docs/specs/native-image-generation-and-gallery.md](../../specs/native-image-generation-and-gallery.md)
Blocked by: [01-protocol-settings-storage-and-openai-client.md](./01-protocol-settings-storage-and-openai-client.md)

## 目标

在设置页新增独立「图片生成」分区，一站式整合 OpenAI 兼容服务配置、两级可用性检测（免费连通检测 + 实测静态图 / 实测 GIF 动图），以及带筛选、单删、多选批量删除、按项目一键清理且**全部强制弹 `AlertDialog` 二次确认**的「图片库」管理界面。

## 关键范围

1. **设置页导航与搜索接入（`packages/ui`）**：
   - 在 `packages/ui/src/lib/settingsNavigation.ts` 的 `SettingsSectionId` 中新增 `"imageGeneration"`；
   - 在 `packages/ui/src/settings/settingsPageConfig.ts` 的 `agentCapabilities` 分组下登记 `"imageGeneration"`（配 `ImageIcon` 等语义图标）；
   - 在 `packages/ui/src/SettingsPage.tsx` 挂载新的 `ImageGenerationSettingsSection`；
   - 在 `packages/ui/src/settings-search/settingsSearchIndex.ts` 注册搜索条目（「图片生成」「生图模型」「图片库」「GIF」「清理生成图片」等中英文关键词）；
   - 遵循 `DESIGN.md` 与 `architecture-policy.yaml`，所有数据读写严格通过 `useServices().imageGenerationService` 与 `projectService`，绝不直调 Repo 或 `window.zcode`。

2. **服务配置面板（`packages/ui/src/settings/image-generation/`）**：
   - 启用开关；
   - `Base URL`（带默认 `https://api.openai.com/v1` 占位提示与 URL 校验）；
   - `API Key`（密码框 + 显示/隐藏切换；已配置时展示掩码占位，用户未改动输入框保存其他配置时绝不清空已有 Key，另提供显式「清除密钥」操作）；
   - `默认模型`（2026-12-27 验收修订，Spec §2.8：不设硬编码预设按钮；自由输入添加模型 ID，列表支持上移/下移排序、删除、至少保留 1 个；第一个为主用模型，无渠道/不存在时自动尝试后续模型）；
   - `接口协议模式`：单选/下拉切换 `标准 Images API（/images/generations & /edits）` 与 `Chat 兼容出图（/chat/completions）`；
   - `默认生成参数`：**默认画质**（`auto` / `low` / `medium` / `high` 通用档 + `xhigh` / `max` 高阶档并提示模型支持范围）、**默认输出格式**（`png` / `webp` / `jpeg` / `gif`，选 `gif` 提示文生限制与默认帧参数）；**不提供默认尺寸下拉**（删除 2K/4K 误导文案，尺寸按需由单次请求传入）；
   - 保存反馈（明确区分未保存变更与保存成功/失败 toast）。

3. **两级「检测是否可用」（支持测静态图与测 GIF）**：
   - **一级 — 「检测连接（免费）」**：
     - 调用 `imageGenerationService.testConnection`（传当前表单草稿，支持未保存先测）；
     - 清晰展示：连通状态、耗时、当前所填模型是否存在于上游 `/models` 列表；若上游不支持 `/models`（404/405），显示温和提示“该代理不支持免费 `/models` 检测，请使用下方「实测生图」验证”。
   - **二级 — 「实测生图」（支持「静态图」 / 「GIF 动图」双模式）**：
     - 提供模式切换控件：**「测试静态图」 / 「测试 GIF 动图」** + 点击「开始实测」按钮（与按钮旁清晰说明「将发起一次最小规格真实生图请求并产生极少量 API 费用，测试图不会保存到图片库」）；
     - 调用 `imageGenerationService.testGenerate({ mode, draftConfig })`；
     - 成功时在检测卡片内直接渲染返回图（**测 GIF 时原生循环播放动图并标出 `GIF` 徽章、帧配置与真实魔数格式**）+ 耗时 + 分辨率 + 字节数；
     - 失败或测 GIF 但上游返回非 GIF 静态图时，展示明确可操作的诊断文案（HTTP 状态码 + 上游错误摘要或格式不匹配警告）。

4. **「图片库」管理与批量删除（强制二次确认）**：
   - **顶部统计与工具栏**：
     - 展示总张数、静态图/GIF 数量与总磁盘占用（如 `42 张 · 128.4 MB`）；
     - **项目筛选下拉**：全部项目 / 各项目（按 `projectService` 解析真实项目名称与张数）/ 未归类；
     - **格式筛选**：全部 / 静态图 / GIF；
     - **关键词搜索**（按 Prompt / 标签过滤）与刷新按钮。
   - **批量管理模式**：
     - 提供「批量管理」开关按钮；开启后卡片左上角显示复选框，点击卡片即可勾选/取消，顶部出现批量操作条（全选当前列表 / 取消全选 / 已选 N 张 · 预计释放 X MB / 红色「删除选中」按钮）；
     - 当选中了具体项目筛选时，展示「清理该项目全部图片」按钮；
     - 非多选模式下，单张卡片悬停操作与灯箱内均提供单张「删除」按钮。
   - **强制 `AlertDialog` 二次确认（单删 / 批量删 / 按项目清理全覆盖）**：
     - **任何删除操作触发前必须弹出 `AlertDialog`**（绝不直接删）：
       - 明确列出将删除的张数与预计释放的磁盘空间；
       - 明确提醒「图片文件将从本地磁盘永久删除，历史会话中对应位置将显示为已删除占位，但历史文字与上下文不受影响」；
       - 确认按钮处于执行中时加 loading 防重复提交，完成后 toast 提示实际删除张数与释放空间并同步刷新列表与占用统计。
   - **灯箱与快捷操作**：
     - 点击非多选态卡片打开全尺寸预览（GIF 原生循环播放），显示完整 Prompt、修订 Prompt、模型、尺寸、格式、体积、创建时间、所属项目；支持「跳转到原会话」、「复制图片」、「另存为」、「删除（同样走二次确认）」。

5. **全量国际化与多端适配**：
   - 补齐 `packages/ui/src/i18n/locales/` 下全部 10 套语言文件（`zh-CN`、`en-US`、`ja-JP`、`ko-KR`、`es-ES`、`pt-BR`、`ru-RU`、`tr-TR`、`id-ID`、`hi-IN`）；
   - 兼顾桌面宽屏与移动端窄屏响应式布局。

## 验收与测试

- 不新增废弃 App 业务单测，不运行慢速 Desktop E2E；
- 修改 React 组件/hooks 后必须运行 `pnpm lint`（Oxlint），逐条复核 `react/exhaustive-deps` 与 `react/rules-of-hooks` 并清零新增告警；
- 运行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint` 并报告真实结果；
- 核查所有 10 套 locale 键完全对齐，无缺失键或硬编码中文。
