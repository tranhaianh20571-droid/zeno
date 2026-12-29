import {
  formatImageGenerationModelText,
  IMAGE_GENERATION_MAX_REFERENCE_IMAGES,
  IMAGE_GENERATION_MAX_REQUESTS,
  type ImageGenerateResult,
  type ImageGenerationRequestItem,
} from "@zcode/shared";
import {
  asRecord,
  readTrimmedString,
  ZCODE_GENERATE_IMAGE_TOOL,
  ZCODE_INSPECT_GENERATED_IMAGE_TOOL,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";

const IMAGE_GEN_ITEM_KEYS = [
  "prompt",
  "label",
  "size",
  "aspect_ratio",
  "output_format",
  "frame_count",
  "frame_duration_ms",
  "quality",
  "override_quality",
  "transparent_background",
  "purpose",
  "complexity",
  "reference_image",
  "reference_images",
  "save_to",
] as const;

function mapGenerateRequestItem(raw: unknown): ImageGenerationRequestItem | string {
  const record = asRecord(raw);
  if (!record) return "Each request item must be an object.";
  for (const key of Object.keys(record)) {
    if (!(IMAGE_GEN_ITEM_KEYS as readonly string[]).includes(key)) {
      return `Unknown request field: ${key}`;
    }
  }
  const prompt = readTrimmedString(record.prompt);
  if (!prompt) return "Each request item requires a non-empty prompt.";
  const item: ImageGenerationRequestItem = { prompt };
  const label = readTrimmedString(record.label);
  if (label) item.label = label;
  const size = readTrimmedString(record.size);
  if (size) item.size = size;
  const aspectRatio = readTrimmedString(record.aspect_ratio);
  if (aspectRatio) item.aspectRatio = aspectRatio;
  const outputFormat = readTrimmedString(record.output_format);
  if (
    outputFormat === "png" ||
    outputFormat === "webp" ||
    outputFormat === "jpeg" ||
    outputFormat === "gif"
  ) {
    item.outputFormat = outputFormat;
  } else if (outputFormat) {
    return `Invalid output_format: ${outputFormat}`;
  }
  if (typeof record.frame_count === "number" && Number.isFinite(record.frame_count)) {
    item.frameCount = Math.round(record.frame_count);
  }
  if (typeof record.frame_duration_ms === "number" && Number.isFinite(record.frame_duration_ms)) {
    item.frameDurationMs = Math.round(record.frame_duration_ms);
  }
  const quality = readTrimmedString(record.quality);
  if (
    quality === "auto" ||
    quality === "low" ||
    quality === "medium" ||
    quality === "high" ||
    quality === "xhigh" ||
    quality === "max"
  ) {
    item.quality = quality;
  } else if (quality) {
    return `Invalid quality: ${quality}`;
  }
  if (typeof record.override_quality === "boolean") {
    item.overrideQuality = record.override_quality;
  } else if (record.override_quality !== undefined) {
    return "override_quality must be a boolean.";
  }
  if (typeof record.transparent_background === "boolean") {
    item.transparentBackground = record.transparent_background;
  } else if (record.transparent_background !== undefined) {
    return "transparent_background must be a boolean.";
  }
  const purpose = readTrimmedString(record.purpose);
  if (purpose === "preview" || purpose === "asset") {
    item.purpose = purpose;
  } else if (purpose) {
    return `Invalid purpose: ${purpose}`;
  }
  const complexity = readTrimmedString(record.complexity);
  if (complexity === "low" || complexity === "medium" || complexity === "high") {
    item.complexity = complexity;
  } else if (complexity) {
    return `Invalid complexity: ${complexity}`;
  }
  const referenceImage = readTrimmedString(record.reference_image);
  if (referenceImage) item.referenceImage = referenceImage;
  if (record.reference_images !== undefined) {
    if (!Array.isArray(record.reference_images)) {
      return "reference_images must be an array of strings.";
    }
    const refs = record.reference_images
      .map((entry) => readTrimmedString(entry))
      .filter((entry): entry is string => Boolean(entry));
    if (refs.length < 1 || refs.length > IMAGE_GENERATION_MAX_REFERENCE_IMAGES) {
      return `reference_images must contain 1-${IMAGE_GENERATION_MAX_REFERENCE_IMAGES} items.`;
    }
    item.referenceImages = refs;
  }
  const saveTo = readTrimmedString(record.save_to);
  if (saveTo) item.saveTo = saveTo;
  return item;
}

/**
 * Antigravity zcode-host 生图工具：仅返回紧凑纯文本 JSON（零图片块），
 * 避免 agy 对 ImageContent 触发额外落盘读图轮次；图片由 UI 对话内联画廊直接渲染。
 */
export function buildZcodeHostGenerateImageTool(context: ZcodeHostRuntimeContext): ToolDefinition {
  return {
    description: [
      "Generate images (photos, illustrations, posters, covers, logo concepts, or animated GIFs) directly without unnecessary reconfirmation; results are shown inline to the user.",
      "",
      "- Pass 1-4 items in `requests[]` to generate concurrently; each item may use its own prompt, size, format, purpose, transparent_background, and reference_image/reference_images.",
      "- Minimal prompt rewrite: preserve the user's words and add only self-contained context. Do NOT inject unrequested style/color grading (e.g. 低饱和, 色彩偏淡, 雾蓝, 朦胧, 柔和胶片, 35mm胶片颗粒, muted/hazy film look). Use `photorealistic` with concrete textures for realism, and `change only X; keep Y unchanged` for edits. Never use Python to edit images unless asked.",
      "- Omit `quality` and `override_quality` unless the user explicitly asks for a quality tier in this message, so the user's Settings default (including xhigh/max) is never downgraded.",
      '- Set `purpose: "asset"` for decorative/intermediate assets embedded in pages, slides, or docs (stays collapsed under "Worked for ..."); leave default `"preview"` for user-requested images. To showcase only selected IDs from many images, write `::image{"id":"img_xxx"}` in the final reply.',
      "- Omitting output_format uses the user's configured default format (which may be gif); pass png/webp/jpeg explicitly when using reference edits.",
      "- GIF: set output_format=\"gif\" with frame_count (2-16) and frame_duration_ms (20-2000); do not pass a GIF to `/images/edits` — extract frames into a grid spritesheet first when editing an existing GIF.",
      "- Use reference_image or reference_images (up to 5 gallery ids like img_xxx or readable local paths); inspect unseen local images before editing. Copy rather than delete originals when placing elsewhere.",
      "- `size` is a requested hint only: upstream models/proxies may adjust actual pixel dimensions or aspect ratio, so report dimensions from tool results rather than promising exact pixels.",
      "- Images are saved to the managed gallery (not the workspace) and displayed inline; do not repeat Markdown image links in your reply.",
      "- If generation is not configured, tell the user to open Settings → Image Generation.",
    ].join("\n"),
    inputSchema: {
      additionalProperties: false,
      properties: {
        requests: {
          description: "1-4 image requests generated concurrently (each sent as an independent n=1 call).",
          items: {
            additionalProperties: false,
            properties: {
              aspect_ratio: { type: "string", description: "Aspect ratio hint such as 16:9 or 1:1 (upstream may adjust)." },
              complexity: { enum: ["low", "medium", "high"], type: "string" },
              frame_count: { maximum: 16, minimum: 2, type: "integer" },
              frame_duration_ms: { maximum: 2000, minimum: 20, type: "integer" },
              label: { type: "string" },
              output_format: {
                enum: ["png", "webp", "jpeg", "gif"],
                type: "string",
                description:
                  "png, webp, jpeg, or gif. Omit to use the user's default (may be gif); for reference_image pass a static format.",
              },
              override_quality: {
                type: "boolean",
                description:
                  "Set true ONLY when the user explicitly requests a quality tier in this message; otherwise omit to preserve Settings default.",
              },
              prompt: { type: "string" },
              purpose: {
                enum: ["preview", "asset"],
                type: "string",
                description:
                  "preview (default): shown inline below reply. asset: decorative/intermediate asset kept collapsed under Worked for ...",
              },
              quality: {
                enum: ["auto", "low", "medium", "high", "xhigh", "max"],
                type: "string",
                description:
                  "xhigh/max supported only by select models (e.g. gpt-image-2.6-sunburst). Ignored unless override_quality=true when default quality is non-auto.",
              },
              reference_image: { type: "string" },
              reference_images: {
                description: "Up to 5 reference image IDs (img_xxx) or readable local paths.",
                items: { type: "string" },
                maxItems: IMAGE_GENERATION_MAX_REFERENCE_IMAGES,
                minItems: 1,
                type: "array",
              },
              save_to: { type: "string" },
              size: {
                type: "string",
                description:
                  "Requested size hint (auto or WIDTHxHEIGHT). Upstream may return different pixels; do not promise exact dimensions.",
              },
              transparent_background: {
                type: "boolean",
                description: "Request transparent background (png/webp/gif; ignored for jpeg).",
              },
            },
            required: ["prompt"],
            type: "object",
          },
          maxItems: IMAGE_GENERATION_MAX_REQUESTS,
          minItems: 1,
          type: "array",
        },
      },
      required: ["requests"],
      type: "object",
    },
    name: ZCODE_GENERATE_IMAGE_TOOL,
    execute: async (args): Promise<ToolCallResult> => {
      const port = context.imageGenerationPort;
      if (!port) {
        return {
          isError: true,
          text: JSON.stringify({
            ok: false,
            images: [],
            error: "Image generation is not available for this session.",
            errorCode: "image_generation_unavailable",
          }),
        };
      }
      const rawRequests = Array.isArray(args.requests) ? args.requests : [];
      if (rawRequests.length < 1 || rawRequests.length > IMAGE_GENERATION_MAX_REQUESTS) {
        return {
          isError: true,
          text: JSON.stringify({
            ok: false,
            images: [],
            error: "requests must contain 1-4 image requests.",
            errorCode: "image_generation_invalid_request",
          }),
        };
      }
      const requests: ImageGenerationRequestItem[] = [];
      for (const raw of rawRequests) {
        const mapped = mapGenerateRequestItem(raw);
        if (typeof mapped === "string") {
          return {
            isError: true,
            text: JSON.stringify({
              ok: false,
              images: [],
              error: mapped,
              errorCode: "image_generation_invalid_request",
            }),
          };
        }
        requests.push(mapped);
      }
      // Intent 模式下显式 save_to 写工作区属于越界二进制写：硬拒绝，引导用户在卡片保存或派发 Worker。
      // 修复原因：原实现读取建会话时缓存的静态 governanceMode，会话中途从 Native 切到 Intent 后守卫失效；
      // 改为优先读取惰性 getGovernanceMode()，既实时生效又不重建 zcode-host 或破坏 Prompt Cache。
      const activeGovernanceMode = context.getGovernanceMode?.() ?? context.governanceMode;
      if (activeGovernanceMode === "intent" && requests.some((item) => item.saveTo)) {
        return {
          isError: true,
          text: JSON.stringify({
            ok: false,
            images: [],
            error:
              "Intent mode does not allow writing generated images into project workspace files via save_to. Ask the user to click \"Save to project\" on the image card, or delegate the write to an execution Worker.",
            errorCode: "intent_workspace_binary_write_disallowed",
          }),
        };
      }
      try {
        const result: ImageGenerateResult = await port.generate({
          sessionId: context.sessionId,
          requests,
        });
        return {
          ...(result.ok ? {} : { isError: true }),
          text: formatImageGenerationModelText(result),
        };
      } catch (error) {
        return {
          isError: true,
          text: JSON.stringify({
            ok: false,
            images: [],
            error: error instanceof Error ? error.message : String(error),
            errorCode: "image_generation_failed",
          }),
        };
      }
    },
  };
}

/** Antigravity zcode-host 按需验图工具：返回 1 张压缩图 / 2×2 Contact Sheet / GIF 关键帧条带。 */
export function buildZcodeHostInspectGeneratedImageTool(
  context: ZcodeHostRuntimeContext,
): ToolDefinition {
  return {
    description: [
      "Read-only on-demand inspection of previously generated images (by gallery id like img_xxx).",
      "",
      "- Returns at most ONE compact image: a resized single image, a 2x2 contact sheet with #1-#4 corner badges for 2-4 images, or a GIF keyframe strip, plus metadata.",
      "- Do NOT call this by default. Use it only to check in-image text/layout, compare images at the user's request, or confirm details before precise edits.",
      "- Deleted images return a clear recoverable error and never alter history.",
    ].join("\n"),
    inputSchema: {
      additionalProperties: false,
      properties: {
        image_ids: {
          description: "1-4 generated image ids (e.g. img_xxx) to inspect.",
          items: { type: "string" },
          maxItems: 4,
          minItems: 1,
          type: "array",
        },
        max_edge: {
          description: "Maximum edge in pixels for the inspection composite (default 1024).",
          maximum: 2048,
          minimum: 128,
          type: "integer",
        },
      },
      required: ["image_ids"],
      type: "object",
    },
    name: ZCODE_INSPECT_GENERATED_IMAGE_TOOL,
    execute: async (args): Promise<ToolCallResult> => {
      const port = context.imageGenerationPort;
      if (!port) {
        return {
          isError: true,
          text: "Image generation service is not available for this session.",
        };
      }
      const rawIds = Array.isArray(args.image_ids) ? args.image_ids : [];
      const imageIds = rawIds
        .map((value) => readTrimmedString(value))
        .filter((value): value is string => Boolean(value));
      if (imageIds.length < 1 || imageIds.length > 4) {
        return { isError: true, text: "image_ids must contain 1-4 generated image ids." };
      }
      const maxEdge =
        typeof args.max_edge === "number" && Number.isInteger(args.max_edge)
          ? Math.max(128, Math.min(2048, args.max_edge))
          : undefined;
      try {
        const result = await port.inspect({
          sessionId: context.sessionId,
          imageIds,
          ...(maxEdge !== undefined ? { maxEdge } : {}),
        });
        return {
          ...(result.ok ? {} : { isError: true }),
          text: result.summary,
          ...(result.compositeBase64 && result.compositeMimeType
            ? {
                images: [
                  { base64: result.compositeBase64, mimeType: result.compositeMimeType },
                ],
              }
            : {}),
        };
      } catch (error) {
        return {
          isError: true,
          text: `Image inspection failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  };
}

export function buildZcodeHostImageGenTools(context: ZcodeHostRuntimeContext): ToolDefinition[] {
  return [buildZcodeHostGenerateImageTool(context), buildZcodeHostInspectGeneratedImageTool(context)];
}
