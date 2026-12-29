/**
 * 原生图片生成工具展示模型的纯解析 helper（无主窗 Zustand Store / React 依赖）。
 * 供主窗 GenerateImageToolCallBlock 与小浮窗 MiniWindowGeneratedImageCard 共同复用，避免解析逻辑分叉。
 */
import {
  imageGalleryDisplaySchema,
  type ImageGalleryDisplay,
  type ImageGalleryDisplayItem,
} from "@zcode/shared";

const GENERATE_NAMES = new Set([
  "GenerateImage",
  "zcode_generate_image",
  "mcp__zcode-host__zcode_generate_image",
]);

const INSPECT_NAMES = new Set([
  "InspectGeneratedImage",
  "zcode_inspect_generated_image",
  "mcp__zcode-host__zcode_inspect_generated_image",
]);

export const OVERSIZED_GIF_BYTES = 8 * 1024 * 1024;
const IMAGE_DIRECTIVE_PATTERN = /::image\{\s*"id"\s*:\s*"(img_[A-Za-z0-9_-]+)"\s*\}/gu;

export interface ImageGenerationInputSlot {
  prompt: string;
  label?: string;
  outputFormat?: string;
  aspectRatio?: string;
  size?: string;
}

export interface ImageGenerationToolPayload {
  input?: unknown;
  output?: unknown;
  raw?: unknown;
}

export function isGenerateImageToolName(toolName: string): boolean {
  return GENERATE_NAMES.has(toolName);
}

export function isImageGenerationToolName(toolName: string): boolean {
  return GENERATE_NAMES.has(toolName) || INSPECT_NAMES.has(toolName);
}

