import { describe, expect, it } from "vitest";
import {
  SCREEN_INK_COMPOSITE_MAX_LONG_EDGE,
  computeCompositeSize,
  contrastTextColor,
} from "./composite.js";

describe("computeCompositeSize", () => {
  it("keeps 1080p at 1:1 original resolution", () => {
    expect(computeCompositeSize({ width: 1920, height: 1080 })).toEqual({
      width: 1920,
      height: 1080,
      scale: 1,
    });
    expect(computeCompositeSize({ width: 1280, height: 720 })).toEqual({
      width: 1280,
      height: 720,
      scale: 1,
    });
  });

  it("scales 2K (2560×1440) proportionally to long edge 1920", () => {
    expect(computeCompositeSize({ width: 2560, height: 1440 })).toEqual({
      width: 1920,
      height: 1080,
      scale: 0.75,
    });
    expect(computeCompositeSize({ width: 2560, height: 1600 })).toEqual({
      width: 1920,
      height: 1200,
      scale: 0.75,
    });
  });

  it("scales 4K (3840×2160) proportionally to long edge 1920", () => {
    expect(computeCompositeSize({ width: 3840, height: 2160 })).toEqual({
      width: 1920,
      height: 1080,
      scale: 0.5,
    });
  });

  it("keeps the long edge ≤1920 for ultrawide and portrait screens", () => {
    const ultrawide = computeCompositeSize({ width: 3440, height: 1440 });
    expect(Math.max(ultrawide.width, ultrawide.height)).toBe(SCREEN_INK_COMPOSITE_MAX_LONG_EDGE);
    expect(ultrawide.width).toBe(1920);
    expect(ultrawide.height).toBeLessThanOrEqual(1920);

    expect(computeCompositeSize({ width: 1080, height: 1920 })).toEqual({
      width: 1080,
      height: 1920,
      scale: 1,
    });
    expect(computeCompositeSize({ width: 2160, height: 3840 })).toEqual({
      width: 1080,
      height: 1920,
      scale: 0.5,
    });
  });

  it("supports a custom max long edge and tolerates invalid input", () => {
    expect(computeCompositeSize({ width: 1000, height: 500 }, { maxLongEdge: 500 })).toEqual({
      width: 500,
      height: 250,
      scale: 0.5,
    });
    const invalid = computeCompositeSize({ width: 0, height: -10 });
    expect(invalid.width).toBeGreaterThanOrEqual(1);
    expect(invalid.height).toBeGreaterThanOrEqual(1);
  });
});

describe("contrastTextColor", () => {
  it("picks dark text for light badge colors and white for dark ones", () => {
    expect(contrastTextColor("#ffd60a")).toBe("#111111");
    expect(contrastTextColor("#ffffff")).toBe("#111111");
    expect(contrastTextColor("#ff3b30")).toBe("#ffffff");
    expect(contrastTextColor("#111111")).toBe("#ffffff");
    expect(contrastTextColor("#0a84ff")).toBe("#ffffff");
    expect(contrastTextColor("not-a-color")).toBe("#ffffff");
  });
});
