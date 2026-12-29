/**
 * 把画笔文档转换为共享协议 `CuaScreenAnnotationPayload`（供纠偏 1 跳尾追加附结构化锚点）。
 */
import { buildCuaScreenAnnotationPayloadFromInk, type CuaScreenAnnotationPayload } from "@zcode/shared";
import { isLoopStroke, strokeBoundingBox } from "./geometry.js";
import { labelBounds, regionOfRect, screenRegionName } from "./labelLayout.js";
import { inkColorName } from "./palette.js";
import { renumberLabels } from "./model.js";
import { isInkLabel, isInkStroke, type InkDocument } from "./types.js";

export function buildStructuredAnnotationFromInk(input: {
  document: InkDocument;
  screen: { width: number; height: number };
  legend?: string | null;
  userInstruction?: string | null;
}): CuaScreenAnnotationPayload {
  const labels: Array<{ index: number; color: string; region: string; text: string }> = [];
  const strokes: Array<{ kind: "freehand" | "circle"; color: string; region?: string }> = [];

  for (const item of renumberLabels(input.document.items)) {
    if (isInkLabel(item)) {
      const bounds = labelBounds(item);
      labels.push({
        index: item.number,
        color: inkColorName(item.colorId),
        region: screenRegionName(regionOfRect(bounds, input.screen)),
        text: item.text,
      });
      continue;
    }
    if (!isInkStroke(item)) continue;
    const bounds = strokeBoundingBox(item.points);
    const fallbackRegion = bounds
      ? screenRegionName(regionOfRect(bounds, input.screen))
      : undefined;
    strokes.push({
      kind: isLoopStroke(item) ? "circle" : "freehand",
      color: inkColorName(item.colorId),
      ...(fallbackRegion ? { region: fallbackRegion } : {}),
    });
  }

  return buildCuaScreenAnnotationPayloadFromInk({
    screen: input.screen,
    labels,
    strokes,
    legend: input.legend,
    userInstruction: input.userInstruction,
  });
}
