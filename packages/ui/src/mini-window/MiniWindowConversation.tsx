/**
 * 小浮窗流式对话区（纯展示）：
 * - 支持文本/Markdown、单/多图内联、精简工具卡片；
 * - 用户靠近底部时自动跟随流式滚动；用户向上翻阅时不打断；
 * - 320px 窄宽自适应（min-w-0、flex-wrap、max-w 百分比气泡）。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Loader2 } from "lucide-react";
import { isImageGenerationToolName } from "../ToolCallBlocks/renderers/generate-image-helpers.js";
import { cn } from "../components/lib/utils.js";
import { MiniWindowGeneratedImageCard } from "./MiniWindowGeneratedImageCard.js";
import { MiniWindowImageGallery } from "./MiniWindowImageGallery.js";
import { MiniWindowMarkdown } from "./MiniWindowMarkdown.js";
import { MiniWindowToolCard } from "./MiniWindowToolCard.js";
import { segmentMiniWindowMessageParts } from "./miniWindowContentModel.js";
import type {
  MiniWindowAttachmentReader,
  MiniWindowLabels,
  MiniWindowMessageItem,
} from "./types.js";

export interface MiniWindowConversationProps {
  readonly messages: readonly MiniWindowMessageItem[];
  readonly isStreaming?: boolean;
  readonly workingStartedAt?: number | null;
  readonly isConnected?: boolean;
  readonly emptyStateHint?: string;
  readonly labels: MiniWindowLabels;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly workspacePath?: string;
  readonly workspaceIdentity?: string;
  readonly sessionId?: string;
  readonly readAttachment?: MiniWindowAttachmentReader;
  readonly onDragWindow?: (payload: {
    phase: "start" | "move" | "end";
    dx?: number;
    dy?: number;
  }) => void;
}

const NEAR_BOTTOM_THRESHOLD_PX = 64;
const BLANK_DRAG_THRESHOLD_PX = 3;
const BLANK_DRAG_EXCLUDED_SELECTOR = [
  '[data-testid="mini-window-composer"]',
  '[data-testid="mini-window-top-bar"]',
  '[data-testid^="mini-window-resize-"]',
  '[data-testid="mini-window-root-confirm"]',
  '[data-testid="mini-window-image-lightbox"]',
  '[data-testid="mini-window-tool-card"]',
  '[data-testid="mini-window-image-gallery"]',
  '[data-testid="mini-window-generate-image-card"]',
  '[data-testid="mini-window-gen-ui-card"]',
  '[role="dialog"]',
  '[role="menu"]',
  "[data-radix-popper-content-wrapper]",
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "pre",
  "img",
  "iframe",
  "video",
  "audio",
  '[role="button"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[contenteditable="true"]',
].join(", ");

/**
 * 判定鼠标坐标是否真正落在可见字符字形上（用于保留框选复制文字，同时让文本右侧/下方大片空白可拖动窗口）。
 * 不能仅靠 CSS `app-region: drag`，因为块级 Markdown 元素占满整行宽度且与滚动条/文本选择冲突。
 */
function isPointOnRenderedText(clientX: number, clientY: number): boolean {
  if (typeof document === "undefined") return false;
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  } else if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  }
  if (!node || node.nodeType !== Node.TEXT_NODE || !node.textContent) return false;
  const text = node.textContent;
  const probe = document.createRange();
  const indices: number[] = [];
  if (offset < text.length) indices.push(offset);
  if (offset > 0) indices.push(offset - 1);
  for (const i of indices) {
    if (!text.slice(i, i + 1).trim()) continue;
    probe.setStart(node, i);
    probe.setEnd(node, i + 1);
    const rects = probe.getClientRects();
    for (let r = 0; r < rects.length; r += 1) {
      const rect = rects[r]!;
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        clientX >= rect.left - 3 &&
        clientX <= rect.right + 3 &&
        clientY >= rect.top - 2 &&
        clientY <= rect.bottom + 2
      ) {
        return true;
      }
    }
  }
  return false;
}

