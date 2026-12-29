## 3. 模块边界与架构治理

- **涉及模块**：
  - `packages/shared`：新增生图配置 schema、协议类型、反向 RPC schema（`packages/shared/src/imageGeneration.ts`、`validationAppSettings.ts`、`protocol.ts`、`zcode-protocol/index.ts`）。
  - `packages/services`：新增受控服务模块 `packages/services/src/image-generation/`（含 `IImageGenerationService` 接口、OpenAI 兼容双协议客户端、SQLite 索引仓库、缩略图/Contact Sheet/GIF 处理器、服务实现），并在 `packages/services/src/node.ts`、`accessor.ts`、`zcode-agent/zcodeAgentService.ts` 接线；同步暴露至远端 RPC 契约（`packages/desktop/src/host/remoteWorkspaceRpcContract.ts`、`remoteWorkspaceServiceCollection.ts`、`packages/server/`）。
  - `apps/zcode-cli`：`contracts` 新增 `ImageGenerationPort`；`bootstrap` 新增 `createProtocolImageGenerationBroker` 并透传至原生 Runtime 与 Antigravity `zcode-host`；`core` 新增 `GenerateImage` / `InspectGeneratedImage` 工具、权限免审与静态前缀提示词；`adapters/antigravity` 新增 `zcode-host-image-gen-tools.ts`、ACP 直通白名单与 `system-prompt-append.ts` 契约。
  - `packages/ui`：新增对话内联渲染器 `packages/ui/src/ToolCallBlocks/renderers/generate-image.tsx`（接入 `resolveRenderer.ts`）与独立设置页分区 `packages/ui/src/settings/image-generation/`（接入 `settingsNavigation.ts`、`settingsPageConfig.ts`、`SettingsPage.tsx`、`settingsSearchIndex.ts`），更新全部 10 套 locale。
- **架构红线**：
  - 严禁 UI 直接读写磁盘/SQLite 或直接调用 `window.zcode` / 外部生图 API；全部经 `useServices().imageGenerationService` 走 `IImageGenerationService`；
  - 严禁 `apps/zcode-cli/packages/adapters` 依赖 `core`；
  - 严禁 API Key 出现在任意日志（`logger` / `serviceLogger`）、CLI 环境变量、错误堆栈或前端持久化存储中；
  - 新增文件须满足 `architecture-policy.yaml` 治理规则（执行 `pnpm architecture:check --changed` 零新增违规）；
  - 修改 React 组件/hooks 后必跑 `pnpm lint`（Oxlint）逐条复核 `react/exhaustive-deps` 与 `react/rules-of-hooks`。

---

## 4. 验收场景与回归矩阵

1. **OpenAI 兼容双协议与多图并发**：
   - `images-api` 模式下单次请求 1 张与 4 张均正常并发生成（`n=1` × 4）；不发送 `response_format`；支持同时解析 `b64_json` 与临时 `url`（下载落盘）；
   - 4 张中 1 张失败（模拟 400/内容审核）时其余 3 张成功落盘展示，失败格显示清晰错误；
   - `reference_image` 传入已有 `img_id` 或合法路径时走 `/images/edits` multipart，MIME 准确；
   - `chat-completions` 模式下能正确提取返回图片并落盘；
   - 中途点击停止能中止在途 HTTP 请求。
2. **GPT-Image-2.6 GIF 全链路兼容**：
   - 传 `output_format: "gif"`、`frame_count: 8`、`frame_duration_ms: 150` 时正确透传且魔数识别为 `image/gif`，`.gif` 原字节完整保留（不被 Jimp 压平）；
   - `images-api` 下同时传 `output_format: "gif"` 与 `reference_image` 时前置 fail-fast 给出明确提示；
   - 对话画廊与图片库中 GIF 原生循环播放并带 `GIF` 角标；
   - 默认输出格式设为 `gif` 时，单次工具调用未指定 `outputFormat` 即按 GIF 出图并带默认帧参数；带 `referenceImage` 且未指定静态格式时走前置 fail-fast。
6. **默认模型多值与回退、尺寸解耦与内联显示限高（2.8）**：
   - 旧 `setting.json` 仅含 `defaultModel: "x"` 时解析出 `defaultModels: ["x"]`，旧 `defaultSize` 被忽略不报错；保存 patch 只传 `defaultModels` 时同步镜像首元素 `defaultModel` 且至少保留 1 个去重模型；
   - 首个模型返回 `503 no_available_channel` 或 `404 model_not_found` 时自动换下一个模型，结果 `model` 为实际出图模型；遇 401、400、超时、429、网络错误或用户取消时不回退；HTTP 200 但返回非 GIF 时不回退；
   - 单次请求未传 `size` 时请求体不含 `size`；设置页不存在默认尺寸下拉与「2K/4K 提升细节」文案；默认模型列表可增删、排序，无硬编码预设按钮；
   - 单图 PNG 与 GIF 在相同宽高比下显示高度一致（同受 `max-h-112` 约束、宽度由比例决定），多图卡片高度不超过 `max-h-72`，骨架与成品限高规则一致。
3. **两级可用性检测（含测 GIF）**：
   - 「检测连接（免费）」对正常 `/models` 返回成功与模型命中态；对 401/403 报鉴权失败；对 404 `/models` 清晰引导走实测生图；
   - 「实测生图 → 静态图」展示真实返回小图、真实格式与耗时，且**不写入图片库**；
   - 「实测生图 → GIF 动图」发 `output_format: "gif"` 最小请求，返回真 GIF 时原地循环播放，返回非 GIF（如 PNG）时明确告警模型/代理不支持 GIF，且**不写入图片库**。
