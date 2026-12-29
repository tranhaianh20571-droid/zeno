# 03: 对话流原生内联图片/GIF 画廊卡片与删图 Tombstone 占位 UI

Status: done
Spec: [docs/specs/native-image-generation-and-gallery.md](../../specs/native-image-generation-and-gallery.md)
Blocked by: [02-cli-tools-reverse-rpc-and-antigravity-bridge.md](./02-cli-tools-reverse-rpc-and-antigravity-bridge.md)

## 目标

在对话时间线中将 `GenerateImage` / `InspectGeneratedImage`（含 Antigravity `zcode_generate_image` / `zcode_inspect_generated_image`）渲染为无工具感的原生内联图片/GIF 画廊，支持单图/多图并发逐张浮现、GIF 原生循环播放、灯箱操作与一键续改、以及图片库删除后的同比例优雅占位。

## 关键范围

1. **自定义工具渲染器接入（`packages/ui/src/ToolCallBlocks/`）**：
   - 新增 `packages/ui/src/ToolCallBlocks/renderers/generate-image.tsx`（含 `GenerateImageToolCallBlock` 与 `InspectGeneratedImageToolCallBlock`）；
   - 在 `packages/ui/src/ToolCallBlocks/resolveRenderer.ts` 中按工具名分流，**严格排在通用 MCP 分流之前**，统一匹配原生名（`GenerateImage`、`InspectGeneratedImage`）与 Antigravity / MCP 名（`zcode_generate_image`、`mcp__zcode-host__zcode_generate_image`、`zcode_inspect_generated_image`、`mcp__zcode-host__zcode_inspect_generated_image`）；
   - 严禁 UI 直接访问文件/SQLite 或 `window.zcode`，全部经 `useServices().imageGenerationService` 读取图片数据，平台保存/剪贴板经现有 `IPlatformService` / `ImagePreviewActions` 能力完成。

2. **生成中（Running）与并发增量浮现**：
   - 隐藏原始 JSON 输入框，呈现简洁的原生状态头（如「正在生成 3 张图片…」/「正在生成 GIF 动图…」）；
   - 按 `requests[]` 中每项请求的 `aspect_ratio` / `size` 渲染对应数量的呼吸骨架卡；
   - 消费工具进度增量结果时，**已完成槽位立刻替换为实图，其余槽位继续骨架加载**。

3. **完成后（Completed）单图 / 多图画廊与 GIF 展示**：
   - **单张成功**：自适应大图圆角卡片（遵循 `DESIGN.md` 间距、边框与语义 token，不超出阅读列宽）；
   - **2–4 张成功**：对齐响应式网格画廊（桌面 2 列或 `ImageThumbnailGallery` 样式、移动端自适应单/双列），点击任意一张在同一个 `ImagePreviewDialog` 中支持左右翻页对比；
   - **GIF 原生播放**：`isAnimated === true`（`image/gif`）直接拉原图循环播放，右下角展示克制的 `GIF` 徽章（仅对超大 > 8 MiB GIF 提供点击加载播放保护）；
   - **局部失败**：失败槽位原地展示简洁错误卡，不影响同批已成功槽位；若整批未配置生图 API，在错误卡上提供直达「前往设置 → 图片生成」的跳转按钮（经 `navigateToSettingsSection("imageGeneration")`）。

4. **原生悬停操作与「基于此图编辑」闭环**：
   - 复用现有 `ImagePreviewDialog` 与 `ImagePreviewActions` 能力：
     - 悬停操作条 / 灯箱内支持：放大查看、复制图片、另存为 / 保存到项目、**「基于此图编辑」**（优先调用 `captureImageComposerTarget` 将该图/引用附加至当前活跃输入框，自动填入图引用上下文，便于下一轮无缝改图）；
     - 灯箱内提供可折叠的「提示词与参数」抽屉/区（展示 `prompt`、`revisedPrompt`、`model`、`size`、`format`、GIF 帧数与帧时长），平时不抢主聊天视觉。
   - `InspectGeneratedImageToolCallBlock`：渲染为极简安静单行状态（「已检视 N 张图片」/「正在检视图片…」），不重复铺图刷屏。

5. **图片库删图后的 Tombstone 占位降级**：
   - 当 `imageGenerationService.readImage` 返回 `image_deleted_from_gallery` / `not_found` 时，原地渲染同宽高比的安静占位卡（`ImageOffIcon` + 「该图片已从图片库删除」）；
   - 占位卡提供「查看提示词」与「重新生成」按钮（将原 Prompt 填入当前输入框或触发新生成，绝不修改原历史消息）；
   - 完整覆盖 Desktop 与 Mobile/Web 远控布局、暗亮主题及全部 10 套语言包（`packages/ui/src/i18n/locales/*.ts`）。

## 验收与测试

- 严格遵守 `DESIGN.md` 与组件复用要求，不新增废弃 App 业务单测，不运行慢速 Desktop E2E；
- 修改 React 组件/hooks 后必运行 `pnpm lint`（Oxlint），逐条复核 `react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断并清零；
- 运行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint`；
- 如有条件做手工或轻量开发态渲染验收：验证单图、4 图并发局部失败、GPT-Image-2.6 GIF 播放、灯箱操作、点「基于此图编辑」进输入框、以及图片库删图后占位卡显示与暗亮主题切换。
