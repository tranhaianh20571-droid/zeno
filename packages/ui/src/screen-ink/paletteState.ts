/**
 * 紧凑调色小面板状态机（工单 04 §2）：
 * - 画笔激活时按 B 或鼠标右键在光标旁弹出；再按一次收起；
 * - 选工具/颜色/粗细/清屏/撤销/重做后自动收起；
 * - 面板锚点夹在屏幕内，不遮挡屏幕外或溢出。
 */
import {
  DEFAULT_QUICK_INK_COLORS,
  clampInkBrushWidthPx,
  inkColorHex,
  inkWidthOption,
  normalizeHexColor,
  normalizeQuickInkColors,
  resolveInkColorId,
  resolveInkWidthId,
  type InkColorId,
  type InkWidthId,
} from "./palette.js";
import type { Point, Size } from "./types.js";

export type InkTool = "pen" | "label" | "eraser";
export type InkToolbarTool = "mouse" | InkTool;

export const INK_TOOLBAR_TOOL_ORDER: readonly InkToolbarTool[] = [
  "mouse",
  "pen",
  "label",
  "eraser",
];

/** Ctrl+方向键循环切换工具栏（包含鼠标穿透、画笔、文字旁注、橡皮）。 */
export function stepInkToolbarTool(
  current: InkToolbarTool,
  direction: "prev" | "next",
): InkToolbarTool {
  const index = INK_TOOLBAR_TOOL_ORDER.indexOf(current);
  const safeIndex = index >= 0 ? index : 0;
  const delta = direction === "next" ? 1 : -1;
  return INK_TOOLBAR_TOOL_ORDER[
    (safeIndex + delta + INK_TOOLBAR_TOOL_ORDER.length) % INK_TOOLBAR_TOOL_ORDER.length
  ]!;
}

/** 仅响应纯 Ctrl+方向键：→/↓ 下一项，←/↑ 上一项。 */
export function resolveToolbarArrowDirection(event: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}): "prev" | "next" | null {
  if (event.repeat || event.isComposing) return null;
  if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") return "next";
  if (event.key === "ArrowLeft" || event.key === "ArrowUp") return "prev";
  return null;
}

export interface ScreenInkPaletteState {
  open: boolean;
  /** 面板左上角（屏幕逻辑坐标），关闭时为 null */
  anchor: Point | null;
  tool: InkTool;
  color: InkColorId;
  /** 当前实际使用的画笔颜色 hex（支持 4 个自定义快捷色）。 */
  activeColorHex: string;
  /** 工具栏常驻的 4 个快捷色（hex）。 */
  quickColors: string[];
  /** 当前激活的快捷色槽位索引（0..3）。 */
  activeSlotIndex: number;
  width: InkWidthId;
  /** 连续可调画笔粗细（1–32px）。 */
  widthPx: number;
  /** 荧光笔半透明开关（0.35 opacity）。 */
  highlighter: boolean;
}

export const INK_PALETTE_PANEL_SIZE: Size = { width: 256, height: 300 };
export const INK_PALETTE_MARGIN = 8;

export function createScreenInkPaletteState(defaults?: {
  color?: string;
  width?: number;
  quickColors?: readonly string[] | null;
}): ScreenInkPaletteState {
  const quickColors = normalizeQuickInkColors(defaults?.quickColors);
  const activeColorHex = normalizeHexColor(defaults?.color, quickColors[0] ?? DEFAULT_QUICK_INK_COLORS[0]!);
  const matchedIndex = quickColors.findIndex((hex) => hex.toLowerCase() === activeColorHex.toLowerCase());
  const widthId = resolveInkWidthId(defaults?.width);
  const widthPx = clampInkBrushWidthPx(defaults?.width, inkWidthOption(widthId).size);
  return {
    open: false,
    anchor: null,
    tool: "pen",
    color: resolveInkColorId(activeColorHex),
    activeColorHex,
    quickColors,
    activeSlotIndex: matchedIndex >= 0 ? matchedIndex : 0,
    width: widthId,
    widthPx,
    highlighter: widthId === "highlighter",
  };
}

export function clampPaletteAnchor(
  anchor: Point,
  screen: Size,
  panelSize: Size = INK_PALETTE_PANEL_SIZE,
): Point {
  const maxX = Math.max(
    INK_PALETTE_MARGIN,
    screen.width - panelSize.width - INK_PALETTE_MARGIN,
  );
  const maxY = Math.max(
    INK_PALETTE_MARGIN,
    screen.height - panelSize.height - INK_PALETTE_MARGIN,
  );
  return {
    x: Math.min(Math.max(anchor.x, INK_PALETTE_MARGIN), maxX),
    y: Math.min(Math.max(anchor.y, INK_PALETTE_MARGIN), maxY),
  };
}

export function openPaletteAt(
  state: ScreenInkPaletteState,
  anchor: Point,
  screen: Size,
  panelSize: Size = INK_PALETTE_PANEL_SIZE,
): ScreenInkPaletteState {
  return { ...state, open: true, anchor: clampPaletteAnchor(anchor, screen, panelSize) };
}

export function closePalette(state: ScreenInkPaletteState): ScreenInkPaletteState {
  if (!state.open && state.anchor === null) return state;
  return { ...state, open: false, anchor: null };
}

/** B / 鼠标右键：关闭时在光标旁打开，已打开时收起。 */
export function togglePaletteAt(
  state: ScreenInkPaletteState,
  anchor: Point,
  screen: Size,
  panelSize: Size = INK_PALETTE_PANEL_SIZE,
): ScreenInkPaletteState {
  if (state.open) return closePalette(state);
  return openPaletteAt(state, anchor, screen, panelSize);
}