const MiniWindowMessageRow = memo(function MiniWindowMessageRow({
  message,
  labels,
  onOpenExternalUrl,
  workspacePath,
  workspaceIdentity,
  sessionId,
  readAttachment,
}: {
  readonly message: MiniWindowMessageItem;
  readonly labels: MiniWindowLabels;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly workspacePath?: string;
  readonly workspaceIdentity?: string;
  readonly sessionId?: string;
  readonly readAttachment?: MiniWindowAttachmentReader;
}) {
  const segments = useMemo(() => segmentMiniWindowMessageParts(message), [message]);
  const isUser = message.role === "user";
  const isSystem = message.role === "system";

  if (isSystem) {
    return (
      <div
        data-testid="mini-window-system-message"
        data-message-id={message.id}
        className="my-1 text-center text-ui-xs text-foreground-subtlest"
      >
        {message.content ?? ""}
      </div>
    );
  }

  const hasContent = segments.length > 0;

  return (
    <article
      data-testid={`mini-window-message-${message.role}`}
      data-message-id={message.id}
      className={cn("flex w-full min-w-0 flex-col", isUser ? "items-end" : "items-start")}
    >
      <div
        className={cn(
          "min-w-0 break-words",
          isUser
            ? "max-w-[88%] rounded-xl bg-user-message-bubble px-2.5 py-1.5 text-ui-caption text-foreground [app-region:no-drag]"
            : "w-full text-foreground",
        )}
      >
        {segments.map((segment) => {
          if (segment.kind === "text") {
            if (isUser) {
              return (
                <p
                  key={segment.key}
                  className="whitespace-pre-wrap break-words leading-relaxed"
                >
                  {segment.text}
                </p>
              );
            }
            return (
              <MiniWindowMarkdown
                key={segment.key}
                text={segment.text}
                streaming={message.streaming === true && segment === segments.at(-1)}
                onOpenExternalUrl={onOpenExternalUrl}
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
                sessionId={sessionId}
                messageKey={`${message.id}:${segment.key}`}
                readAttachment={readAttachment}
              />
            );
          }
          if (segment.kind === "images") {
            return (
              <MiniWindowImageGallery
                key={segment.key}
                images={segment.images}
                labels={labels}
                sessionId={sessionId}
                readAttachment={readAttachment}
              />
            );
          }
          if (isImageGenerationToolName(segment.tool.toolName) && segment.tool.imageGen) {
            return (
              <MiniWindowGeneratedImageCard
                key={segment.key}
                tool={segment.tool}
                labels={labels}
              />
            );
          }
          return (
            <MiniWindowToolCard key={segment.key} tool={segment.tool} labels={labels} />
          );
        })}

        {!isUser && message.streaming && !hasContent ? (
          <div
            className="flex items-center gap-1.5 py-1 text-ui-caption text-foreground-subtle"
            data-testid="mini-window-message-streaming-placeholder"
          >
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            <span>{labels.thinkingLabel}</span>
          </div>
        ) : null}
      </div>
    </article>
  );
});