4. **Prompt Cache 与零视觉 Token 契约**：
   - `GenerateImage` 写给 LLM 的 `modelContent` 仅含纯文本紧凑 JSON（无 image block），`tool_result` 永不事后回改；
   - 静态系统提示词与工具列表跨轮字节完全一致；
   - 调用 `InspectGeneratedImage` 检视 4 张图时只返回 1 张带 `#1`–`#4` 标记的 2×2 Contact Sheet；纯文本模型（`supportsImage: false`）优雅降级为纯文本元数据。
5. **双引擎与 Intent 权限边界**：
   - 原生引擎与 Antigravity 引擎均支持 `GenerateImage` / `InspectGeneratedImage`，Intent 模式下默认写图片库 **0 弹窗直出**，不产生工作区 `fileChanges` 与 Workspace 撤销 checkpoint；
   - Intent 模式下若工具试图传 `save_to` 写项目工作区被明确拒绝。
6. **对话内联画廊与删图占位**：
   - 生成中展示对应比例骨架（无原始 JSON 工具框），完成后 1 张大预览、2–4 张网格画廊，支持灯箱翻页、复制、另存为、点「基于此图编辑」带入输入框；
   - 在图片库删图后回到原会话，对应槽位渲染同比例「已删除」静默占位卡（可看原 Prompt / 点击重画），不破坏历史消息与缓存；模型引用已删图 `id` 时收到明确可恢复错误。
7. **图片库批量管理与二次确认**：
   - 设置页「图片生成 → 图片库」支持按项目筛选、按静态图/GIF 筛选、关键字搜索；
   - 支持单删、多选勾选批量删除、按项目一键清理；**每种删除路径均弹出 `AlertDialog` 二次确认**（含张数、释放空间与会话占位提示），确认后立即删磁盘文件并更新占用统计，取消则无任何副作用。
8. **静态门禁与多端**：
   - `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm --filter "./apps/zcode-cli/packages/*" typecheck`、`pnpm lint` 全部通过（零新增 Hooks 警告）；10 套 locale 键完整无缺漏；Desktop 与 Mobile/Web 响应式布局可用。

### 2.9 终态图片常驻折叠区外与手动收起（2026-12-27 验收修订）

- **背景**：用户实测发现「思考」自动收起符合预期，但点击「已工作 33 秒」展开后再次收起会把生成的图片一并隐藏；用户要求图片默认常驻可见，而不是随工作过程折叠。
- **裁决**：在 `ConversationTurnWorkSegment` 投影阶段把生图工具行从 `assistantHistoryRows` 移到 `assistantFollowingRows`（外置在最终回复正文下方、折叠区之外），使图片不随「已工作」折叠而消失；`thread` 顺序与历史消息正文完全不变，仅改变 UI 分组归属。
- **手动收起**：内联画廊自己提供「收起图片 / 展开图片」按钮（状态按 `toolId` 局部记忆），默认展开，用户可手动把大图收成一行状态头；折叠区内展开「已工作」时仍可通过工具行原始 UI 查看，不重复渲染第二份画廊。
- **只读分享对齐**：`ConversationShareReadonlyTimeline` 同样把生图行移到折叠区外；无服务上下文时以只读图片资源 URL 或精简状态卡展示，绝不为分享页引入 `IImageGenerationService`。

### 2.10 Codex 对齐增强、多参考图、三层呈现与日志脱敏（2026-12-30 v4.2.1 修订）

- **画质防覆写**：工具入参新增可选 `override_quality?: boolean`（默认 `false`）。当用户在设置页配置 `defaultQuality !== "auto"` 且 `override_quality !== true` 时，服务层强制沿用 `config.defaultQuality`，防止模型惯性传入 `"high"` 覆盖用户的 `"max"` / `"xhigh"` 设置。
- **提示词与行为契约（对齐 `openai/codex`）**：静态前缀与工具描述强调最小改写（不擅自注入「低饱和 / 色彩偏淡 / 雾蓝 / 朦胧 / 柔和胶片 / 35mm胶片颗粒」等未要求风格词）、写实用 `photorealistic` + 具体材质词、改图写明 `change only X; keep Y unchanged`、直接生图不重复确认、禁止用 Python 编辑图片、编辑前先检视未看过的本地图、复制不删原图、GIF 改图先抽帧拼精灵图再重生成。
- **透明背景与多参考图**：
  - `transparent_background?: boolean`：仅在 `true` 且输出格式不为 `jpeg` 时向 `images-api` 透传 `background: "transparent"`（默认不传零影响）。
  - `reference_images?: string[]`（最多 5 张，兼容旧 `reference_image`）：`/images/edits` 1 张用表单字段 `image`，2–5 张用 `image[]`；`chat-completions` 依次附加多张 `image_url` block；`images-api` + `gif` 叠加任意参考图仍在发请求前 fail-fast。
- **三层呈现投影（纯 UI 投影，不改历史 `tool_result`、不击穿缓存）**：在 `conversationTurnWorkSegments.ts` 中对同一工作段的终态 `GenerateImage` 行按以下漏斗裁决是否外置到正文下方：
  1. 若最终可见助手正文包含 `::image{"id":"img_xxx"}` 指令，仅外置包含被引用 ID 的 `GenerateImage` 行；
  2. 否则跳过全部请求均为 `purpose === "asset"` 的行，以及全部成功图片 ID 均被同段后续 `GenerateImage` 作为参考图（`reference_image` / `reference_images`）取代的中间草稿行；
  3. 否则保留其余终态 `"preview"` 生图行常驻正文下方。
- **安全与 UI 细节**：
  - 设置页去除内层重复 `<h2>图片生成</h2>`；
  - `settingService.ts` 写配置日志前对 `voiceInputApiKey`、`imageGeneration.apiKey` 及 `httpProxy` URL 凭据脱敏（不改动 `claude-mem` 记忆脱敏配置）。
