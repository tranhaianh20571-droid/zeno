/**
 * 单屏画笔的矢量对象模型（与 image-preview-editor 的 Point/Size/Rect/History 语义兼容，
 * 但独立定义，避免跨 managed 模块深引用内部 geometry.ts）。
 */
import type { InkColorId, InkWidthId } from "./palette.js";

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InkPoint extends Point {
  pressure?: number;
}

export interface InkStroke {
  id: string;
  kind: "stroke";
  colorId: InkColorId;
  /** 创建时的颜色快照（hex） */
  color: string;
  widthId: InkWidthId;
  /** perfect-freehand size */
  size: number;
  opacity: number;
  highlighter: boolean;
  points: InkPoint[];
}

export interface InkLabel {
  id: string;
  kind: "label";
  /** 自动编号，从 1 开始；删除/撤销/重做后按当前顺序重排 */
  number: number;
  colorId: InkColorId;
  color: string;
  /** 气泡左上角（屏幕逻辑坐标） */
  x: number;
  y: number;
  text: string;
  /** 可选自定义最大文本宽度（屏幕逻辑坐标，右下角缩放手柄调整）；未设置时用 LabelMetrics.maxTextWidth */
  maxTextWidth?: number;
}

export type InkItem = InkStroke | InkLabel;

export interface InkDocument {
  items: InkItem[];
  past: InkItem[][];
  future: InkItem[][];
  /** 单调递增 id 序号；撤销/重做不回收 */
  nextId: number;
}

export function isInkStroke(item: InkItem): item is InkStroke {
  return item.kind === "stroke";
}

export function isInkLabel(item: InkItem): item is InkLabel {
  return item.kind === "label";
}
