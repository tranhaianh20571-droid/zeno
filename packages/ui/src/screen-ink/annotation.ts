/**
 * `<screen_annotation>` 纯文本锚点层构造器（工单 04 §2.5 / 规格 §2.5）。
 * 零 OCR：旁注原文、编号、颜色、粗略屏区逐字来自矢量对象；可选 cuaInkLegend 为空时不输出图例行。
 */
import { isLoopStroke, strokeBoundingBox } from "./geometry.js";
import {
  labelBounds,
  regionOfPoint,
  SCREEN_REGION_ORDER,
  screenRegionName,
  type ScreenRegionId,
} from "./labelLayout.js";
import { renumberLabels } from "./model.js";
import {
  INK_COLORS,
  inkColorName,
  inkColorNameFromHex,
  type InkColorId,
} from "./palette.js";
import { isInkLabel, isInkStroke, type InkItem, type InkLabel, type Size } from "./types.js";

export const SCREEN_INK_LEGEND_MAX_LENGTH = 500;
export const SCREEN_INK_IMAGE_PREFIX =
  "[Image: 1 张全屏合成标注图（底图 + 全部画笔墨迹 + 带 #1/#2 编号的旁注气泡）]";

export interface ScreenAnnotationInput {
  screen: Size;
  items: readonly InkItem[];
  /** 设置项 cuaInkLegend；trim 后为空或全空白时不输出图例行，超过 500 字截断 */
  legend?: string | null;
}

export interface ScreenInkPayloadInput extends ScreenAnnotationInput {
  /** 用户指令（打字或语音转写） */
  instruction?: string | null;
}

function formatDimension(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** 原文保留：仅把换行折叠为空格、转义双引号，避免破坏单行模板。 */
export function quoteScreenAnnotationText(text: string): string {
  return `"${text.replace(/\r\n?|\n/g, " ").replace(/"/g, '\\"')}"`;
}

function normalizeLegend(legend: string | null | undefined): string | null {
  const trimmed = (legend ?? "").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, SCREEN_INK_LEGEND_MAX_LENGTH);
}

type StrokeShape = "circle" | "highlighter" | "mark";

const SHAPE_ORDER: readonly StrokeShape[] = ["circle", "highlighter", "mark"];

function shapeName(shape: StrokeShape): string {
  if (shape === "circle") return "圈选";
  if (shape === "highlighter") return "荧光笔标记";
  return "笔迹";
}

interface StrokeGroup {
  colorId: InkColorId;
  shape: StrokeShape;
  region: ScreenRegionId;
  count: number;
}

const COLOR_ORDER: readonly InkColorId[] = INK_COLORS.map((option) => option.id);

/**
 * 自由笔迹摘要（每种颜色 × 形状 × 屏区一行），例如：
 * `- 自由笔迹：黄色圈选 1 处（屏幕中部）`
 */
export function summarizeFreehandStrokes(
  items: readonly InkItem[],
  screen: Size,
): string[] {
  const groups = new Map<string, StrokeGroup>();
  for (const item of items) {
    if (!isInkStroke(item)) continue;
    const box = strokeBoundingBox(item.points);
    if (!box) continue;
    const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const region = regionOfPoint(center, screen);
    const shape: StrokeShape = item.highlighter
      ? "highlighter"
      : isLoopStroke(item)
        ? "circle"
        : "mark";
    const key = `${item.colorId}|${shape}|${region}`;
    const existing = groups.get(key);
    if (existing) existing.count += 1;
    else groups.set(key, { colorId: item.colorId, shape, region, count: 1 });
  }
  const sorted = [...groups.values()].sort((left, right) => {
    const colorDelta =
      COLOR_ORDER.indexOf(left.colorId) - COLOR_ORDER.indexOf(right.colorId);
    if (colorDelta !== 0) return colorDelta;
    const regionDelta =
      SCREEN_REGION_ORDER.indexOf(left.region) -
      SCREEN_REGION_ORDER.indexOf(right.region);
    if (regionDelta !== 0) return regionDelta;
    return SHAPE_ORDER.indexOf(left.shape) - SHAPE_ORDER.indexOf(right.shape);
  });
  return sorted.map(
    (group) =>
      `- 自由笔迹：${inkColorName(group.colorId)}${shapeName(group.shape)} ${group.count} 处（${screenRegionName(group.region)}）`,
  );
}

function formatLabelLineFor(label: InkLabel, screen: Size): string {
  const colorName = inkColorNameFromHex(label.color, label.colorId);
  const bounds = labelBounds(label);
  const region = regionOfPoint(
    { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
    screen,
  );
  return `- 标签 #${label.number}（${colorName}，${screenRegionName(region)}）：${quoteScreenAnnotationText(label.text)}`;
}

export function buildScreenAnnotationBlock(input: ScreenAnnotationInput): string {
  const items = renumberLabels(input.items);
  const lines: string[] = [
    "<screen_annotation>",
    `用户屏幕标注（${formatDimension(input.screen.width)}×${formatDimension(input.screen.height)}）：`,
  ];
  for (const item of items) {
    if (isInkLabel(item)) lines.push(formatLabelLineFor(item, input.screen));
  }
  lines.push(...summarizeFreehandStrokes(items, input.screen));
  const legend = normalizeLegend(input.legend);
  if (legend) lines.push(`- 图例约定：${legend}`);
  lines.push("</screen_annotation>");
  return lines.join("\n");
}

export function buildScreenInkPayload(input: ScreenInkPayloadInput): string {
  const block = buildScreenAnnotationBlock(input);
  const instruction = quoteScreenAnnotationText(input.instruction ?? "");
  return `${SCREEN_INK_IMAGE_PREFIX}\n\n${block}\n\n用户指令（打字或语音转写）：${instruction}`;
}
