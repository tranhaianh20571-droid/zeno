/**
 * 主窗与小浮屏共用的画笔暂存草稿订阅 hook 与缩略图条组件。
 * 唯一真相源位于 Desktop Main 的 `screenInkOverlayController` 暂存缓冲；本组件只做订阅与指令转发。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, FileText, Plus, Video, X } from "lucide-react";
import type { IServiceAccessor } from "@zcode/services";
import { Button } from "../components/ui/button.js";
import { useZCodeIntl } from "../i18n/IntlProvider.js";
import {
  createChatComposerAttachment,
  revokeChatComposerAttachment,
  type ChatComposerAttachment,
} from "../lib/chatAttachments.js";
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
  if (!added) return undefined;
  if (added.kind === "text") return added.instruction.trim() || undefined;
  return formatScreenInkAnnotationSection(added);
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
      if (active) setSnapshot((current) => (next.revision >= current.revision ? next : current));
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [platform]);

  const removeItem = useCallback(
    async (stageId: string) => {
      const next = await platform?.removeScreenInkStagedItem?.(stageId);
      if (next) setSnapshot((current) => (next.revision >= current.revision ? next : current));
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

export function useScreenInkLocalAttachments() {
  const platform = useOptionalPlatform();
  const [attachments, setAttachments] = useState<ChatComposerAttachment[]>([]);
  const current = useRef<ChatComposerAttachment[]>([]);
  useEffect(() => {
    return () => {
      current.current.forEach(revokeChatComposerAttachment);
    };
  }, []);
  const addFiles = useCallback(
    (files: readonly File[]) => {
      current.current = [
        ...current.current,
        ...files.map((file) =>
          createChatComposerAttachment(file, platform?.getPathForFile?.(file) ?? undefined),
        ),
      ];
      setAttachments(current.current);
    },
    [platform],
  );
  const removeFiles = useCallback((ids: readonly string[]) => {
    const removed = new Set(ids);
    current.current = current.current.filter((item) => {
      if (!removed.has(item.id)) return true;
      revokeChatComposerAttachment(item);
      return false;
    });
    setAttachments(current.current);
  }, []);
  const readFiles = useCallback(() => current.current, []);
  return { attachments, addFiles, removeFiles, readFiles };
}

export function useScreenInkVideoUnsupported(
  services: Pick<IServiceAccessor, "modelSelectionService" | "zcodeAgentService"> | null,
  target: ScreenInkTargetSession | null,
  hasVideo: boolean,
  openSequence?: number,
): boolean {
  const [unsupported, setUnsupported] = useState(false);
  const sessionId = target?.sessionId;
  const workspacePath = target?.workspacePath;
  const workspaceIdentity = target?.workspaceIdentity;
  useEffect(() => {
    setUnsupported(false);
    if (!services || !hasVideo || !workspacePath) return;
    const { modelSelectionService, zcodeAgentService } = services;
    if (!modelSelectionService) return;
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        const selection = sessionId
          ? ((
              await zcodeAgentService.readSession({
                sessionId,
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
              })
            ).settings.model.current ?? null)
          : null;
        const view = await modelSelectionService.getView(selection ? { selection } : undefined);
        const effective = view.effectiveSelection ?? selection;
        const model = view.providers
          .find((p) => p.providerId === effective?.providerId)
          ?.models.find((m) => m.modelId === effective?.modelId);
        if (request === revision)
          setUnsupported(model?.config.properties.inputFormat.supportsVideo === false);
      } catch {
        if (request === revision) setUnsupported(false);
      }
    };
    void refresh();
    const refreshOnFocus = () => {
      void refresh();
    };
    const subscription = modelSelectionService.onDidChange(refreshOnFocus);
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      revision += 1;
      subscription.dispose();
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [hasVideo, openSequence, services, sessionId, workspaceIdentity, workspacePath]);
  return hasVideo && unsupported;
}

export function ScreenInkAttachmentControls({
  onAddFiles,
  onCapture,
  capturing,
}: {
  onAddFiles: (files: readonly File[]) => void;
  onCapture?: () => void;
  capturing?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const { intl } = useZCodeIntl();
  const addLabel = intl.formatMessage({ id: "chat.attachments.add" });
  const captureLabel = intl.formatMessage({ id: "screenInk.action.captureScreen" });
  return (
    <>
      <input
        ref={input}
        hidden
        type="file"
        multiple
        data-testid="screen-ink-attachment-picker"
        onChange={(event) => {
          onAddFiles(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = "";
        }}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        className="size-7 shrink-0 rounded-lg"
        title={addLabel}
        aria-label={addLabel}
        onClick={() => input.current?.click()}
      >
        <Plus className="size-4" aria-hidden="true" />
      </Button>
      {onCapture && (
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          className="size-7 shrink-0 rounded-lg"
          title={captureLabel}
          aria-label={captureLabel}
          disabled={capturing}
          onClick={onCapture}
        >
          <Camera className="size-4" aria-hidden="true" />
        </Button>
      )}
    </>
  );
}

export function ScreenInkStagedDraftStrip(props: {
  readonly snapshot: ScreenInkStagedDraftSnapshot;
  readonly onRemove: (stageId: string) => void | Promise<void>;
  readonly onClear?: () => void | Promise<void>;
  readonly isZh?: boolean;
  readonly attachments?: readonly ChatComposerAttachment[];
  readonly onRemoveAttachment?: (id: string) => void;
  readonly onPreviewOpenChange?: (open: boolean) => void;
  readonly videoUnsupported?: boolean;
}) {
  const { snapshot, onRemove, onClear, attachments, onRemoveAttachment, onPreviewOpenChange } =
    props;
  const { intl } = useZCodeIntl();
  const [previewId, setPreviewId] = useState<string | null>(null);
  const entries = useMemo<
    Array<{
      id: string;
      src: string | undefined;
      filename: string;
      title: string;
      mime: string;
      index: number | null;
      source: "staged" | "attachment";
      text: string | undefined;
      isText: boolean;
    }>
  >(() => {
    const next: Array<{
      id: string;
      src: string | undefined;
      filename: string;
      title: string;
      mime: string;
      index: number | null;
      source: "staged" | "attachment";
      text: string | undefined;
      isText: boolean;
    }> = [];
    for (const entry of snapshot.entries) {
      if (entry.kind === "text") {
        const text = entry.instruction.trim();
        next.push({
          id: entry.stageId,
          src: undefined,
          filename: text,
          title: text,
          mime: "text/plain",
          index: null,
          source: "staged",
          text: text || "…",
          isText: true,
        });
        continue;
      }
      const composite = entry.composite;
      if (!composite) continue;
      next.push({
        id: entry.stageId,
        src: `data:${composite.mime};base64,${composite.dataBase64}`,
        filename: `screen-annotation-${entry.index}.${composite.mime.split("/")[1] ?? "png"}`,
        title: intl.formatMessage(
          { id: "screenInk.staged.annotationTitle" },
          { index: entry.index },
        ),
        mime: composite.mime,
        index: entry.index,
        source: "staged",
        text: undefined,
        isText: false,
      });
    }
    for (const item of attachments ?? []) {
      next.push({
        id: item.id,
        src: item.mimeType.startsWith("image/") ? item.objectUrl : undefined,
        filename: item.filename,
        title: item.filename,
        mime: item.mimeType,
        index: null,
        source: "attachment",
        text: undefined,
        isText: false,
      });
    }
    return next;
  }, [attachments, intl, snapshot.entries]);
  const images = entries.filter((entry) => entry.src);
  const previewIndex = images.findIndex((item) => item.id === previewId);
  const previewOpen = previewIndex >= 0;
  useEffect(() => {
    onPreviewOpenChange?.(previewOpen);
  }, [onPreviewOpenChange, previewOpen]);
  if (!entries.length) return null;

  return (
    <div
      data-testid="screen-ink-staged-strip"
      data-ink-chrome="true"
      className="pointer-events-auto w-full max-w-full"
    >
      <div className="flex max-h-28 flex-wrap items-center gap-1.5 overflow-y-auto rounded-lg border border-popover-border bg-popover p-1.5">
        {entries.map((entry) => {
          const Icon = entry.mime.startsWith("video/") ? Video : FileText;
          const suffix = entry.index ?? entry.id;
          const isTextEntry = entry.isText;
          return (
            <div
              key={entry.id}
              data-testid={`screen-ink-staged-item-${suffix}`}
              data-entry-kind={isTextEntry ? "text" : entry.src ? "image" : "file"}
              className={
                entry.src
                  ? "relative size-11 shrink-0 overflow-hidden rounded-md border border-border bg-surface"
                  : isTextEntry
                    ? "relative flex h-9 max-w-48 min-w-0 items-center gap-1.5 rounded-md border border-border bg-surface pr-6 pl-2 text-ui-xs"
                    : "relative flex h-9 max-w-44 items-center gap-1.5 rounded-md border border-border bg-surface pr-6 pl-2 text-ui-xs"
              }
              title={entry.title}
            >
              {entry.src ? (
                <button
                  type="button"
                  data-testid={`screen-ink-staged-preview-${suffix}`}
                  aria-label={
                    intl.formatMessage({ id: "chat.attachments.preview.open" }) + `: ${entry.title}`
                  }
                  onClick={() => setPreviewId(entry.id)}
                  className="h-full w-full cursor-zoom-in focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                >
                  <img src={entry.src} alt={entry.title} className="h-full w-full object-cover" />
                </button>
              ) : (
                <>
                  <Icon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
                  <span className={isTextEntry ? "min-w-0 max-w-36 truncate" : "truncate"}>
                    {isTextEntry ? entry.text : entry.filename}
                  </span>
                </>
              )}
              {entry.index !== null ? (
                <span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded-sm bg-popover px-1 text-ui-xs text-popover-foreground tabular-nums">
                  #{entry.index}
                </span>
              ) : null}
              <button
                type="button"
                data-testid={`screen-ink-staged-remove-${suffix}`}
                aria-label={
                  intl.formatMessage({ id: "chat.attachments.remove" }) + `: ${entry.title}`
                }
                onClick={(event) => {
                  event.stopPropagation();
                  if (entry.source === "staged") void onRemove(entry.id);
                  else onRemoveAttachment?.(entry.id);
                }}
                className="absolute top-0.5 right-0.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-sm bg-popover text-popover-foreground hover:bg-hover"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </div>
          );
        })}
        {onClear && snapshot.entries.length >= 2 ? (
          <button
            type="button"
            data-testid="screen-ink-staged-clear"
            onClick={() => void onClear()}
            className="cursor-pointer rounded-md px-1.5 py-0.5 text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground"
          >
            {intl.formatMessage({ id: "screenInk.staged.clear" })}
          </button>
        ) : null}
      </div>
      {props.videoUnsupported ? (
        <p
          role="status"
          className="mt-1 rounded-md bg-warning-surface px-2 py-1 text-ui-xs text-warning-surface-foreground"
        >
          {intl.formatMessage({ id: "screenInk.attachment.videoModelUnsupported" })}
        </p>
      ) : null}
      {previewOpen ? (
        <ImagePreviewDialog
          dialogTestId="screen-ink-staged-preview-dialog"
          imageTestId="screen-ink-staged-preview-image"
          initialIndex={previewIndex}
          items={images.map(
            (item): ImagePreviewDialogItem => ({
              src: item.src!,
              alt: item.title,
              filename: item.filename,
              mediaType: item.mime,
            }),
          )}
          open={previewOpen}
          onActiveIndexChange={(index) => setPreviewId(images[index]?.id ?? null)}
          onOpenChange={(open) => {
            if (!open) setPreviewId(null);
          }}
        />
      ) : null}
    </div>
  );
}
