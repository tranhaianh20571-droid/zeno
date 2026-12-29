// Per-Monitor DPI Awareness v2：物理像素与 DIP 显式换算，虚拟桌面/负坐标安全。
import type { CuaPhysicalRect, CuaPoint } from "@zcode/shared";

/** 单显示器 DPI 上下文：scaleFactor = 物理像素 / DIP，origin 为显示器在虚拟桌面中的物理像素原点。 */
export interface CuaDpiContext {
  /** 物理像素 / DIP（96 DPI = 1）。 */
  readonly scaleFactor: number;
  /** 显示器原点（虚拟桌面物理像素坐标，可为负）。 */
  readonly originX: number;
  readonly originY: number;
}

/** Win32 GetDpiForWindow/GetDpiForMonitor 返回值（96 基准）换算为缩放因子。 */
export function dpiToScaleFactor(dpi: number): number {
  if (!Number.isFinite(dpi) || dpi <= 0) {
    throw new RangeError(`invalid dpi: ${dpi}`);
  }
  return dpi / 96;
}

function assertScaleFactor(scaleFactor: number): number {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    throw new RangeError(`invalid dpi scale factor: ${scaleFactor}`);
  }
  return scaleFactor;
}

function assertFiniteCoordinate(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`invalid coordinate ${label}: ${value}`);
  }
  return value;
}

/** DIP（相对显示器原点）→ 物理像素（虚拟桌面坐标）。 */
export function dipToPhysicalPoint(point: CuaPoint, context: CuaDpiContext): CuaPoint {
  const scale = assertScaleFactor(context.scaleFactor);
  return {
    x: Math.round(context.originX + assertFiniteCoordinate(point.x, "x") * scale),
    y: Math.round(context.originY + assertFiniteCoordinate(point.y, "y") * scale),
  };
}

/** 物理像素（虚拟桌面坐标）→ DIP（相对显示器原点）。 */
export function physicalToDipPoint(point: CuaPoint, context: CuaDpiContext): CuaPoint {
  const scale = assertScaleFactor(context.scaleFactor);
  return {
    x: (assertFiniteCoordinate(point.x, "x") - context.originX) / scale,
    y: (assertFiniteCoordinate(point.y, "y") - context.originY) / scale,
  };
}

/** DIP 矩形（相对显示器原点）→ 物理像素矩形；负坐标与边缘取整安全。 */
export function dipRectToPhysicalRect(rect: CuaPhysicalRect, context: CuaDpiContext): CuaPhysicalRect {
  const topLeft = dipToPhysicalPoint({ x: rect.left, y: rect.top }, context);
  const bottomRight = dipToPhysicalPoint({ x: rect.right, y: rect.bottom }, context);
  return normalizePhysicalRect({
    left: topLeft.x,
    top: topLeft.y,
    right: bottomRight.x,
    bottom: bottomRight.y,
  });
}

/** 物理像素矩形 → DIP 矩形。 */
export function physicalRectToDipRect(
  rect: CuaPhysicalRect,
  context: CuaDpiContext,
): CuaPhysicalRect {
  const topLeft = physicalToDipPoint({ x: rect.left, y: rect.top }, context);
  const bottomRight = physicalToDipPoint({ x: rect.right, y: rect.bottom }, context);
  return {
    left: topLeft.x,
    top: topLeft.y,
    right: bottomRight.x,
    bottom: bottomRight.y,
  };
}

/** 归一化矩形（保证 left<=right / top<=bottom），并拒绝非有限值。 */
export function normalizePhysicalRect(rect: CuaPhysicalRect): CuaPhysicalRect {
  const left = Math.min(assertFiniteCoordinate(rect.left, "left"), assertFiniteCoordinate(rect.right, "right"));
  const right = Math.max(rect.left, rect.right);
  const top = Math.min(assertFiniteCoordinate(rect.top, "top"), assertFiniteCoordinate(rect.bottom, "bottom"));
  const bottom = Math.max(rect.top, rect.bottom);
  return { left, top, right, bottom };
}

/** 点是否在物理矩形内（边界含左上、不含右下，与屏幕像素一致）。 */
export function isPointInPhysicalRect(point: CuaPoint, rect: CuaPhysicalRect): boolean {
  const normalized = normalizePhysicalRect(rect);
  return (
    point.x >= normalized.left &&
    point.x < normalized.right &&
    point.y >= normalized.top &&
    point.y < normalized.bottom
  );
}

/** 两个物理矩形是否相交（用于跨显示器/虚拟桌面负坐标裁剪）。 */
export function intersectPhysicalRects(
  a: CuaPhysicalRect,
  b: CuaPhysicalRect,
): CuaPhysicalRect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

/** 物理矩形尺寸是否有效（用于 frame 绑定与截图）。 */
export function physicalRectSize(rect: CuaPhysicalRect): { width: number; height: number } {
  const normalized = normalizePhysicalRect(rect);
  return {
    width: Math.max(0, normalized.right - normalized.left),
    height: Math.max(0, normalized.bottom - normalized.top),
  };
}
