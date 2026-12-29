import { z } from "zod";

export const IMAGE_GENERATION_DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const IMAGE_GENERATION_DEFAULT_MODEL = "gpt-image-2.6-sunburst";
export const IMAGE_GENERATION_MAX_DEFAULT_MODELS = 16;
export const IMAGE_GENERATION_MAX_MODEL_ID_LENGTH = 256;
export const IMAGE_GENERATION_MAX_REQUESTS = 4;
export const IMAGE_GENERATION_MAX_REFERENCE_IMAGES = 5;
export const IMAGE_GENERATION_DEFAULT_FRAME_COUNT = 9;
export const IMAGE_GENERATION_DEFAULT_FRAME_DURATION_MS = 200;
export const IMAGE_GENERATION_MIN_FRAME_COUNT = 2;
export const IMAGE_GENERATION_MAX_FRAME_COUNT = 16;
export const IMAGE_GENERATION_MIN_FRAME_DURATION_MS = 20;
export const IMAGE_GENERATION_MAX_FRAME_DURATION_MS = 2000;
export const IMAGE_GENERATION_DEFAULT_INSPECT_MAX_EDGE = 1024;
export const IMAGE_GENERATION_GALLERY_DIR_NAME = "generated-images";
/** Host 图片库变更广播频道（新增/删除/配置变更），供各窗口图片库与设置页实时刷新。 */
export const IMAGE_GENERATION_GALLERY_CHANGED_BROADCAST_CHANNEL =
  "image-generation:gallery-changed";

export interface ImageGenerationGalleryChangedPayload {
  kind: "generated" | "deleted" | "cleared" | "config-updated";
  count?: number;
}

export const IMAGE_GENERATION_PROTOCOL_MODES = ["images-api", "chat-completions"] as const;
export const IMAGE_GENERATION_OUTPUT_FORMATS = ["png", "webp", "jpeg", "gif"] as const;
export const IMAGE_GENERATION_QUALITIES = ["auto", "low", "medium", "high", "xhigh", "max"] as const;
/** 通用画质档（多数 GPT-Image 兼容模型均支持）。 */
export const IMAGE_GENERATION_GENERAL_QUALITIES = ["auto", "low", "medium", "high"] as const;
/** 高阶画质档（仅在部分模型/渠道实测有效，UI 分组标注）。 */
export const IMAGE_GENERATION_HIGH_END_QUALITIES = ["xhigh", "max"] as const;
export const IMAGE_GENERATION_COMPLEXITIES = ["low", "medium", "high"] as const;
export const IMAGE_GENERATION_DEFAULT_QUALITIES = ["auto", "low", "medium", "high", "xhigh", "max"] as const;
export const IMAGE_GENERATION_DEFAULT_OUTPUT_FORMATS = ["png", "webp", "jpeg", "gif"] as const;
export const IMAGE_GENERATION_STATIC_SIZES = [
  "auto",
  "1024x1024",
  "1024x1536",
  "1536x1024",
  "512x512",
] as const;

export const imageGenerationProtocolModeSchema = z.enum(IMAGE_GENERATION_PROTOCOL_MODES);
export const imageGenerationOutputFormatSchema = z.enum(IMAGE_GENERATION_OUTPUT_FORMATS);
export const imageGenerationQualitySchema = z.enum(IMAGE_GENERATION_QUALITIES);
export const imageGenerationComplexitySchema = z.enum(IMAGE_GENERATION_COMPLEXITIES);
export const imageGenerationDefaultQualitySchema = z.enum(IMAGE_GENERATION_DEFAULT_QUALITIES);
export const imageGenerationDefaultOutputFormatSchema = z.enum(
  IMAGE_GENERATION_DEFAULT_OUTPUT_FORMATS,
);

export type ImageGenerationProtocolMode = z.infer<typeof imageGenerationProtocolModeSchema>;
export type ImageGenerationOutputFormat = z.infer<typeof imageGenerationOutputFormatSchema>;
export type ImageGenerationQuality = z.infer<typeof imageGenerationQualitySchema>;
export type ImageGenerationComplexity = z.infer<typeof imageGenerationComplexitySchema>;
export type ImageGenerationDefaultQuality = z.infer<typeof imageGenerationDefaultQualitySchema>;
export type ImageGenerationDefaultOutputFormat = z.infer<
  typeof imageGenerationDefaultOutputFormatSchema
