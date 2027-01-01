# 模型配置页「检测能力」三态探测方案

Status: done

## 1. 目标与边界

解决手动新增第三方模型时不知如何勾选「输入类型（图片 / 视频 / PDF）」与「模型能力（结构化输出 / 原生联网搜索 / 对话中系统消息）」的痛点，同时避免保存时静默发请求导致误判与浪费额度。

- **零新常驻进程 / 零后台轮询**：全部由用户点击「检测能力」显式触发，单探针 timeout 15s，弹窗关闭立即 `AbortSignal` 取消。
- **内置极小测试媒体常量**：最小合法 PNG（< 1 KB）、最小 1 页含 `OK` 的 PDF（< 1 KB）、可选极短 MP4 base64 常量（~2–5 KB，无外部文件、无磁盘读写）。

## 2. 检测时机与三态防误判

1. **新建草稿填写模型 ID 时（免费、毫秒级）**：先匹配本地目录 / 已知模型特征预填默认值，仅对新建草稿且用户未手动改过的项生效。
2. **「高级配置」旁显式「检测能力」按钮**：
   - 默认勾选 4 项低成本高准确探针：**图片**、**PDF**、**结构化输出**、**对话中系统消息**；
   - **视频**（兼容差异大、耗时稍长）与 **原生联网搜索**（真实消耗搜索额度，仅 Anthropic 协议有意义）作为可勾选项，默认不勾选。
3. **三态结果**：
   - `supported`（绿标）：收到预期有效响应 → 自动勾选进草稿；
   - `unsupported`（灰/红标）：**仅当上游明确返回协议/参数/媒体类型拒绝（如 HTTP 400 明确拒绝该输入类型或参数）** → 取消勾选；
   - `unknown`（橙标）：遇超时、5xx、429、401/403、断网或模糊错误 → **保持用户当前勾选状态不变**，提示可稍后重试。
4. 探测结果仅写入当前对话框草稿，用户点击「保存」后才真正落盘。

## 3. 接口与实现位置

- `@zcode/provider`：单源导出 `isOpenCodeGoBaseUrl(baseUrl)`，供 CLI 正式模型归因头（`apps/zcode-cli/packages/adapters/src/model/opencode-session.ts` 重导出或直接引用）与 Host 侧能力探测服务共享，消除两份 URL 匹配漂移。
- `packages/shared/src/modelCapabilityProbe.ts`：请求/单项状态/结果 strict schema，支持 `openai-chat-completions`、`openai-responses`、`anthropic-messages` 与 `google-generative-ai` 四类协议。
- `packages/services/src/model-provider/modelCapabilityProbeService.ts`（独立轻量 descriptor `IModelCapabilityProbeService`）：按 `apiType` 构造最小探针并走统一代理 `networkFetch`（回环地址直连），结合 `providerSettingsService` 解析已落盘的供应商隐藏 `headers`，API Key 绝不落日志或返回原文。
- UI：`packages/ui/src/settings/model-provider-section/ModelCapabilityProbeBar.tsx`（及 `InlineEditableProviderCard.tsx` 构造 `probeContext`），嵌入 `ProviderModelMetadataDialog.tsx`「高级配置」旁，提供紧凑气泡、三态徽标、去重可读报错区、单项详情展开与一键复制错误。

## 4. 验收标准

1. 默认 4 项并发探针可区分 `supported` / `unsupported` / `unknown`。
2. 429/500/超时/401 一律返回 `unknown` 且不改写用户原有勾选。
3. 弹窗关闭时中止/丢弃在途过期请求结果。
4. 仅点「保存」才持久化到模型配置。
5. OpenCode Go 入口（`/zen/go/v1`、`/inference/go/...`）探测自动携带 `x-opencode-session` 与 `User-Agent`，不再因缺会话头触发 `400 MissingSessionID` 全红 `?`。
6. 供应商配置的自定义 `headers`（含 UI 表单未暴露的隐藏 `headers`）在探测时生效且大小写去重合并。
7. `openai-chat-completions` 遇 `max_tokens` 不兼容（要求 `max_completion_tokens`）自动单次重试；`anthropic-messages` 拒绝 `output_config` 准确判为 `unsupported`。
8. `google-generative-ai`（含 `OpenCode Go (Google)`）支持在设置页显示「检测能力」并探测图片/PDF/视频/结构化输出/原生联网搜索。
9. 出现 `unknown` 或 `unsupported` 时，不再依赖浏览器的原生 `title` 隐藏原因；弹窗内直接可见可读错误摘要（支持一键复制、截图与查看单项原因），且继续严格脱敏 API Key。

## 5. 请求头对齐、协议扩展与可读错误展示（2027-01-01 补强）

### 5.1 请求头单源对齐与合并优先级

- **OpenCode Go 会话头**：`@zcode/provider` 作为 `isOpenCodeGoBaseUrl` 的唯一所有者（匹配 `opencode.ai` 或其子域下的 `/zen/go/v1` 或 `/inference/go/...`）。当探测目标命中 `isOpenCodeGoBaseUrl(req.baseUrl)` 时，为该次探测调用生成临时会话标识（如 `probe_<uuid>`）并默认注入 `x-opencode-session`。
- **客户端默认头**：默认注入 `User-Agent`（例如 `ZCode/<appVersion>` 或默认 `ZCode/capability-probe`，可由 `CreateModelCapabilityProbeServiceOptions.defaultHeaders` 注入），避免部分网关拦截裸 Node `fetch` UA。
- **隐藏供应商 `headers` 回填**：
  - UI 侧 `InlineEditableProviderCard.tsx` 构造 `probeContext` 时透传 `provider.config.api?.headers`（非空时放入 `headers`）。
  - Host 侧 `createModelCapabilityProbeService` 接受可选 `providerSettingsService?: Pick<IProviderSettingsService, "getView">`。当请求携带 `providerId` 时，服务端尝试读取该供应商当前有效配置中的 `config.api?.headers` 作为基线（读取失败不阻塞探测，静默回退到请求自带 `headers`）。
