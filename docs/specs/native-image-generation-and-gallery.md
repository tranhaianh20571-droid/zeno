# 原生图片生成（含 GPT-Image-2.6 GIF）、对话内联画廊与独立图片库方案

Status: done

## 1. 背景与目标

当前 ZCode 仅通过外部设计插件说明文档引用外部 `image-generation` 插件（且强绑特定账号/服务端），缺少原生开箱即用的多模态生图能力，具体存在六大痛点：

1. **体验割裂、非原生**：依赖第三方 MCP / 插件配置，切到 Antigravity 引擎或 Intent 模式时行为不统一，且对话流会暴露原始工具 JSON 框。
2. **多图生成慢且易整批失败**：靠模型连发多次工具调用常退化为串行多轮往返，而依赖上游 OpenAI 兼容接口的 `n > 1` 在大量中转站上不被支持或不支持差异化提示词。
3. **Token 与 Prompt Cache 灾难**：若生图工具直接将生成的 1–4 张大图像素塞进 `tool_result`，单轮多耗 4,000–8,000 tokens、拖尾后续所有轮次、撞穿 40 MiB 媒体预算（`media-budget.ts`）触发历史裁切并击穿前缀 KV Cache；若事后篡改/删除历史 `tool_result` 中的图片块，同样 100% 击穿前缀缓存。
4. **缺少 GPT-Image-2.6 GIF 动图原生兼容**：GPT-Image-2.6（`gpt-image-2.6-flare` / `gpt-image-2.6-sunburst`）原生支持 `output_format: "gif"`、`frame_count`、`frame_duration_ms` 生成循环动图，但常规客户端盲传 `response_format` 会被拒收，且现有 `Jimp` 缩放链路会将 GIF 压平为静态第一帧。
5. **落盘污染工作区与清理困难**：默认写入项目目录会污染 `git status`、破坏 Intent 写保护并混入 `fileChanges` / Workspace 撤销 checkpoint；缺乏统一的独立图片库管理、批量清理与空间回收入口。
6. **配置缺少可靠探活手段**：兼容代理常出现“`/models` 通但实际生图报 400/缺额度/不支持 GIF”的假阳性问题。

本方案将以上问题收口为 ZCode 原生内置能力：统一 OpenAI 兼容双协议与 GPT-Image-2.6（含 GIF）、独立托管图片库、元数据优先 + 按需拼图验图的零缓存损耗契约、对话无工具感单/多图内联画廊，以及设置页独立「图片生成」配置、两级可用性检测（含测 GIF）与批量删除管理。

---

## 2. 产品规则与关键裁决

### 2.1 存储与唯一所有者（绝不默认污染工作区）

- **唯一事实源与写入所有者**：Host 侧新增 `IImageGenerationService`（位于 `packages/services/src/image-generation/`），作为以下能力的唯一所有者（单写进程，杜绝 CLI 与 Host 并发争抢 SQLite 锁）：
  1. 读取/校验生图配置（经 `ISettingService` 持久化，API Key 掩码输出且绝不落日志）并通过现有 `createDynamicProxyFetch` 走统一代理优先级；
  2. 执行 OpenAI 兼容 HTTP 调用、两级可用性检测（免费 `/models` + 实测静态图 / 实测 GIF）；
  3. 管理物理目录 `{dataBaseDir}/.zcode/v2/generated-images/` 与元数据索引库 `index.sqlite`：
     - `originals/<imageId>.<ext>`：原字节保存（`.png` / `.jpg` / `.webp` / `.gif`，**严禁重编码覆盖原文件**）；
     - `thumbs/<imageId>.webp`：仅对**静态图**生成轻量缩略图（最大边 512px，失败时优雅回退原图）；**GIF 动图绝不用 Jimp 压平为静态缩略图覆盖展示**；
     - `index.sqlite`：记录 `id`、`session_id`、`workspace_key`、`workspace_path`、`project_id`、`tool_call_id`、`label`、`prompt`、`revised_prompt`、`model`、`protocol_mode`、`format`（`png`/`jpeg`/`webp`/`gif`）、`mime_type`、`is_animated`、`frame_count`、`frame_duration_ms`、`width`、`height`、`bytes`、`thumb_bytes`、`original_rel_path`、`thumb_rel_path`、`saved_workspace_path`、`created_at`。
  4. 为 UI 提供图片库查询、统计、单张/批量/按项目删除、二进制流读取（原图/缩略图）与另存到工作区；
  5. 响应 CLI 反向 RPC `interaction/imageGenerate` 与 `interaction/imageInspect`（由 `zcodeAgentService.ts` 直接分发至 `imageGenerationService`，不经过 Electron Main，桌面 Local Host、`packages/server` 远端 Host 与手机 Web 远控共享同一链路）。