>;

/** 去空白、保序去重，并截断到最大默认模型数（纯函数，供读取旧配置兼容回退使用）。 */
export function normalizeImageGenerationModels(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of models) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > IMAGE_GENERATION_MAX_MODEL_ID_LENGTH || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= IMAGE_GENERATION_MAX_DEFAULT_MODELS) break;
  }
  return result;
}

/** 解析生效的默认模型列表：优先非空 defaultModels，其次旧字符串 defaultModel，最后出厂默认。 */
export function resolveImageGenerationDefaultModels(input: {
  defaultModels?: unknown;
  defaultModel?: unknown;
}): string[] {
  if (Array.isArray(input.defaultModels)) {
    const fromList = normalizeImageGenerationModels(input.defaultModels as string[]);
    if (fromList.length > 0) return fromList;
  }
  if (typeof input.defaultModel === "string" && input.defaultModel.trim()) {
    const legacy = input.defaultModel.trim().slice(0, IMAGE_GENERATION_MAX_MODEL_ID_LENGTH);
    return [legacy];
  }
  return [IMAGE_GENERATION_DEFAULT_MODEL];
}

const imageGenerationDefaultModelsInputSchema = z
  .array(z.string().trim().min(1).max(IMAGE_GENERATION_MAX_MODEL_ID_LENGTH))
  .min(1)
  .max(IMAGE_GENERATION_MAX_DEFAULT_MODELS)
  .refine(
    (list) => new Set(list.map((item) => item.trim())).size === list.length,
    "Default models must not contain duplicates",
  );

/** 自由尺寸：auto/预设或合法的 WIDTHxHEIGHT（每边 16..8192）。 */
export const imageGenerationSizeSchema = z
  .string()
  .trim()
  .max(24)
  .refine((value) => {
    if ((IMAGE_GENERATION_STATIC_SIZES as readonly string[]).includes(value)) return true;
    const match = /^(\d{2,5})x(\d{2,5})$/.exec(value);
    if (!match) return false;
    const width = Number(match[1]);
    const height = Number(match[2]);
    return width >= 16 && width <= 8192 && height >= 16 && height <= 8192;
  }, "Invalid image size; expected auto or WIDTHxHEIGHT");

/**
 * 持久化在 setting.json 中的生图配置（含明文 apiKey，绝不下发前端）。
 * - defaultModels 是唯一事实源（有序、非空）；defaultModel 仅作首元素兼容镜像（旧客户端/旧配置文件）。
 * - 不再持久化 defaultSize（z.object 默认剥离未知键，旧 setting.json 里的 defaultSize 被自动忽略）。
 */
export const imageGenerationSettingsSchema = z.preprocess(
  (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    const models = resolveImageGenerationDefaultModels(record);
    const { defaultSize: _legacyDefaultSize, ...rest } = record;
    return {
      ...rest,
      defaultModels: models,
      defaultModel: models[0]!,
    };
  },
  z.object({
    enabled: z.boolean().default(false),
    baseUrl: z.string().trim().default(IMAGE_GENERATION_DEFAULT_BASE_URL),
    apiKey: z.string().default(""),
    defaultModels: z.array(z.string()).min(1).optional(),
    defaultModel: z.string().trim().default(IMAGE_GENERATION_DEFAULT_MODEL),
    protocolMode: imageGenerationProtocolModeSchema.default("images-api"),
    defaultQuality: imageGenerationDefaultQualitySchema.default("auto"),
    defaultOutputFormat: imageGenerationDefaultOutputFormatSchema.default("png"),
  }).transform((parsed) => {
    const models = resolveImageGenerationDefaultModels(parsed);
    return {
      enabled: parsed.enabled,
      baseUrl: parsed.baseUrl,
      apiKey: parsed.apiKey,
      defaultModels: models,
      defaultModel: models[0]!,
      protocolMode: parsed.protocolMode,
      defaultQuality: parsed.defaultQuality,
      defaultOutputFormat: parsed.defaultOutputFormat,
    };
  }),
);

export type ImageGenerationSettings = z.infer<typeof imageGenerationSettingsSchema>;

