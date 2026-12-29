import type { ImageGalleryDisplay, ImageGalleryDisplayItem } from "@zcode/shared";
import type { ToolResultDisplayPayload } from "@zcode/contracts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

/**
 * 构造 GenerateImage 的 UI 展示载荷（挂在 row.output.display，不进发给模型的 content）。
 * 与 modelContent 严格分离：模型只看极简文本，UI 画廊拿到结构化元数据。
 */
export function createImageGenerationDisplay(output: unknown): ToolResultDisplayPayload | undefined {
  if (!isRecord(output)) return undefined;
  const rawImages = Array.isArray(output.images) ? output.images : [];
  const images: ImageGalleryDisplayItem[] = rawImages.slice(0, 4).map((raw, index) => {
    const item = isRecord(raw) ? raw : {};
    return {
      slot: index,
      id: asString(item.id),
      status: item.status === "succeeded" ? "succeeded" : "failed",
      label: asString(item.label),
      format: (asString(item.format) as ImageGalleryDisplayItem["format"]) ?? null,
      mimeType: asString(item.mimeType),
      isAnimated: item.isAnimated === true,
      frameCount: asNumber(item.frameCount),
      frameDurationMs: asNumber(item.frameDurationMs),
      width: asNumber(item.width),
      height: asNumber(item.height),
      bytes: asNumber(item.bytes),
      aspectRatio: asString(item.aspectRatio),
      prompt: typeof item.prompt === "string" ? item.prompt.slice(0, 8000) : "",
      revisedPrompt: asString(item.revisedPrompt),
      model: asString(item.model),
      ...(Array.isArray(item.fallbackFrom) && item.fallbackFrom.length > 0
        ? {
            fallbackFrom: item.fallbackFrom.filter(
              (entry): entry is string => typeof entry === "string" && entry.length > 0,
            ),
          }
        : {}),
      error: asString(item.error)?.slice(0, 2000) ?? null,
      errorCode: asString(item.errorCode),
    };
  });
  const display: ImageGalleryDisplay = {
    kind: "image_gallery",
    tool: "generate",
    ok: output.ok === true,
    total: images.length,
    images,
    ...(asString(output.error) ? { error: (output.error as string).slice(0, 2000) } : {}),
    ...(asString(output.errorCode) ? { errorCode: output.errorCode as string } : {}),
  };
  return display;
}

/** InspectGeneratedImage 的 UI 展示载荷：只带计数与元数据，绝不重复铺图。 */
export function createInspectImageDisplay(output: unknown): ToolResultDisplayPayload | undefined {
  if (!isRecord(output) || !Array.isArray(output.images)) return undefined;
  const images: ImageGalleryDisplayItem[] = output.images.slice(0, 4).map((raw, index) => {
    const item = isRecord(raw) ? raw : {};
    return {
      slot: index,
      id: asString(item.id),
      status: item.status === "inspected" ? "succeeded" : "failed",
      label: asString(item.label),
      format: (asString(item.format) as ImageGalleryDisplayItem["format"]) ?? null,
      mimeType: asString(item.mimeType),
      isAnimated: item.isAnimated === true,
      frameCount: asNumber(item.frameCount),
      frameDurationMs: asNumber(item.frameDurationMs),
      width: asNumber(item.width),
      height: asNumber(item.height),
      bytes: null,
      aspectRatio: null,
      prompt: typeof item.prompt === "string" ? item.prompt.slice(0, 8000) : "",
      revisedPrompt: asString(item.revisedPrompt),
      model: null,
      error: asString(item.error)?.slice(0, 2000) ?? null,
      errorCode: item.status === "deleted" ? "image_deleted_from_gallery" : asString(item.errorCode),
    };
  });
  const display: ImageGalleryDisplay = {
    kind: "image_gallery",
    tool: "inspect",
    ok: output.ok === true,
    total: images.length,
    images,
    ...(Array.isArray(output.deletedIds) ? { deletedIds: output.deletedIds.filter((x): x is string => typeof x === "string") } : {}),
    ...(asString(output.error) ? { error: (output.error as string).slice(0, 2000) } : {}),
    ...(asString(output.errorCode) ? { errorCode: output.errorCode as string } : {}),
  };
  return display;
}