- **不污染工作区与 Git**：
  - 默认生成图片只落 `{dataBaseDir}/.zcode/v2/generated-images/`，绝不默认写入项目目录；
  - 不进入轮尾 `fileChanges` 摘要，不创建 `RewindScope.Workspace` 撤销 checkpoint；
  - 仅当用户在 UI 主动点击「另存到项目 / 另存为」，或可写非 Intent 流程显式传入 `save_to`（受正常路径与写权限约束）时，才复制一份到工作区目标路径。

### 2.2 OpenAI 兼容双协议与 GPT-Image-2.6（含 GIF）精确适配

- **双协议隔离（设置页可切换）**：
  1. **`images-api`（默认，标准 OpenAI Images API）**：
     - 文生图：`POST {baseUrl}/images/generations`（JSON body）；
     - 图生图 / 改图（含 `reference_image`）：`POST {baseUrl}/images/edits`（`multipart/form-data`，正确探测并附带参考图 `MIME`）；
  2. **`chat-completions`（兼容代理出图模式）**：
     - 兼容经 `POST {baseUrl}/chat/completions` 返回图片块（`image_url` data URL / 临时 URL / Markdown 图片链接）的 OpenAI 兼容中转站（如部分 Gemini / Nano Banana 转发），参考图以多模态 user image content block 传入。
- **兼容性与鲁棒性规则**：
  - **绝不默认盲传 `response_format`**：GPT-Image-2.6（`gpt-image-2.6-flare` / `gpt-image-2.6-sunburst`）与 GPT-Image-1 原生返回 `b64_json`，传入 `response_format` 在官方及严格代理上会报 400；响应解析器统一兼容 `data[].b64_json` 与 `data[].url`；
  - **临时 URL 立刻拉取落盘**：上游返回 `url` 时由 Host 经同一代理 fetch 立刻下载原始字节落盘，绝不在会话或索引中持久化会过期的外部临时链接；
  - **二进制魔数嗅探真实格式**：对落盘前的二进制 Buffer 按文件头魔数识别真实格式（`89 50 4E 47` → `image/png`、`FF D8 FF` → `image/jpeg`、`52 49 46 46 ... 57 45 42 50` → `image/webp`、`47 49 46 38` → `image/gif`），防止代理不返 MIME 或返回误导后缀；
  - **多图并发用客户端 `n = 1` 拆发**：单次工具调用支持 1–4 张（`requests[]`），Host 侧以有界并发（上限 4）调用 `Promise.allSettled` 逐张发起 `n = 1` 请求：
    - 彻底绕过大量兼容站不支持 `n > 1` 的限制；
    - 支持 4 张图使用各自不同的构图/风格提示词；
    - **局部成功保留**：部分张触发内容审核/限流失败时，已成功的图片立即落盘展示，失败槽位仅返回结构化错误原因；
    - **取消与防双倍扣费**：全程透传 `AbortSignal`，用户停止生成立即中止在途请求；超时或未知结果绝不静默重发（避免上游已扣费造成双倍计费）。