export const DEFAULT_IMAGE_GENERATION_SETTINGS: ImageGenerationSettings = {
  enabled: false,
  baseUrl: IMAGE_GENERATION_DEFAULT_BASE_URL,
  apiKey: "",
  defaultModels: [IMAGE_GENERATION_DEFAULT_MODEL],
  defaultModel: IMAGE_GENERATION_DEFAULT_MODEL,
  protocolMode: "images-api",
  defaultQuality: "auto",
  defaultOutputFormat: "png",
};

/** 服务端下发给 UI 的公开配置：桌面本机设置页按模型配置页交互回显 apiKey（不写 localStorage、不落日志）。 */
export interface ImageGenerationPublicConfig {
  enabled: boolean;
  baseUrl: string;
  defaultModels: string[];
  /** 兼容镜像：等于 defaultModels[0]。 */
  defaultModel: string;
  protocolMode: ImageGenerationProtocolMode;
  defaultQuality: ImageGenerationDefaultQuality;
  defaultOutputFormat: ImageGenerationDefaultOutputFormat;
  hasApiKey: boolean;
  apiKeyMasked: string;
  apiKey?: string;
}

/**
 * UI 保存配置的 patch：apiKey 留空表示保留已存 Key；clearApiKey=true 显式清空。
 * 兼容旧客户端仍传字符串 defaultModel 或旧字段 defaultSize（defaultSize 被忽略且不持久化）。
 */
export const imageGenerationConfigPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    baseUrl: z.string().trim().max(2048).optional(),
    apiKey: z.string().max(4096).optional(),
    clearApiKey: z.boolean().optional(),
    defaultModels: imageGenerationDefaultModelsInputSchema.optional(),
    defaultModel: z.string().trim().max(IMAGE_GENERATION_MAX_MODEL_ID_LENGTH).optional(),
    protocolMode: imageGenerationProtocolModeSchema.optional(),
    defaultSize: z.unknown().optional(),
    defaultQuality: imageGenerationDefaultQualitySchema.optional(),
    defaultOutputFormat: imageGenerationDefaultOutputFormatSchema.optional(),
  })
  .strict();

export type ImageGenerationConfigPatch = z.infer<typeof imageGenerationConfigPatchSchema>;

/** 未保存表单草稿：用于设置页保存前直接探测。apiKey 为空时回退已存 Key。 */
export const imageGenerationDraftConfigSchema = z
  .object({
    baseUrl: z.string().trim().max(2048).optional(),
    apiKey: z.string().max(4096).optional(),
    defaultModels: imageGenerationDefaultModelsInputSchema.optional(),
    defaultModel: z.string().trim().max(IMAGE_GENERATION_MAX_MODEL_ID_LENGTH).optional(),
    protocolMode: imageGenerationProtocolModeSchema.optional(),
    defaultSize: z.unknown().optional(),
    defaultQuality: imageGenerationDefaultQualitySchema.optional(),
    defaultOutputFormat: imageGenerationDefaultOutputFormatSchema.optional(),
  })
  .strict();

export type ImageGenerationDraftConfig = z.infer<typeof imageGenerationDraftConfigSchema>;

export const imageGenerationFormatSchema = z.enum(["png", "jpeg", "webp", "gif"]);
export type ImageGenerationFormat = z.infer<typeof imageGenerationFormatSchema>;

export const imageGenerationPurposeSchema = z.enum(["preview", "asset"]);
export type ImageGenerationPurpose = z.infer<typeof imageGenerationPurposeSchema>;

