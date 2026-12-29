/**
 * 8 方向缩放纯函数与 hit-zone 布局（配合 Main `resizable: true, frame: false` 的细边框缩放）。
 * - 对侧边缘固定（如向东缩放时左边缘不动）；
 * - 满足 minWidth(320) / minHeight(240)；
 * - 若传入 boundsLimit（workArea），不得越出屏幕工作区。
 */
import {
  CUA_MINI_WINDOW_MIN_HEIGHT,
  CUA_MINI_WINDOW_MIN_WIDTH,
} from "@zcode/shared";
import type { MiniWindowResizeDirection } from "./types.js";

export interface MiniWindowRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export const MINI_WINDOW_RESIZE_DIRECTIONS: readonly MiniWindowResizeDirection[] = [
  "nw",
  "n",
  "ne",
  "e",
  "se",
  "s",
  "sw",
  "w",
];

export const MINI_WINDOW_RESIZE_HANDLE_CLASS_NAMES: Record<
  MiniWindowResizeDirection,
  { className: string; cursor: string }
> = {
  n: { className: "top-0 left-2 right-2 h-1", cursor: "ns-resize" },
  s: { className: "bottom-0 left-2 right-2 h-1", cursor: "ns-resize" },
  e: { className: "right-0 top-2 bottom-2 w-1", cursor: "ew-resize" },
  w: { className: "left-0 top-2 bottom-2 w-1", cursor: "ew-resize" },
  ne: { className: "top-0 right-0 size-2", cursor: "nesw-resize" },
  nw: { className: "top-0 left-0 size-2", cursor: "nwse-resize" },
  se: { className: "bottom-0 right-0 size-2", cursor: "nwse-resize" },
  sw: { className: "bottom-0 left-0 size-2", cursor: "nesw-resize" },
};

export function resizeMiniWindowRect(
  start: MiniWindowRect,
  direction: MiniWindowResizeDirection,
  delta: { dx: number; dy: number },
  minSize: { width: number; height: number } = {
    width: CUA_MINI_WINDOW_MIN_WIDTH,
    height: CUA_MINI_WINDOW_MIN_HEIGHT,
  },
  boundsLimit?: MiniWindowRect,
): MiniWindowRect {
  const west = direction.includes("w");
  const east = direction.includes("e");
  const north = direction.includes("n");
  const south = direction.includes("s");

  let left = start.x + (west ? delta.dx : 0);
  let right = start.x + start.width + (east ? delta.dx : 0);
  let top = start.y + (north ? delta.dy : 0);
  let bottom = start.y + start.height + (south ? delta.dy : 0);

  const minW = minSize.width;
  const minH = minSize.height;

  // 先按最小尺寸夹紧，保持对侧锚点不动
  if (west) left = Math.min(left, right - minW);
  if (east) right = Math.max(right, left + minW);
  if (north) top = Math.min(top, bottom - minH);
  if (south) bottom = Math.max(bottom, top + minH);

  if (boundsLimit) {
    const limitLeft = boundsLimit.x;
    const limitTop = boundsLimit.y;
    const limitRight = boundsLimit.x + boundsLimit.width;
    const limitBottom = boundsLimit.y + boundsLimit.height;
    const effectiveMinW = Math.min(minW, boundsLimit.width);
    const effectiveMinH = Math.min(minH, boundsLimit.height);

    if (west) left = Math.max(left, limitLeft);
    if (east) right = Math.min(right, limitRight);
    if (north) top = Math.max(top, limitTop);
    if (south) bottom = Math.min(bottom, limitBottom);

    // 非移动边若因越界把宽度压到最小值以下，回推移动边
    if (right - left < effectiveMinW) {
      if (east) left = Math.max(limitLeft, right - effectiveMinW);
      else right = Math.min(limitRight, left + effectiveMinW);
    }
    if (bottom - top < effectiveMinH) {
      if (south) top = Math.max(limitTop, bottom - effectiveMinH);
      else bottom = Math.min(limitBottom, top + effectiveMinH);
    }
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.max(1, Math.round(right - left)),
    height: Math.max(1, Math.round(bottom - top)),
  };
}
