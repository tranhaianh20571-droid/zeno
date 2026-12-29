import { describe, expect, it } from "vitest";
import {
  INK_PALETTE_MARGIN,
  INK_PALETTE_PANEL_SIZE,
  INK_TOOLBAR_TOOL_ORDER,
  clampPaletteAnchor,
  closePalette,
  createScreenInkPaletteState,
  dismissPaletteAfterAction,
  isClearInkKey,
  isPaletteToggleKey,
  openPaletteAt,
  resolveToolbarArrowDirection,
  selectInkColor,
  selectInkTool,
  selectInkWidth,
  selectQuickColorSlot,
  stepInkToolbarTool,
  togglePaletteAt,
  updateQuickColorSlot,
} from "./paletteState.js";

const SCREEN = { width: 1920, height: 1080 };

describe("screen ink palette state", () => {
  it("initialises closed with settings-derived color/width and pen tool", () => {
    const defaults = createScreenInkPaletteState();
    expect(defaults).toEqual({
      open: false,
      anchor: null,
      tool: "pen",
      color: "red",
      activeColorHex: "#ff3b30",
      quickColors: ["#ff3b30", "#ffd60a", "#0a84ff", "#30d158"],
      activeSlotIndex: 0,
      width: "medium",
      widthPx: 8,
      highlighter: false,
    });
    const fromSettings = createScreenInkPaletteState({ color: "#ffd60a", width: 4 });
    expect(fromSettings.color).toBe("yellow");
    expect(fromSettings.activeColorHex).toBe("#ffd60a");
    expect(fromSettings.activeSlotIndex).toBe(1);
    expect(fromSettings.width).toBe("thin");
    expect(fromSettings.widthPx).toBe(4);
    expect(fromSettings.highlighter).toBe(false);
    expect(fromSettings.open).toBe(false);

    const switched = selectQuickColorSlot(selectInkTool(defaults, "eraser"), 2);
    expect(switched.tool).toBe("pen");
    expect(switched.activeSlotIndex).toBe(2);
    expect(switched.activeColorHex).toBe("#0a84ff");

    const customized = updateQuickColorSlot(switched, 2, "#aa55ff");
    expect(customized.quickColors[2]).toBe("#aa55ff");
    expect(customized.activeColorHex).toBe("#aa55ff");
  });

  it("toggles open at the cursor and closes on a second B/right-click", () => {
    const initial = createScreenInkPaletteState();
    const opened = togglePaletteAt(initial, { x: 600, y: 400 }, SCREEN);
    expect(opened.open).toBe(true);
    expect(opened.anchor).toEqual({ x: 600, y: 400 });
    const closed = togglePaletteAt(opened, { x: 700, y: 500 }, SCREEN);
    expect(closed.open).toBe(false);
    expect(closed.anchor).toBeNull();
    expect(closed.color).toBe("red");
  });

  it("clamps the palette anchor inside the screen edges", () => {
    const screen = { width: 1920, height: 1080 };
    expect(clampPaletteAnchor({ x: 0, y: 0 }, screen)).toEqual({
      x: INK_PALETTE_MARGIN,
      y: INK_PALETTE_MARGIN,
    });
    expect(clampPaletteAnchor({ x: 5000, y: 5000 }, screen)).toEqual({
      x: screen.width - INK_PALETTE_PANEL_SIZE.width - INK_PALETTE_MARGIN,
      y: screen.height - INK_PALETTE_PANEL_SIZE.height - INK_PALETTE_MARGIN,
    });
    const opened = openPaletteAt(createScreenInkPaletteState(), { x: -100, y: 9999 }, screen);
    expect(opened.anchor).toEqual({
      x: INK_PALETTE_MARGIN,
      y: screen.height - INK_PALETTE_PANEL_SIZE.height - INK_PALETTE_MARGIN,
    });
  });

  it("auto-collapses after selecting a tool, color, width or clear action", () => {
    const opened = openPaletteAt(createScreenInkPaletteState(), { x: 300, y: 300 }, SCREEN);
    const eraser = selectInkTool(opened, "eraser");
    expect(eraser.tool).toBe("eraser");
    expect(eraser.open).toBe(false);
    expect(eraser.anchor).toBeNull();

    const labelTool = selectInkTool(opened, "label");
    expect(labelTool.tool).toBe("label");
    expect(labelTool.open).toBe(false);

    const colored = selectInkColor(opened, "blue");
    expect(colored.color).toBe("blue");
    expect(colored.open).toBe(false);

    const erasedAgain = openPaletteAt(eraser, { x: 300, y: 300 }, SCREEN);
    const recolored = selectInkColor(erasedAgain, "green");
    expect(recolored.tool).toBe("pen");
    expect(recolored.color).toBe("green");
    expect(recolored.open).toBe(false);

    const widened = selectInkWidth(openPaletteAt(eraser, { x: 300, y: 300 }, SCREEN), "highlighter");
    expect(widened.tool).toBe("pen");
    expect(widened.width).toBe("highlighter");
    expect(widened.open).toBe(false);

    const dismissed = dismissPaletteAfterAction(opened);
    expect(dismissed.open).toBe(false);
    expect(dismissed.tool).toBe("pen");
    expect(dismissed.color).toBe("red");
    const closed = createScreenInkPaletteState();
    expect(closePalette(closed)).toBe(closed);
  });

  it("recognises B and C keyboard shortcuts", () => {
    expect(isPaletteToggleKey("b")).toBe(true);
    expect(isPaletteToggleKey("B")).toBe(true);
    expect(isPaletteToggleKey("p")).toBe(false);
    expect(isClearInkKey("c")).toBe(true);
    expect(isClearInkKey("C")).toBe(true);
    expect(isClearInkKey("x")).toBe(false);
  });

  it("cycles mouse -> pen -> label -> eraser -> mouse with Ctrl+Arrow keys", () => {
    expect(INK_TOOLBAR_TOOL_ORDER).toEqual(["mouse", "pen", "label", "eraser"]);
    expect(stepInkToolbarTool("mouse", "next")).toBe("pen");
    expect(stepInkToolbarTool("pen", "next")).toBe("label");
    expect(stepInkToolbarTool("label", "next")).toBe("eraser");
    expect(stepInkToolbarTool("eraser", "next")).toBe("mouse");
    expect(stepInkToolbarTool("mouse", "prev")).toBe("eraser");
    expect(stepInkToolbarTool("eraser", "prev")).toBe("label");
    expect(stepInkToolbarTool("label", "prev")).toBe("pen");
    expect(stepInkToolbarTool("pen", "prev")).toBe("mouse");

    expect(resolveToolbarArrowDirection({ key: "ArrowRight", ctrlKey: true })).toBe("next");
    expect(resolveToolbarArrowDirection({ key: "ArrowDown", ctrlKey: true })).toBe("next");
    expect(resolveToolbarArrowDirection({ key: "ArrowLeft", ctrlKey: true })).toBe("prev");
    expect(resolveToolbarArrowDirection({ key: "ArrowUp", ctrlKey: true })).toBe("prev");
    expect(resolveToolbarArrowDirection({ key: "ArrowRight" })).toBeNull();
    expect(resolveToolbarArrowDirection({ key: "ArrowRight", ctrlKey: true, shiftKey: true })).toBeNull();
    expect(resolveToolbarArrowDirection({ key: "ArrowRight", ctrlKey: true, repeat: true })).toBeNull();
    expect(resolveToolbarArrowDirection({ key: "ArrowRight", ctrlKey: true, isComposing: true })).toBeNull();
  });
});

