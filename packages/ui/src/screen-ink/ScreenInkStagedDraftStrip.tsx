/**
 * 主窗与小浮屏共用的画笔暂存草稿订阅 hook 与缩略图条组件。
 * 唯一真相源位于 Desktop Main 的 `screenInkOverlayController` 暂存缓冲；本组件只做订阅与指令转发。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import {
  formatScreenInkAnnotationSection,
  type ScreenInkStagedDraftSnapshot,
  type ScreenInkTargetSession,
} from "@zcode/shared";
import {
  ImagePreviewDialog,
  type ImagePreviewDialogItem,
} from "../components/ai-elements/image-preview-dialog.js";
import { useOptionalPlatform } from "../hooks/usePlatform.js";

/** 主窗当前所见即所得的画笔默认目标会话（含辅助会话，严格独立于小浮屏）。 */
let currentDisplayedMainTarget: ScreenInkTargetSession | null = null;
const displayedMainTargetListeners = new Set<() => void>();

export function getDisplayedMainScreenInkTarget(): ScreenInkTargetSession | null {
  return currentDisplayedMainTarget;
}

export function setDisplayedMainScreenInkTarget(target: ScreenInkTargetSession | null): void {
  const prev = currentDisplayedMainTarget;
  if (
    prev?.sessionId === target?.sessionId &&
    prev?.workspacePath === target?.workspacePath &&
    prev?.workspaceIdentity === target?.workspaceIdentity &&
    prev?.isSideChat === target?.isSideChat &&
    prev?.title === target?.title
  ) {
    return;
  }
  currentDisplayedMainTarget = target;
  for (const listener of displayedMainTargetListeners) listener();
}

export function subscribeDisplayedMainScreenInkTarget(listener: () => void): () => void {
  displayedMainTargetListeners.add(listener);
  return () => {
    displayedMainTargetListeners.delete(listener);
  };
}

export function matchesScreenInkTarget(
  target: ScreenInkTargetSession | null | undefined,
  candidate: {
    sessionId: string | null;
    workspacePath: string;
    workspaceIdentity?: string;
  },
): boolean {
  if (!target) return false;
  if (target.sessionId !== null && candidate.sessionId !== null) {
    return target.sessionId === candidate.sessionId;
  }
  if (target.sessionId !== candidate.sessionId) return false;
  const targetKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const candidateKey = candidate.workspaceIdentity?.trim() || candidate.workspacePath;
  return targetKey === candidateKey;
}

export const EMPTY_SCREEN_INK_STAGED_DRAFT: ScreenInkStagedDraftSnapshot = {
  revision: 0,
  entries: [],
  formattedText: "",
};

/** 供 ScreenInkResultBridge 同步读取当前聚焦输入框正文（含用户手动修改）。 */
export const SCREEN_INK_READ_COMPOSER_TEXT_EVENT = "zcode:screen-ink-read-composer-text";
/** 供 ScreenInkResultBridge 优先把 send-staged 路由给当前真正聚焦的 ConversationComposer。 */
export const SCREEN_INK_SUBMIT_STAGED_EVENT = "zcode:screen-ink-submit-staged";

export function readActiveScreenInkComposerText(events: EventTarget = window): string | null {
  const detail: { text: string | null } = { text: null };
  events.dispatchEvent(new CustomEvent(SCREEN_INK_READ_COMPOSER_TEXT_EVENT, { detail }));
  return detail.text;
}

/** 计算两次快照间新增的最后一个暂存条目分段文本（仅在新增条目时返回）。 */
export function resolveAppendedScreenInkEntrySection(
  previous: ScreenInkStagedDraftSnapshot,
  next: ScreenInkStagedDraftSnapshot,
): string | undefined {
  if (next.entries.length <= previous.entries.length) return undefined;
  const added = next.entries.at(-1);
  return added ? formatScreenInkAnnotationSection(added) : undefined;
}