/** 提取正文里显式声明展示的 `::image{"id":"img_xxx"}` 指令 ID。 */
export function extractExplicitImageDirectiveIds(text: string | undefined): string[] {
  if (!text || !text.includes("::image{")) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(IMAGE_DIRECTIVE_PATTERN)) {
    const id = match[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/** 判断某次 GenerateImage 调用的 requests 是否全部标记为 purpose="asset"。 */
export function isAllAssetPurposeInput(input: unknown): boolean {
  const parsedInput = isRecord(input) ? input : parseJsonIfPossible(input);
  const record = isRecord(parsedInput) ? parsedInput : null;
  if (!record || !Array.isArray(record.requests) || record.requests.length === 0) return false;
  return record.requests.every((entry) => isRecord(entry) && entry.purpose === "asset");
}

/** 读取某次 GenerateImage 调用引用的全部图片库参考图 ID（兼容单图与多图）。 */
export function readInputReferenceIds(input: unknown): string[] {
  const parsedInput = isRecord(input) ? input : parseJsonIfPossible(input);
  const record = isRecord(parsedInput) ? parsedInput : null;
  if (!record || !Array.isArray(record.requests)) return [];
  const ids = new Set<string>();
  for (const entry of record.requests) {
    if (!isRecord(entry)) continue;
    const single =
      typeof entry.reference_image === "string"
        ? entry.reference_image
        : typeof entry.referenceImage === "string"
          ? entry.referenceImage
          : "";
    if (single.trim().startsWith("img_")) ids.add(single.trim());
    const multi = Array.isArray(entry.reference_images)
      ? entry.reference_images
      : Array.isArray(entry.referenceImages)
        ? entry.referenceImages
        : [];
    for (const ref of multi) {
      if (typeof ref === "string" && ref.trim().startsWith("img_")) {
        ids.add(ref.trim());
      }
    }
  }
  return [...ids];
}

/** 读取工具输出中所有成功生成的图片 ID。 */
export function readOutputSucceededImageIds(tool: ImageGenerationToolPayload): string[] {
  const display = readGalleryDisplay(tool, false);
  if (!display) return [];
  const ids: string[] = [];
  for (const image of display.images) {
    if (image.status === "succeeded" && typeof image.id === "string" && image.id.length > 0) {
      ids.push(image.id);
    }
  }
  return ids;
}

export function isInspectImageGenerationToolName(toolName: string): boolean {
  return INSPECT_NAMES.has(toolName);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonIfPossible(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** 读取工具输入 requests 槽位信息（支持原生与 MCP 参数名）。 */
export function readInputSlots(input: unknown): ImageGenerationInputSlot[] {
  const parsedInput = isRecord(input) ? input : parseJsonIfPossible(input);
  const record = isRecord(parsedInput) ? parsedInput : null;
  if (!record || !Array.isArray(record.requests) || record.requests.length === 0) {
    return [{ prompt: "" }];
  }
  return record.requests.slice(0, 4).map((entry): ImageGenerationInputSlot => {
    const item = isRecord(entry) ? entry : {};
    return {
      prompt: typeof item.prompt === "string" ? item.prompt : "",
      ...(typeof item.label === "string" ? { label: item.label } : {}),
      ...(typeof item.output_format === "string"
        ? { outputFormat: item.output_format }
        : typeof item.outputFormat === "string"
          ? { outputFormat: item.outputFormat }
          : {}),
      ...(typeof item.aspect_ratio === "string"
        ? { aspectRatio: item.aspect_ratio }
        : typeof item.aspectRatio === "string"
          ? { aspectRatio: item.aspectRatio }
          : {}),
      ...(typeof item.size === "string" ? { size: item.size } : {}),
    };
  });
}

export function readInputImageIds(input: unknown): string[] {
  const record = isRecord(input) ? input : null;
  const ids = record && Array.isArray(record.image_ids) ? record.image_ids : [];
  return ids.filter((id): id is string => typeof id === "string" && id.length > 0);
}

/** 解析终态画廊展示模型：优先 v4 output.display，其次原生 output 对象、最后极简文本 JSON（含 Antigravity text）。 */
export function readGalleryDisplay(
  tool: ImageGenerationToolPayload,
  inspect: boolean,
): ImageGalleryDisplay | null {
  const raw = isRecord(tool.raw) ? tool.raw : {};
  const unwrapMcpText = (value: unknown): unknown[] => {
    if (!isRecord(value)) return [];
    const out: unknown[] = [];
    if (Array.isArray(value.content)) {
      for (const block of value.content) {
        if (isRecord(block) && typeof block.text === "string") {
          const parsed = parseJsonIfPossible(block.text);
          if (parsed !== undefined) out.push(parsed);
        }
      }
    }
    if (typeof value.text === "string") {
      const parsed = parseJsonIfPossible(value.text);
      if (parsed !== undefined) out.push(parsed);
    }
    return out;
  };
  const candidates: unknown[] = [
    raw.display,
    isRecord(raw.rawOutput) ? raw.rawOutput.display : undefined,
    tool.output,
    raw.rawOutput,
    isRecord(tool.output) ? tool.output.images : undefined,
    isRecord(raw.rawOutput) ? raw.rawOutput : undefined,
  ];
  const expanded = candidates.flatMap((candidate) => [candidate, ...unwrapMcpText(candidate)]);
  for (const candidate of expanded) {
    const parsed = parseJsonIfPossible(candidate);
    if (!isRecord(parsed)) continue;
    if (parsed.kind === "image_gallery") {
      const result = imageGalleryDisplaySchema.safeParse(parsed);
      if (result.success) return result.data;
      continue;
    }
    if (Array.isArray(parsed.images)) {
      const images: ImageGalleryDisplayItem[] = parsed.images.map((entry, index) => {
        const item = isRecord(entry) ? entry : {};
        const sizeMatch = typeof item.size === "string" ? /^(\d+)x(\d+)$/.exec(item.size) : null;
        const width =
          typeof item.width === "number" ? item.width : sizeMatch ? Number(sizeMatch[1]) : null;
        const height =
          typeof item.height === "number" ? item.height : sizeMatch ? Number(sizeMatch[2]) : null;
        return {
          slot: typeof item.slot === "number" ? item.slot : index,
          id: typeof item.id === "string" ? item.id : null,
          status:
            item.status === "succeeded" || item.status === "inspected"
              ? "succeeded"
              : item.id
                ? "succeeded"
                : "failed",
          label: typeof item.label === "string" ? item.label : null,
          format: (typeof item.format === "string"
            ? item.format
            : null) as ImageGalleryDisplayItem["format"],
          mimeType: typeof item.mimeType === "string" ? item.mimeType : null,
          isAnimated: item.isAnimated === true,
          frameCount: typeof item.frameCount === "number" ? item.frameCount : null,
          frameDurationMs: typeof item.frameDurationMs === "number" ? item.frameDurationMs : null,
          width,
          height,
          bytes: typeof item.bytes === "number" ? item.bytes : null,
          aspectRatio: typeof item.aspectRatio === "string" ? item.aspectRatio : null,
          prompt: typeof item.prompt === "string" ? item.prompt : "",
          revisedPrompt: typeof item.revisedPrompt === "string" ? item.revisedPrompt : null,
          model: typeof item.model === "string" ? item.model : null,
          ...(Array.isArray(item.fallbackFrom)
            ? {
                fallbackFrom: item.fallbackFrom.filter(
                  (entry): entry is string => typeof entry === "string" && entry.length > 0,
                ),
              }
            : {}),
          error: typeof item.error === "string" ? item.error : null,
          errorCode: typeof item.errorCode === "string" ? item.errorCode : null,
        };
      });
      const deletedIds = Array.isArray(parsed.deletedIds)
        ? parsed.deletedIds.filter((id): id is string => typeof id === "string")
        : [];
      return {
        kind: "image_gallery",
        tool: inspect ? "inspect" : "generate",
        ok: parsed.ok === true,
        total: images.length,
        images,
        ...(deletedIds.length ? { deletedIds } : {}),
        ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
        ...(typeof parsed.errorCode === "string" ? { errorCode: parsed.errorCode } : {}),
      };
    }
  }
  return null;
}

/** 读取运行中增量已完成槽位（来自 v4 row.progress.imageSlots）。 */
export function readProgressSlots(raw: unknown): ImageGalleryDisplayItem[] {
  if (!isRecord(raw) || !isRecord(raw.progress)) return [];
  const slots = raw.progress.imageSlots;
  if (!Array.isArray(slots)) return [];
  return slots.filter(
    (entry): entry is ImageGalleryDisplayItem =>
      isRecord(entry) && typeof entry.slot === "number" && typeof entry.prompt === "string",
  );
}

export function computeAspectRatioNumber(source: {
  aspectRatio?: string | null;
  size?: string | null;
  width?: number | null;
  height?: number | null;
}): number {
  if (source.width && source.height && source.width > 0 && source.height > 0) {
    return source.width / source.height;
  }
  const ratioMatch = /^(\d{1,3})[:/](\d{1,3})$/.exec(source.aspectRatio?.trim() ?? "");
  if (ratioMatch && Number(ratioMatch[2]) > 0) {
    return Number(ratioMatch[1]) / Number(ratioMatch[2]);
  }
  const sizeMatch = /^(\d+)x(\d+)$/.exec(source.size?.trim() ?? "");
  if (sizeMatch && Number(sizeMatch[2]) > 0) {
    return Number(sizeMatch[1]) / Number(sizeMatch[2]);
  }
  return 1;
}

export function computeAspectRatioCss(source: {
  aspectRatio?: string | null;
  size?: string | null;
  width?: number | null;
  height?: number | null;
}): string {
  if (source.width && source.height && source.width > 0 && source.height > 0) {
    return `${source.width} / ${source.height}`;
  }
  const ratioMatch = /^(\d{1,3})[:/](\d{1,3})$/.exec(source.aspectRatio?.trim() ?? "");
  if (ratioMatch && Number(ratioMatch[2]) > 0) {
    return `${Number(ratioMatch[1])} / ${Number(ratioMatch[2])}`;
  }
  const sizeMatch = /^(\d+)x(\d+)$/.exec(source.size?.trim() ?? "");
  if (sizeMatch && Number(sizeMatch[2]) > 0) {
    return `${Number(sizeMatch[1])} / ${Number(sizeMatch[2])}`;
  }
  return "1 / 1";
}
