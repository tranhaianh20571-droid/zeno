/**
 * 单屏画笔几何：perfect-freehand 轮廓、SVG/Canvas 路径、按笔画橡皮擦命中测试与笔迹摘要辅助。
 * 全部为纯函数，可在无 DOM 环境单测。
 */
import { getStroke, type StrokeOptions } from "perfect-freehand";
import {
  DEFAULT_LABEL_METRICS,
  labelBounds,
  type LabelMetrics,
} from "./labelLayout.js";
import type { InkItem, InkLabel, InkPoint, InkStroke, Point, Rect } from "./types.js";

export interface StrokeStyle {
  size: number;
  highlighter?: boolean;
}

export const DEFAULT_ERASER_RADIUS = 12;

/** 画笔/荧光笔的 perfect-freehand 参数：仅在真实压感笔输入时启用 thinning，鼠标与橡皮擦重采样段保持等宽，防止越画/越擦越粗。 */
export function strokeOptionsFor(
  style: StrokeStyle,
  hasRealPressure = false,
): StrokeOptions {
  if (style.highlighter || !hasRealPressure) {
    return {
      size: style.size,
      thinning: 0,
      smoothing: 0.5,
      streamline: 0.5,
      simulatePressure: false,
      last: true,
      start: { cap: true, taper: 0 },
      end: { cap: true, taper: 0 },
    };
  }
  return {
    size: style.size,
    thinning: 0.55,
    smoothing: 0.5,
    streamline: 0.5,
    simulatePressure: false,
    last: true,
    start: { cap: true, taper: 0 },
    end: { cap: true, taper: 0 },
  };
}

export function circlePolygon(
  center: Point,
  radius: number,
  segments = 16,
): Point[] {
  const points: Point[] = [];
  const count = Math.max(3, segments);
  for (let index = 0; index < count; index += 1) {
    const angle = (index / count) * Math.PI * 2;
    points.push({
      x: center.x + Math.cos(angle) * radius,
      y: center.y + Math.sin(angle) * radius,
    });
  }
  return points;
}

/** 把输入点（含可选 pressure）转成 perfect-freehand 的闭合轮廓多边形。 */
export function strokeOutline(
  points: readonly InkPoint[],
  options: StrokeOptions,
): Point[] {
  if (points.length === 0) return [];
  const size = options.size ?? 4;
  if (points.length === 1) {
    return circlePolygon(points[0]!, Math.max(1, size / 2));
  }
  const input = points.map((point) =>
    point.pressure !== undefined
      ? { x: point.x, y: point.y, pressure: point.pressure }
      : { x: point.x, y: point.y },
  );
  const outline = getStroke(input, options);
  if (outline.length < 3) {
    return circlePolygon(points[0]!, Math.max(1, size / 2));
  }
  return outline.map(([x, y]) => ({ x, y }));
}

export function strokeOutlineForStroke(
  stroke: Pick<InkStroke, "points" | "size" | "highlighter">,
): Point[] {
  const hasRealPressure = stroke.points.some((point) => point.pressure !== undefined);
  return strokeOutline(stroke.points, strokeOptionsFor(stroke, hasRealPressure));
}

