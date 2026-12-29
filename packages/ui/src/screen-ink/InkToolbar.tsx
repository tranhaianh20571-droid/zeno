/**
 * 单屏画笔左上角工具条（纯展示）：画笔 / 标签 / 橡皮擦 / 撤销 / 重做 / 清屏 / 关闭。
 * 图标按钮均带 aria-label 与 title，文案由 labels 注入（不直接依赖 i18n locale 文件）。
 */
import { Eraser, GripVertical, Mouse, MousePointerClick, Pencil, Redo2, Trash2, Type, Undo2, X } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactNode, PointerEvent as ReactPointerEvent } from "react";
import { cn } from "../components/lib/utils.js";
import type { InkTool } from "./paletteState.js";

export interface InkToolbarLabels {
  pen: string;
  label: string;
  eraser: string;
  clear: string;
  undo: string;
  redo: string;
  close: string;
  toolbarAriaLabel: string;
  /** 鼠标穿透按钮文案（开启后点击直达屏幕） */
  mousePassThrough?: string;
  /** 退出鼠标穿透（恢复画笔）文案 */
  mouseRestoreDraw?: string;
}

export interface InkToolbarProps {
  tool: InkTool;
  labels: InkToolbarLabels;
  canUndo: boolean;
  canRedo: boolean;
  canClear: boolean;
  onSelectTool: (tool: InkTool) => void;
  onUndo: () => void;
  onRedo: () => void;
  onClear: () => void;
  onClose: () => void;
  /** 工具栏左上角偏移（屏幕逻辑坐标），未传入时固定在左上角默认位置 */
  position?: { x: number; y: number } | null;
  onDragPointerDown?: (event: ReactPointerEvent<HTMLElement>) => void;
  /** 当前是否处于鼠标穿透态 */
  mousePassThroughActive?: boolean;
  onToggleMousePassThrough?: () => void;
  /** 工具栏常驻的 4 个快捷色（hex）与当前激活索引 */
  quickColors?: readonly string[];
  activeColorIndex?: number;
  activeColorHex?: string;
  onSelectQuickColor?: (slotIndex: number) => void;
  /** 右键点击「画笔」按钮时打开锚定在按钮下方的调色与粗细面板 */
  onPenContextMenu?: (anchorRect: { left: number; bottom: number }) => void;
}

const TOOL_BUTTON_CLASS =
  "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-foreground transition-colors hover:bg-hover active:scale-95 disabled:pointer-events-none disabled:opacity-40";
const ACTIVE_TOOL_CLASS = "bg-accent text-foreground";

