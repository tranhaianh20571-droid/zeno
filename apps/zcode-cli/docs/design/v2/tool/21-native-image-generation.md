# 21. 原生图片生成与按需验图工具（GenerateImage / InspectGeneratedImage）

主规格：`docs/specs/native-image-generation-and-gallery.md`；实施工单：`docs/issues/native-image-generation/02-cli-tools-reverse-rpc-and-antigravity-bridge.md`。

## 工具名与静态注册

- 原生内置工具：`GenerateImage`（`sideEffectScope: "network"`, `readOnly: false`, `needsApproval: false`）与 `InspectGeneratedImage`（`sideEffectScope: "none"`, `readOnly: true`, `needsApproval: false`）。
- Antigravity `zcode-host` Eager MCP 工具：`zcode_generate_image`、`zcode_inspect_generated_image`，静态列入 `ZCODE_HOST_SAFE_TOOL_NAMES` 与 `isZcodeHostImmediateAcpAllow`（须通过 `verified` 来源校验），ACP 直通 0 弹窗。
- 注册门控：仅当 Runtime 注入了 `imageGenerationPort` 且非 `readOnlyVerify` 只读会话、非子代理/Workflow 子会话时注册；会话初始化后静态 Schema 与系统提示段（`IMAGE_GENERATION_VISUAL_GUIDANCE`）字节恒定，绝不按轮次增删，保护 KV / Prompt Cache。

## 输入与权限边界

- `GenerateImage` 入参 `{ requests: ImageGenerationItem[] }`（`1..4` 项）：每项含 `prompt`、`label`、`size`（`auto`/预设/`WIDTHxHEIGHT`）、`aspect_ratio`、`output_format`（`png|webp|jpeg|gif`，未指定时回退设置页默认格式）、`frame_count`（`2..16`）、`frame_duration_ms`（`20..2000`）、`quality`、`complexity`、`reference_image`、`save_to`。
- 2026-12-27 验收修订（Spec §2.8）：
  - `size` 仅为期望值，Schema 描述明确上游可能调整实际像素与比例（实测 `512x512` 返回 816 或 1254、`4096x4096` 降为 2880），工具描述与 `IMAGE_GENERATION_VISUAL_GUIDANCE` 同步要求模型不要向用户承诺精确像素尺寸；设置页不再设默认尺寸，未指定 `size` 时不透传。
  - `output_format` 描述说明未指定时使用用户设置页默认格式（可能为 `gif`）；需要带 `reference_image` 改图时模型应显式传静态 `output_format`（`png`/`webp`/`jpeg`），避免默认格式为 `gif` 时触发 `gif_with_reference_unsupported`。
  - `quality` 的 `xhigh` / `max` 注明仅部分模型/渠道支持（已在 `gpt-image-2.6-sunburst` 实测有效）。
  - 工具输入 Schema 字段名、数量与顺序保持不变（`tools` 段字节仅因文案一次性刷新，同会话内恒定）；模型回退在 Host `IImageGenerationService` 内完成，`result.model` 如实返回实际出图模型，若发生回退模型摘要附简短 `fallbackFrom` 说明。
- Intent 模式边界（三道防线）：
  1. `PermissionService.checkPermission` 与 `evaluateExternalPermission`：默认写图片库 `allow`（`mode.intent.imageGeneration` / `tool.imageGeneration.preapproved`）；显式 `save_to` 在 Intent 下 `deny`（`mode.intent.workspaceBinaryWriteDisallowed`）；非 Intent 下显式 `save_to` 写工作区返回 `ask`（`tool.imageGeneration.saveToWorkspace`），不因工具 `needsApproval:false` 绕过工作区写确认。
  2. 反向 RPC broker（`createProtocolImageGenerationBroker`）与 Antigravity 工具执行体再次检查治理模式，Intent 下显式 `saveTo` fail-closed 返回 `intent_workspace_binary_write_disallowed`，不发网络请求。
  3. Host `IImageGenerationService` 对 `saveTo` / `exportImageToPath` 目标路径做 `workspacePath` 包含关系校验，拒绝 `../` 逃逸工作区。

## 模型通道 vs UI 通道分离

- **模型通道（`modelContent`）**：
  - `GenerateImage` 与 `zcode_generate_image` 仅返回 `formatImageGenerationModelText` 生成的极简纯文本 JSON（含 `displayedInline: true`、每项 `id/status/label/format/size/isAnimated/frameCount/prompt/error`），**绝不包含任何图片像素块或 base64**；UI 卡片已内联展示图片，模型回复无需重复贴 Markdown 图片链接。
  - `InspectGeneratedImage` 按需调用：视觉模型返回 `[textSummary, 1 张压缩合成图]`（1 张 ≤1024px 图 / 2–4 张 `#1`–`#4` 角标 2×2 Contact Sheet / GIF 关键帧条带）；`supportsImage === false` 的纯文本模型自动去掉像素块仅返回元数据说明。
- **UI 专用通道（v4 `row.output.display`）**：
  - 通过 `createToolResultDisplay` 为 `GenerateImage` / `InspectGeneratedImage` 构造 `kind: "image_gallery"` 的严格 Schema 载荷（`imageGalleryDisplaySchema`，定义于 `packages/shared/src/imageGeneration.ts`，并在 `contracts/tool-result-metadata.ts` 与 `shared/zcode-protocol-v4/toolDisplay.ts` 三处 union 同步成员），只写入展示载荷与持久化 `metadata.display`，**不进入 `result.content`**。
- **运行中增量进度**：
  - Host 单张完成回调 `onItemSettled` → 推送 `interaction/imageGenerateProgress`（按 `requestId` 隔离派发，多批次并发互不覆盖）→ broker 触发 `onItemSettled` → `GenerateImage` handler 发出累积的 `ToolCallProgress.imageSlots` → v4 `product-projection` 写入 `row.progress.imageSlots` → UI 按 `slot` 替换对应骨架，其余槽位继续呼吸加载。

## 取消与超时

- 单次生成超时 300s，按需验图 60s，全程透传 `AbortSignal`。
- broker 监听 `AbortSignal` 后向 Host 发 `interaction/imageGenerateCancel`（携带同一 `requestId`），Host 侧 `AbortController` 中止在途 OpenAI HTTP 请求；上游超时不盲目重试，防双倍扣费。
