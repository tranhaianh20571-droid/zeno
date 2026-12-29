import { describe, expect, it } from "vitest";
import {
  DEFAULT_ERASER_RADIUS,
  eraseByGesture,
  hitTestLabel,
  hitTestStroke,
  isLoopStroke,
  outlineToSvgPath,
  pointToSegmentDistance,
  segmentToSegmentDistance,
  strokeOptionsFor,
  strokeOutline,
  strokeOutlineForStroke,
} from "./geometry.js";
import { labelBounds } from "./labelLayout.js";
import type { InkLabel, InkStroke, Point } from "./types.js";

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

function makeStroke(overrides: Partial<InkStroke> = {}): InkStroke {
  return {
    id: "stroke-1",
    kind: "stroke",
    colorId: "red",
    color: "#ff3b30",
    widthId: "medium",
    size: 8,
    opacity: 1,
    highlighter: false,
    points: [
      { x: 100, y: 100 },
      { x: 200, y: 100 },
      { x: 300, y: 100 },
    ],
    ...overrides,
  };
}

function makeLabel(overrides: Partial<InkLabel> = {}): InkLabel {
  return {
    id: "label-1",
    kind: "label",
    number: 1,
    colorId: "red",
    color: "#ff3b30",
    x: 400,
    y: 300,
    text: "把这里背景改成深灰",
    ...overrides,
  };
}

describe("brush geometry (perfect-freehand)", () => {
  it("builds a closed outline polygon with a smooth SVG path", () => {
    const outline = strokeOutline(
      [
        { x: 10, y: 10 },
        { x: 40, y: 20 },
        { x: 80, y: 60 },
      ],
      strokeOptionsFor({ size: 8 }),
    );
    expect(outline.length).toBeGreaterThan(6);
    for (const point of outline) {
      expect(Number.isFinite(point.x)).toBe(true);
      expect(Number.isFinite(point.y)).toBe(true);
    }
    const path = outlineToSvgPath(outline);
    expect(path.startsWith("M")).toBe(true);
    expect(path.endsWith("Z")).toBe(true);
    expect(path).toContain("Q");
  });

  it("renders a single tap as a dot polygon of radius size/2", () => {
    const outline = strokeOutlineForStroke({
      points: [{ x: 50, y: 60 }],
      size: 12,
      highlighter: false,
    });
    expect(outline).toHaveLength(16);
    const xs = outline.map((point) => point.x);
    const ys = outline.map((point) => point.y);
    expect(Math.min(...xs)).toBeCloseTo(44, 5);
    expect(Math.max(...xs)).toBeCloseTo(56, 5);
    expect(Math.min(...ys)).toBeCloseTo(54, 5);
    expect(Math.max(...ys)).toBeCloseTo(66, 5);
  });

  it("uses constant-width pressure-free options without real pen pressure and for highlighters", () => {
    const mousePen = strokeOptionsFor({ size: 8 });
    const stylusPen = strokeOptionsFor({ size: 8 }, true);
    const highlighter = strokeOptionsFor({ size: 28, highlighter: true }, true);
    expect(mousePen.thinning).toBe(0);
    expect(mousePen.simulatePressure).toBe(false);
    expect(stylusPen.thinning).toBe(0.55);
    expect(stylusPen.simulatePressure).toBe(false);
    expect(highlighter.thinning).toBe(0);
    expect(highlighter.simulatePressure).toBe(false);
    expect(highlighter.size).toBe(28);
  });
});

describe("stroke-level eraser hit testing", () => {
  it("hits a stroke when the eraser path crosses its long middle segment", () => {
    const stroke = makeStroke();
    // 橡皮擦路径竖直穿过水平长线的中点：端点都远离笔迹端点，靠线段相交命中。
    expect(
      hitTestStroke(stroke, [
        { x: 200, y: 20 },
        { x: 200, y: 180 },
      ]),
    ).toBe(true);
  });

  it("hits within radius + half stroke size and misses beyond it", () => {
    const stroke = makeStroke({ size: 8 });
    const threshold = DEFAULT_ERASER_RADIUS + 4;
    expect(hitTestStroke(stroke, [{ x: 200, y: 100 + threshold - 0.5 }])).toBe(true);
    expect(hitTestStroke(stroke, [{ x: 200, y: 100 + threshold + 2 }])).toBe(false);
  });

  it("misses strokes far from the eraser path", () => {
    const stroke = makeStroke();
    expect(
      hitTestStroke(stroke, [
        { x: 200, y: 400 },
        { x: 400, y: 400 },
      ]),
    ).toBe(false);
  });

  it("hits a label bubble inside its bounds and misses outside", () => {
    const label = makeLabel();
    const bounds = labelBounds(label);
    const inside = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    expect(hitTestLabel(label, [inside])).toBe(true);
    expect(
      hitTestLabel(label, [{ x: bounds.x + bounds.width + 200, y: bounds.y + 200 }]),
    ).toBe(false);
    expect(
      hitTestLabel(label, [
        { x: bounds.x - 60, y: bounds.y - 60 },
        { x: bounds.x - 60, y: bounds.y + bounds.height + 60 },
      ]),
    ).toBe(false);
  });

  it("default erases locally (擦哪段掉哪段) and Shift/wholeStroke removes whole strokes and labels", () => {
    const stroke = makeStroke();
    const otherStroke = makeStroke({
      id: "stroke-2",
      points: [
        { x: 100, y: 600 },
        { x: 300, y: 600 },
      ],
    });
    const label = makeLabel();
    const bounds = labelBounds(label);
    const gesture = [
      { x: 200, y: 20 },
      { x: 200, y: 180 },
      { x: bounds.x + 10, y: bounds.y + 10 },
    ];
    // 默认局部擦除：stroke-1 中间被擦断成上下两段，不被整条移除
    const local = eraseByGesture([stroke, otherStroke, label], gesture);
    expect(local.removedIds).toEqual(["label-1"]);
    expect(local.changedIds).toEqual(["stroke-1"]);
    expect(local.items.some((item) => item.id.startsWith("stroke-1-p"))).toBe(true);
    expect(local.items.filter((item) => item.id === "stroke-2")).toHaveLength(1);

    // 按住 Shift（wholeStroke=true）：退回整条擦除
    const whole = eraseByGesture([stroke, otherStroke, label], gesture, 12, undefined, true);
    expect(whole.removedIds.sort()).toEqual(["label-1", "stroke-1"]);
    expect(whole.items.map((item) => item.id)).toEqual(["stroke-2"]);
  });

  it("computes point/segment distances used by hit testing", () => {
    expect(
      pointToSegmentDistance({ x: 0, y: 5 }, { x: 0, y: 0 }, { x: 10, y: 0 }),
    ).toBeCloseTo(5);
    expect(
      segmentToSegmentDistance(
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 5, y: -5 },
        { x: 5, y: 5 },
      ),
    ).toBe(0);
  });
});

describe("freehand summary helpers", () => {
  it("detects a closed loop stroke but not a straight line", () => {
    const loop = makeStroke({ points: circlePoints({ x: 960, y: 540 }, 50) });
    expect(isLoopStroke(loop)).toBe(true);
    const line = makeStroke({
      points: [
        { x: 100, y: 100 },
        { x: 200, y: 100 },
        { x: 300, y: 100 },
      ],
    });
    expect(isLoopStroke(line)).toBe(false);
  });
});
