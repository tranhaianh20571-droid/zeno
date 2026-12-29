/**
 * 旁注气泡布局、粗略屏区与文本宽度估算（纯函数，无 DOM 依赖）。
 * 渲染（SVG/Canvas）与橡皮擦命中都使用同一套 bounds，保证「看到哪里就擦到哪里」。
 */
import type { InkLabel, Point, Rect, Size } from "./types.js";

export interface LabelMetrics {
  fontSize: number;
  lineHeight: number;
  paddingX: number;
  paddingY: number;
  badgeHeight: number;
  badgeGap: number;
  maxTextWidth: number;
  radius: number;
}

export const DEFAULT_LABEL_METRICS: LabelMetrics = {
  fontSize: 16,
  lineHeight: 22,
  paddingX: 12,
  paddingY: 8,
  badgeHeight: 24,
  badgeGap: 8,
  maxTextWidth: 320,
  radius: 10,
};

/** 粗略字符宽度：CJK/全角约 1em，ASCII 约 0.56em，窄标点更小。 */
export function estimateTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x2e80) width += fontSize;
    else if (char === " ") width += fontSize * 0.3;
    else if ("ilI1.,:;'!|".includes(char)) width += fontSize * 0.32;
    else if ("mwMW@".includes(char)) width += fontSize * 0.85;
    else width += fontSize * 0.56;
  }
  return width;
}

/** 按最大宽度折行；保留显式换行，英文尽量在空格处断开。 */
export function wrapLabelText(
  text: string,
  maxWidth: number,
  fontSize: number = DEFAULT_LABEL_METRICS.fontSize,
): string[] {
  const paragraphs = text.replace(/\r\n?/g, "\n").split("\n");
  const lines: string[] = [];
  for (const paragraph of paragraphs) {
    if (paragraph === "") {
      lines.push("");
      continue;
    }
    let current = "";
    for (const char of Array.from(paragraph)) {
      const candidate = current + char;
      if (current !== "" && estimateTextWidth(candidate, fontSize) > maxWidth) {
        const lastSpace = current.lastIndexOf(" ");
        if (lastSpace > 0 && char !== " ") {
          lines.push(current.slice(0, lastSpace));
          current = `${current.slice(lastSpace + 1)}${char}`;
        } else {
          lines.push(current);
          current = char === " " ? "" : char;
        }
      } else {
        current = candidate;
      }
    }
    lines.push(current);
  }
  return lines.length > 0 ? lines : [""];
}

export interface InkLabelLayout {
  lines: string[];
  badgeText: string;
  fontSize: number;
  lineHeight: number;
  badgeFontSize: number;
  badgeWidth: number;
  badgeHeight: number;
  badgeGap: number;
  paddingX: number;
  paddingY: number;
  textBlockHeight: number;
  contentHeight: number;
  width: number;
  height: number;
}

export const MIN_LABEL_MAX_TEXT_WIDTH = 80;
export const MAX_LABEL_MAX_TEXT_WIDTH = 640;

export function resolveLabelMetrics(
  label: Pick<InkLabel, "maxTextWidth">,
  metrics: LabelMetrics = DEFAULT_LABEL_METRICS,
): LabelMetrics {
  const maxTextWidth = label.maxTextWidth;
  if (
    typeof maxTextWidth !== "number" ||
    !Number.isFinite(maxTextWidth) ||
    maxTextWidth <= 0
  ) {
    return metrics;
  }
  const clamped = Math.min(
    MAX_LABEL_MAX_TEXT_WIDTH,
    Math.max(MIN_LABEL_MAX_TEXT_WIDTH, maxTextWidth),
  );
  return clamped === metrics.maxTextWidth
    ? metrics
    : { ...metrics, maxTextWidth: clamped };
}