- **GPT-Image-2.6 GIF 专属契约**：
  - 工具项与配置支持以下可选参数（**仅当调用方/配置明确提供或 `output_format === "gif"` 时附带**，避免向老模型发送未知字段）：
    - `output_format`: `"png" | "webp" | "jpeg" | "gif"`；
    - `frame_count`: 整数 `2..16`（默认 `9`，仅 `output_format === "gif"` 时透传）；
    - `frame_duration_ms`: 整数 `20..2000`（步进 10ms，默认 `200`，仅 `output_format === "gif"` 时透传）；
    - `size`（仅单次工具调用可选）：`"auto"` / `"1024x1024"` / `"1024x1536"` / `"1536x1024"` / `"512x512"` 或合法 `WIDTHxHEIGHT`；**设置页不设默认尺寸**，未指定时不向请求附带 `size`（上游可能调整实际输出像素与比例，见 2.8）；
    - `quality`: `"auto" | "low" | "medium" | "high" | "xhigh" | "max"`（设置页作为唯一画质默认项 `defaultQuality`，默认 `auto` 时不透传）；
    - `complexity`: `"low" | "medium" | "high"`（可选透传）。
  - **路由前置保护**：GPT-Image-2.6 官方 `/images/edits` 不支持 `output_format: "gif"`（动图生成仅走 `/images/generations`）。当 `protocolMode === "images-api"` 且同时传入 `output_format: "gif"` 与 `reference_image` 时，工具在发请求前 fail-fast 返回明确可恢复说明，引导改为文生 GIF 或改用静态图编辑（不发出必败请求浪费时间）。
  - **动图无损保留与展示**：检测到 `image/gif` 后，直接保留原字节与动画帧，设置 `isAnimated = true`；UI 对常规体积（≤ 8 MiB）GIF 直接原生 `<img>` 循环播放并显示 `GIF` 角标（超过 8 MiB 可选仅在点击/悬停时加载原动图，绝不破坏原文件）。

### 2.3 Prompt Cache 保护与省 Token 契约（元数据优先 + 按需拼图验图）

- **静态固定前缀（绝不动态漂移）**：
  - `GenerateImage` 与 `InspectGeneratedImage` 工具 Schema（原生工具注册表 + Antigravity `zcode-host` 静态工具）及极简视觉分工契约（~200 tokens）仅在会话初始化静态前缀中注入（原生：`apps/zcode-cli/packages/core/src/context/sections/desktop.ts`；Antigravity：`apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts`）；
  - 绝不在每轮动态增删生图工具，绝不按关键词每轮注入动态 reminder，保护 KV / Prompt Cache 稳定命中；
  - 明确四层视觉分工：**纯文字/表格 → Mermaid（静态图）→ Gen UI（交互图）→ `GenerateImage`（照片、插画、海报、封面、Logo 概念、GIF 动图）**；未配置/停用生图时如实提示用户去设置页「图片生成」配置，禁止用手画 SVG/ASCII 冒充生图。
- **`GenerateImage` 默认零视觉 Token（Append-Only 历史）**：
  - 工具执行完成后：
    - **发给 UI 的专用 `display` 通道（`kind: "image_gallery"`，挂在 `row.output.display`，绝不进入模型 `result.content`）与运行中 `progress.imageSlots`**：包含 `images[]`（`id`、`status`、`label`、`format`、`mimeType`、`isAnimated`、`frameCount`、`frameDurationMs`、`width`、`height`、`bytes`、`aspectRatio`、`prompt`、`revisedPrompt`、`error`）；
    - **发给 LLM 的 `modelContent`**：仅返回极简纯文本 JSON 清单（~150–300 tokens，**绝不包含任何图片像素块**），并明确标注 `displayedInline: true`（告知模型图片已直接内联展示给用户，正文不要重复贴 Markdown 图片）；
    - **不可变不变量**：历史 `tool_result` 一旦写入绝不事后改写或删字段，保证后续轮次 100% 走 Prompt Cache Read，且纯文本模型（`supportsImage === false`）照常可生图、可按 `id`（如 `img_2`）引用图生图。
