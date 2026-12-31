/**
 * 后台小浮窗的纯几何与可见性规则（不依赖 Electron 运行时）。
 * 所有者：zcodeMiniWindowController；这里只做无 IO 的夹紧与边界判定，便于穷举单测。
 */
import {
  CUA_MINI_WINDOW_MIN_HEIGHT,
  CUA_MINI_WINDOW_MIN_WIDTH,
  type CuaMiniWindowGeometry,
} from "@zcode/shared";

export interface MiniWindowRectangle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MiniWindowPoint {
  readonly x: number;
  readonly y: number;
}

export interface MiniWindowDisplayLike {
  readonly bounds: MiniWindowRectangle;
  readonly workArea: MiniWindowRectangle;
}

export const MINI_WINDOW_DEFAULT_WIDTH = 400;
export const MINI_WINDOW_DEFAULT_HEIGHT = 560;
export const MINI_WINDOW_DEFAULT_INSET_PX = 24;
export const MINI_WINDOW_GEOMETRY_DEBOUNCE_MS = 300;

export function isUsableWorkArea(
  rect: MiniWindowRectangle | undefined | null,
): rect is MiniWindowRectangle {
  return (
    rect != null &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

/** 两个矩形交集面积；无交集返回 0。 */
export function intersectionArea(a: MiniWindowRectangle, b: MiniWindowRectangle): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > left && bottom > top ? (right - left) * (bottom - top) : 0;
}

function clampNumber(value: number, min: number, max: number): number {
  // max < min 时保证不越过左/上边界
  return Math.max(min, Math.min(value, max));
}

/**
 * 把窗口矩形完整夹紧到目标显示器 workArea 内（同时满足 minWidth/minHeight）。
 * 窗口比 workArea 还大时收缩到 workArea 尺寸，保证顶栏与关闭按钮一定可见。
 */
export function clampMiniWindowBounds(
  bounds: MiniWindowRectangle,
  workArea: MiniWindowRectangle | null | undefined,
  minSize: { width: number; height: number } = {
    width: CUA_MINI_WINDOW_MIN_WIDTH,
    height: CUA_MINI_WINDOW_MIN_HEIGHT,
  },
): MiniWindowRectangle {
  const usable =
    workArea != null &&
    Number.isFinite(workArea.x) &&
    Number.isFinite(workArea.y) &&
    Number.isFinite(workArea.width) &&
    Number.isFinite(workArea.height) &&
    workArea.width > 0 &&
    workArea.height > 0;
  const safeWorkArea: MiniWindowRectangle = usable
    ? workArea
    : {
        x: workArea && Number.isFinite(workArea.x) ? workArea.x : 0,
        y: workArea && Number.isFinite(workArea.y) ? workArea.y : 0,
        width: Math.max(workArea && Number.isFinite(workArea.width) ? workArea.width : 1280, 640),
        height: Math.max(workArea && Number.isFinite(workArea.height) ? workArea.height : 720, 480),
      };
  const width = clampNumber(
    Math.round(Number.isFinite(bounds.width) ? bounds.width : MINI_WINDOW_DEFAULT_WIDTH),
    Math.min(minSize.width, safeWorkArea.width),
    safeWorkArea.width,
  );
  const height = clampNumber(
    Math.round(Number.isFinite(bounds.height) ? bounds.height : MINI_WINDOW_DEFAULT_HEIGHT),
    Math.min(minSize.height, safeWorkArea.height),
    safeWorkArea.height,
  );
  const x = clampNumber(
    Math.round(Number.isFinite(bounds.x) ? bounds.x : safeWorkArea.x),
    safeWorkArea.x,
    safeWorkArea.x + safeWorkArea.width - width,
  );
  const y = clampNumber(
    Math.round(Number.isFinite(bounds.y) ? bounds.y : safeWorkArea.y),
    safeWorkArea.y,
    safeWorkArea.y + safeWorkArea.height - height,
  );
  return { x, y, width, height };
}

/**
 * 选择窗口夹紧目标显示器：相交面积最大的显示器优先；
 * 外接屏拔出导致完全落在所有显示器之外时，选择距离中心点最近的显示器，最后回主屏。
 */
export function resolveMiniWindowWorkArea(
  bounds: MiniWindowRectangle,
  displays: readonly MiniWindowDisplayLike[],
  primaryWorkArea?: MiniWindowRectangle,
  getDisplayNearestPoint?: (point: MiniWindowPoint) => MiniWindowDisplayLike,
): MiniWindowRectangle {
  let best: MiniWindowDisplayLike | undefined;
  let bestArea = 0;
  for (const display of displays) {
    if (!isUsableWorkArea(display.workArea)) continue;
    const area = intersectionArea(bounds, display.bounds);
    if (area > bestArea) {
      bestArea = area;
      best = display;
    }
  }
  if (best) return best.workArea;

  if (getDisplayNearestPoint) {
    const center = {
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    };
    const nearest = getDisplayNearestPoint(center);
    if (nearest && isUsableWorkArea(nearest.workArea)) return nearest.workArea;
  }

  if (isUsableWorkArea(primaryWorkArea)) return primaryWorkArea;
  const firstUsable = displays.find((display) => isUsableWorkArea(display.workArea));
  if (firstUsable) return firstUsable.workArea;
  return { x: 0, y: 0, width: 1280, height: 720 };
}

/** 首次无持久化几何时默认落在主屏工作区右下角内缩 24px。 */
export function resolveInitialMiniWindowBounds(
  workArea: MiniWindowRectangle,
  saved?: Partial<Pick<CuaMiniWindowGeometry, "x" | "y" | "width" | "height">> | null,
): MiniWindowRectangle {
  if (
    saved &&
    typeof saved.x === "number" &&
    Number.isFinite(saved.x) &&
    typeof saved.y === "number" &&
    Number.isFinite(saved.y) &&
    typeof saved.width === "number" &&
    Number.isFinite(saved.width) &&
    typeof saved.height === "number" &&
    Number.isFinite(saved.height)
  ) {
    return clampMiniWindowBounds(
      { x: saved.x, y: saved.y, width: saved.width, height: saved.height },
      workArea,
    );
  }
  const safeWorkArea = isUsableWorkArea(workArea)
    ? workArea
    : { x: 0, y: 0, width: 1280, height: 720 };
  const width = Math.min(MINI_WINDOW_DEFAULT_WIDTH, safeWorkArea.width);
  const height = Math.min(MINI_WINDOW_DEFAULT_HEIGHT, safeWorkArea.height);
  return clampMiniWindowBounds(
    {
      x: safeWorkArea.x + safeWorkArea.width - width - MINI_WINDOW_DEFAULT_INSET_PX,
      y: safeWorkArea.y + safeWorkArea.height - height - MINI_WINDOW_DEFAULT_INSET_PX,
      width,
      height,
    },
    safeWorkArea,
  );
}

/**
 * 后台画笔提问是否自动唤出小浮窗（Spec §2.7 / 工单 05 §3）：
 * 仅当主窗口不可见或最小化时唤出；主窗可见时不重复弹小浮窗。
 */
export function shouldRevealMiniWindowForBackgroundReply(input: {
  mainWindowVisible: boolean;
  mainWindowMinimized?: boolean;
  mainWindowFullyOccluded?: boolean;
}): boolean {
  // 内容面板覆盖聊天不代表主窗口在后台；只响应真实窗口遮挡。
  return (
    !input.mainWindowVisible ||
    input.mainWindowMinimized === true ||
    input.mainWindowFullyOccluded === true
  );
}