/** 轮廓多边形 → SVG path（二次贝塞尔平滑闭合，可用于 SVG 与 Canvas Path2D）。 */
export function outlineToSvgPath(points: readonly Point[]): string {
  if (points.length === 0) return "";
  const first = points[0]!;
  if (points.length === 1) return `M${first.x},${first.y} Z`;
  if (points.length === 2) {
    const second = points[1]!;
    return `M${first.x},${first.y} L${second.x},${second.y} Z`;
  }
  let d = `M${first.x},${first.y}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const current = points[index]!;
    const next = points[index + 1]!;
    const midX = (current.x + next.x) / 2;
    const midY = (current.y + next.y) / 2;
    d += ` Q${current.x},${current.y} ${midX},${midY}`;
  }
  const last = points[points.length - 1]!;
  const midX = (last.x + first.x) / 2;
  const midY = (last.y + first.y) / 2;
  d += ` Q${last.x},${last.y} ${midX},${midY} Z`;
  return d;
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function pointToSegmentDistance(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return distance(point, a);
  let t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared;
  t = Math.min(1, Math.max(0, t));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

function cross(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: Point, b: Point, point: Point): boolean {
  return (
    Math.min(a.x, b.x) <= point.x &&
    point.x <= Math.max(a.x, b.x) &&
    Math.min(a.y, b.y) <= point.y &&
    point.y <= Math.max(a.y, b.y)
  );
}

export function segmentsIntersect(
  a1: Point,
  a2: Point,
  b1: Point,
  b2: Point,
): boolean {
  const d1 = cross(b1, b2, a1);
  const d2 = cross(b1, b2, a2);
  const d3 = cross(a1, a2, b1);
  const d4 = cross(a1, a2, b2);
  if (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  ) {
    return true;
  }
  if (d1 === 0 && onSegment(b1, b2, a1)) return true;
  if (d2 === 0 && onSegment(b1, b2, a2)) return true;
  if (d3 === 0 && onSegment(a1, a2, b1)) return true;
  if (d4 === 0 && onSegment(a1, a2, b2)) return true;
  return false;
}

export function segmentToSegmentDistance(
  a1: Point,
  a2: Point,
  b1: Point,
  b2: Point,
): number {
  if (segmentsIntersect(a1, a2, b1, b2)) return 0;
  return Math.min(
    pointToSegmentDistance(a1, b1, b2),
    pointToSegmentDistance(a2, b1, b2),
    pointToSegmentDistance(b1, a1, a2),
    pointToSegmentDistance(b2, a1, a2),
  );
}

export function distancePointToPolyline(
  point: Point,
  polyline: readonly Point[],
): number {
  if (polyline.length === 0) return Number.POSITIVE_INFINITY;
  if (polyline.length === 1) return distance(point, polyline[0]!);
  let best = Number.POSITIVE_INFINITY;
  for (let index = 0; index < polyline.length - 1; index += 1) {
    best = Math.min(
      best,
      pointToSegmentDistance(point, polyline[index]!, polyline[index + 1]!),
    );
  }
  return best;
}

export function pointInRect(point: Point, rect: Rect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

export function expandRect(rect: Rect, margin: number): Rect {
  return {
    x: rect.x - margin,
    y: rect.y - margin,
    width: rect.width + margin * 2,
    height: rect.height + margin * 2,
  };
}

export function segmentIntersectsRect(a: Point, b: Point, rect: Rect): boolean {
  if (pointInRect(a, rect) || pointInRect(b, rect)) return true;
  const topLeft = { x: rect.x, y: rect.y };
  const topRight = { x: rect.x + rect.width, y: rect.y };
  const bottomRight = { x: rect.x + rect.width, y: rect.y + rect.height };
  const bottomLeft = { x: rect.x, y: rect.y + rect.height };
  return (
    segmentsIntersect(a, b, topLeft, topRight) ||
    segmentsIntersect(a, b, topRight, bottomRight) ||
    segmentsIntersect(a, b, bottomRight, bottomLeft) ||
    segmentsIntersect(a, b, bottomLeft, topLeft)
  );
}

/** 按笔画整条擦除：橡皮擦路径经过笔画（含半宽容差）即命中。 */
export function hitTestStroke(
  stroke: Pick<InkStroke, "points" | "size">,
  eraserPath: readonly Point[],
  radius: number = DEFAULT_ERASER_RADIUS,
): boolean {
  if (stroke.points.length === 0 || eraserPath.length === 0) return false;
  const threshold = radius + stroke.size / 2;
  for (const point of eraserPath) {
    if (distancePointToPolyline(point, stroke.points) <= threshold) return true;
  }
  for (const point of stroke.points) {
    if (distancePointToPolyline(point, eraserPath) <= threshold) return true;
  }
  if (stroke.points.length >= 2 && eraserPath.length >= 2) {
    for (let i = 0; i < stroke.points.length - 1; i += 1) {
      for (let j = 0; j < eraserPath.length - 1; j += 1) {
        if (
          segmentToSegmentDistance(
            stroke.points[i]!,
            stroke.points[i + 1]!,
            eraserPath[j]!,
            eraserPath[j + 1]!,
          ) <= threshold
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/** 橡皮擦路径经过旁注气泡（外扩 radius）即整条命中。 */
export function hitTestLabel(
  label: Pick<InkLabel, "number" | "text" | "x" | "y">,
  eraserPath: readonly Point[],
  radius: number = DEFAULT_ERASER_RADIUS,
  metrics: LabelMetrics = DEFAULT_LABEL_METRICS,
): boolean {
  if (eraserPath.length === 0) return false;
  const rect = expandRect(labelBounds(label, metrics), radius);
  for (const point of eraserPath) {
    if (pointInRect(point, rect)) return true;
  }
  for (let index = 0; index < eraserPath.length - 1; index += 1) {
    if (segmentIntersectsRect(eraserPath[index]!, eraserPath[index + 1]!, rect)) {
      return true;
    }
  }
  return false;
}

export function hitTestItem(
  item: InkItem,
  eraserPath: readonly Point[],
  radius: number = DEFAULT_ERASER_RADIUS,
  metrics: LabelMetrics = DEFAULT_LABEL_METRICS,
): boolean {
  if (item.kind === "stroke") return hitTestStroke(item, eraserPath, radius);
  return hitTestLabel(item, eraserPath, radius, metrics);
}

export function findErasedItemIds(
  items: readonly InkItem[],
  eraserPath: readonly Point[],
  radius: number = DEFAULT_ERASER_RADIUS,
  metrics: LabelMetrics = DEFAULT_LABEL_METRICS,
): string[] {
  const erased: string[] = [];
  for (const item of items) {
    if (hitTestItem(item, eraserPath, radius, metrics)) erased.push(item.id);
  }
  return erased;
}

/**
 * 局部像素橡皮擦：沿橡皮擦路径以半径 radius 擦除笔迹覆盖到的局部点，把剩余笔画拆成保留段；
 * 被擦除的笔迹只移除「断段」而不删整条原 id（除非整笔被擦光），保证撤销/重做与合图一致。
 */
function sampleStrokePoints(stroke: InkStroke): InkPoint[] {
  const source = stroke.points;
  if (source.length <= 1) return source.slice();
  // 沿原笔迹按固定间距插值，保证「只有两端点的长线段」中间也能被局部擦断。
  const spacing = Math.max(1.5, Math.min(6, stroke.size * 0.4 || 3));
  const result: InkPoint[] = [{ ...source[0]! }];
  for (let index = 0; index < source.length - 1; index += 1) {
    const a = source[index]!;
    const b = source[index + 1]!;
    const len = distance(a, b);
    const steps = Math.max(1, Math.ceil(len / spacing));
    for (let step = 1; step <= steps; step += 1) {
      const ratio = step / steps;
      const base: Point = {
        x: a.x + (b.x - a.x) * ratio,
        y: a.y + (b.y - a.y) * ratio,
      };
      if (a.pressure !== undefined && b.pressure !== undefined) {
        (base as InkPoint).pressure = a.pressure + (b.pressure - a.pressure) * ratio;
      }
      result.push(base as InkPoint);
    }
  }
  return result;
}

function eraseStrokeLocal(
  stroke: InkStroke,
  eraserPath: readonly Point[],
  radius: number,
): { pieces: InkStroke[]; touched: boolean } {
  if (stroke.points.length === 0) return { pieces: [stroke], touched: false };
  const threshold = radius + stroke.size / 2;
  const dense = sampleStrokePoints(stroke);
  const kept = dense.map(
    (point) => distancePointToPolyline(point, eraserPath) > threshold,
  );
  if (kept.every(Boolean)) return { pieces: [stroke], touched: false };
  const pieces: InkStroke[] = [];
  let current: InkPoint[] = [];
  const flush = () => {
    if (current.length === 0) return;
    pieces.push({
      ...stroke,
      id: `${stroke.id}-p${pieces.length + 1}`,
      points: current,
    });
    current = [];
  };
  for (let index = 0; index < dense.length; index += 1) {
    if (kept[index]) {
      current.push(dense[index]!);
    } else {
      flush();
    }
  }
  flush();
  return { pieces, touched: true };
}

/**
 * 一次橡皮擦手势：
 * - wholeStroke=false（默认）：局部像素擦除，擦哪段掉哪段；被拆成多段的笔画保留其余段；
 * - wholeStroke=true（Shift 按住）：按笔画整条擦除。
 */
export function eraseByGesture(
  items: readonly InkItem[],
  eraserPath: readonly Point[],
  radius: number = DEFAULT_ERASER_RADIUS,
  metrics: LabelMetrics = DEFAULT_LABEL_METRICS,
  wholeStroke = false,
): { items: InkItem[]; removedIds: string[]; changedIds: string[] } {
  if (wholeStroke) {
    const removedIds = findErasedItemIds(items, eraserPath, radius, metrics);
    if (removedIds.length === 0) return { items: items.slice(), removedIds, changedIds: [] };
    const removed = new Set(removedIds);
    return {
      items: items.filter((item) => !removed.has(item.id)),
      removedIds,
      changedIds: [],
    };
  }

  const removedIds: string[] = [];
  const changedIds: string[] = [];
  const nextItems: InkItem[] = [];
  let changed = false;
  for (const item of items) {
    if (item.kind === "stroke") {
      if (item.points.length === 0) {
        nextItems.push(item);
        continue;
      }
      const { pieces, touched } = eraseStrokeLocal(item, eraserPath, radius);
      if (!touched) {
        nextItems.push(item);
        continue;
      }
      changed = true;
      if (pieces.length === 0) {
        removedIds.push(item.id);
      } else {
        if (pieces.length > 1) changedIds.push(item.id);
        nextItems.push(...pieces);
      }
    } else if (hitTestLabel(item, eraserPath, radius, metrics)) {
      removedIds.push(item.id);
      changed = true;
    } else {
      nextItems.push(item);
    }
  }
  if (!changed) return { items: items.slice(), removedIds: [], changedIds: [] };
  return { items: nextItems, removedIds, changedIds };
}

export function strokeBoundingBox(points: readonly Point[]): Rect | null {
  if (points.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function strokeCenter(points: readonly Point[]): Point | null {
  const box = strokeBoundingBox(points);
  if (!box) return null;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * 判断自由笔迹是否近似闭合圈选：首尾靠近、包围盒够大、路径长度明显大于对角线。
 * 用于 `<screen_annotation>` 的「黄色圈选 1 处」摘要。
 */
export function isLoopStroke(stroke: Pick<InkStroke, "points">): boolean {
  const points = stroke.points;
  if (points.length < 6) return false;
  const box = strokeBoundingBox(points);
  if (!box) return false;
  if (box.width < 12 || box.height < 12) return false;
  const diagonal = Math.hypot(box.width, box.height);
  const gap = distance(points[0]!, points[points.length - 1]!);
  if (gap > Math.min(80, diagonal * 0.25)) return false;
  let pathLength = 0;
  for (let index = 1; index < points.length; index += 1) {
    pathLength += distance(points[index - 1]!, points[index]!);
  }
  return pathLength >= diagonal * 1.5;
}
