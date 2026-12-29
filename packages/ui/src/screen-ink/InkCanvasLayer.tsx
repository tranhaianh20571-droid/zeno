/**
 * 单屏画笔的 SVG 墨迹/旁注图层（纯展示，由 ScreenInkCanvas 传入几何与事件）。
 * 墨迹使用 perfect-freehand 轮廓填充；旁注气泡显示 #编号角标、颜色描边、原文与删除角标。
 */
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { contrastTextColor } from "./composite.js";
import {
  labelLayout,
  MAX_LABEL_MAX_TEXT_WIDTH,
  MIN_LABEL_MAX_TEXT_WIDTH,
} from "./labelLayout.js";
import { isInkLabel, type InkItem, type InkLabel, type InkStroke, type Size } from "./types.js";

const DEFAULT_FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", sans-serif';

export interface RenderedInkStroke {
  stroke: InkStroke;
  path: string;
}

export interface InkCanvasLayerProps {
  screen: Size;
  items: readonly InkItem[];
  renderedStrokes: readonly RenderedInkStroke[];
  draftStroke: InkStroke | null;
  draftPath: string;
  selectedLabelId: string | null;
  deleteLabelTitle: string;
  /** 抓底图前隐藏工具条时，同时隐藏删除角标与无障碍树 */
  hidden?: boolean;
  onLabelPointerDown: (
    event: ReactPointerEvent<SVGGElement>,
    label: InkLabel,
  ) => void;
  onLabelDoubleClick: (event: ReactMouseEvent<SVGGElement>, label: InkLabel) => void;
  onDeleteLabel: (label: InkLabel) => void;
  onResizeHandlePointerDown: (
    event: ReactPointerEvent<SVGRectElement>,
    label: InkLabel,
  ) => void;
}

export function InkCanvasLayer({
  screen,
  items,
  renderedStrokes,
  draftStroke,
  draftPath,
  selectedLabelId,
  deleteLabelTitle,
  hidden = false,
  onLabelPointerDown,
  onLabelDoubleClick,
  onDeleteLabel,
  onResizeHandlePointerDown,
}: InkCanvasLayerProps) {
  return (
    <svg
      className="pointer-events-none absolute inset-0 h-full w-full"
      viewBox={`0 0 ${screen.width} ${screen.height}`}
      preserveAspectRatio="none"
      aria-hidden={hidden ? "true" : undefined}
    >
      {renderedStrokes.map(({ stroke, path }) => (
        <path
          key={stroke.id}
          d={path}
          fill={stroke.color}
          fillOpacity={stroke.opacity}
          stroke="none"
        />
      ))}
      {draftStroke && draftPath ? (
        <path
          d={draftPath}
          fill={draftStroke.color}
          fillOpacity={draftStroke.opacity}
          stroke="none"
        />
      ) : null}
      {items.filter(isInkLabel).map((label) => {
        const layout = labelLayout(label);
        const badgeX = label.x + layout.paddingX;
        const badgeY =
          label.y +
          layout.paddingY +
          (layout.contentHeight - layout.badgeHeight) / 2;
        const textX = badgeX + layout.badgeWidth + layout.badgeGap;
        const textTop =
          label.y +
          layout.paddingY +
          (layout.contentHeight - layout.textBlockHeight) / 2;
        const selected = selectedLabelId === label.id;
        return (
          <g
            key={label.id}
            data-label-id={label.id}
            data-ink-chrome="true"
            className="pointer-events-auto cursor-move"
            onPointerDown={(event) => onLabelPointerDown(event, label)}
            onDoubleClick={(event) => onLabelDoubleClick(event, label)}
          >
            <rect
              x={label.x}
              y={label.y}
              width={layout.width}
              height={layout.height}
              rx={10}
              fill="rgba(17, 17, 17, 0.9)"
              stroke={label.color}
              strokeWidth={1.5}
            />
            <rect
              x={badgeX}
              y={badgeY}
              width={layout.badgeWidth}
              height={layout.badgeHeight}
              rx={layout.badgeHeight / 2}
              fill={label.color}
            />
            <text
              x={badgeX + layout.badgeWidth / 2}
              y={badgeY + layout.badgeHeight / 2}
              fill={contrastTextColor(label.color)}
              fontSize={layout.badgeFontSize}
              fontWeight={600}
              textAnchor="middle"
              dominantBaseline="central"
              style={{ fontFamily: DEFAULT_FONT_FAMILY }}
            >
              {layout.badgeText}
            </text>
            {layout.lines.map((line, index) => (
              <text
                key={`${label.id}-line-${index}`}
                x={textX}
                y={textTop + index * layout.lineHeight + layout.lineHeight / 2}
                fill="#ffffff"
                fontSize={layout.fontSize}
                textAnchor="start"
                dominantBaseline="central"
                style={{ fontFamily: DEFAULT_FONT_FAMILY }}
              >
                {line}
              </text>
            ))}
            {selected &&
            !hidden &&
            (label.maxTextWidth ?? MAX_LABEL_MAX_TEXT_WIDTH) >
              MIN_LABEL_MAX_TEXT_WIDTH ? (
              <rect
                data-testid="screen-ink-label-resize"
                x={label.x + layout.width - 10}
                y={label.y + layout.height - 10}
                width={14}
                height={14}
                rx={3}
                fill="#111111"
                stroke={label.color}
                strokeWidth={1.5}
                className="pointer-events-auto cursor-nwse-resize"
                onPointerDown={(event) => onResizeHandlePointerDown(event, label)}
                onDoubleClick={(event) => event.stopPropagation()}
              />
            ) : null}
            {selected && !hidden ? (
              <g
                data-testid="screen-ink-label-delete"
                className="pointer-events-auto cursor-pointer"
                onPointerDown={(event) => {
                  event.stopPropagation();
                  event.preventDefault();
                  onDeleteLabel(label);
                }}
                onDoubleClick={(event) => event.stopPropagation()}
              >
                <circle
                  cx={label.x + layout.width}
                  cy={label.y}
                  r={9}
                  fill="#111111"
                  stroke="#ffffff"
                  strokeWidth={1.5}
                />
                <text
                  x={label.x + layout.width}
                  y={label.y}
                  fill="#ffffff"
                  fontSize={13}
                  textAnchor="middle"
                  dominantBaseline="central"
                >
                  ×
                </text>
                <title>{deleteLabelTitle}</title>
              </g>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}