export function selectInkTool(
  state: ScreenInkPaletteState,
  tool: InkTool,
): ScreenInkPaletteState {
  return closePalette({ ...state, tool });
}

/** 选颜色：自动收起；若当前在橡皮擦则切回画笔，并同步更新 activeColorHex。 */
export function selectInkColor(
  state: ScreenInkPaletteState,
  color: InkColorId,
): ScreenInkPaletteState {
  const hex = inkColorHex(color);
  const nextQuick = [...state.quickColors];
  if (state.activeSlotIndex >= 0 && state.activeSlotIndex < nextQuick.length) {
    nextQuick[state.activeSlotIndex] = hex;
  }
  return closePalette({
    ...state,
    color,
    activeColorHex: hex,
    quickColors: nextQuick,
    tool: state.tool === "eraser" ? "pen" : state.tool,
  });
}

/** 点击工具栏上的 4 个快捷色之一：立即切换颜色并切回画笔（保持面板关闭）。 */
export function selectQuickColorSlot(
  state: ScreenInkPaletteState,
  slotIndex: number,
): ScreenInkPaletteState {
  const safeIndex = Math.min(Math.max(0, slotIndex), state.quickColors.length - 1);
  const hex = state.quickColors[safeIndex] ?? state.activeColorHex;
  return {
    ...state,
    activeSlotIndex: safeIndex,
    activeColorHex: hex,
    color: resolveInkColorId(hex),
    tool: state.tool === "eraser" ? "pen" : state.tool,
  };
}

/** 在右键面板中修改某个快捷色槽位的 hex 值并立即启用。 */
export function updateQuickColorSlot(
  state: ScreenInkPaletteState,
  slotIndex: number,
  rawHex: string,
): ScreenInkPaletteState {
  const safeIndex = Math.min(Math.max(0, slotIndex), state.quickColors.length - 1);
  const hex = normalizeHexColor(rawHex, state.quickColors[safeIndex] ?? state.activeColorHex);
  const quickColors = [...state.quickColors];
  quickColors[safeIndex] = hex;
  return {
    ...state,
    quickColors,
    activeSlotIndex: safeIndex,
    activeColorHex: hex,
    color: resolveInkColorId(hex),
    tool: state.tool === "eraser" ? "pen" : state.tool,
  };
}

/** 选粗细预设：自动收起；若当前在橡皮擦则切回画笔。 */
export function selectInkWidth(
  state: ScreenInkPaletteState,
  width: InkWidthId,
): ScreenInkPaletteState {
  return closePalette({
    ...state,
    width,
    widthPx: inkWidthOption(width).size,
    highlighter: width === "highlighter",
    tool: state.tool === "eraser" ? "pen" : state.tool,
  });
}

/** 连续滑杆细调画笔像素粗细（1–32px，不关闭面板）。 */
export function setInkBrushWidthPx(
  state: ScreenInkPaletteState,
  widthPx: number,
): ScreenInkPaletteState {
  const safePx = clampInkBrushWidthPx(widthPx, state.widthPx);
  return {
    ...state,
    widthPx: safePx,
    width: state.highlighter ? "highlighter" : resolveInkWidthId(safePx),
    tool: state.tool === "eraser" ? "pen" : state.tool,
  };
}

/** 切换荧光笔半透明效果（不关闭面板）。 */
export function setInkHighlighter(
  state: ScreenInkPaletteState,
  highlighter: boolean,
): ScreenInkPaletteState {
  return {
    ...state,
    highlighter,
    width: highlighter ? "highlighter" : resolveInkWidthId(state.widthPx),
    tool: state.tool === "eraser" ? "pen" : state.tool,
  };
}

/** 清屏 / 撤销 / 重做等动作后收起面板。 */
export function dismissPaletteAfterAction(
  state: ScreenInkPaletteState,
): ScreenInkPaletteState {
  return closePalette(state);
}

import { resolveCuaPaletteKeyMatch } from "@zcode/shared";

/** 旧签名保留：仅判断裸 B 键（新代码请使用 matchesPaletteShortcut 读取 cuaShortcuts.inkPalette）。 */
export function isPaletteToggleKey(key: string): boolean {
  return key === "b" || key === "B";
}

/**
 * 按当前配置的调色快捷键（cuaShortcuts.inkPalette）匹配键盘事件：
 * - 支持裸单键（如默认 B，大小写均可，忽略 Shift）与组合键（如 Ctrl+Shift+B、CmdOrCtrl+P）；
 * - 修饰键精确匹配（避免裸 B 被 Ctrl+B 误触），过滤长按 repeat 与输入法组合态；
 * - 非法配置（如历史遗留 "ctrl z x"）由 resolveCuaPaletteKeyMatch 自动回退默认 B。
 */
export function matchesPaletteShortcut(
  event: {
    key: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    repeat?: boolean;
    isComposing?: boolean;
  },
  shortcut?: string | null,
  isApple?: boolean,
): boolean {
  if (event.repeat || event.isComposing) return false;
  const spec = resolveCuaPaletteKeyMatch(shortcut ?? "B");
  const apple =
    isApple ??
    (typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent));
  const ctrl = event.ctrlKey === true;
  const meta = event.metaKey === true;
  const alt = event.altKey === true;
  const shift = event.shiftKey === true;
  if (alt) return false;
  if (spec.ctrl) {
    const primaryHit = apple ? meta && !ctrl : ctrl && !meta;
    if (!primaryHit || shift !== spec.shift) return false;
  } else {
    if (ctrl || meta) return false;
    // 裸单键：Shift 视为输入大写同一物理键；若配置 Shift+F1 等则要求 shift 一致
    if (spec.shift && !shift) return false;
  }
  return event.key.toLowerCase() === spec.key;
}

export function isClearInkKey(key: string): boolean {
  return key === "c" || key === "C";
}
