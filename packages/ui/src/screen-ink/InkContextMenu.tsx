import { useLayoutEffect, useRef, type ReactNode } from "react";
import {
  Eraser,
  Mouse,
  Palette,
  Pencil,
  Redo2,
  Snowflake,
  Trash2,
  Type,
  Undo2,
  Video,
} from "lucide-react";
import { cn } from "../components/lib/utils.js";
import type { InkToolbarTool, ScreenInkPaletteState } from "./paletteState.js";
import type { Point, Size } from "./types.js";

export interface InkContextMenuLabels {
  quickMenu: string;
  mouse: string;
  pen: string;
  label: string;
  eraser: string;
  colors: string;
  undo: string;
  redo: string;
  clear: string;
  freeze: string;
  live: string;
  detailedPalette: string;
}

export function InkContextMenu({
  anchor,
  viewport,
  labels,
  palette,
  frozen,
  canUndo,
  canRedo,
  canClear,
  onTool,
  onColor,
  onUndo,
  onRedo,
  onClear,
  onFreezeChange,
  onPalette,
  onDismiss,
}: {
  anchor: Point;
  viewport: Size;
  labels: InkContextMenuLabels;
  palette: ScreenInkPaletteState;
  frozen: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canClear: boolean;
  onTool(tool: InkToolbarTool): void;
  onColor(index: number): void;
  onUndo(): void;
  onRedo(): void;
  onClear(): void;
  onFreezeChange?: (freeze: boolean) => void;
  onPalette(): void;
  onDismiss(): void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const position = () => {
      const width = menu.offsetWidth || Math.min(232, viewport.width - 16);
      const height = menu.offsetHeight || Math.min(176, viewport.height - 16);
      const clamp = (point: number, available: number, size: number) => {
        const beside = point + 8;
        const flipped = beside + size <= available - 8 ? beside : point - size - 8;
        return Math.max(8, Math.min(available - size - 8, flipped));
      };
      menu.style.left = `${clamp(anchor.x, viewport.width, width)}px`;
      menu.style.top = `${clamp(anchor.y, viewport.height, height)}px`;
    };
    position();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    observer?.observe(menu);
    return () => observer?.disconnect();
  }, [anchor.x, anchor.y, viewport.height, viewport.width]);

  const choose = (action: () => void) => {
    onDismiss();
    action();
  };
  const button = (
    id: string,
    label: string,
    icon: ReactNode,
    action: () => void,
    disabled?: boolean,
    pressed?: boolean,
  ) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      data-testid={`screen-ink-menu-${id}`}
      className={cn(
        "inline-flex size-8 items-center justify-center rounded-md hover:bg-menu-hover disabled:opacity-40",
        pressed && "bg-accent",
      )}
      onClick={() => choose(action)}
    >
      {icon}
    </button>
  );
  const row = (id: string, name: string, icon: ReactNode, action: () => void) => (
    <button
      type="button"
      data-testid={`screen-ink-menu-${id}`}
      className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-start hover:bg-menu-hover"
      onClick={() => choose(action)}
    >
      {icon}
      <span>{name}</span>
    </button>
  );
  return (
    <div
      ref={menuRef}
      role="group"
      aria-label={labels.quickMenu}
      data-testid="screen-ink-context-menu"
      className="absolute z-50 w-58 max-w-[calc(100%-16px)] max-h-[calc(100%-16px)] overflow-auto rounded-xl border border-popover-border bg-menu p-1.5 text-ui-sm text-foreground shadow-xl"
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="grid grid-cols-4 justify-items-center">
        {button("mouse", labels.mouse, <Mouse size={16} />, () => onTool("mouse"))}
        {button(
          "pen",
          labels.pen,
          <Pencil size={16} />,
          () => onTool("pen"),
          false,
          palette.tool === "pen",
        )}
        {button(
          "label",
          `${labels.label} (T)`,
          <Type size={16} />,
          () => onTool("label"),
          false,
          palette.tool === "label",
        )}
        {button(
          "eraser",
          labels.eraser,
          <Eraser size={16} />,
          () => onTool("eraser"),
          false,
          palette.tool === "eraser",
        )}
      </div>
      <div
        role="group"
        aria-label={labels.colors}
        className="grid grid-cols-4 justify-items-center border-b border-border pb-1"
      >
        {palette.quickColors.map((color, index) =>
          button(
            `color-${index}`,
            `${labels.colors} ${index + 1}`,
            <span
              className="size-4 rounded-full border border-border"
              style={{ backgroundColor: color }}
            />,
            () => onColor(index),
            false,
            palette.activeSlotIndex === index,
          ),
        )}
      </div>
      <div className="grid grid-cols-3 justify-items-center">
        {button("undo", labels.undo, <Undo2 size={16} />, onUndo, !canUndo)}
        {button("redo", labels.redo, <Redo2 size={16} />, onRedo, !canRedo)}
        {button("clear", labels.clear, <Trash2 size={16} />, onClear, !canClear)}
      </div>
      {onFreezeChange
        ? row(
            "freeze",
            frozen ? labels.live : labels.freeze,
            frozen ? (
              <Video size={16} className="shrink-0" />
            ) : (
              <Snowflake size={16} className="shrink-0" />
            ),
            () => onFreezeChange(!frozen),
          )
        : null}
      {row(
        "palette",
        labels.detailedPalette,
        <Palette size={16} className="shrink-0" />,
        onPalette,
      )}
    </div>
  );
}