export const imageGenerationRequestItemSchema = z
  .object({
    prompt: z.string().trim().min(1).max(8000),
    label: z.string().trim().min(1).max(160).optional(),
    size: imageGenerationSizeSchema.optional(),
    aspectRatio: z.string().trim().max(16).optional(),
    outputFormat: imageGenerationOutputFormatSchema.optional(),
    frameCount: z
      .number()
      .int()
      .min(IMAGE_GENERATION_MIN_FRAME_COUNT)
      .max(IMAGE_GENERATION_MAX_FRAME_COUNT)
      .optional(),
    frameDurationMs: z
      .number()
      .int()
      .min(IMAGE_GENERATION_MIN_FRAME_DURATION_MS)
      .max(IMAGE_GENERATION_MAX_FRAME_DURATION_MS)
      .optional(),
    quality: imageGenerationQualitySchema.optional(),
    /** 仅当用户在当前消息明确要求覆写设置页默认画质时设为 true。 */
    overrideQuality: z.boolean().optional(),
    /** 请求透明背景（透传 background: "transparent"，jpeg 忽略）。 */
    transparentBackground: z.boolean().optional(),
    /** preview=直接展示给用户；asset=页面/PPT/文档素材，默认收进「已工作」折叠区。 */
    purpose: imageGenerationPurposeSchema.optional(),
    complexity: imageGenerationComplexitySchema.optional(),
    /** 参考图（兼容单图）：图片库 id（如 img_xxx）或本机可读图片路径。 */
    referenceImage: z.string().trim().min(1).max(4096).optional(),
    /** 多参考图（最多 5 张）：图片库 id 或本机可读图片路径。 */
    referenceImages: z
      .array(z.string().trim().min(1).max(4096))
      .min(1)
      .max(IMAGE_GENERATION_MAX_REFERENCE_IMAGES)
      .optional(),
    /** 可选：另存到工作区目标路径（Intent 模式会被 CLI 硬拒绝）。 */
    saveTo: z.string().trim().min(1).max(4096).optional(),
  })
  .strict();

export function resolveImageRequestReferences(
  item: Pick<ImageGenerationRequestItem, "referenceImage" | "referenceImages">,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...(item.referenceImages ?? []), ...(item.referenceImage ? [item.referenceImage] : [])]) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= IMAGE_GENERATION_MAX_REFERENCE_IMAGES) break;
  }
  return out;
}

export type ImageGenerationRequestItem = z.infer<typeof imageGenerationRequestItemSchema>;

export const imageGenerateParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(512),
    workspaceKey: z.string().min(1).max(2048),
    workspacePath: z.string().min(1).max(4096),
    projectId: z.string().min(1).max(512).optional(),
    toolCallId: z.string().min(1).max(256).optional(),
    requests: z.array(imageGenerationRequestItemSchema).min(1).max(IMAGE_GENERATION_MAX_REQUESTS),
  })
  .strict();

export type ImageGenerateParams = z.infer<typeof imageGenerateParamsSchema>;

export const imageGenerateResultItemSchema = z
  .object({
    id: z.string().nullable(),
    status: z.enum(["succeeded", "failed"]),
    label: z.string().nullable().optional(),
    format: imageGenerationFormatSchema.nullable().optional(),
    mimeType: z.string().nullable().optional(),
    isAnimated: z.boolean().optional(),
    frameCount: z.number().int().nullable().optional(),
    frameDurationMs: z.number().int().nullable().optional(),
    width: z.number().int().nullable().optional(),
    height: z.number().int().nullable().optional(),
    bytes: z.number().int().nullable().optional(),
    aspectRatio: z.string().nullable().optional(),
    prompt: z.string(),
    revisedPrompt: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    /** 发生模型回退时记录本次跳过的前序模型（仅路由/无可用渠道类失败才回退）。 */
    fallbackFrom: z.array(z.string().max(IMAGE_GENERATION_MAX_MODEL_ID_LENGTH)).max(IMAGE_GENERATION_MAX_DEFAULT_MODELS).optional(),
    error: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
    savedWorkspacePath: z.string().nullable().optional(),
  })
  .strict();

export type ImageGenerateResultItem = z.infer<typeof imageGenerateResultItemSchema>;

export const imageGenerateResultSchema = z
  .object({
    ok: z.boolean(),
    images: z.array(imageGenerateResultItemSchema),
    error: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
  })
  .strict();

export type ImageGenerateResult = z.infer<typeof imageGenerateResultSchema>;

export const imageGenerateCancelParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128),
  })
  .strict();
export type ImageGenerateCancelParams = z.infer<typeof imageGenerateCancelParamsSchema>;
export const imageGenerateCancelResultSchema = z.object({ cancelled: z.boolean() }).strict();

export const imageInspectParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(512),
    workspaceKey: z.string().min(1).max(2048),
    workspacePath: z.string().min(1).max(4096),
    imageIds: z.array(z.string().trim().min(1).max(128)).min(1).max(4),
    maxEdge: z.number().int().min(128).max(2048).optional(),
  })
  .strict();

