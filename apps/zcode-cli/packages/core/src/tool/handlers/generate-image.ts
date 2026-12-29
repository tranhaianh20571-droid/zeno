import { z } from "zod";
import { randomUUID } from "node:crypto";
import { toToolJsonSchema, type ModelMessageContent } from "@zcode/contracts";
import {
  IMAGE_GENERATION_MAX_REQUESTS,
  IMAGE_GENERATION_MAX_FRAME_COUNT,
  IMAGE_GENERATION_MAX_FRAME_DURATION_MS,
  IMAGE_GENERATION_MIN_FRAME_COUNT,
  IMAGE_GENERATION_MIN_FRAME_DURATION_MS,
  imageGenerationComplexitySchema,
  imageGenerationOutputFormatSchema,
  imageGenerationQualitySchema,
  imageGenerationSizeSchema,
  formatImageGenerationModelText,
  type ImageGenerateResult,
  type ImageGalleryDisplayItem,
  type ImageGenerationRequestItem,
} from "@zcode/shared";
import { SessionEventType, type ToolCallProgressPayload } from "@zcode/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

export const GENERATE_IMAGE_TOOL_NAME = "GenerateImage";

const GENERATE_IMAGE_TIMEOUT_MS = 300_000;
const GENERATE_IMAGE_MAX_OUTPUT_BYTES = 64_000;

const GenerateImageItemSchema = z
  .object({
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .describe("Detailed image prompt (subject, composition, style, colors, text if any)."),
    label: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .optional()
      .describe("Short human-readable label for this image slot (shown in gallery metadata)."),
    size: imageGenerationSizeSchema
      .optional()
      .describe(
        "Requested output size hint: auto or WIDTHxHEIGHT (e.g. 1024x1024, 1024x1536, 1536x1024, 2048x2048). Upstream models/proxies may adjust actual pixels or aspect ratio (e.g. 4K may be capped below 4096); never promise exact pixel dimensions.",
      ),
    aspect_ratio: z
      .string()
      .trim()
      .max(16)
      .optional()
      .describe("Aspect ratio hint such as 16:9 or 1:1 (layout hint; upstream may adjust)."),
    output_format: imageGenerationOutputFormatSchema
      .optional()
      .describe(
        "Output format: png, webp, jpeg, or gif. Omit to use the user's configured default (which may be gif). For reference_image edits pass png/webp/jpeg explicitly.",
      ),
    frame_count: z
      .number()
      .int()
      .min(IMAGE_GENERATION_MIN_FRAME_COUNT)
      .max(IMAGE_GENERATION_MAX_FRAME_COUNT)
      .optional()
      .describe("GIF frame count (2-16, default 9); only sent when output_format is gif."),
    frame_duration_ms: z
      .number()
      .int()
      .min(IMAGE_GENERATION_MIN_FRAME_DURATION_MS)
      .max(IMAGE_GENERATION_MAX_FRAME_DURATION_MS)
      .optional()
      .describe(
        "GIF frame duration in milliseconds (20-2000, 10ms steps, default 200); only for gif.",
      ),
    quality: imageGenerationQualitySchema
      .optional()
      .describe(
        "Quality: auto, low, medium, high (broadly supported), plus xhigh and max (higher compute tiers supported only by select models such as gpt-image-2.6-sunburst).",
      ),
    complexity: imageGenerationComplexitySchema
      .optional()
      .describe("Optional generation complexity hint: low, medium, high."),
    reference_image: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Reference image for edits: a gallery image id (e.g. img_xxx) or readable local image path. Not allowed together with output_format=gif on the Images API.",
      ),
    save_to: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Optional workspace path to copy the generated image to. Not allowed in Intent mode; prefer leaving unset and letting the user save from the card.",
      ),
  })
  .strict();

export const GenerateImageInputSchema = z
  .object({
    requests: z
      .array(GenerateImageItemSchema)
      .min(1)
      .max(IMAGE_GENERATION_MAX_REQUESTS)
      .describe("1-4 image requests generated concurrently (each sent as an independent n=1 call)."),
  })
  .strict();