export function MiniWindowConversation({
  messages,
  isStreaming = false,
  workingStartedAt = null,
  isConnected = true,
  emptyStateHint,
  labels,
  onOpenExternalUrl,
  workspacePath,
  workspaceIdentity,
  sessionId,
  readAttachment,
  onDragWindow,
}: MiniWindowConversationProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const onDragWindowRef = useRef(onDragWindow);
  onDragWindowRef.current = onDragWindow;
  const lastMessage = messages.at(-1);
  const streamingActive = isStreaming || lastMessage?.streaming === true;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => () => {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
  }, []);

  const handleBlankPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !onDragWindowRef.current) return;
    const rawTarget = event.target;
    const targetEl =
      rawTarget instanceof Element
        ? rawTarget
        : rawTarget instanceof Node
          ? rawTarget.parentElement
          : null;
    if (!targetEl) return;
    if (targetEl.closest(BLANK_DRAG_EXCLUDED_SELECTOR)) return;
    const scrollEl = scrollRef.current;
    if (scrollEl) {
      const rect = scrollEl.getBoundingClientRect();
      // 避让原生垂直/水平滚动条滑块与轨道
      if (event.clientX >= rect.left + scrollEl.clientWidth) return;
      if (event.clientY >= rect.top + scrollEl.clientHeight) return;
    }
    if (isPointOnRenderedText(event.clientX, event.clientY)) return;

    // 阻止 Chromium 在拖拽空白区时自动框选邻近文本行
    event.preventDefault();
    dragCleanupRef.current?.();

    const startScreenX = event.screenX;
    const startScreenY = event.screenY;
    const pointerId = event.pointerId;
    let started = false;
    let rafId: number | null = null;
    let latestDx = 0;
    let latestDy = 0;

    const flushMove = () => {
      rafId = null;
      if (!started) return;
      onDragWindowRef.current?.({ phase: "move", dx: latestDx, dy: latestDy });
    };

    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (started) {
        started = false;
        onDragWindowRef.current?.({ phase: "end" });
      }
      dragCleanupRef.current = null;
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const dx = moveEvent.screenX - startScreenX;
      const dy = moveEvent.screenY - startScreenY;
      if (!started) {
        if (Math.hypot(dx, dy) < BLANK_DRAG_THRESHOLD_PX) return;
        started = true;
        onDragWindowRef.current?.({ phase: "start" });
      }
      latestDx = dx;
      latestDy = dy;
      if (rafId === null) {
        rafId = window.requestAnimationFrame(flushMove);
      }
    };

    const onUp = (upEvent: Event) => {
      if (upEvent instanceof PointerEvent && upEvent.pointerId !== pointerId) return;
      finish();
    };

    dragCleanupRef.current = finish;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("blur", onUp);
  }, []);

  useEffect(() => {
    if (!streamingActive || workingStartedAt == null) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [streamingActive, workingStartedAt]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !stickToBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [messages, isStreaming, lastMessage?.content, lastMessage?.parts]);

  const elapsedSeconds =
    workingStartedAt != null ? Math.max(0, Math.floor((nowMs - workingStartedAt) / 1000)) : null;

  return (
    <div
      ref={scrollRef}
      role="log"
      aria-live="polite"
      aria-busy={streamingActive}
      aria-label={labels.conversationLogLabel}
      data-testid="mini-window-conversation"
      onPointerDown={handleBlankPointerDown}
      onScroll={() => {
        const element = scrollRef.current;
        if (!element) return;
        const distanceFromBottom =
          element.scrollHeight - element.scrollTop - element.clientHeight;
        stickToBottomRef.current = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
      }}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto [app-region:no-drag]"
    >
      {/* 保持 no-drag 让 Electron 正常派发 pointer 事件与原生滚动条拖拽，空白区由字形命中检测驱动窗口拖动 */}
      <div
        data-testid="mini-window-conversation-canvas"
        className="flex min-h-full w-full min-w-0 flex-col gap-3 px-3 py-3 [app-region:no-drag]"
      >
        {!isConnected ? (
          <div
            data-testid="mini-window-connection-banner"
            className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-center text-ui-xs text-foreground-subtle"
          >
            {labels.connectionBannerLabel}
          </div>
        ) : null}

        {messages.length === 0 ? (
          <div
            data-testid="mini-window-empty-state"
            className="my-auto flex flex-col items-center gap-1.5 px-2 text-center"
          >
            <p className="text-ui-base font-medium text-foreground">{labels.emptyConversationTitle}</p>
            <p className="text-ui-caption leading-relaxed text-foreground-subtle">
              {emptyStateHint ?? labels.emptyConversationHint}
            </p>
          </div>
        ) : (
          messages.map((message) => (
            <MiniWindowMessageRow
              key={message.id}
              message={message}
              labels={labels}
              onOpenExternalUrl={onOpenExternalUrl}
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              sessionId={sessionId}
              readAttachment={readAttachment}
            />
          ))
        )}

        {streamingActive ? (
          <div
            className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle"
            data-testid="mini-window-streaming-indicator"
          >
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            <span>
              {elapsedSeconds !== null
                ? labels.workingForLabel(elapsedSeconds)
                : labels.streamingIndicatorLabel}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