export type ImageInspectParams = z.infer<typeof imageInspectParamsSchema>;

export const imageInspectResultItemSchema = z
  .object({
    id: z.string(),
    status: z.enum(["inspected", "deleted", "not_found", "error"]),
    label: z.string().nullable().optional(),
    format: imageGenerationFormatSchema.nullable().optional(),
    mimeType: z.string().nullable().optional(),
    width: z.number().int().nullable().optional(),
    height: z.number().int().nullable().optional(),
    isAnimated: z.boolean().optional(),
    frameCount: z.number().int().nullable().optional(),
    frameDurationMs: z.number().int().nullable().optional(),
    prompt: z.string().nullable().optional(),
    revisedPrompt: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
  })
  .strict();

export type ImageInspectResultItem = z.infer<typeof imageInspectResultItemSchema>;

export const imageInspectResultSchema = z
  .object({
    ok: z.boolean(),
    images: z.array(imageInspectResultItemSchema),
    deletedIds: z.array(z.string()),
    compositeBase64: z.string().nullable().optional(),
    compositeMimeType: z.enum(["image/jpeg", "image/png", "image/webp"]).nullable().optional(),
    compositeWidth: z.number().int().nullable().optional(),
    compositeHeight: z.number().int().nullable().optional(),
    compositeBytes: z.number().int().nullable().optional(),
    summary: z.string(),
    error: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
  })
  .strict();

export type ImageInspectResult = z.infer<typeof imageInspectResultSchema>;

export const imageGalleryFormatFilterSchema = z.enum(["all", "static", "gif"]);
export type ImageGalleryFormatFilter = z.infer<typeof imageGalleryFormatFilterSchema>;

export const imageGalleryItemSchema = z
  .object({
    id: z.string(),
    sessionId: z.string(),
    workspaceKey: z.string(),
    workspacePath: z.string(),
    projectId: z.string().nullable().optional(),
    toolCallId: z.string().nullable().optional(),
    label: z.string().nullable().optional(),
    prompt: z.string(),
    revisedPrompt: z.string().nullable().optional(),
    model: z.string(),
    protocolMode: z.string(),
    format: imageGenerationFormatSchema,
    mimeType: z.string(),
    isAnimated: z.boolean(),
    frameCount: z.number().int().nullable().optional(),
    frameDurationMs: z.number().int().nullable().optional(),
    width: z.number().int(),
    height: z.number().int(),
    bytes: z.number().int(),
    thumbBytes: z.number().int().nullable().optional(),
    originalRelPath: z.string(),
    thumbRelPath: z.string().nullable().optional(),
    savedWorkspacePath: z.string().nullable().optional(),
    createdAt: z.number().int(),
  })
  .strict();

export type ImageGalleryItem = z.infer<typeof imageGalleryItemSchema>;