describe("matchesPaletteShortcut (configured cuaShortcuts.inkPalette)", () => {
  it("defaults to B for empty/invalid shortcut values like legacy 'ctrl z x'", async () => {
    const { matchesPaletteShortcut } = await import("./paletteState.js");
    expect(matchesPaletteShortcut({ key: "b" }, "B", false)).toBe(true);
    expect(matchesPaletteShortcut({ key: "B", shiftKey: true }, "B", false)).toBe(true);
    expect(matchesPaletteShortcut({ key: "b", ctrlKey: true }, "B", false)).toBe(false);
    expect(matchesPaletteShortcut({ key: "b" }, "ctrl z x", false)).toBe(true);
    expect(matchesPaletteShortcut({ key: "b" }, "ctrl+z+x", false)).toBe(true);
  });

  it("supports custom single letter or Ctrl+Shift modifier bindings", async () => {
    const { matchesPaletteShortcut } = await import("./paletteState.js");
    expect(matchesPaletteShortcut({ key: "p" }, "P", false)).toBe(true);
    expect(matchesPaletteShortcut({ key: "b" }, "P", false)).toBe(false);
    expect(matchesPaletteShortcut({ key: "b", ctrlKey: true, shiftKey: true }, "Ctrl+Shift+B", false)).toBe(true);
    expect(matchesPaletteShortcut({ key: "B", ctrlKey: true, shiftKey: true }, "Ctrl+Shift+B", false)).toBe(true);
    expect(matchesPaletteShortcut({ key: "b", ctrlKey: true }, "Ctrl+Shift+B", false)).toBe(false);
    expect(matchesPaletteShortcut({ key: "b", repeat: true }, "B", false)).toBe(false);
  });
});