const GenerateImageOutputSchema = z
  .object({
    ok: z.boolean(),
    images: z.array(z.record(z.string(), z.unknown())),
    error: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
  })
  .strict();

function toRequestItem(item: z.infer<typeof GenerateImageItemSchema>): ImageGenerationRequestItem {
  return {
    prompt: item.prompt,
    ...(item.label ? { label: item.label } : {}),
    ...(item.size ? { size: item.size } : {}),
    ...(item.aspect_ratio ? { aspectRatio: item.aspect_ratio } : {}),
    ...(item.output_format ? { outputFormat: item.output_format } : {}),
    ...(item.frame_count !== undefined ? { frameCount: item.frame_count } : {}),
    ...(item.frame_duration_ms !== undefined ? { frameDurationMs: item.frame_duration_ms } : {}),
    ...(item.quality ? { quality: item.quality } : {}),
    ...(item.complexity ? { complexity: item.complexity } : {}),
    ...(item.reference_image ? { referenceImage: item.reference_image } : {}),
    ...(item.save_to ? { saveTo: item.save_to } : {}),
  };
}

function unavailableResult(message: string, errorCode: string): ImageGenerateResult {
  return { ok: false, images: [], error: message, errorCode };
}

const generateImageHandler: ToolHandler = async (rawInput, context) => {
  const input = GenerateImageInputSchema.parse(rawInput);
  const port = context.imageGenerationPort;
  if (!port) {
    return unavailableResult(
      "Image generation is not available in this environment. Open Settings → Image Generation to configure it on the Desktop host.",
      "image_generation_unavailable",
    );
  }
  if (context.abortSignal.aborted) {
    return unavailableResult("Image generation was cancelled.", "image_generation_aborted");
  }
  // 并发多图增量进度：每张完成即发 ToolCallProgress（同 Bash/MCP progress 事件通道），
  // UI 据此把已完成的骨架槽位标记为就绪，其余继续呼吸加载。
  const total = input.requests.length;
  const startedAt = Date.now();
  // 槽位索引 → 已完成元数据：乱序完成也落到原槽位，UI 据 slot 精确替换骨架。
  const settledSlots = new Map<number, ImageGalleryDisplayItem>();
  const toDisplayItem = (item: ImageGenerateResult["images"][number], slot: number): ImageGalleryDisplayItem => ({
    slot,
    id: item.id ?? null,
    status: item.status,
    label: item.label ?? null,
    format: item.format ?? null,
    mimeType: item.mimeType ?? null,
    isAnimated: item.isAnimated === true,
    frameCount: item.frameCount ?? null,
    frameDurationMs: item.frameDurationMs ?? null,
    width: item.width ?? null,
    height: item.height ?? null,
    bytes: item.bytes ?? null,
    aspectRatio: item.aspectRatio ?? input.requests[slot]?.aspect_ratio ?? null,
    prompt: (item.prompt || input.requests[slot]?.prompt || "").slice(0, 8000),
    revisedPrompt: item.revisedPrompt ?? null,
    model: item.model ?? null,
    ...(item.fallbackFrom?.length ? { fallbackFrom: item.fallbackFrom } : {}),
    error: item.error ? item.error.slice(0, 2000) : null,
    errorCode: item.errorCode ?? null,
  });
  const emitSettledProgress = (item: ImageGenerateResult["images"][number], slot: number) => {
    settledSlots.set(slot, toDisplayItem(item, slot));
    if (!context.emitEvent) return;
    const settledCount = settledSlots.size;
    const orderedSlots = [...settledSlots.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value);
    const payload: ToolCallProgressPayload = {
      toolCallId: context.toolCallId as ToolCallProgressPayload["toolCallId"],
      toolName: GENERATE_IMAGE_TOOL_NAME,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      progress: settledCount,
      total,
      message: `${settledCount}/${total}`,
      imageSlots: orderedSlots,
    };
    void context.emitEvent({
      id: randomUUID() as never,
      sessionId: context.sessionId,
      ...(context.turnId ? { turnId: context.turnId } : {}),
      type: SessionEventType.ToolCallProgress,
      timestamp: new Date(),
      traceId: context.traceId,
      sequenceNumber: 0,
      payload,
    });
  };
  try {
    const result = await port.generate(
      {
        sessionId: context.sessionId,
        ...(context.workspaceKey ? { workspaceKey: context.workspaceKey } : {}),
        workspacePath: context.workspaceRoot || context.workingDirectory,
        toolCallId: context.toolCallId,
        requests: input.requests.map(toRequestItem),
      },
      {
        signal: context.abortSignal,
        onItemSettled: (item, index) => emitSettledProgress(item, index),
      },
    );
    return result;
  } catch (error) {
    if (context.abortSignal.aborted) {
      return unavailableResult("Image generation was cancelled.", "image_generation_aborted");
    }
    return unavailableResult(
      error instanceof Error ? error.message : String(error),
      "image_generation_failed",
    );
  }
};