- **`InspectGeneratedImage`（按需只读验图 + 2×2 Contact Sheet 降维省 Token）**：
  - 仅在需要检查图内文字拼写/海报排版、用户要求对比点评画面、或精细改图需确认画面细节时由模型按需调用；
  - 后端根据请求张数动态压缩拼装为**最多 1 个小体积图片块**：
    - 1 张静态图：缩放至最大边 ≤ 1024px 的 JPEG/PNG（~60–120 KB）；
    - 2–4 张静态图：使用 `imageProcessorPort` / 离屏合成拼成 **1 张带 `#1`、`#2`、`#3`、`#4` 角标的 2×2 Contact Sheet**（总尺寸 ≤ 1024×1024，JPEG 质量 80%，~120 KB）——1 张图的视觉 token 同时审 4 张；
    - GIF 动图：提取关键帧（优先首/中/尾最多 3 帧横向拼成静态条带图；解码器仅支持首帧时退化为首帧）并在附带文本注明 `animated GIF (frame_count × frame_duration_ms)`；
    - 纯文本模型（`supportsImage === false`）自动跳过图片块，仅返回结构化元数据并明确告知无法视觉验图。
  - 若待检视或作为 `reference_image` 的图片已在图片库被用户删除，返回清晰可恢复错误（`image_deleted_from_gallery`），不破坏历史消息、不打穿缓存。

### 2.4 双引擎一致性与 Intent 模式权限边界

- **双引擎对称暴露**：
  - 原生会话：注册内置工具 `GenerateImage`、`InspectGeneratedImage`（`sideEffectScope: "external"` / `"none"`，默认免工作区审批）；
  - Antigravity 会话：在 `zcode-host` Eager MCP Server 静态注册 `zcode_generate_image`、`zcode_inspect_generated_image`，纳入 `ZCODE_HOST_SAFE_TOOL_NAMES` 与 `isZcodeHostImmediateAcpAllow` 实现 ACP **0 弹窗直通**；
  - 仅在桌面/Web 交互主会话与普通可写侧边会话启用；`readOnlyVerify: true` 只读侧边会话、非协议纯终端无 Host 端口环境不注册（或子代理按需受控，不默认暴露给只读子代理）。
- **Intent 模式零打扰与安全防线**：
  - 默认写入托管图片库不触碰项目工作区，因此在 **Intent 与 Native 模式下均默认免审批直出**（0 弹窗）；
  - `save_to`（将生成图直接写入工作区路径）在 **Intent 模式下硬拒绝**（`mode.intent.workspaceBinaryWriteDisallowed`），提示由用户直接在对话卡片点「保存到项目」或派发 Worker 执行，严格守住 Intent 工作区写保护边界。

### 2.5 对话流原生内联展示（无工具感 + 删图占位）

- **终态图片常驻折叠区外（2.9）**：工作段投影把生图工具行（`GenerateImage` / `zcode_generate_image` / `mcp__zcode-host__zcode_generate_image` 及对应 Inspect 名称）从「已工作 N 秒」的 `assistantHistory` 折叠区中提出，放在该轮最终回复正文下方独立渲染：
  - 「思考」仍按既有规则自动收起，「已工作」仍可手动折叠/展开过程细节；
  - 图片不会因收起「已工作」而消失，也不必自动展开全部过程行；用户手动收起图片则由内联画廊自身的手动折叠按钮控制；
  - 只读分享时间线（`ConversationShareReadonlyTimeline`）同样把生图行提到折叠区外，并通过只读图片资源 URL 展示静态预览（无服务依赖、不写历史消息）。

- **自定义工具渲染器**：在 `packages/ui/src/ToolCallBlocks/resolveRenderer.ts` 中优先于通用 MCP 分流注册 `GenerateImageToolCallBlock` 与 `InspectGeneratedImageToolCallBlock`（统一匹配 `GenerateImage`、`zcode_generate_image`、`mcp__zcode-host__zcode_generate_image` 及对应 Inspect 名称）。
- **生成中（running / streaming）**：
  - 隐藏原始参数 JSON，展示安静的原生状态头（「正在生成 N 张图片…」/「正在生成动图…」）及对应数量与宽高比的呼吸骨架卡片；
  - 支持工具进度增量事件：并发多图中**先完成哪张立刻替换对应骨架展示哪张**。
