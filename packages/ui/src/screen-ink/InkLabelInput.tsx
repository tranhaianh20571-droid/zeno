import { useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

/**
 * 旁注气泡的紧凑输入框（新建与双击编辑共用）。
 * Enter 固定/保存，Escape 取消，点击画布空白处也会先提交；键盘事件不冒泡到画布快捷键。
 *
 * Bug 根因：此前使用 onBlur 立即提交。中文输入法候选窗口弹出/透明窗焦点切换都会触发 blur，
 * 导致输入框刚出现（或刚开始打拼音）就被关闭，在屏幕中间完全无法打字。
 * 修复：不再因 blur 自动销毁；仅在 Enter / 点画布别处 / 点击 ✓ 时提交，Esc 或 × 取消；
 * 同时支持 width/height 与四角缩放手柄，满足用户自由拉伸输入框的需求。
 */
export interface InkLabelInputProps {
  x: number;
  y: number;
  width?: number;
  height?: number;
  text: string;
  ariaLabel: string;
  placeholder?: string;
  testId: string;
  onChange: (text: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  onResizePointerDown?: (
    corner: "nw" | "ne" | "sw" | "se",
    event: ReactPointerEvent<HTMLSpanElement>,
  ) => void;
}

export function InkLabelInput({
  x,
  y,
  width,
  height,
  text,
  ariaLabel,
  placeholder,
  testId,
  onChange,
  onCommit,
  onCancel,
  onResizePointerDown,
}: InkLabelInputProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    // 延到当前 pointerup 事件循环之后再聚焦，避免本次鼠标点击把焦点又抢走
    const timer = window.setTimeout(() => {
      inputRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const corners = [
    { key: "nw" as const, pos: "left-0 top-0 -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize" },
    { key: "ne" as const, pos: "right-0 top-0 translate-x-1/2 -translate-y-1/2 cursor-nesw-resize" },
    { key: "sw" as const, pos: "bottom-0 left-0 -translate-x-1/2 translate-y-1/2 cursor-nesw-resize" },
    { key: "se" as const, pos: "bottom-0 right-0 translate-x-1/2 translate-y-1/2 cursor-nwse-resize" },
  ];

  return (
    <div
      data-ink-chrome="true"
      className="absolute z-40 flex items-center gap-1 rounded-lg border border-popover-border bg-popover p-1 shadow-md"
      style={{
        left: x,
        top: y,
        width: width ?? 240,
        minHeight: height ?? 36,
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <input
        ref={inputRef}
        type="text"
        value={text}
        placeholder={placeholder}
        aria-label={ariaLabel}
        data-testid={testId}
        className="min-w-0 flex-1 rounded bg-input px-2 py-1 text-ui-base text-foreground outline-none placeholder:text-foreground-subtlest"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") {
            event.preventDefault();
            onCommit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          }
        }}
      />
      <button
        type="button"
        aria-label="确认"
        title="确认"
        data-testid={`${testId}-commit`}
        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ui-xs text-foreground hover:bg-hover"
        onClick={onCommit}
      >
        ✓
      </button>
      <button
        type="button"
        aria-label="取消"
        title="取消"
        data-testid={`${testId}-cancel`}
        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ui-xs text-foreground-subtle hover:bg-hover"
        onClick={onCancel}
      >
        ×
      </button>
      {onResizePointerDown
        ? corners.map((corner) => (
            <span
              key={corner.key}
              data-testid={`${testId}-resize-${corner.key}`}
              aria-hidden="true"
              className={`absolute size-3 rounded-sm border border-popover-border bg-accent ${corner.pos}`}
              onPointerDown={(event) => onResizePointerDown(corner.key, event)}
            />
          ))
        : null}
    </div>
  );
}