- **大小写不敏感合并优先级（后者覆盖前者，防止同头异大小写重复）**：
  1. 服务端默认头（`User-Agent`、命中 OpenCode Go 时的 `x-opencode-session`）；
  2. Host 按 `providerId` 查得的已落盘 `provider.config.api?.headers`；
  3. 请求入参 `req.headers`（允许当前表单草稿覆盖）；
  4. 协议必需头与显式鉴权头：`Content-Type: application/json`，以及按协议注入的认证头（`anthropic-messages`：`anthropic-version: 2023-06-01` + `x-api-key` + `Authorization: Bearer`；`openai-*`：`Authorization: Bearer`；`google-generative-ai`：`x-goog-api-key`）。

### 5.2 协议与请求体兼容性补强

- **`openai-chat-completions` `max_completion_tokens` 兼容单次重试**：
  - 首次发送 `max_tokens: 16`（结构化输出为 `32`）；
  - 若上游返回 HTTP `400` 且报错文案明确指出不支持 `max_tokens` 并要求改用 `max_completion_tokens`（正则匹配 `/max_completion_tokens/i` 且含 `/max_tokens|unsupported[_ ]parameter/i`），自动将请求体中的 `max_tokens` 替换为 `max_completion_tokens` 执行至多 1 次重试，避免推理系新模型误报 `unknown`。
- **`anthropic-messages` `structuredOutput` 错误分类**：
  - `classifyProbeFailure("structuredOutput", ...)` 正则新增匹配 `output_config`，上游因不支持 `output_config` 返回 400/422 时准确判为 `unsupported` 而非 `unknown`。
- **扩展 `google-generative-ai` 协议支持（Gemini / `OpenCode Go (Google)`）**：
  - `modelCapabilityProbeRequestSchema.apiType` 扩展加入 `"google-generative-ai"`；UI `InlineEditableProviderCard.tsx` 允许该协议构造 `probeContext`。
  - URL 规范化：若 `baseUrl` 已包含 `:generateContent` 直接使用，否则按 `${baseUrl}/models/${encodeURIComponent(req.modelId)}:generateContent` 拼接；认证头使用 `x-goog-api-key: <apiKey>`（与 CLI `google-wire` 对齐）。
  - 探针映射：
    - `image`：`contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG_BASE64 } }, { text: "Reply OK." }] }]`，`generationConfig: { maxOutputTokens: 16 }`；
    - `pdf`：同上，`mimeType: "application/pdf"` + `TINY_PDF_BASE64`；
    - `video`：同上，`mimeType: "video/mp4"` + `TINY_MP4_BASE64`（保守分类，遇极小 MP4 时长/解码报错仍判 `unknown`）；
    - `structuredOutput`：`contents: [{ role: "user", parts: [{ text: 'Return JSON {"ok": true}' }] }]`，`generationConfig: { maxOutputTokens: 32, responseMimeType: "application/json", responseSchema: { type: "OBJECT", properties: { ok: { type: "BOOLEAN" } }, required: ["ok"] } }`；
    - `nativeWebSearch`：`contents: [{ role: "user", parts: [{ text: "Search for openai.com and return 1 word." }] }]`，`tools: [{ google_search: {} }]`，`generationConfig: { maxOutputTokens: 64 }`；
    - `midConversationSystemMessage`：Gemini 协议不支持对话中 `system` 角色（需顶层 `systemInstruction`），直接返回 `unsupported`（`detail: "protocol_unsupported"`），不发无效网络请求。

### 5.3 可读、可复制、可截图的报错展示 UI

- 位置：`packages/ui/src/settings/model-provider-section/ModelCapabilityProbeBar.tsx`（所有新增文案同步 10 套语言包 `packages/ui/src/i18n/locales/*.ts`）。
- 交互与信息层级：
  - 不再把错误细节只塞进浏览器原生 `title` 属性；
  - 检测完成后，若存在带 `error` / `detail` 的失败项（`unknown` 或 `unsupported`）：
    - **去重公共错误区**：若所有失败项对应同一条错误原因（例如 4 项均返回 `HTTP 400 · Request is missing x-opencode-session` 或 `HTTP 401`），在徽标行正下方直接显示紧凑的可读错误框（标注受影响项数量、`HTTP 状态码` 与脱敏报错原文，支持选中文字，并带一键「复制」按钮及已复制反馈）；
    - **单项点击查看**：无论错误是否相同，点击任意非 `supported` 徽标（或切换「查看详情」），均可内联展开/切换该单项的 `状态码 · 耗时 · 报错原文`（支持复制），弹窗宽度适度放宽（如 `w-72` / `max-w-80`）以保持阅读清晰、不挤爆布局。
  - 若 `detail === "protocol_unsupported"`（如 Anthropic 视频、Gemini 对话中系统消息、OpenAI Chat 原生联网搜索），以本地化友好文案说明「当前协议不支持该项检测」，不展示原始内部枚举串。