- **完成后（completed）**：
  - **1 张成功**：圆角内联图保持原图比例（不裁切），统一按高度上限约束（`15rem` = 240px、`max-w-full`），宽度随宽高比自然伸缩——同比例的图无论 PNG/WebP/JPEG 还是 GIF、无论 `low` 还是 `max`，显示高度完全一致（不再由 512px 缩略图像素偶然决定宽度）；GIF 自动循环播放并带轻量 `GIF` 角标（>8 MiB 时按需点击播放，外框同规则）；
  - **2–4 张成功**：改为 `flex flex-wrap items-start gap-2` 紧凑换行画廊，每格按真实宽高比贴合收紧（`width = min(containerWidth, ratio * 18rem)`，**统一限高 `18rem` = 288px**，保持原多图高度不缩水且消除左右两侧暗色留黑）；骨架屏与成品共用同一套外框限高规则（骨架 `aspectRatio` 同时受 `max-h` 约束），上游实际尺寸变化不会导致完成瞬间大幅跳动；点击任意一张进入同一 `ImagePreviewDialog` 支持左右翻页对比；
  - **部分失败**：成功格正常出图，失败格原地展示简洁错误提示（不含原始栈或凭据）；
  - **原生交互闭环**（复用 `ImagePreviewDialog` / `ImagePreviewActions`）：
    - 悬停操作条 & 灯箱操作：放大预览、复制图片、另存为 / 保存到项目、**「基于此图编辑 / 引用」**（复用 `captureImageComposerTarget` 将图片直接附入当前输入框，或引用该图进行下一轮 `/images/edits` 改图）；
    - 原始提示词 / 修订提示词 / 模型 / 参数收折在灯箱信息面板中，不干扰聊天阅读流；
  - **`InspectGeneratedImage`**：仅展示极简静默一行状态（「已检视 N 张生成图」），不重复铺图刷屏。
- **图片库删图后的 Tombstone 优雅降级**：
  - 当 UI 经 `IImageGenerationService.readImage` 收到 `deleted` / `not_found` 时，按会话快照记录的 `aspectRatio` 渲染安静的同比例占位卡（`ImageOffIcon` + 「该图片已从图片库删除」）；
  - 占位卡支持展开查看当时 Prompt，并提供「重新生成」快捷按钮（将原 Prompt 带入当前输入框供确认发送），**绝不改写历史消息正文**。

### 2.6 设置页独立「图片生成」与「图片库」批量管理

