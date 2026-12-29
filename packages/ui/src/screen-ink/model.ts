/**
 * 单屏画笔文档模型：墨迹 + 旁注气泡 + 撤销/重做/清屏/擦除。
 * 所有操作返回新文档（结构共享），items 按创建顺序保存；旁注编号始终连续（#1、#2…）。
 */
import { eraseByGesture, DEFAULT_ERASER_RADIUS } from "./geometry.js";
import {
  clampLabelPosition,
  type LabelMetrics,
} from "./labelLayout.js";
import {
  inkColorHex,
  inkWidthOption,
  type InkColorId,
  type InkWidthId,
} from "./palette.js";
import type {
  InkDocument,
  InkItem,
  InkLabel,
  InkPoint,
  InkStroke,
  Size,
} from "./types.js";

export function createInkDocument(): InkDocument {
  return { items: [], past: [], future: [], nextId: 1 };
}

/** 按 items 中的顺序重排旁注编号（#1、#2…）；没有变化时尽量复用对象引用。 */
export function renumberLabels(items: readonly InkItem[]): InkItem[] {
  let number = 1;
  return items.map((item) => {
    if (item.kind !== "label") return item;
    const nextNumber = number;
    number += 1;
    return item.number === nextNumber ? item : { ...item, number: nextNumber };
  });
}

export function nextLabelNumber(doc: InkDocument): number {
  let count = 0;
  for (const item of doc.items) if (item.kind === "label") count += 1;
  return count + 1;
}

