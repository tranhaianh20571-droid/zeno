# 02: CLI 原生生图/验图工具、反向 RPC 桥接与 Antigravity zcode-host 对齐

Status: done
Spec: [docs/specs/native-image-generation-and-gallery.md](../../specs/native-image-generation-and-gallery.md)
Blocked by: [01-protocol-settings-storage-and-openai-client.md](./01-protocol-settings-storage-and-openai-client.md)

> 2026-12-27 验收修订（Spec §2.8）：工具 `size` 描述改为期望值（不承诺精确像素）、`output_format` 注明未指定时回退设置页默认格式（含 GIF）并提示改图显式传静态格式、`quality` 标注高阶档支持范围；字段名/数量/顺序不变，模型回退仅在 Host `IImageGenerationService` 执行，结果 `images[].model` 为实际出图模型（发生回退时可附 `fallbackFrom`）。

## 目标

打通 CLI 原生引擎与 Antigravity 引擎的双端生图与按需验图工具（`GenerateImage` / `InspectGeneratedImage` 及 Antigravity `zcode_generate_image` / `zcode_inspect_generated_image`），实现经 Host 反向 RPC 调用 `IImageGenerationService`、零视觉 Token 的 Append-Only `tool_result`、Intent 零弹窗免审边界与静态前缀 Prompt Cache 保护。

## 关键范围

1. **CLI Port 与反向 RPC 通道（`apps/zcode-cli` + `packages/services`）**：
   - 在 `apps/zcode-cli/packages/contracts/` 新增 `ImageGenerationPort` 接口（`generate`、`inspect`），参考 `GenUiInspectPort` 风格；
   - 在 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/` 新增 `createProtocolImageGenerationBroker`（发 `interaction/imageGenerate` 与 `interaction/imageInspect`，透传 `AbortSignal`、会话 `sessionId`、`workspaceKey`、`workspacePath`、`projectId` 与 `toolCallId`），并在 `server-operations.ts`、`create-app.ts` 注入至原生 Runtime 与 Antigravity Turn Executor；
   - 在 `packages/services/src/zcode-agent/zcodeAgentService.ts` 处理 `interaction/imageGenerate` 与 `interaction/imageInspect` 反向请求，直接路由到 Host `imageGenerationService`（不经过 Electron Main），并在并发单张完成时推送增量工具进度事件供 UI 逐张渲染。

2. **原生 Core 工具（`apps/zcode-cli/packages/core`）**：
   - 新增 `GenerateImage` 工具（`apps/zcode-cli/packages/core/src/tool/handlers/generate-image.ts`）：
     - 输入 Schema 支持 1–4 项 `requests[]`（含 `prompt`、`label`、`size`、`aspect_ratio`、`output_format`、`frame_count`、`frame_duration_ms`、`quality`、`complexity`、`reference_image`、`save_to`）；
     - **`modelContent` 严格纯文本 Append-Only**：仅向模型返回极简 JSON 清单（~150–300 tokens，含 `id`、`status`、`label`、`format`、`size`、`frameCount`、`frameDurationMs`、`prompt`、`revisedPrompt`、`displayedInline: true`、`error`），**绝不附带任何图片像素块**；
     - 结构化 `output` 保留完整元数据供 UI 画廊直接渲染（不暴露明文 API Key）；
     - 合理超时上限（支持生成 1–4 张或 GIF 的耗时，如 180s–300s，并严格响应 `context.abortSignal`）。
   - 新增 `InspectGeneratedImage` 工具（`apps/zcode-cli/packages/core/src/tool/handlers/inspect-generated-image.ts`）：
     - 只读免审批（`readOnly: true`, `needsApproval: false`, `sideEffectScope: "none"`）；
     - 接受 1–4 个 `image_ids`；调用 `imageGenerationPort.inspect`；
     - 视觉模型返回 `[textSummary, singleCompositeImage]`（遵守 Anthropic 兼容网关 image-first/排序规范或既有工具图片返回格式），纯文本模型（`supportsImage === false`）自动省略像素块仅返回结构化文本说明；
     - 遇已删除图片返回清晰可恢复说明，绝不修改历史消息。

3. **权限策略与 Intent 模式边界**：
   - 在 `PermissionService` 与 `evaluateExternalPermission` 中：
     - `GenerateImage` / `InspectGeneratedImage` 默认不写工作区时在 **Native 与 Intent 模式下直接 `allow`**（0 弹窗），不记入 `fileChanges` 与 Workspace 撤销 checkpoint；
     - Intent 模式下若显式传了 `save_to`（尝试写项目工作区文件），**直接 `deny`**（`mode.intent.workspaceBinaryWriteDisallowed`），引导用户在 UI 点击「保存到项目」或派发 Worker；
     - `readOnlyVerify: true` 只读侧边会话不注册 `GenerateImage`。

4. **Antigravity `zcode-host` 对齐（`apps/zcode-cli/packages/adapters/src/antigravity/`）**：
   - 新增 `zcode-host-image-gen-tools.ts`，静态注册 `zcode_generate_image` 与 `zcode_inspect_generated_image`（保持与原生工具同构参数与返回语义；`zcode_generate_image` 仅返回紧凑纯文本 JSON，避免触发 `agy.exe` 对 `ImageContent` 的额外落盘读图轮次；`zcode_inspect_generated_image` 按需返回 1 张小图 / 2×2 Contact Sheet）；
   - 将两个工具加入 `ZCODE_HOST_SAFE_TOOL_NAMES` 与 `isZcodeHostImmediateAcpAllow`，保证 ACP **0 弹窗直通**（复用 `zcode_host` provenance 校验）；
   - 严禁 `adapters` 反向依赖 `core`。

5. **静态前缀 Prompt 契约（保护 KV Cache）**：
   - 在 `apps/zcode-cli/packages/core/src/context/sections/desktop.ts` 与 `apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts` 中加入同一份极简静态契约（~200 tokens）：
     - 明确四层视觉分工（文字/表格 → Mermaid → Gen UI → `GenerateImage`）；
     - 明确告知生成的图片已自动内联展示，正文不要重复贴 Markdown 图片；
     - 明确单次可批量传 1–4 项并发生成、GIF 使用 `output_format: "gif"` + `frame_count`/`frame_duration_ms`（且不与 `reference_image` 同用）；
     - 明确默认无需调用 `InspectGeneratedImage`，仅在验字/审图/对比点评/精细改图时按需调用；
     - 绝不在每轮动态增删工具或动态插入关键词 reminder。

## 验收与测试

- 在 `apps/zcode-cli/packages/core/tests/` 与 `apps/zcode-cli/packages/adapters/tests/` 新增聚焦回归单测（Windows 下使用 `--no-file-parallelism --testTimeout=60000`）：
  - `GenerateImage` 并发结果映射、`modelContent` 绝不含 `image` block、结构化 `output` 完整；
  - `InspectGeneratedImage` 正常返回单张 Contact Sheet、纯文本模型降级、已删除图片温和报错；
  - Intent 模式下默认调用免审批、`save_to` 写工作区被硬拒绝、`readOnlyVerify` 不注册；
  - Antigravity `zcode_generate_image` / `zcode_inspect_generated_image` 静态注册与 ACP 直通；
  - 静态前缀跨轮稳定不漂移。
- 运行 `pnpm architecture:check --changed`、`pnpm --filter "./apps/zcode-cli/packages/*" typecheck`、`pnpm typecheck`、`pnpm lint` 并按需确认 CLI bundle 构建。