- **导航入口**：在 `packages/ui/src/lib/settingsNavigation.ts`、`packages/ui/src/settings/settingsPageConfig.ts` 的 **`agentCapabilities`（Agent 能力）** 分组下新增独立分区 `id: "imageGeneration"`（「图片生成」），同步接入 `SettingsPage.tsx`、`settingsSearchIndex.ts` 与全部 10 套 locale；遵守 `DESIGN.md`（使用 `text-ui-*` 与语义 token，兼容暗亮主题与桌面/移动端布局）。
- **页内双区（或顶部双 Tab：「服务配置」/「图片库」）**：
  1. **服务配置区**：
     - 启用开关（默认关闭，配置完自动或手动启用）；
     - `Base URL`（默认 `https://api.openai.com/v1`，自动去尾斜杠并校验 `http://`/`https://`）；
     - `API Key`（密码框掩码显示；服务端下发配置只返 `hasApiKey: boolean` + `apiKeyMasked`，编辑其他字段且未改动 Key 时保留已存 Key，支持显式清空；绝不进入日志与前端 localStorage）；
     - `默认模型列表`（`defaultModels: string[]`）：**不设硬编码预设按钮**，由用户自行输入模型 ID 添加，支持添加多个、上移/下移排序、删除（至少保留 1 个，初始默认 `["gpt-image-2.6-sunburst"]`）；
       - **生效规则**：列表第一个为主用默认模型；单次生成若因「模型不存在 / 模型无可用渠道」失败，自动按列表顺序尝试后续模型（仅限尚未收到可计费的出图响应之前的明确路由类拒绝），并在结果 `model` 字段如实标注实际出图模型（详见 2.8）；
     - `接口协议模式`：`标准 Images API（/images/generations & /edits）`（默认） / `Chat 兼容出图（/chat/completions）`；
     - `默认生成参数`：
       - **默认画质**（`defaultQuality`）：`auto`（智能默认）/ `low` / `medium` / `high`（通用档）与 `xhigh` / `max`（高阶档，UI 明确提示仅部分模型/渠道支持，如已在 `gpt-image-2.6-sunburst` 实测有效，其他模型可能报错或回退）；
       - **默认输出格式**（`defaultOutputFormat`）：`png` / `webp` / `jpeg` / **`gif`**；选择 `gif` 时默认附带 `frame_count: 9`、`frame_duration_ms: 200`（工具单次可覆盖），并提示「GIF 仅支持文生、部分渠道未开通」；
       - **不设默认尺寸**：删除 `defaultSize` 配置项，不再宣传未经验证的「选择 2K/4K 可提升细节」；需要具体像素或宽高比时由模型通过单次 `GenerateImage` 的 `size` / `aspect_ratio` 按需传入。旧 `setting.json` 中的 `defaultSize` 字段读取时自动忽略且不报错，保存新配置时不再写入。
  2. **两级「检测是否可用」（支持测静态图与测 GIF）**：
     - **「检测连接（免费）」按钮**：调 `IImageGenerationService.testConnection`（请求 `GET {baseUrl}/models`），展示网络连通性、鉴权状态、目标模型是否命中列表、响应耗时；若代理不支持 `/models`（404/405），给出清晰提示引导使用下方实测探测；
     - **「实测生图」控件组**（带测试类型切换：**「静态图」 / 「GIF 动图」** + 明确说明文案「将发起一次最小规格真实生图请求并产生极少量 API 费用，测试图不会写入图片库」）：
       - 测静态图：以当前表单（支持未保存前直接带当前填写值测试）发最小静态图请求，成功后原地展示返回小图、真实格式（魔数）、像素尺寸与耗时；
       - **测 GIF 动图**：以当前表单发 `output_format: "gif"`、`frame_count: 4`、`frame_duration_ms: 250`、`size: "512x512"`（或 `auto`）、`quality: "low"` 真实请求，验证返回字节头确为 `image/gif` 并**原地循环播放生成的测试 GIF** + 显示帧配置与耗时；若模型/代理不支持 GIF 或返回非 GIF 静态图，明确区分报错（「接口返回的是 PNG 而非 GIF，当前模型或代理可能不支持 GIF 输出」）。
  3. **「图片库」管理区（单删 + 批量勾选删除 + 按项目一键清理，全部弹确认框）**：
     - **顶部概览与筛选**：总张数（静态图 / GIF 计数）、总占用空间（MB/GB）、项目筛选（全部项目 / 具体项目 / 未归类）、格式筛选（全部 / 静态图 / GIF）、按提示词/标签搜索、刷新按钮；
     - **批量管理栏**：
       - 进入/切换「批量管理」多选模式（每张卡片左上角出现复选框）；
       - 支持「全选当前列表」、「取消全选」、实时显示已选张数与预计释放空间；
       - 提供「删除选中（N）」批量删除按钮；
       - 当筛选了具体项目（或按项目分组卡片）时，提供「清理该项目全部图片」一键清理按钮；
       - 单张卡片悬停与灯箱内提供单张「删除」按钮。
     - **强制二次确认弹框（不可跳过）**：
       - **单张删除、批量删除选中、按项目清理**三个入口**全部必须弹出 `AlertDialog` 二次确认**；
       - 确认框必须清晰列出：① 将删除的图片数量；② 预计释放的磁盘空间；③ 明确提示「此操作将从磁盘永久删除图片文件，原会话中对应位置将显示为已删除占位，不会影响历史聊天记录」。
     - **灯箱详情**：点击卡片打开预览（GIF 原生循环播放），展示 Prompt / Revised Prompt / 模型 / 格式 / 分辨率 / 文件大小 / 创建时间，提供「跳转到原会话」、「复制图片」、「另存为」、「删除」操作。

