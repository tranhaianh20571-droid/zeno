# 01: 原生图片生成共享协议、OpenAI 兼容双协议客户端（含 GPT-Image-2.6 GIF）与 Host 图片库服务

Status: done
Spec: [docs/specs/native-image-generation-and-gallery.md](../../specs/native-image-generation-and-gallery.md)
Blocked by: 无

> 2026-12-27 验收修订（Spec §2.8）：配置改为有序多模型 `defaultModels: string[]`（首个为主，遇模型不存在/无可用渠道路由类错误自动尝试后续模型，`defaultModel` 仅作首元素兼容镜像）；删除 `defaultSize`（设置页不再设默认尺寸）；`defaultOutputFormat` 支持 `gif`；`testConnection` / `testGenerate` 同样联动模型列表与回退规则。

## 目标

落地原生图片生成的共享契约、设置持久化 Schema、Host 侧唯一所有者 `IImageGenerationService`（OpenAI 兼容双协议客户端、GPT-Image-2.6 GIF 兼容、两级可用性检测含测 GIF、独立图片库 SQLite + 磁盘管理、按需 Contact Sheet / GIF 验图处理）以及桌面/远端 Host RPC 接线。

## 关键范围

1. **共享协议与设置 Schema（`packages/shared`）**：
   - 新增 `packages/shared/src/imageGeneration.ts`（并从 `packages/shared/src/index.ts` 导出）：
     - 配置类型：`ImageGenerationProtocolMode = "images-api" | "chat-completions"`、`ImageGenerationOutputFormat = "png" | "webp" | "jpeg" | "gif"`、`ImageGenerationQuality = "auto" | "low" | "medium" | "high" | "xhigh" | "max"`、`ImageGenerationComplexity = "low" | "medium" | "high"`；
     - `ImageGenerationSettings`（存盘含 `apiKey`）与 `ImageGenerationPublicConfig`（给 UI：仅含 `hasApiKey`、`apiKeyMasked`，绝不回传明文 Key）；
     - 请求/响应 Schema：批量生图（`1..4` 项，支持 `prompt`、`label`、`size`、`aspectRatio`、`outputFormat`、`frameCount`、`frameDurationMs`、`quality`、`complexity`、`referenceImage`、`saveTo`）、按需验图（`imageIds`、`maxEdge`）、图片库查询（`projectId`、`workspaceKey`、`formatFilter: "all" | "static" | "gif"`、`search`、`limit`、`offset`）、统计汇总、读取图片/缩略图、单删/批量删/按项目清理、两级检测（`testConnection` 与 `testGenerate` 支持 `mode: "static" | "gif"`）；
   - 更新 `packages/shared/src/validationAppSettings.ts` 与 `packages/shared/src/protocol.ts`，向前兼容旧 `setting.json`；
   - 更新 `packages/shared/src/zcode-protocol/index.ts`：新增反向 RPC 方法常量与严格 Zod Schema：`interaction/imageGenerate`、`interaction/imageInspect`。

2. **OpenAI 兼容双协议客户端与 GPT-Image-2.6 GIF 适配（`packages/services/src/image-generation/`）**：
   - 统一通过注入的 `networkFetch`（接线 `createDynamicProxyFetch`）发起请求，全程支持 `AbortSignal`；
   - **标准 `images-api`**：
     - 文生图 `POST {baseUrl}/images/generations`：绝不默认发送 `response_format`；`quality`/`complexity`/`output_format` 仅在明确指定或配置时发送；`frame_count`（`2..16`）与 `frame_duration_ms`（`20..2000`，取整到 10ms 步进）仅在 `output_format === "gif"` 时发送；
     - 图生图 `POST {baseUrl}/images/edits`（`multipart/form-data`，按真实魔数附带 `image/png`、`image/jpeg`、`image/webp` MIME）；
     - **GIF + edits 前置拦截**：`protocolMode === "images-api"` 且同时存在 `outputFormat === "gif"` 与 `referenceImage` 时 fail-fast 返回明确错误码与提示；
   - **兼容 `chat-completions`**：
     - 调 `POST {baseUrl}/chat/completions`，参考图转多模态 `image_url` block，响应兼容提取 `image_url` data URL、内联图片块与 Markdown 图片链接；
   - **响应解码与魔数嗅探**：
     - 同时解析 `b64_json` 与临时 `url`（收到 `url` 立刻下载二进制落盘，不存外链）；
     - 通过二进制文件头魔数精确识别 `image/png`、`image/jpeg`、`image/webp`、`image/gif`（`GIF87a`/`GIF89a`），解析图像真实宽高（PNG IHDR / JPEG SOF / WebP VP8 / GIF 逻辑屏宽高），禁止误标格式；
   - **客户端并发批次**：单次 1–4 项用有界并发 `Promise.allSettled` 各自发 `n = 1` 请求，局部成功保留，超时绝不盲目重试导致双倍扣费。