export function InkToolbar({
  tool,
  labels,
  canUndo,
  canRedo,
  canClear,
  onSelectTool,
  onUndo,
  onRedo,
  onClear,
  onClose,
  position,
  onDragPointerDown,
  mousePassThroughActive = false,
  onToggleMousePassThrough,
  quickColors,
  activeColorIndex = 0,
  activeColorHex,
  onSelectQuickColor,
  onPenContextMenu,
}: InkToolbarProps) {
  const isZh =
    typeof navigator !== "undefined" ? navigator.language.toLowerCase().startsWith("zh") : true;
  const passThroughText =
    labels.mousePassThrough ??
    (isZh
      ? "鼠标点击屏幕（与画笔互斥；点工具栏按钮或按 Esc 切回）"
      : "Click through to screen (Esc or pick a tool to switch back)");
  const restoreText =
    labels.mouseRestoreDraw ??
    (isZh ? "切回画笔工具（当前为鼠标点击屏幕模式）" : "Back to drawing tool (mouse click mode active)");
  const toolButton = (
    target: InkTool,
    icon: ReactNode,
    text: string,
    extra?: { onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void },
  ) => (
    <button
      key={target}
      type="button"
      aria-label={text}
      title={text}
      aria-pressed={!mousePassThroughActive && tool === target}
      data-tool={target}
      className={cn(
        TOOL_BUTTON_CLASS,
        !mousePassThroughActive && tool === target && ACTIVE_TOOL_CLASS,
      )}
      onClick={() => onSelectTool(target)}
      onContextMenu={extra?.onContextMenu}
    >
      {icon}
    </button>
  );

  return (
    <div
      role="toolbar"
      aria-label={labels.toolbarAriaLabel}
      data-ink-chrome="true"
      style={position ? { left: position.x, top: position.y } : undefined}
      className={cn(
        "z-40 flex items-center gap-1.5 rounded-xl border border-popover-border bg-popover p-1.5 text-popover-foreground shadow-md",
        position ? "absolute" : "absolute top-3 left-3",
      )}
      onPointerDown={(event) => {
        // 按钮周围缝隙绝不触发拖动（避免点按钮滑到边缘把工具栏拖走）；只允许专用拖动柄/分隔线拖动
        const target = event.target as Element | null;
        if (target?.closest("button")) return;
        if (target?.closest("[data-slot='separator']") || target === event.currentTarget) {
          onDragPointerDown?.(event);
        }
      }}
    >
      {onDragPointerDown ? (
        <span
          data-testid="screen-ink-toolbar-drag"
          title={labels.toolbarAriaLabel}
          className="inline-flex size-7 cursor-grab items-center justify-center rounded text-foreground-subtle hover:bg-hover active:cursor-grabbing"
          onPointerDown={onDragPointerDown}
        >
          <GripVertical className="size-3.5" aria-hidden="true" />
        </span>
      ) : null}
      {onToggleMousePassThrough ? (
        <button
          type="button"
          aria-label={mousePassThroughActive ? restoreText : passThroughText}
          title={mousePassThroughActive ? restoreText : passThroughText}
          aria-pressed={mousePassThroughActive}
          data-tool="mouse"
          data-testid="screen-ink-mouse-pass-through"
          className={cn(TOOL_BUTTON_CLASS, mousePassThroughActive && ACTIVE_TOOL_CLASS)}
          onClick={onToggleMousePassThrough}
        >
          {mousePassThroughActive ? (
            <MousePointerClick className="size-4" aria-hidden="true" />
          ) : (
            <Mouse className="size-4" aria-hidden="true" />
          )}
        </button>
      ) : null}
      {toolButton(
        "pen",
        <span className="relative inline-flex items-center justify-center">
          <Pencil className="size-4" aria-hidden="true" />
          {activeColorHex ? (
            <span
              aria-hidden="true"
              className="absolute -right-1 -bottom-1 size-2 rounded-full border border-popover"
              style={{ backgroundColor: activeColorHex }}
            />
          ) : null}
        </span>,
        isZh ? `${labels.pen}（右键调色与粗细）` : `${labels.pen} (right-click for color & width)`,
        onPenContextMenu
          ? {
              onContextMenu: (event) => {
                event.preventDefault();
                event.stopPropagation();
                const rect = event.currentTarget.getBoundingClientRect();
                onPenContextMenu({ left: rect.left, bottom: rect.bottom });
              },
            }
          : undefined,
      )}
      {quickColors && quickColors.length > 0 && onSelectQuickColor ? (
        <div
          className="flex items-center gap-1 px-0.5"
          role="group"
          aria-label={isZh ? "快捷颜色" : "Quick colors"}
          data-testid="screen-ink-quick-colors"
        >
          {quickColors.slice(0, 4).map((hex, index) => {
            const isSelected = !mousePassThroughActive && activeColorIndex === index;
            return (
              <button
                key={index}
                type="button"
                aria-label={isZh ? `快捷色 ${index + 1}` : `Quick color ${index + 1}`}
                title={isZh ? `快捷色 ${index + 1}（右键画笔修改）` : `Quick color ${index + 1} (right-click pen to edit)`}
                aria-pressed={isSelected}
                data-testid={`screen-ink-quick-color-${index}`}
                className={cn(
                  "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-hover",
                  isSelected && "bg-accent",
                )}
                onClick={() => onSelectQuickColor(index)}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-4 rounded-full border border-border",
                    isSelected && "ring-2 ring-primary ring-offset-1 ring-offset-popover",
                  )}
                  style={{ backgroundColor: hex }}
                />
              </button>
            );
          })}
        </div>
      ) : null}
      {toolButton("label", <Type className="size-4" aria-hidden="true" />, labels.label)}
      {toolButton(
        "eraser",
        <Eraser className="size-4" aria-hidden="true" />,
        labels.eraser,
      )}
      <span data-slot="separator" className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />
      <button
        type="button"
        aria-label={labels.undo}
        title={labels.undo}
        disabled={!canUndo}
        className={TOOL_BUTTON_CLASS}
        onClick={onUndo}
      >
        <Undo2 className="size-4" aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label={labels.redo}
        title={labels.redo}
        disabled={!canRedo}
        className={TOOL_BUTTON_CLASS}
        onClick={onRedo}
      >
        <Redo2 className="size-4" aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label={labels.clear}
        title={labels.clear}
        disabled={!canClear}
        className={TOOL_BUTTON_CLASS}
        onClick={onClear}
      >
        <Trash2 className="size-4" aria-hidden="true" />
      </button>
      <span data-slot="separator" className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />
      <button
        type="button"
        aria-label={labels.close}
        title={labels.close}
        className={TOOL_BUTTON_CLASS}
        onClick={onClose}
      >
        <X className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}