/**
 * 发给 LLM 的 modelContent：极简纯文本 Append-Only JSON（~150–300 tokens），
 * 绝不包含任何图片像素块，保护 Prompt Cache；历史 tool_result 永不事后改写。
 */
export function formatGenerateImageModelContent(output: unknown): ModelMessageContent {
  const record = (output && typeof output === "object" ? output : {}) as Partial<ImageGenerateResult>;
  return formatImageGenerationModelText({
    ok: record.ok === true,
    images: Array.isArray(record.images) ? record.images : [],
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(record.errorCode !== undefined ? { errorCode: record.errorCode } : {}),
  });
}

export const generateImageToolEntry: ToolEntry = {
  capability:
    "Generate 1-4 images or GPT-Image-2.6 animated GIFs via the configured OpenAI-compatible image API and display them inline",
  metadata: {
    name: GENERATE_IMAGE_TOOL_NAME,
    description: [
      "Generate images (photos, illustrations, posters, covers, logo concepts, or animated GIFs) and display them inline in the conversation.",
      "",
      "- Pass 1-4 items in `requests[]` to generate concurrently; each item may use its own prompt, size, quality, format, and reference_image.",
      '- Omitting `output_format` uses the user\'s configured default format (which may be "gif"); pass png/webp/jpeg explicitly when using `reference_image` edits.',
      "- Use `output_format: \"gif\"` with `frame_count` (2-16) and `frame_duration_ms` (20-2000) for animated GIFs; GIF cannot be combined with `reference_image` on the Images API.",
      "- `size` is a requested hint only: upstream models/proxies may adjust actual pixel dimensions or aspect ratio, so report dimensions from tool results rather than promising exact pixels.",
      "- Use `reference_image` (a gallery id like `img_xxx` or local image path) for image-to-image edits.",
      "- Images are saved to the managed image gallery (not the workspace) and displayed inline automatically; do not repeat Markdown image links in your reply.",
      "- If generation is not configured, tell the user to open Settings → Image Generation.",
    ].join("\n"),
    readOnly: false,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: GENERATE_IMAGE_TIMEOUT_MS,
    maxOutputBytes: GENERATE_IMAGE_MAX_OUTPUT_BYTES,
    sideEffectScope: "network",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: generateImageHandler,
  formatModelContent: formatGenerateImageModelContent,
  inputSchema: toToolJsonSchema(GenerateImageInputSchema),
  outputSchema: toToolJsonSchema(GenerateImageOutputSchema),
  runtimeInputSchema: GenerateImageInputSchema,
  permission: {
    permission: "generateImage",
    reason:
      "GenerateImage calls the configured image API and saves results to the managed image gallery without touching project files",
    riskLevel: "low",
    sideEffectScope: "network",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: GENERATE_IMAGE_MAX_OUTPUT_BYTES,
    maxModelBytes: 8_000,
    strategy: "truncate",
    preview: {
      maxBytes: GENERATE_IMAGE_MAX_OUTPUT_BYTES,
      direction: "head",
    },
  },
  timeout: {
    kind: "timed",
    defaultMs: GENERATE_IMAGE_TIMEOUT_MS,
    maxMs: GENERATE_IMAGE_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "Image generation was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