3. **独立图片库存储与索引（`{dataBaseDir}/.zcode/v2/generated-images/`）**：
   - 维护 `originals/<imageId>.<ext>`、静态图 `thumbs/<imageId>.webp`（最大边 512px）与 `index.sqlite`（WAL 模式）；
   - **GIF 保护红线**：`image/gif` 严禁经 Jimp 转码覆盖或用静态首帧替换主展示，原字节保留并标记 `is_animated = 1`；
   - 实现 `listGallery`、`getGalleryStats`、`readImage`（区分 `original` / `thumb`，已删除返回稳定错误码 `image_deleted_from_gallery`）、`deleteImages(ids)`、`clearProjectImages(filter)`、`exportImageToPath`；删除立即物理 `unlink` 磁盘原图与缩略图并返还 `{ deletedCount, freedBytes }`。

4. **两级可用性检测与按需验图合成**：
   - `testConnection(draftConfig?)`：免费请求 `GET {baseUrl}/models`，返回 `{ ok, statusCode, latencyMs, modelFound, availableModelsCount, fallbackToProbeHint, error }`（支持传未保存表单草稿，空 Key 时自动回退已存 Key）；
   - `testGenerate({ mode: "static" | "gif", draftConfig? })`：
     - `mode: "static"`：最小规格静态图探测；
     - `mode: "gif"`：发 `output_format: "gif"`、`frame_count: 4`、`frame_duration_ms: 250`、`size: "512x512"`、`quality: "low"`，校验返回魔数确为 `image/gif`（若返回非 GIF 明确标红提示不支持 GIF）；
     - 探测结果**绝不写入 `index.sqlite` 或图片库目录**，直接返回 `{ ok, dataUrl, mimeType, isAnimated, width, height, bytes, latencyMs, error }`；
   - `inspectImages({ imageIds, maxEdge })`：
     - 1 张静态图 → 压缩至 ≤ 1024px 单图；
     - 2–4 张静态图 → 合成 1 张带 `#1`–`#4` 角标的 2×2 Contact Sheet（≤ 1024×1024，JPEG ~80%）；
     - GIF 动图 → 抽样首/中/尾关键帧拼成静态条带图（解码受限时退化首帧并附动图帧元数据）；
     - 若图片已被用户删除返回结构化 `deletedIds` / 错误提示。

5. **Host 与远端 RPC 接线**：
   - 在 `packages/services/src/index.ts`、`node.ts`、`accessor.ts` 注册 `IImageGenerationService`；
   - 在 `packages/desktop/src/host/remoteWorkspaceRpcContract.ts`、`remoteWorkspaceServiceCollection.ts` 与 `packages/server/`（如需要）暴露该服务；
   - 按 `architecture-policy.yaml` 完成合规登记，确保 `pnpm architecture:check --changed` 零新增违规。

## 验收与测试

- 为新服务补齐工程 Vitest 单测（位于 `packages/services/src/image-generation/` 或对应工程测试入口，绝不写废弃的 App 业务单测）：
  - OpenAI `images-api`（不传 `response_format`、`b64_json` 与临时 `url` 下载、`/images/edits` multipart、`chat-completions` 兼容提取）；
  - GPT-Image-2.6 GIF 参数透传、`GIF + edits` 前置拦截、魔数识别与 GIF 原字节不被 Jimp 压平；
  - 4 图并发 `Promise.allSettled` 局部成功与 `AbortSignal` 取消；
  - `testConnection`（200 命中 / 401 / 404 回退提示）与 `testGenerate`（静态图 / GIF 动图 / 伪 GIF 返回 PNG 告警，且不污染图片库）；
  - 图片库 CRUD、按项目/格式筛选、批量删除与按项目清理磁盘文件并准确返回 `freedBytes`；
  - 2×2 Contact Sheet 合成与已删除图片 `inspect` 返回明确错误。
- 运行 `pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint` 并报告真实结果。