function sameItems(a: readonly InkItem[], b: readonly InkItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** 提交一次可撤销修改：旧 present 进入 past，future 清空。无变化时返回原文档。 */
export function commitItems(doc: InkDocument, items: readonly InkItem[]): InkDocument {
  const nextItems = renumberLabels(items);
  if (sameItems(nextItems, doc.items)) return doc;
  return {
    items: nextItems,
    past: [...doc.past, doc.items],
    future: [],
    nextId: doc.nextId,
  };
}

/** 仅更新 present（拖动/擦除预览），不写历史；结束时用 commitItems(起点文档, 当前 items) 提交。 */
export function replaceItemsTransient(
  doc: InkDocument,
  items: readonly InkItem[],
): InkDocument {
  const nextItems = renumberLabels(items);
  if (sameItems(nextItems, doc.items)) return doc;
  return { ...doc, items: nextItems };
}

export function addStroke(
  doc: InkDocument,
  input: {
    points: readonly InkPoint[];
    color: InkColorId;
    colorHex?: string;
    width: InkWidthId;
    sizePx?: number;
    highlighter?: boolean;
  },
): InkDocument {
  if (input.points.length === 0) return doc;
  const width = inkWidthOption(input.width);
  const highlighter = input.highlighter ?? input.width === "highlighter";
  const stroke: InkStroke = {
    id: `stroke-${doc.nextId}`,
    kind: "stroke",
    colorId: input.color,
    color: input.colorHex?.trim() || inkColorHex(input.color),
    widthId: input.width,
    size: typeof input.sizePx === "number" && Number.isFinite(input.sizePx) && input.sizePx > 0 ? input.sizePx : width.size,
    opacity: highlighter ? 0.35 : 1,
    highlighter,
    points: input.points.map((point) =>
      point.pressure !== undefined
        ? { x: point.x, y: point.y, pressure: point.pressure }
        : { x: point.x, y: point.y },
    ),
  };
  const committed = commitItems(doc, [...doc.items, stroke]);
  return { ...committed, nextId: doc.nextId + 1 };
}

export function addLabel(
  doc: InkDocument,
  input: { x: number; y: number; text: string; color: InkColorId; colorHex?: string; screen?: Size },
): InkDocument {
  const text = input.text.trim();
  if (!text) return doc;
  const number = nextLabelNumber(doc);
  const base: InkLabel = {
    id: `label-${doc.nextId}`,
    kind: "label",
    number,
    colorId: input.color,
    color: input.colorHex?.trim() || inkColorHex(input.color),
    x: input.x,
    y: input.y,
    text,
  };
  const position = input.screen
    ? clampLabelPosition({ x: base.x, y: base.y }, base, input.screen)
    : { x: base.x, y: base.y };
  const label: InkLabel = { ...base, x: position.x, y: position.y };
  const committed = commitItems(doc, [...doc.items, label]);
  return { ...committed, nextId: doc.nextId + 1 };
}

export function updateLabelText(
  doc: InkDocument,
  id: string,
  text: string,
): InkDocument {
  const nextText = text.trim();
  if (!nextText) return doc;
  const target = doc.items.find((item): item is InkLabel => item.kind === "label" && item.id === id);
  if (!target || target.text === nextText) return doc;
  return commitItems(
    doc,
    doc.items.map((item) => (item === target ? { ...target, text: nextText } : item)),
  );
}

export function deleteLabel(doc: InkDocument, id: string): InkDocument {
  const target = doc.items.find((item): item is InkLabel => item.kind === "label" && item.id === id);
  if (!target) return doc;
  return commitItems(
    doc,
    doc.items.filter((item) => item !== target),
  );
}

function resolveLabelPosition(
  label: InkLabel,
  x: number,
  y: number,
  screen: Size | undefined,
): { x: number; y: number } {
  if (!screen) return { x, y };
  return clampLabelPosition({ x, y }, label, screen);
}

/** 拖动中的实时位置更新（不写历史）。 */
export function moveLabelLive(
  doc: InkDocument,
  id: string,
  x: number,
  y: number,
  screen?: Size,
): InkDocument {
  const target = doc.items.find((item): item is InkLabel => item.kind === "label" && item.id === id);
  if (!target) return doc;
  const position = resolveLabelPosition(target, x, y, screen);
  if (position.x === target.x && position.y === target.y) return doc;
  return replaceItemsTransient(
    doc,
    doc.items.map((item) =>
      item === target ? { ...target, x: position.x, y: position.y } : item,
    ),
  );
}

/** 拖动标签右下角缩放手柄，只改文本最大宽度；一次手势结束时用 commitItems 提交历史。 */
export function resizeLabelLive(
  doc: InkDocument,
  id: string,
  maxTextWidth: number,
): InkDocument {
  const target = doc.items.find((item): item is InkLabel => item.kind === "label" && item.id === id);
  if (!target || target.maxTextWidth === maxTextWidth) return doc;
  return replaceItemsTransient(
    doc,
    doc.items.map((item) =>
      item === target ? { ...target, maxTextWidth } : item,
    ),
  );
}

/** 一次完整的标签移动（写一条历史）。 */
export function moveLabel(
  doc: InkDocument,
  id: string,
  x: number,
  y: number,
  screen?: Size,
): InkDocument {
  const target = doc.items.find((item): item is InkLabel => item.kind === "label" && item.id === id);
  if (!target) return doc;
  const position = resolveLabelPosition(target, x, y, screen);
  if (position.x === target.x && position.y === target.y) return doc;
  return commitItems(
    doc,
    doc.items.map((item) =>
      item === target ? { ...target, x: position.x, y: position.y } : item,
    ),
  );
}

/** 一键清屏：清空全部墨迹与标签，可 Ctrl+Z 撤回；已为空时不产生历史。 */
export function clearInk(doc: InkDocument): InkDocument {
  if (doc.items.length === 0) return doc;
  return commitItems(doc, []);
}

export function eraseItems(
  doc: InkDocument,
  eraserPath: readonly { x: number; y: number }[],
  radius: number = DEFAULT_ERASER_RADIUS,
  metrics?: LabelMetrics,
  wholeStroke = false,
): InkDocument {
  if (eraserPath.length === 0 || doc.items.length === 0) return doc;
  const result = eraseByGesture(doc.items, eraserPath, radius, metrics, wholeStroke);
  if (result.removedIds.length === 0 && result.changedIds.length === 0) return doc;
  return commitItems(doc, result.items);
}

export function undoInk(doc: InkDocument): InkDocument {
  const previous = doc.past.at(-1);
  if (!previous) return doc;
  return {
    items: renumberLabels(previous),
    past: doc.past.slice(0, -1),
    future: [doc.items, ...doc.future],
    nextId: doc.nextId,
  };
}

export function redoInk(doc: InkDocument): InkDocument {
  const next = doc.future[0];
  if (!next) return doc;
  return {
    items: renumberLabels(next),
    past: [...doc.past, doc.items],
    future: doc.future.slice(1),
    nextId: doc.nextId,
  };
}

export function canUndoInk(doc: InkDocument): boolean {
  return doc.past.length > 0;
}

export function canRedoInk(doc: InkDocument): boolean {
  return doc.future.length > 0;
}

export function inkItemCounts(doc: InkDocument): { strokes: number; labels: number } {
  let strokes = 0;
  let labels = 0;
  for (const item of doc.items) {
    if (item.kind === "stroke") strokes += 1;
    else labels += 1;
  }
  return { strokes, labels };
}
