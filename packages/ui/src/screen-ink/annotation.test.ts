import { describe, expect, it } from "vitest";
import {
  SCREEN_INK_IMAGE_PREFIX,
  SCREEN_INK_LEGEND_MAX_LENGTH,
  buildScreenAnnotationBlock,
  buildScreenInkPayload,
} from "./annotation.js";
import { addLabel, addStroke, createInkDocument, deleteLabel, inkItemCounts } from "./model.js";
import type { InkItem, Point } from "./types.js";

const SCREEN = { width: 1920, height: 1080 };

function circlePoints(center: Point, radius: number, count = 16): Point[] {
  const points: Point[] = [];
  for (let index = 0; index <= count; index += 1) {
    const angle = (index / count) * Math.PI * 2;
    points.push({
      x: center.x + Math.cos(angle) * radius,
      y: center.y + Math.sin(angle) * radius,
    });
  }
  return points;
}

function specExampleItems(): InkItem[] {
  let doc = createInkDocument();
  doc = addLabel(doc, {
    x: 120,
    y: 80,
    text: "把这里背景改成深灰",
    color: "red",
    screen: SCREEN,
  });
  doc = addLabel(doc, {
    x: 1560,
    y: 900,
    text: "点这个按钮没反应",
    color: "blue",
    screen: SCREEN,
  });
  doc = addStroke(doc, {
    points: circlePoints({ x: 960, y: 540 }, 60),
    color: "yellow",
    width: "medium",
  });
  return doc.items;
}

describe("<screen_annotation> builder", () => {
  it("matches the spec template exactly for labels, freehand summary and instruction", () => {
    const items = specExampleItems();
    const payload = buildScreenInkPayload({
      screen: SCREEN,
      items,
      legend: "",
      instruction: "把这里背景改成深灰",
    });
    const expected = [
      "[Image: 1 张全屏合成标注图（底图 + 全部画笔墨迹 + 带 #1/#2 编号的旁注气泡）]",
      "",
      "<screen_annotation>",
      "用户屏幕标注（1920×1080）：",
      '- 标签 #1（红色，屏幕左上）："把这里背景改成深灰"',
      '- 标签 #2（蓝色，屏幕右下）："点这个按钮没反应"',
      "- 自由笔迹：黄色圈选 1 处（屏幕中部）",
      "</screen_annotation>",
      "",
      '用户指令（打字或语音转写）："把这里背景改成深灰"',
    ].join("\n");
    expect(payload).toBe(expected);
    expect(SCREEN_INK_IMAGE_PREFIX).toBe(
      "[Image: 1 张全屏合成标注图（底图 + 全部画笔墨迹 + 带 #1/#2 编号的旁注气泡）]",
    );
  });

  it("omits the legend line when cuaInkLegend is empty or whitespace", () => {
    const items = specExampleItems();
    const withoutLegend = buildScreenAnnotationBlock({ screen: SCREEN, items });
    expect(withoutLegend).not.toContain("图例");
    expect(buildScreenAnnotationBlock({ screen: SCREEN, items, legend: "   " })).toBe(
      withoutLegend,
    );
    expect(buildScreenAnnotationBlock({ screen: SCREEN, items, legend: null })).toBe(
      withoutLegend,
    );
  });

  it("appends the trimmed, truncated legend as the last line inside the block", () => {
    const items = specExampleItems();
    const block = buildScreenAnnotationBlock({
      screen: SCREEN,
      items,
      legend: "  红色=错误，黄色=重点  ",
    });
    const lines = block.split("\n");
    expect(lines.at(-2)).toBe("- 图例约定：红色=错误，黄色=重点");
    expect(lines.at(-1)).toBe("</screen_annotation>");

    const longLegend = "图".repeat(SCREEN_INK_LEGEND_MAX_LENGTH + 20);
    const truncated = buildScreenAnnotationBlock({ screen: SCREEN, items, legend: longLegend });
    const legendLine = truncated.split("\n").find((line) => line.startsWith("- 图例约定："))!;
    expect(legendLine.slice("- 图例约定：".length)).toHaveLength(SCREEN_INK_LEGEND_MAX_LENGTH);
  });

  it("keeps label numbering contiguous after deletion and preserves original text", () => {
    let doc = createInkDocument();
    doc = addLabel(doc, { x: 100, y: 60, text: '原文 "引号"', color: "green", screen: SCREEN });
    doc = addLabel(doc, { x: 1700, y: 950, text: "第二条", color: "white", screen: SCREEN });
    doc = addLabel(doc, { x: 900, y: 500, text: "第三条", color: "black", screen: SCREEN });
    const first = doc.items.find((item) => item.kind === "label")!;
    doc = deleteLabel(doc, first.id);
    const block = buildScreenAnnotationBlock({ screen: SCREEN, items: doc.items });
    expect(block).toContain('- 标签 #1（白色，屏幕右下）："第二条"');
    expect(block).toContain('- 标签 #2（黑色，屏幕中部）："第三条"');
    expect(block).not.toContain("引号");
    expect(buildScreenAnnotationBlock({ screen: SCREEN, items: specExampleItems() })).toContain(
      '- 标签 #1（红色，屏幕左上）："把这里背景改成深灰"',
    );
    // 无旁注时只输出自由笔迹行。
    let onlyInk = createInkDocument();
    onlyInk = addStroke(onlyInk, {
      points: [
        { x: 100, y: 500 },
        { x: 200, y: 500 },
        { x: 300, y: 500 },
      ],
      color: "green",
      width: "medium",
    });
    const inkBlock = buildScreenAnnotationBlock({ screen: SCREEN, items: onlyInk.items });
    expect(inkBlock).toContain("- 自由笔迹：绿色笔迹 1 处（屏幕左侧）");
    expect(inkBlock).not.toContain("标签 #");
  });

  it("summarises highlighter strokes separately and escapes quotes/newlines in label text", () => {
    let doc = createInkDocument();
    doc = addStroke(doc, {
      points: [
        { x: 800, y: 540 },
        { x: 1100, y: 540 },
      ],
      color: "yellow",
      width: "highlighter",
    });
    doc = addLabel(doc, {
      x: 800,
      y: 500,
      text: '第一行\n"第二行"',
      color: "blue",
      screen: SCREEN,
    });
    const block = buildScreenAnnotationBlock({ screen: SCREEN, items: doc.items });
    expect(block).toContain("- 自由笔迹：黄色荧光笔标记 1 处（屏幕中部）");
    expect(block).toContain('- 标签 #1（蓝色，屏幕中部）："第一行 \\"第二行\\""');
  });

  it("keeps the instruction empty quotes when no instruction is provided", () => {
    const payload = buildScreenInkPayload({
      screen: SCREEN,
      items: specExampleItems(),
      instruction: "",
    });
    expect(payload.endsWith('用户指令（打字或语音转写）：""')).toBe(true);
    // 清屏后文档为空，不再包含任何标签或笔迹行。
    const cleared = inkItemCounts({ items: [], past: [], future: [], nextId: 1 });
    expect(cleared).toEqual({ strokes: 0, labels: 0 });
    expect(
      buildScreenAnnotationBlock({ screen: SCREEN, items: [] }),
    ).toBe("<screen_annotation>\n用户屏幕标注（1920×1080）：\n</screen_annotation>");
  });
});