export const imageGalleryQuerySchema = z
  .object({
    projectId: z.string().trim().min(1).max(512).optional(),
    workspaceKey: z.string().trim().min(1).max(2048).optional(),
    uncategorized: z.boolean().optional(),
    formatFilter: imageGalleryFormatFilterSchema.optional(),
    search: z.string().trim().max(256).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .strict();

export type ImageGalleryQuery = z.infer<typeof imageGalleryQuerySchema>;

export const imageGalleryListResultSchema = z
  .object({
    items: z.array(imageGalleryItemSchema),
    total: z.number().int(),
  })
  .strict();

export type ImageGalleryListResult = z.infer<typeof imageGalleryListResultSchema>;

export const imageGalleryStatsSchema = z
  .object({
    totalCount: z.number().int(),
    staticCount: z.number().int(),
    gifCount: z.number().int(),
    totalBytes: z.number().int(),
    thumbBytes: z.number().int(),
  })
  .strict();

export type ImageGalleryStats = z.infer<typeof imageGalleryStatsSchema>;

export const imageReadVariantSchema = z.enum(["original", "thumb"]);
export type ImageReadVariant = z.infer<typeof imageReadVariantSchema>;

export const imageReadParamsSchema = z
  .object({
    imageId: z.string().trim().min(1).max(128),
    variant: imageReadVariantSchema.default("thumb"),
  })
  .strict();

export type ImageReadParams = z.infer<typeof imageReadParamsSchema>;

export const IMAGE_DELETED_FROM_GALLERY_ERROR_CODE = "image_deleted_from_gallery";
export const IMAGE_NOT_FOUND_ERROR_CODE = "image_not_found";

export const imageReadResultSchema = z
  .object({
    status: z.enum(["ok", "deleted", "not_found"]),
    imageId: z.string(),
    variant: imageReadVariantSchema,
    mimeType: z.string().optional(),
    dataBase64: z.string().optional(),
    bytes: z.number().int().optional(),
    errorCode: z.string().optional(),
    meta: imageGalleryItemSchema.optional(),
  })
  .strict();

export type ImageReadResult = z.infer<typeof imageReadResultSchema>;

export const imageDeleteParamsSchema = z
  .object({
    imageIds: z.array(z.string().trim().min(1).max(128)).min(1).max(1000),
  })
  .strict();

export type ImageDeleteParams = z.infer<typeof imageDeleteParamsSchema>;

export const imageDeleteResultSchema = z
  .object({
    deletedCount: z.number().int(),
    freedBytes: z.number().int(),
    deletedIds: z.array(z.string()),
  })
  .strict();

export type ImageDeleteResult = z.infer<typeof imageDeleteResultSchema>;

export const imageClearProjectParamsSchema = z
  .object({
    projectId: z.string().trim().min(1).max(512).optional(),
    workspaceKey: z.string().trim().min(1).max(2048).optional(),
    uncategorized: z.boolean().optional(),
  })
  .strict();

export type ImageClearProjectParams = z.infer<typeof imageClearProjectParamsSchema>;

export const imageExportParamsSchema = z
  .object({
    imageId: z.string().trim().min(1).max(128),
    targetPath: z.string().trim().min(1).max(4096),
    workspacePath: z.string().trim().min(1).max(4096).optional(),
    overwrite: z.boolean().optional(),
  })
  .strict();

export type ImageExportParams = z.infer<typeof imageExportParamsSchema>;

export const imageExportResultSchema = z
  .object({
    ok: z.boolean(),
    path: z.string().nullable().optional(),
    bytes: z.number().int().optional(),
    error: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
  })
  .strict();

export type ImageExportResult = z.infer<typeof imageExportResultSchema>;

export const imageTestConnectionParamsSchema = z
  .object({
    draftConfig: imageGenerationDraftConfigSchema.optional(),
  })
  .strict();

export type ImageTestConnectionParams = z.infer<typeof imageTestConnectionParamsSchema>;

export const imageTestConnectionResultSchema = z
  .object({
    ok: z.boolean(),
    statusCode: z.number().int().nullable().optional(),
    latencyMs: z.number().int().nonnegative(),
    modelFound: z.boolean(),
    availableModelsCount: z.number().int().nonnegative().optional(),
    foundModels: z.array(z.string().max(IMAGE_GENERATION_MAX_MODEL_ID_LENGTH)).max(IMAGE_GENERATION_MAX_DEFAULT_MODELS).optional(),
    fallbackToProbeHint: z.boolean().optional(),
    error: z.string().nullable().optional(),
  })
  .strict();

export type ImageTestConnectionResult = z.infer<typeof imageTestConnectionResultSchema>;

export const imageTestGenerateModeSchema = z.enum(["static", "gif"]);
export type ImageTestGenerateMode = z.infer<typeof imageTestGenerateModeSchema>;

export const imageTestGenerateParamsSchema = z
  .object({
    mode: imageTestGenerateModeSchema.default("static"),
    draftConfig: imageGenerationDraftConfigSchema.optional(),
  })
  .strict();

export type ImageTestGenerateParams = z.infer<typeof imageTestGenerateParamsSchema>;

export const imageTestGenerateResultSchema = z
  .object({
    ok: z.boolean(),
    dataUrl: z.string().nullable().optional(),
    mimeType: z.string().nullable().optional(),
    format: imageGenerationFormatSchema.nullable().optional(),
    isAnimated: z.boolean().optional(),
    width: z.number().int().nullable().optional(),
    height: z.number().int().nullable().optional(),
    bytes: z.number().int().nullable().optional(),
    latencyMs: z.number().int().nonnegative(),
    frameCount: z.number().int().nullable().optional(),
    frameDurationMs: z.number().int().nullable().optional(),
    statusCode: z.number().int().nullable().optional(),
    model: z.string().nullable().optional(),
    fallbackFrom: z.array(z.string().max(IMAGE_GENERATION_MAX_MODEL_ID_LENGTH)).max(IMAGE_GENERATION_MAX_DEFAULT_MODELS).optional(),
    error: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
  })
  .strict();

export type ImageTestGenerateResult = z.infer<typeof imageTestGenerateResultSchema>;

const MODEL_PROMPT_PREVIEW_CHARS = 120;

function truncateModelPrompt(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MODEL_PROMPT_PREVIEW_CHARS
    ? `${trimmed.slice(0, MODEL_PROMPT_PREVIEW_CHARS)}…`
    : trimmed;
}

/**
 * 发给 LLM 的极简纯文本 Append-Only JSON（~150-300 tokens，零图片像素块）。
 * 原生 GenerateImage 与 Antigravity zcode_generate_image 共用同一份摘要格式。
 */
export function formatImageGenerationModelText(result: ImageGenerateResult): string {
  const compact = {
    displayedInline: true,
    note: "Images are shown inline to the user. Do not repeat Markdown image links in your reply; reference images by id when needed.",
    images: result.images.map((image) => ({
      id: image.id ?? undefined,
      status: image.status,
      label: image.label ?? undefined,
      format: image.format ?? undefined,
      model: image.model ?? undefined,
      fallbackFrom: image.fallbackFrom?.length ? image.fallbackFrom : undefined,
      size: image.width && image.height ? `${image.width}x${image.height}` : undefined,
      isAnimated: image.isAnimated ? true : undefined,
      frameCount: image.frameCount ?? undefined,
      frameDurationMs: image.frameDurationMs ?? undefined,
      prompt: truncateModelPrompt(image.prompt),
      revisedPrompt: truncateModelPrompt(image.revisedPrompt),
      error: image.error ?? undefined,
      errorCode: image.errorCode ?? undefined,
    })),
    ...(result.ok ? {} : { error: result.error ?? undefined, errorCode: result.errorCode ?? undefined }),
  };
  return JSON.stringify(compact);
}

/**
 * 原生与 Antigravity 共用的极简静态生图契约（约 200 tokens，写进稳定前缀保护 Prompt Cache）。
 * 绝不按轮次/关键词动态注入；只在会话初始化静态前缀中出现。
 */
export const IMAGE_GENERATION_VISUAL_GUIDANCE = [
  "### Image generation",
  "- Visual hierarchy: plain text/tables → Mermaid static diagrams → Gen UI interactive views → GenerateImage (photos, illustrations, posters, covers, logo concepts, GIF animations). Never fake generated images with hand-drawn SVG or ASCII art, and never use Python scripts to edit images unless explicitly instructed.",
  "- Use GenerateImage (native) or zcode_generate_image (Antigravity) directly without unnecessary reconfirmation. Pass 1-4 items in `requests[]` to generate concurrently. When copying a generated image elsewhere, copy instead of deleting the original.",
  "- Minimal prompt rewrite: start from the user's own words and add only the context needed to make the prompt self-contained. Do NOT invent unrequested color grading, mood, or camera terms (e.g., 低饱和, 色彩偏淡, 雾蓝, 朦胧, 柔和胶片, 35mm胶片颗粒, muted/faded/hazy film look). For photorealism, say `photorealistic` with concrete textures; for edits, state `change only X; keep Y unchanged` and repeat invariants; avoid inventing real-world facts/data.",
  "- Quality control: do NOT pass `quality` or set `override_quality: true` unless the user explicitly requests a quality tier in this message; omitting it preserves the user's Settings → Image Generation default (including xhigh/max).",
  '- Display vs assets: use `purpose: "preview"` (default) for images the user directly asked to view (they are displayed inline automatically; do not repeat Markdown image links), and `purpose: "asset"` for decorative/intermediate assets embedded into pages, slides, or docs (assets stay collapsed under "Worked for ..."). When many images were generated and only a subset should be featured, include `::image{"id":"img_xxx"}` lines in the final reply to showcase only those.',
  "- References & transparency: use `reference_image` or `reference_images` (up to 5 gallery IDs like `img_xxx` or local paths; label roles like `Image 1: edit target, Image 2: style reference`). Inspect unseen local images first before editing. Set `transparent_background: true` for cutouts/transparent assets (non-JPEG).",
  '- GIF animations: set output_format:"gif" with frame_count (2-16) and frame_duration_ms (20-2000); do not pass a GIF directly to `/images/edits` — to edit an existing GIF, first inspect frames and build a regular-grid spritesheet as reference, then regenerate with `output_format:"gif"`. Omitting output_format uses the user default (which may be gif).',
  "- `size` is a requested hint: upstream models/proxies may return different actual pixels or aspect ratio (e.g. 4096x4096 may come back smaller). Never promise exact pixel dimensions; read actual dimensions from the tool result.",
  "- Do not call InspectGeneratedImage / zcode_inspect_generated_image by default; only use it to verify in-image text/layout, compare images at the user's request, or confirm details before precise edits.",
  "- If image generation is not configured or disabled, tell the user to open Settings → Image Generation; never pretend an image was generated.",
].join("\n");

export const IMAGE_GENERATION_ERROR_CODES = {
  notConfigured: "image_generation_not_configured",
  gifWithReferenceUnsupported: "gif_with_reference_unsupported",
  imageDeleted: IMAGE_DELETED_FROM_GALLERY_ERROR_CODE,
  imageNotFound: IMAGE_NOT_FOUND_ERROR_CODE,
  abort: "image_generation_aborted",
  timeout: "image_generation_timeout",
  invalidReference: "image_reference_invalid",
  unsupportedFormat: "image_format_unsupported",
} as const;

/**
 * UI 专用的生图展示载荷（走 v4 tool output.display 通道，绝不进入发给 LLM 的 modelContent）。
 * 原生 GenerateImage 与 Antigravity zcode_generate_image 共用同一 schema，保证两侧 strict 校验一致。
 */
export const imageGalleryDisplayItemSchema = z
  .object({
    slot: z.number().int().min(0).max(15),
    id: z.string().max(128).nullable(),
    status: z.enum(["succeeded", "failed"]),
    label: z.string().max(200).nullable().optional(),
    format: imageGenerationFormatSchema.nullable().optional(),
    mimeType: z.string().max(64).nullable().optional(),
    isAnimated: z.boolean().optional(),
    frameCount: z.number().int().nullable().optional(),
    frameDurationMs: z.number().int().nullable().optional(),
    width: z.number().int().nullable().optional(),
    height: z.number().int().nullable().optional(),
    bytes: z.number().int().nullable().optional(),
    aspectRatio: z.string().max(32).nullable().optional(),
    prompt: z.string().max(8000),
    revisedPrompt: z.string().max(8000).nullable().optional(),
    model: z.string().max(256).nullable().optional(),
    fallbackFrom: z.array(z.string().max(IMAGE_GENERATION_MAX_MODEL_ID_LENGTH)).max(IMAGE_GENERATION_MAX_DEFAULT_MODELS).optional(),
    error: z.string().max(2000).nullable().optional(),
    errorCode: z.string().max(128).nullable().optional(),
  })
  .strict();

export type ImageGalleryDisplayItem = z.infer<typeof imageGalleryDisplayItemSchema>;

export const imageGalleryDisplaySchema = z
  .object({
    kind: z.literal("image_gallery"),
    tool: z.enum(["generate", "inspect"]),
    ok: z.boolean(),
    total: z.number().int().min(0).max(16),
    images: z.array(imageGalleryDisplayItemSchema).max(16),
    deletedIds: z.array(z.string().max(128)).max(16).optional(),
    error: z.string().max(2000).nullable().optional(),
    errorCode: z.string().max(128).nullable().optional(),
  })
  .strict();

export type ImageGalleryDisplay = z.infer<typeof imageGalleryDisplaySchema>;

/** 运行中增量进度槽位（挂在 toolProgress.imageSlots 上，每张完成即追加对应槽位）。 */
export const imageGenerateProgressSlotsSchema = z
  .array(
    z
      .object({
        slot: z.number().int().min(0).max(15),
        item: imageGalleryDisplayItemSchema,
      })
      .strict(),
  )
  .max(16);
