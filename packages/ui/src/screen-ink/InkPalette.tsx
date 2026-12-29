/**
 * 画笔右键调色与粗细面板（锚定在工具栏「画笔」按钮正下方）：
 * - 4 个可自定义快捷色槽位；
 * - 连续 2D HSV/RGB 饱和度-明度色板 + 色相（Hue）滑杆 + Hex 输入框（大范围自由调色）；
 * - 连续粗细滑杆（1–32px 进度条 + 实时预览圆点）与紧凑「荧光笔」开关。
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { cn } from "../components/lib/utils.js";
import {
  INK_BRUSH_WIDTH_MAX,
  INK_BRUSH_WIDTH_MIN,
  hexToHsv,
  hsvToHex,
  type HsvColor,
  type InkColorId,
  type InkWidthId,
} from "./palette.js";
import type { InkTool, ScreenInkPaletteState } from "./paletteState.js";

export interface InkPaletteLabels {
  ariaLabel: string;
  pen: string;
  label: string;
  eraser: string;
  clear: string;
  undo: string;
  redo: string;
  colors: string;
  widths: string;
  colorNames: Record<InkColorId, string>;
  widthNames: Record<InkWidthId, string>;
}

export type InkPaletteLabelsInput = Partial<
  Omit<InkPaletteLabels, "colorNames" | "widthNames">
> & {
  colorNames?: Partial<Record<InkColorId, string>>;
  widthNames?: Partial<Record<InkWidthId, string>>;
};

export const DEFAULT_INK_PALETTE_LABELS: InkPaletteLabels = {
  ariaLabel: "画笔工具",
  pen: "画笔",
  label: "标签",
  eraser: "橡皮擦",
  clear: "清屏",
  undo: "撤销",
  redo: "重做",
  colors: "颜色",
  widths: "粗细",
  colorNames: {
    red: "红",
    yellow: "黄",
    blue: "蓝",
    green: "绿",
    white: "白",
    black: "黑",
  },
  widthNames: {
    thin: "细",
    medium: "中",
    thick: "粗",
    highlighter: "荧光笔",
  },
};

export function resolveInkPaletteLabels(
  labels?: InkPaletteLabelsInput,
): InkPaletteLabels {
  return {
    ...DEFAULT_INK_PALETTE_LABELS,
    ...labels,
    colorNames: {
      ...DEFAULT_INK_PALETTE_LABELS.colorNames,
      ...labels?.colorNames,
    },
    widthNames: {
      ...DEFAULT_INK_PALETTE_LABELS.widthNames,
      ...labels?.widthNames,
    },
  };
}

export interface InkPaletteProps {
  state: ScreenInkPaletteState;
  labels?: InkPaletteLabelsInput;
  canUndo?: boolean;
  canRedo?: boolean;
  canClear?: boolean;
  onSelectTool?: (tool: InkTool) => void;
  onSelectColor?: (color: InkColorId) => void;
  onSelectQuickColor?: (slotIndex: number) => void;
  onUpdateQuickColor?: (slotIndex: number, hex: string) => void;
  onSelectWidth?: (width: InkWidthId) => void;
  onWidthPxChange?: (widthPx: number) => void;
  onHighlighterChange?: (highlighter: boolean) => void;
  onClear?: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  className?: string;
}

export function InkPalette({
  state,
  labels,
  onSelectQuickColor,
  onUpdateQuickColor,
  onWidthPxChange,
  onHighlighterChange,
  className,
}: InkPaletteProps) {
  const resolved = resolveInkPaletteLabels(labels);
  const isZh =
    typeof navigator !== "undefined" ? navigator.language.toLowerCase().startsWith("zh") : true;
  const activeHex = state.quickColors[state.activeSlotIndex] ?? state.activeColorHex;
  const [hsv, setHsv] = useState<HsvColor>(() => hexToHsv(activeHex));
  const [hexDraft, setHexDraft] = useState(activeHex);
  const svPlaneRef = useRef<HTMLDivElement | null>(null);
  const draggingSvRef = useRef(false);
  const lastExternalHexRef = useRef(activeHex);

  useEffect(() => {
    if (lastExternalHexRef.current.toLowerCase() === activeHex.toLowerCase()) return;
    lastExternalHexRef.current = activeHex;
    setHsv(hexToHsv(activeHex));
    setHexDraft(activeHex);
  }, [activeHex]);

  const commitHsv = useCallback(
    (next: HsvColor) => {
      setHsv(next);
      const hex = hsvToHex(next);
      lastExternalHexRef.current = hex;
      setHexDraft(hex);
      onUpdateQuickColor?.(state.activeSlotIndex, hex);
    },
    [onUpdateQuickColor, state.activeSlotIndex],
  );

  const updateSvFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const el = svPlaneRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const s = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const v = Math.min(1, Math.max(0, 1 - (clientY - rect.top) / rect.height));
      commitHsv({ h: hsv.h, s, v });
    },
    [commitHsv, hsv.h],
  );

  const handleSvPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    draggingSvRef.current = true;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    updateSvFromPointer(event.clientX, event.clientY);
  };

  const handleSvPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingSvRef.current) return;
    event.stopPropagation();
    updateSvFromPointer(event.clientX, event.clientY);
  };

  const handleSvPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingSvRef.current) return;
    draggingSvRef.current = false;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ignore
    }
  };

  if (!state.open || !state.anchor) return null;
  const hueHex = hsvToHex({ h: hsv.h, s: 1, v: 1 });
  const previewDotSize = Math.min(20, Math.max(3, state.widthPx));

  return (
    <div
      role="dialog"
      data-ink-chrome="true"
      aria-label={resolved.ariaLabel}
      data-testid="screen-ink-palette"
      className={cn(
        "absolute z-50 flex w-64 flex-col gap-2.5 rounded-xl border border-popover-border bg-popover p-3 text-popover-foreground shadow-lg",
        className,
      )}
      style={{ left: state.anchor.x, top: state.anchor.y }}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5" role="group" aria-label={resolved.colors}>
          {state.quickColors.slice(0, 4).map((hex, index) => {
            const active = state.activeSlotIndex === index;
            return (
              <button
                key={index}
                type="button"
                aria-label={isZh ? `编辑快捷色 ${index + 1}` : `Edit quick color ${index + 1}`}
                aria-pressed={active}
                data-testid={`screen-ink-palette-slot-${index}`}
                className={cn(
                  "size-6 shrink-0 cursor-pointer rounded-md border border-border transition-transform hover:scale-105",
                  active && "ring-2 ring-primary ring-offset-1 ring-offset-popover",
                )}
                style={{ backgroundColor: hex }}
                onClick={() => onSelectQuickColor?.(index)}
              />
            );
          })}
        </div>
        <input
          type="text"
          value={hexDraft}
          aria-label="Hex"
          data-testid="screen-ink-palette-hex-input"
          spellCheck={false}
          maxLength={7}
          className="h-6 w-20 rounded-md border border-input-border bg-input px-1.5 font-mono text-ui-xs text-foreground outline-none focus:border-input-border-focused"
          onChange={(event) => {
            const val = event.target.value;
            setHexDraft(val);
            if (/^#[0-9a-f]{6}$/i.test(val.trim())) {
              const normalized = val.trim().toLowerCase();
              lastExternalHexRef.current = normalized;
              setHsv(hexToHsv(normalized));
              onUpdateQuickColor?.(state.activeSlotIndex, normalized);
            }
          }}
        />
      </div>

      {/* 连续 2D 饱和度/明度色板（HSV 三原色自由取色） */}
      <div
        ref={svPlaneRef}
        data-testid="screen-ink-palette-sv-plane"
        onPointerDown={handleSvPointerDown}
        onPointerMove={handleSvPointerMove}
        onPointerUp={handleSvPointerUp}
        onPointerCancel={handleSvPointerUp}
        className="relative h-32 w-full cursor-crosshair touch-none overflow-hidden rounded-lg border border-border select-none"
        style={{
          backgroundImage: `linear-gradient(to top, #000000, rgba(0,0,0,0)), linear-gradient(to right, #ffffff, ${hueHex})`,
        }}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-sm ring-1 ring-black/40"
          style={{
            left: `${hsv.s * 100}%`,
            top: `${(1 - hsv.v) * 100}%`,
            backgroundColor: activeHex,
          }}
        />
      </div>

      {/* 色相滑杆（Hue 0–360°） */}
      <input
        type="range"
        min={0}
        max={360}
        step={1}
        value={Math.round(hsv.h)}
        aria-label={isZh ? "色相" : "Hue"}
        data-testid="screen-ink-palette-hue-slider"
        onChange={(event) => {
          const nextH = Number(event.target.value);
          commitHsv({ h: nextH, s: hsv.s, v: hsv.v });
        }}
        className="h-3 w-full cursor-pointer appearance-none rounded-full border border-border"
        style={{
          background:
            "linear-gradient(to right, #ff0000, #ffff00, #00ff00, #00ffff, #0000ff, #ff00ff, #ff0000)",
        }}
      />

      {/* 连续粗细滑杆 + 实时圆点预览 + 荧光笔开关 */}
      <div className="flex flex-col gap-1.5 border-t border-border pt-2">
        <div className="flex items-center justify-between text-ui-xs text-foreground-subtle">
          <span>{resolved.widths}</span>
          <div className="flex items-center gap-2">
            <span className="font-mono tabular-nums text-foreground">{state.widthPx}px</span>
            <button
              type="button"
              aria-pressed={state.highlighter}
              data-testid="screen-ink-palette-highlighter-toggle"
              className={cn(
                "cursor-pointer rounded-md border border-border px-1.5 py-0.5 text-ui-xs transition-colors hover:bg-hover",
                state.highlighter
                  ? "border-primary/50 bg-accent text-foreground"
                  : "text-foreground-subtle",
              )}
              onClick={() => onHighlighterChange?.(!state.highlighter)}
            >
              {resolved.widthNames.highlighter}
            </button>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex size-6 shrink-0 items-center justify-center">
            <span
              aria-hidden="true"
              className="block rounded-full border border-border/50"
              style={{
                width: previewDotSize,
                height: previewDotSize,
                backgroundColor: activeHex,
                opacity: state.highlighter ? 0.35 : 1,
              }}
            />
          </div>
          <input
            type="range"
            min={INK_BRUSH_WIDTH_MIN}
            max={INK_BRUSH_WIDTH_MAX}
            step={1}
            value={state.widthPx}
            aria-label={resolved.widths}
            data-testid="screen-ink-palette-width-slider"
            onChange={(event) => onWidthPxChange?.(Number(event.target.value))}
            className="h-2 min-w-0 flex-1 cursor-pointer accent-primary"
          />
        </div>
      </div>
    </div>
  );
}
