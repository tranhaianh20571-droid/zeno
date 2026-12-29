import { z } from "zod";
import { toToolJsonSchema, type ModelMessageContent } from "@zcode/contracts";
import type { ImageInspectResult } from "@zcode/shared";
import type { ToolEntry, ToolHandler } from "../types.js";

export const INSPECT_GENERATED_IMAGE_TOOL_NAME = "InspectGeneratedImage";

const INSPECT_IMAGE_TIMEOUT_MS = 60_000;
const INSPECT_IMAGE_MAX_OUTPUT_BYTES = 2_000_000;

export const InspectGeneratedImageInputSchema = z
  .object({
    image_ids: z
      .array(z.string().trim().min(1).max(128))
      .min(1)
      .max(4)
      .describe("1-4 generated image ids (e.g. img_xxx) to inspect."),
    max_edge: z
      .number()
      .int()
      .min(128)
      .max(2048)
      .optional()
      .describe("Maximum edge in pixels for the inspection composite (default 1024)."),
  })
  .strict();

const InspectGeneratedImageOutputSchema = z
  .object({
    ok: z.boolean(),
    images: z.array(z.record(z.string(), z.unknown())),
    deletedIds: z.array(z.string()),
    compositeBase64: z.string().nullable().optional(),
    compositeMimeType: z.string().nullable().optional(),
    compositeWidth: z.number().int().nullable().optional(),
    compositeHeight: z.number().int().nullable().optional(),
    compositeBytes: z.number().int().nullable().optional(),
    summary: z.string(),
    error: z.string().nullable().optional(),
    errorCode: z.string().nullable().optional(),
  })
  .strict();

const inspectGeneratedImageHandler: ToolHandler = async (rawInput, context) => {
  const input = InspectGeneratedImageInputSchema.parse(rawInput);
  const port = context.imageGenerationPort;
  if (!port) {
    return {
      ok: false,
      images: [],
      deletedIds: [],
      summary: "Image generation service is not available in this environment.",
      error: "Image generation service is not available in this environment.",
      errorCode: "image_generation_unavailable",
    } satisfies ImageInspectResult;
  }
  if (context.abortSignal.aborted) {
    return {
      ok: false,
      images: [],
      deletedIds: [],
      summary: "Image inspection was cancelled.",
      error: "Image inspection was cancelled.",
      errorCode: "image_generation_aborted",
    } satisfies ImageInspectResult;
  }
  let result: ImageInspectResult;
  try {
    result = await port.inspect(
      {
        sessionId: context.sessionId,
        ...(context.workspaceKey ? { workspaceKey: context.workspaceKey } : {}),
        workspacePath: context.workspaceRoot || context.workingDirectory,
        imageIds: input.image_ids,
        ...(input.max_edge !== undefined ? { maxEdge: input.max_edge } : {}),
      },
      { signal: context.abortSignal },
    );
  } catch (error) {
    return {
      ok: false,
      images: [],
      deletedIds: [],
      summary: "Image inspection failed.",
      error: error instanceof Error ? error.message : String(error),
      errorCode: "image_inspect_failed",
    } satisfies ImageInspectResult;
  }
  const modelSupportsImage = context.model?.properties?.inputFormat?.supportsImage !== false;
  if (modelSupportsImage || !result.compositeBase64) return result;
  // 纯文本模型：自动省略像素块，仅返回结构化元数据并明确告知无法视觉验图。
  return {
    ...result,
    compositeBase64: undefined,
    compositeMimeType: undefined,
    compositeWidth: undefined,
    compositeHeight: undefined,
    compositeBytes: undefined,
    summary: `${result.summary} (The current model does not accept image input, so the inspection image was omitted; use the metadata above.)`,
  };
};

export function formatInspectGeneratedImageModelContent(output: unknown): ModelMessageContent {
  const record = (output && typeof output === "object" ? output : {}) as Partial<ImageInspectResult>;
  const summary = typeof record.summary === "string" ? record.summary : "Image inspection completed.";
  const base64 = record.compositeBase64;
  const mimeType = record.compositeMimeType;
  if (!base64 || !mimeType) return summary;
  return [
    { type: "text", text: summary },
    {
      type: "image",
      mediaType: mimeType,
      dataUrl: `data:${mimeType};base64,${base64}`,
      source: {
        id: "generated-image-inspect",
        kind: "inline",
        mimeType,
        placeholder: "Generated image inspection composite (single image / 2x2 contact sheet / GIF keyframe strip)",
        sizeBytes: Math.floor((base64.length * 3) / 4),
      },
    },
  ];
}

export const inspectGeneratedImageToolEntry: ToolEntry = {
  capability:
    "Inspect generated gallery images on demand and return one compact image (single image, 2x2 contact sheet with #1-#4 badges, or GIF keyframe strip)",
  metadata: {
    name: INSPECT_GENERATED_IMAGE_TOOL_NAME,
    description: [
      "Read-only on-demand inspection of previously generated images (by gallery id like img_xxx).",
      "",
      "- Returns at most ONE compact image: a resized single image, a 2x2 contact sheet with #1-#4 corner badges for 2-4 images, or a GIF keyframe strip, plus metadata.",
      "- Do NOT call this by default. Use it only to check in-image text/layout, compare images at the user's request, or confirm details before precise edits.",
      "- Deleted images return a clear recoverable error and never alter history.",
    ].join("\n"),
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: INSPECT_IMAGE_TIMEOUT_MS,
    maxOutputBytes: INSPECT_IMAGE_MAX_OUTPUT_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: inspectGeneratedImageHandler,
  formatModelContent: formatInspectGeneratedImageModelContent,
  inputSchema: toToolJsonSchema(InspectGeneratedImageInputSchema),
  outputSchema: toToolJsonSchema(InspectGeneratedImageOutputSchema),
  runtimeInputSchema: InspectGeneratedImageInputSchema,
  permission: {
    permission: "read",
    reason:
      "InspectGeneratedImage only reads previously generated images from the managed image gallery",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: INSPECT_IMAGE_MAX_OUTPUT_BYTES,
    maxModelBytes: INSPECT_IMAGE_MAX_OUTPUT_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: INSPECT_IMAGE_MAX_OUTPUT_BYTES,
      direction: "head",
    },
  },
  timeout: {
    kind: "timed",
    defaultMs: INSPECT_IMAGE_TIMEOUT_MS,
    maxMs: INSPECT_IMAGE_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "Image inspection was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