export function labelLayout(
  label: Pick<InkLabel, "number" | "text" | "maxTextWidth">,
  metrics: LabelMetrics = DEFAULT_LABEL_METRICS,
): InkLabelLayout {
  const effectiveMetrics = resolveLabelMetrics(label, metrics);
  const badgeText = `#${label.number}`;
  const badgeFontSize = Math.max(11, Math.round(effectiveMetrics.fontSize * 0.8));
  const badgeWidth = Math.max(
    effectiveMetrics.badgeHeight,
    Math.ceil(estimateTextWidth(badgeText, badgeFontSize)) + 10,
  );
  const lines = wrapLabelText(
    label.text,
    effectiveMetrics.maxTextWidth,
    effectiveMetrics.fontSize,
  );
  const textWidth = Math.max(
    1,
    ...lines.map((line) => estimateTextWidth(line, effectiveMetrics.fontSize)),
  );
  const textBlockHeight = Math.max(1, lines.length) * effectiveMetrics.lineHeight;
  const contentHeight = Math.max(effectiveMetrics.badgeHeight, textBlockHeight);
  const width = Math.ceil(
    effectiveMetrics.paddingX * 2 +
      badgeWidth +
      effectiveMetrics.badgeGap +
      textWidth,
  );
  const height = Math.ceil(effectiveMetrics.paddingY * 2 + contentHeight);
  return {
    lines,
    badgeText,
    fontSize: effectiveMetrics.fontSize,
    lineHeight: effectiveMetrics.lineHeight,
    badgeFontSize,
    badgeWidth,
    badgeHeight: effectiveMetrics.badgeHeight,
    badgeGap: effectiveMetrics.badgeGap,
    paddingX: effectiveMetrics.paddingX,
    paddingY: effectiveMetrics.paddingY,
    textBlockHeight,
    contentHeight,
    width,
    height,
  };
}

export function labelBounds(
  label: Pick<InkLabel, "number" | "text" | "x" | "y" | "maxTextWidth">,
  metrics: LabelMetrics = DEFAULT_LABEL_METRICS,
): Rect {
  const layout = labelLayout(label, metrics);
  return { x: label.x, y: label.y, width: layout.width, height: layout.height };
}

/** 把气泡左上角限制在屏幕内，避免拖出屏幕或落在负坐标。 */
export function clampLabelPosition(
  position: Point,
  label: Pick<InkLabel, "number" | "text" | "maxTextWidth">,
  screen: Size,
  metrics: LabelMetrics = DEFAULT_LABEL_METRICS,
): Point {
  const layout = labelLayout(label, metrics);
  const maxX = Math.max(0, screen.width - layout.width);
  const maxY = Math.max(0, screen.height - layout.height);
  return {
    x: Math.min(Math.max(0, position.x), maxX),
    y: Math.min(Math.max(0, position.y), maxY),
  };
}

export type ScreenRegionId =
  | "top-left"
  | "top-center"
  | "top-right"
  | "middle-left"
  | "middle-center"
  | "middle-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

export const SCREEN_REGION_ORDER: readonly ScreenRegionId[] = [
  "top-left",
  "top-center",
  "top-right",
  "middle-left",
  "middle-center",
  "middle-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
];

const SCREEN_REGION_NAMES: Record<ScreenRegionId, string> = {
  "top-left": "屏幕左上",
  "top-center": "屏幕上方",
  "top-right": "屏幕右上",
  "middle-left": "屏幕左侧",
  "middle-center": "屏幕中部",
  "middle-right": "屏幕右侧",
  "bottom-left": "屏幕左下",
  "bottom-center": "屏幕下方",
  "bottom-right": "屏幕右下",
};

export function screenRegionName(region: ScreenRegionId): string {
  return SCREEN_REGION_NAMES[region];
}

/** 3×3 粗略屏区：左/中/右与上/中/下各按屏幕三等分。 */
export function regionOfPoint(point: Point, screen: Size): ScreenRegionId {
  const width = screen.width > 0 ? screen.width : 1;
  const height = screen.height > 0 ? screen.height : 1;
  const column =
    point.x < width / 3 ? "left" : point.x > (width * 2) / 3 ? "right" : "center";
  const row =
    point.y < height / 3 ? "top" : point.y > (height * 2) / 3 ? "bottom" : "middle";
  const key = `${row}-${column}` as ScreenRegionId;
  return key in SCREEN_REGION_NAMES ? key : "middle-center";
}

export function regionOfRect(rect: Rect, screen: Size): ScreenRegionId {
  return regionOfPoint({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, screen);
}