### 2.7 状态所有者与事件时序图

#### 1) 生图与内联展示主链路（零视觉 Token + 缓存安全）

```text
[模型调用 GenerateImage / zcode_generate_image (1..4 项)]
   │ (Intent/Native 均免审批直通，不写工作区)
   ▼
[CLI Core / zcode-host] ──(reverse-RPC: interaction/imageGenerate)──▶ [Host: IImageGenerationService]
                                                                          │
                                                                          ├─ 读配置(ISettingService) + 代理(createDynamicProxyFetch)
                                                                          ├─ 路由护栏校验 (拒绝 images-api edits + gif)
                                                                          ├─ Promise.allSettled 并发发 n=1 请求 (透传 AbortSignal)
                                                                          ├─ 魔数嗅探真实格式 → 写 originals/ (+ 静态图 thumbs/)
                                                                          ├─ 写 index.sqlite (单写进程)
                                                                          ├─ (可选) 推送单张完成 progress 事件 ──▶ UI 逐张替换骨架
                                                                          ▼
[CLI 返回两份视图] ◀──────────────── 结构化结果 (不含原图 base64) ────────┘
   ├─▶ 给 LLM (modelContent, Append-Only): 极简纯文本 JSON (~150-300 tokens，0 图片块，保护 Prompt Cache)
   └─▶ 给 UI (tool output): 结构化图片清单 ──▶ GenerateImageToolCallBlock ──▶ IImageGenerationService.readImage
                                                                              ├─ 静态图: 列表拉 thumb / 灯箱拉 original
                                                                              └─ GIF: 直拉 original 循环播 + GIF 角标
```

#### 2) 按需验图（2×2 Contact Sheet / GIF 关键帧条带）

```text
[模型按需调用 InspectGeneratedImage(ids: [img_1..img_4])] (只读、0 弹窗)
   │
   ▼
[CLI] ──(interaction/imageInspect)──▶ [Host: IImageGenerationService]
                                         ├─ 查 index.sqlite 与磁盘
                                         │   ├─ 已从图片库删除 → 返回 image_deleted_from_gallery（不改历史）
                                         │   ├─ 1 张静态图 → 缩至 ≤1024px 单图
                                         │   ├─ 2-4 张静态图 → 合成带 #1~#4 角标的 2x2 Contact Sheet (~120KB)
                                         │   └─ GIF 动图 → 抽样关键帧条带 / 首帧 + 动图帧元数据
                                         ▼
[CLI Core] ──▶ supportsImage===true ? [text, 1张小图] : [纯文本元数据] ──▶ 继续走正常 Cache Read
```

#### 3) 图片库删除与历史会话降级

```text
[设置页「图片生成 → 图片库」: 单删 / 批量勾选删 / 按项目清理]
   │
   ▼
[AlertDialog 二次确认 (明确显示张数、释放字节数、历史会话变占位提示)]
   │ 用户点击确认
   ▼
[IImageGenerationService.deleteImages / clearProjectImages]
   ├─ 校验 ID 列表 → 物理 unlink originals/ 与 thumbs/ → 删除 index.sqlite 行
   ├─ 广播 gallery changed 事件 → 刷新图片库统计与列表
   └─ 返回 { deletedCount, freedBytes }
   │
   ▼ (不改写任何会话 SQLite 消息，保护 Prompt Cache)
[用户打开历史会话] ──▶ readImage 返回 not_found ──▶ GenerateImageToolCallBlock 渲染同比例静默占位卡
                                                    (可查看原 Prompt / 点击一键重新生成)
```