export function useScreenInkStagedDraft() {
  const platform = useOptionalPlatform();
  const [snapshot, setSnapshot] = useState<ScreenInkStagedDraftSnapshot>(
    EMPTY_SCREEN_INK_STAGED_DRAFT,
  );

  useEffect(() => {
    if (!platform) return;
    let active = true;
    void platform
      .getScreenInkStagedDraft?.()
      .then((initial) => {
        if (active && initial) {
          setSnapshot((current) => (initial.revision >= current.revision ? initial : current));
        }
      })
      .catch(() => undefined);
    const unsubscribe = platform.onScreenInkStagedDraftChanged?.((next) => {
      if (active) setSnapshot(next);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [platform]);

  const removeItem = useCallback(
    async (stageId: string) => {
      const next = await platform?.removeScreenInkStagedItem?.(stageId);
      if (next) setSnapshot(next);
    },
    [platform],
  );

  const clearAll = useCallback(
    async (stageIds?: string[]) => {
      const next = await platform?.clearScreenInkStagedDraft?.(stageIds);
      if (next) setSnapshot((current) => (next.revision >= current.revision ? next : current));
      return next;
    },
    [platform],
  );

  return { snapshot, removeItem, clearAll };
}

export function ScreenInkStagedDraftStrip(props: {
  readonly snapshot: ScreenInkStagedDraftSnapshot;
  readonly onRemove: (stageId: string) => void | Promise<void>;
  readonly onClear?: () => void | Promise<void>;
  readonly isZh?: boolean;
}) {
  const { snapshot, onRemove, onClear } = props;
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const isZh =
    props.isZh ??
    (typeof navigator !== "undefined" ? navigator.language.toLowerCase().startsWith("zh") : true);
  const previewItems = useMemo<ImagePreviewDialogItem[]>(
    () =>
      snapshot.entries.map((entry) => ({
        src: `data:${entry.composite.mime};base64,${entry.composite.dataBase64}`,
        alt: isZh ? `截图标注 #${entry.index}` : `Annotation #${entry.index}`,
        filename: `screen-annotation-${entry.index}.${entry.composite.mime.split("/")[1] ?? "png"}`,
        mediaType: entry.composite.mime,
      })),
    [isZh, snapshot.entries],
  );
  useEffect(() => {
    if (
      previewIndex !== null &&
      (snapshot.entries.length === 0 || previewIndex >= snapshot.entries.length)
    ) {
      setPreviewIndex(null);
    }
  }, [previewIndex, snapshot.entries.length]);
  if (snapshot.entries.length === 0) return null;

  return (
    <div
      data-testid="screen-ink-staged-strip"
      className="flex w-full max-w-full flex-wrap items-center gap-2"
    >
      {snapshot.entries.map((entry, idx) => (
        <div
          key={entry.stageId}
          data-testid={`screen-ink-staged-item-${entry.index}`}
          className="group relative size-12 shrink-0 overflow-hidden rounded-lg border border-border bg-surface"
          title={
            entry.instruction || (isZh ? `截图标注 #${entry.index}` : `Annotation #${entry.index}`)
          }
        >
          <button
            type="button"
            aria-label={
              isZh ? `预览截图标注 #${entry.index}` : `Preview annotation #${entry.index}`
            }
            data-testid={`screen-ink-staged-preview-${entry.index}`}
            onClick={() => setPreviewIndex(idx)}
            className="h-full w-full cursor-zoom-in focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
          >
            <img
              src={`data:${entry.composite.mime};base64,${entry.composite.dataBase64}`}
              alt={isZh ? `截图标注 #${entry.index}` : `Annotation #${entry.index}`}
              className="h-full w-full object-cover"
            />
          </button>
          <span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded-sm bg-popover/90 px-1 text-ui-xs font-medium text-popover-foreground tabular-nums">
            #{entry.index}
          </span>
          <button
            type="button"
            aria-label={isZh ? `移除截图标注 #${entry.index}` : `Remove annotation #${entry.index}`}
            data-testid={`screen-ink-staged-remove-${entry.index}`}
            onClick={(event) => {
              event.stopPropagation();
              void onRemove(entry.stageId);
            }}
            className="absolute top-0.5 right-0.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-sm bg-popover/90 text-popover-foreground hover:bg-hover"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </div>
      ))}
      {onClear && snapshot.entries.length >= 2 ? (
        <button
          type="button"
          data-testid="screen-ink-staged-clear"
          onClick={() => void onClear()}
          className="cursor-pointer rounded-md px-1.5 py-0.5 text-ui-xs text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground"
        >
          {isZh ? "清空" : "Clear"}
        </button>
      ) : null}
      <ImagePreviewDialog
        dialogTestId="screen-ink-staged-preview-dialog"
        imageTestId="screen-ink-staged-preview-image"
        initialIndex={previewIndex ?? 0}
        items={previewItems}
        open={previewIndex !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewIndex(null);
        }}
      />
    </div>
  );
}
