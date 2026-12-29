import { describe, expect, it } from "vitest";
import { labelBounds } from "./labelLayout.js";
import {
  addLabel,
  addStroke,
  canRedoInk,
  canUndoInk,
  clearInk,
  commitItems,
  createInkDocument,
  deleteLabel,
  eraseItems,
  inkItemCounts,
  moveLabel,
  moveLabelLive,
  redoInk,
  undoInk,
  updateLabelText,
} from "./model.js";
import { isInkLabel, type InkItem, type InkLabel } from "./types.js";

const SCREEN = { width: 1920, height: 1080 };

function labelsOf(items: readonly InkItem[]): InkLabel[] {
  return items.filter(isInkLabel);
}

describe("screen ink document model", () => {
  it("adds strokes with palette style snapshots", () => {
    const doc = addStroke(createInkDocument(), {
      points: [
        { x: 10, y: 10 },
        { x: 20, y: 20 },
      ],
      color: "yellow",
      width: "highlighter",
    });
    expect(doc.items).toHaveLength(1);
    const stroke = doc.items[0]!;
    expect(stroke.kind).toBe("stroke");
    if (stroke.kind !== "stroke") throw new Error("expected stroke");
    expect(stroke.color).toBe("#ffd60a");
    expect(stroke.size).toBe(28);
    expect(stroke.opacity).toBe(0.35);
    expect(stroke.highlighter).toBe(true);
    expect(stroke.id).toBe("stroke-1");
    expect(doc.nextId).toBe(2);
  });

  it("auto-numbers labels #1/#2 and renumbers after delete", () => {
    let doc = createInkDocument();
    doc = addLabel(doc, { x: 100, y: 100, text: "第一条", color: "red", screen: SCREEN });
    doc = addLabel(doc, { x: 200, y: 200, text: "第二条", color: "blue", screen: SCREEN });
    expect(labelsOf(doc.items).map((label) => [label.number, label.text])).toEqual([
      [1, "第一条"],
      [2, "第二条"],
    ]);
    const firstId = labelsOf(doc.items)[0]!.id;
    doc = deleteLabel(doc, firstId);
    expect(labelsOf(doc.items).map((label) => [label.number, label.text])).toEqual([
      [1, "第二条"],
    ]);
    // 删除可撤销，撤销后编号与顺序恢复。
    doc = undoInk(doc);
    expect(labelsOf(doc.items).map((label) => [label.number, label.text])).toEqual([
      [1, "第一条"],
      [2, "第二条"],
    ]);
    expect(canRedoInk(doc)).toBe(true);
    doc = redoInk(doc);
    expect(labelsOf(doc.items)).toHaveLength(1);
  });

  it("ignores empty label text and clamps bubbles inside the screen", () => {
    let doc = addLabel(createInkDocument(), {
      x: 10,
      y: 10,
      text: "   ",
      color: "red",
      screen: SCREEN,
    });
    expect(doc.items).toHaveLength(0);
    doc = addLabel(doc, { x: 5000, y: 5000, text: "越界", color: "green", screen: SCREEN });
    const label = labelsOf(doc.items)[0]!;
    const bounds = labelBounds(label);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(SCREEN.width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(SCREEN.height);
    doc = addLabel(doc, { x: -50, y: -50, text: "负坐标", color: "green", screen: SCREEN });
    const negative = labelsOf(doc.items)[1]!;
    expect(negative.x).toBeGreaterThanOrEqual(0);
    expect(negative.y).toBeGreaterThanOrEqual(0);
  });

  it("moves labels live and commits a single history entry", () => {
    const start = addLabel(createInkDocument(), {
      x: 100,
      y: 100,
      text: "拖动",
      color: "red",
      screen: SCREEN,
    });
    const label = labelsOf(start.items)[0]!;
    let current = moveLabelLive(start, label.id, 300, 400, SCREEN);
    current = moveLabelLive(current, label.id, 500, 500, SCREEN);
    const moved = labelsOf(current.items)[0]!;
    expect([moved.x, moved.y]).toEqual([500, 500]);
    expect(current.past).toHaveLength(start.past.length);
    const committed = commitItems(start, current.items);
    expect(committed.past).toHaveLength(start.past.length + 1);
    expect(labelsOf(committed.items)[0]!.x).toBe(500);
    expect(labelsOf(undoInk(committed).items)[0]!.x).toBe(100);
    // 一步到位的 moveLabel 直接写一条历史。
    const direct = moveLabel(start, label.id, 320, 240, SCREEN);
    expect(direct.past).toHaveLength(start.past.length + 1);
    expect(labelsOf(direct.items)[0]!.x).toBe(320);
  });

  it("edits label text and rejects empty edits", () => {
    let doc = addLabel(createInkDocument(), {
      x: 100,
      y: 100,
      text: "原文",
      color: "red",
      screen: SCREEN,
    });
    const id = labelsOf(doc.items)[0]!.id;
    expect(updateLabelText(doc, id, "   ")).toBe(doc);
    doc = updateLabelText(doc, id, "改后");
    expect(labelsOf(doc.items)[0]!.text).toBe("改后");
    doc = undoInk(doc);
    expect(labelsOf(doc.items)[0]!.text).toBe("原文");
  });

  it("clears all ink and labels with one undoable history entry", () => {
    let doc = createInkDocument();
    doc = addStroke(doc, {
      points: [{ x: 1, y: 1 }],
      color: "red",
      width: "thin",
    });
    doc = addLabel(doc, { x: 100, y: 100, text: "标签", color: "red", screen: SCREEN });
    const cleared = clearInk(doc);
    expect(cleared.items).toHaveLength(0);
    expect(canUndoInk(cleared)).toBe(true);
    expect(inkItemCounts(cleared)).toEqual({ strokes: 0, labels: 0 });
    // 再清一次空画布不产生新的历史。
    expect(clearInk(cleared)).toBe(cleared);
    const restored = undoInk(cleared);
    expect(inkItemCounts(restored)).toEqual({ strokes: 1, labels: 1 });
    const redone = redoInk(restored);
    expect(redone.items).toHaveLength(0);
  });

  it("erases items by gesture as one undoable step", () => {
    let doc = createInkDocument();
    doc = addStroke(doc, {
      points: [
        { x: 100, y: 100 },
        { x: 300, y: 100 },
      ],
      color: "red",
      width: "medium",
    });
    doc = addStroke(doc, {
      points: [
        { x: 100, y: 500 },
        { x: 300, y: 500 },
      ],
      color: "blue",
      width: "medium",
    });
    const gesture = [
      { x: 200, y: 50 },
      { x: 200, y: 150 },
    ];
    // 默认局部擦除：上方笔画断成两段，下方未擦到
    const local = eraseItems(doc, gesture);
    expect(inkItemCounts(local)).toEqual({ strokes: 3, labels: 0 });
    expect(undoInk(local).items).toHaveLength(2);
    expect(eraseItems(local, [{ x: 800, y: 800 }])).toBe(local);

    // Shift 整条擦除：上方整条消失，剩 1 笔且可一次撤销
    const erased = eraseItems(doc, gesture, undefined, undefined, true);
    expect(inkItemCounts(erased)).toEqual({ strokes: 1, labels: 0 });
    expect(erased.past).toHaveLength(doc.past.length + 1);
    expect(undoInk(erased).items).toHaveLength(2);
    // 未命中的手势不产生历史。
    expect(eraseItems(erased, [{ x: 800, y: 800 }])).toBe(erased);
  });

  it("a new edit after undo clears the redo stack and keeps ids monotonic", () => {
    let doc = addStroke(createInkDocument(), {
      points: [{ x: 1, y: 1 }],
      color: "red",
      width: "thin",
    });
    doc = undoInk(doc);
    expect(canUndoInk(doc)).toBe(false);
    expect(canRedoInk(doc)).toBe(true);
    doc = addStroke(doc, { points: [{ x: 2, y: 2 }], color: "blue", width: "thin" });
    expect(canRedoInk(doc)).toBe(false);
    expect(doc.items[0]!.id).toBe("stroke-2");
    expect(doc.nextId).toBe(3);
  });
});