### 2.8 默认模型多值回退、参数解耦与上游尺寸实测约束（2026-12-27 验收修订）

- **为什么默认尺寸与默认质量不拆成两个自由组合下拉**（deepkey.top + `gpt-image-2.6-sunburst` 实测）：
  - 同样请求 `size: "512x512"`，`quality: "auto"` / `"medium"` 实际返回 816×816，`low` / `high` / `xhigh` / `max` 实际返回 1254×1254；
  - `size: "2048x2048"` + `quality: "high"` 实测返回 2048×2048（29.6s、约 $0.15）；`size: "4096x4096"` + `quality: "high"` 被上游降为 **2880×2880**（66.6s、约 $0.15，响应回显 size 也是 2880x2880）；
  - 结论：上游按档位/渠道调整实际像素，尺寸与质量并非正交，4K 也不保证 4096。因此设置页只保留 `defaultQuality` 与 `defaultOutputFormat` 两个独立默认项，移除 `defaultSize`；`size` / `aspect_ratio` 仅作为单次工具调用的期望值，工具 Schema 与静态提示明确告知模型「`size` 是期望尺寸，上游可能调整实际像素与比例，不要向用户承诺精确像素」。
- **默认模型列表 `defaultModels: string[]`（有序、去重、非空、上限 16 个，单个 1..256 字符）**：
  - 唯一持久化与解析所有者：`packages/shared/src/imageGeneration.ts` 的 `imageGenerationSettingsSchema` / `imageGenerationConfigPatchSchema`；`service.ts` 的 `IImageGenerationService` 是唯一执行者。
  - 旧配置兼容：旧 `setting.json` 若只有字符串 `defaultModel`（无 `defaultModels` 或 `defaultModels` 为空），读取时把非空 `defaultModel` 作为首元素并入列表；`defaultModel` 在持久化配置中保留为「首元素镜像」仅为兼容旧客户端展示，运行期唯一事实源是 `defaultModels`，`defaultModel` 不作为第二份独立状态。
  - **回退条件（严格收窄，防双倍扣费）**：仅当某模型返回**明确未开始生成的路由/模型类错误**时才尝试列表下一个模型：
    - HTTP 404，或响应体 `error.code` / 错误文本命中 `model_not_found`、`no_available_channel`、`model_not_available`、`does not exist`、`无可用渠道`、`暂无可用服务`、`模型不存在`（含被中转包装成 503/502 的上述明确代码）；
    - **绝不回退**的情况：超时、用户取消（`AbortSignal`）、网络中断、401/403 鉴权失败、429 限流、400 参数或内容审核错误、以及已经收到 200 但格式不符（如返回非 GIF）——这些要么与模型无关，要么上游可能已经执行/扣费，换模型重发会造成重复扣费。
  - 回退顺序与并发：每个 `requests[]` 槽位独立按 `defaultModels` 顺序尝试（首个模型失败后立即尝试下一个，全部失败则该槽位标记失败并在 `error` 中说明已尝试的模型列表；成功槽位的 `result.model` 记录**实际出图模型**，内联画廊与模型摘要据此如实展示）。若调用被取消（`signal.aborted`），立即停止回退。
  - **检测联动**：`testConnection` 检查 `defaultModels` 中是否至少一个命中上游 `/models`（`modelFound` 表示任一命中）；`testGenerate`（静态图与 GIF 探测）同样按 `defaultModels` 顺序在上述路由类错误下尝试下一个模型，并在结果中返回实际生效的 `model`。
- **默认输出格式支持 GIF**：`defaultOutputFormat` 允许 `"gif"`；选 GIF 时若工具项未显式指定 `frameCount` / `frameDurationMs`，沿用现有 `clampFrameCount` / `clampFrameDurationMs` 默认值（9 帧、200ms）；`images-api` 下若默认格式为 GIF 且某槽位带了 `referenceImage` 且未显式指定静态 `outputFormat`，按现有 `gif_with_reference_unsupported` 前置保护给出清晰错误，引导改用静态格式或去掉参考图。

---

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
