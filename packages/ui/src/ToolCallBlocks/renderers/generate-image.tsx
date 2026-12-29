import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Download,
  ImageOff,
  LoaderCircle,
  MessageSquarePlus,
  Settings2,
  Sparkles,
  ZoomIn,
} from "lucide-react";
import {
  IMAGE_GENERATION_ERROR_CODES,
  type ImageGalleryDisplay,
  type ImageGalleryDisplayItem,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import type { ImagePreviewDialogItem } from "@/lib/imagePreviewDownload.js";
import { downloadImagePreview } from "@/lib/imagePreviewDownload.js";
import { copyPreviewImage } from "@/lib/copyPreviewImage.js";
import { captureImageComposerTarget } from "@/image-preview-editor/composerTarget.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useGeneratedImageReader } from "@/hooks/useImageGeneration.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import {
  OVERSIZED_GIF_BYTES,
  computeAspectRatioCss,
  computeAspectRatioNumber,
  isImageGenerationToolName,
  readGalleryDisplay,
  readInputImageIds,
  readInputSlots,
  readProgressSlots,
} from "./generate-image-helpers.js";

export { isImageGenerationToolName };

/** 单图最大显示高度（28rem = 448px）：宽度按真实宽高比自然伸缩并受对话栏宽度约束。 */
const SINGLE_IMAGE_MAX_HEIGHT_REM = 28;
/** 多图网格单格最大高度（18rem = 288px），避免竖图在半栏里撑出大块高度。 */
const MULTI_IMAGE_MAX_HEIGHT_REM = 18;

export function GenerateImageToolCallBlock(context: ToolCallBlockRenderContext) {
  return <InlineImageGallery context={context} inspect={false} />;
}

export function InspectGeneratedImageToolCallBlock(context: ToolCallBlockRenderContext) {
  return <InlineImageGallery context={context} inspect />;
}

/**
 * 单图外框样式：宽度 = min(容器宽, 宽高比 × 最大高度)，高度 = 宽度 / 宽高比。
 * 这样方图、横图、竖图宽度随比例自然不同（保留自然观感），但同一比例的图无论静态图（512px 缩略图）
 * 还是 GIF 原图、无论质量档位如何，显示高度都一致，不再受缩略图原始像素偶然影响。
 */
function singleFrameStyle(source: {
  aspectRatio?: string | null;
  size?: string | null;
  width?: number | null;
  height?: number | null;
}): React.CSSProperties {
  const ratio = computeAspectRatioNumber(source);
  return {
    aspectRatio: computeAspectRatioCss(source),
    maxWidth: `${(ratio * SINGLE_IMAGE_MAX_HEIGHT_REM).toFixed(2)}rem`,
    maxHeight: `${SINGLE_IMAGE_MAX_HEIGHT_REM}rem`,
  };
}

function isNotConfigured(display: ImageGalleryDisplay | null, context: ToolCallBlockRenderContext): boolean {
  if (display?.errorCode === IMAGE_GENERATION_ERROR_CODES.notConfigured) return true;
  if (display?.errorCode === "image_generation_unavailable") return true;
  if (display?.images.some((item) => item.errorCode === IMAGE_GENERATION_ERROR_CODES.notConfigured)) return true;
  const text = `${display?.error ?? ""} ${context.errorText ?? ""}`;
  return /not configured|未配置|Open Settings.*Image Generation/i.test(text) && (display?.images.filter((i) => i.status === "succeeded").length ?? 0) === 0;
}

/** 单张画廊图：负责按需拉取原图/缩略图并呈现 Tombstone 或操作条。 */
function GalleryImageCard({
  item,
  single,
  onOpenPreview,
  onRegenerate,
}: {
  item: ImageGalleryDisplayItem;
  single: boolean;
  onOpenPreview: (item: ImageGalleryDisplayItem, triggerEl: HTMLButtonElement | null) => void;
  onRegenerate: (prompt: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const { readImage } = useGeneratedImageReader();
  const platform = useOptionalPlatform();
  const imageId = item.id;
  const isGif = item.isAnimated || item.format === "gif";
  const oversizedGif = isGif && (item.bytes ?? 0) > OVERSIZED_GIF_BYTES;
  const [src, setSrc] = useState<string | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [loadGif, setLoadGif] = useState(!oversizedGif);
  const [showPrompt, setShowPrompt] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const aspect = computeAspectRatioCss(item);

  useEffect(() => {
    if (!imageId) {
      setDeleted(true);
      return;
    }
    let cancelled = false;
    void (async () => {
      // GIF 不动压平为静态图：常规体积直接拉原图播放；静态图先拉轻量缩略图。
      const primary = await readImage(imageId, isGif && !oversizedGif ? "original" : "thumb");
      if (cancelled) return;
      if (primary.deleted) {
        setDeleted(true);
        setSrc(null);
        return;
      }
      if (primary.src) {
        setSrc(primary.src);
        setDeleted(false);
        return;
      }
      const original = await readImage(imageId, "original");
      if (cancelled) return;
      if (original.deleted || !original.src) {
        setDeleted(true);
        setSrc(null);
        return;
      }
      setSrc(original.src);
      setDeleted(false);
    })().catch(() => {
      if (!cancelled) setDeleted(true);
    });
    return () => {
      cancelled = true;
    };
  }, [imageId, isGif, oversizedGif, readImage]);

  const handleLoadOriginalGif = async () => {
    if (!imageId) return;
    const original = await readImage(imageId, "original");
    if (original.deleted) {
      setDeleted(true);
      return;
    }
    if (original.src) {
      setSrc(original.src);
      setLoadGif(true);
    }
  };

  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (imgRef.current) {
      try {
        await copyPreviewImage(imgRef.current);
        toast(intl.formatMessage({ id: "chat.imageGeneration.copied" }));
        return;
      } catch {
        // GIF 或跨源 canvas 受限时退回下载原图到剪贴板提示。
      }
    }
    toast(intl.formatMessage({ id: "chat.imageGeneration.copyFailed" }));
  };

  const handleSave = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!imageId) return;
    const original = await readImage(imageId, "original");
    if (!original.src) {
      toast(intl.formatMessage({ id: "chat.imageGeneration.saveFailed" }));
      return;
    }
    const ext = item.format === "jpeg" ? "jpg" : item.format || "png";
    const filename = `${(item.label || imageId).replace(/[<>:"/\\|?*]/gu, "-")}.${ext}`;
    const result = await downloadImagePreview(
      { src: original.src, alt: item.prompt || imageId, filename, mediaType: original.mimeType },
      platform?.saveFile,
    );
    if (result.kind === "saved" || result.kind === "started") {
      toast(intl.formatMessage({ id: "markdownImage.downloadSucceeded" }));
    }
  };

  const handleEdit = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!imageId) return;
    const target = captureImageComposerTarget();
    const original = await readImage(imageId, "original");
    if (target && original.src) {
      try {
        const blob = await (await fetch(original.src)).blob();
        const ext = item.format === "jpeg" ? "jpg" : item.format || "png";
        const file = new File([blob], `${imageId}.${ext}`, { type: blob.type || `image/${ext}` });
        if (target.append(file)) {
          toast(intl.formatMessage({ id: "chat.imageGeneration.attachedForEdit" }));
          return;
        }
      } catch {
        // 附件通道不可用时退回引用 id 文本预填。
      }
    }
    useZCodeSessionStore
      .getState()
      .requestComposerTextInsert(
        "",
        intl.formatMessage({ id: "chat.imageGeneration.editPromptPrefix" }, { imageId }),
      );
  };

  if (item.status === "failed" || !item.id) {
    const hintUnconfigured = item.errorCode === IMAGE_GENERATION_ERROR_CODES.notConfigured;
    return (
      <div
        className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-destructive/40 bg-destructive-surface p-4 text-center text-ui-sm text-destructive-surface-foreground"
        style={{
          maxWidth: single ? `${(16 / 9) * SINGLE_IMAGE_MAX_HEIGHT_REM}rem` : undefined,
          minHeight: "9rem",
        }}
      >
        <span className="font-medium">{intl.formatMessage({ id: "chat.imageGeneration.slotFailed" })}</span>
        {item.error ? <span className="line-clamp-3 text-ui-xs opacity-90">{item.error}</span> : null}
        {hintUnconfigured ? <OpenImageSettingsButton /> : null}
      </div>
    );
  }

  if (deleted) {
    return (
      <div
        className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-surface px-4 py-6 text-center text-ui-sm text-foreground-subtle"
        style={{ maxWidth: single ? "28rem" : undefined, minHeight: "8rem" }}
        data-testid="image-gallery-tombstone"
      >
        <ImageOff className="size-5 text-foreground-subtlest" />
        <span>{intl.formatMessage({ id: "chat.imageGeneration.deleted" })}</span>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setShowPrompt((value) => !value)}>
            {intl.formatMessage({ id: showPrompt ? "chat.imageGeneration.hidePrompt" : "chat.imageGeneration.viewPrompt" })}
          </Button>
          {item.prompt ? (
            <Button type="button" variant="outline" size="sm" onClick={() => onRegenerate(item.prompt)}>
              {intl.formatMessage({ id: "chat.imageGeneration.regenerate" })}
            </Button>
          ) : null}
        </div>
        {showPrompt && item.prompt ? (
          <p className="max-h-24 overflow-y-auto text-left text-ui-xs text-foreground-subtle">{item.prompt}</p>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={`group relative w-full overflow-hidden rounded-xl border border-border bg-surface ${single ? "" : "flex items-center justify-center"}`}
      style={
        single
          ? singleFrameStyle(item)
          : { aspectRatio: aspect, maxHeight: `${MULTI_IMAGE_MAX_HEIGHT_REM}rem` }
      }
    >
      {src && loadGif ? (
        <img
          ref={imgRef}
          src={src}
          alt={item.label || item.prompt || imageId || ""}
          className={
            single
              ? "block h-full w-full object-contain"
              : "max-h-full max-w-full object-contain"
          }
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-surface text-ui-sm text-foreground-subtle">
          {isGif && oversizedGif && !loadGif ? (
            <Button type="button" variant="outline" size="sm" onClick={() => void handleLoadOriginalGif()}>
              {intl.formatMessage({ id: "chat.imageGeneration.playLargeGif" }, { sizeMb: ((item.bytes ?? 0) / (1024 * 1024)).toFixed(1) })}
            </Button>
          ) : (
            <>
              <LoaderCircle className="size-4 animate-spin text-foreground-subtlest" />
              <span className="text-ui-xs">{item.label || imageId}</span>
            </>
          )}
        </div>
      )}
      {isGif ? (
        <span className="pointer-events-none absolute right-2 bottom-2 rounded bg-black/70 px-1.5 py-0.5 text-ui-xs font-semibold tracking-wide text-white">
          GIF
        </span>
      ) : null}
      {item.label && !single ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 bg-gradient-to-b from-black/50 to-transparent px-3 py-1.5 text-ui-xs text-white opacity-0 transition-opacity group-hover:opacity-100">
          {item.label}
        </div>
      ) : null}
      <div className="absolute inset-x-0 bottom-0 flex items-center justify-end gap-1 bg-gradient-to-t from-black/55 to-transparent p-2 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
        <div className={`flex items-center gap-1 ${isGif ? "mr-12" : ""}`}>
          <IconActionButton
            label={intl.formatMessage({ id: "chat.imageGeneration.zoom" })}
            icon={<ZoomIn className="size-4" />}
            onClick={(event) => {
              event.stopPropagation();
              onOpenPreview(item, buttonRef.current);
            }}
          />
          <IconActionButton label={intl.formatMessage({ id: "chat.imageGeneration.copy" })} icon={<Copy className="size-4" />} onClick={(event) => void handleCopy(event)} />
          <IconActionButton label={intl.formatMessage({ id: "chat.imageGeneration.save" })} icon={<Download className="size-4" />} onClick={(event) => void handleSave(event)} />
          <IconActionButton label={intl.formatMessage({ id: "chat.imageGeneration.editWithImage" })} icon={<MessageSquarePlus className="size-4" />} onClick={(event) => void handleEdit(event)} />
        </div>
      </div>
      <button
        ref={buttonRef}
        type="button"
        aria-label={item.label || item.prompt || imageId || "image"}
        className="absolute inset-0 cursor-zoom-in rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        style={{ bottom: "3rem" }}
        onClick={() => onOpenPreview(item, buttonRef.current)}
      />
    </div>
  );
}

function IconActionButton({
  label,
  icon,
  onClick,
}: {
  label: string;
  icon: React.ReactNode;
  onClick: (event: React.MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="flex size-8 items-center justify-center rounded-lg bg-popover/90 text-foreground shadow-sm transition-colors hover:bg-hover"
      onClick={onClick}
    >
      {icon}
    </button>
  );
}

function OpenImageSettingsButton() {
  const { intl } = useZCodeIntl();
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={(event) => {
        event.stopPropagation();
        setPendingSettingsSection("imageGeneration");
        openSettingsTab();
      }}
    >
      <Settings2 className="size-3.5" />
      {intl.formatMessage({ id: "chat.imageGeneration.openSettings" })}
    </Button>
  );
}

function InlineImageGallery({
  context,
  inspect,
}: {
  context: ToolCallBlockRenderContext;
  inspect: boolean;
}) {
  const { intl } = useZCodeIntl();
  const tool = context.toolCallNode.toolCall;
  const running = context.isRunning || tool.status === "in_progress" || tool.status === "pending";
  const inputSlots = useMemo(() => readInputSlots(tool.input), [tool.input]);
  const display = useMemo(() => readGalleryDisplay(tool, inspect), [tool, inspect]);
  const progressItems = useMemo(() => readProgressSlots(tool.raw), [tool.raw]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // 图片默认常驻展开（2.9）；用户手动收起时只收起画廊本身，不影响「已工作」过程折叠。
  const [galleryCollapsed, setGalleryCollapsed] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [previewOriginals, setPreviewOriginals] = useState<Record<string, { src: string; mimeType?: string }>>({});
  const { readImage } = useGeneratedImageReader();

  // 若快照预算裁剪了完整字段，挂载完成后触发一次按需回填。
  useEffect(() => {
    if (!running && tool.snapshotRefs?.length && !display) {
      context.onLoadFullToolCallFields?.(tool.toolId);
    }
  }, [context, context.onLoadFullToolCallFields, display, running, tool.snapshotRefs, tool.toolId]);

  const slots: Array<ImageGalleryDisplayItem | undefined> = useMemo(() => {
    if (!running && display) {
      const bySlot = new Map<number, ImageGalleryDisplayItem>();
      display.images.forEach((item, index) => bySlot.set(item.slot ?? index, item));
      const maxSlot = Math.max(display.total - 1, ...bySlot.keys(), 0);
      return Array.from({ length: maxSlot + 1 }, (_, index) => bySlot.get(index));
    }
    const bySlot = new Map<number, ImageGalleryDisplayItem>();
    progressItems.forEach((item) => bySlot.set(item.slot, item));
    return inputSlots.map((input, index) => {
      const settled = bySlot.get(index);
      if (settled) return settled;
      // 尚未完成的槽位用 input 占位表示骨架（status 临时标 failed 仅作内部占位区分）。
      return undefined;
    });
  }, [display, inputSlots, progressItems, running]);

  const slotCount = running ? Math.max(inputSlots.length, slots.length) : Math.max(slots.length, 1);

  const succeededItems = useMemo(
    () => slots.filter((item): item is ImageGalleryDisplayItem => Boolean(item && item.status === "succeeded" && item.id)),
    [slots],
  );
  const previewItems = useMemo<ImagePreviewDialogItem[]>(
    () =>
      succeededItems.map((item) => {
        const original = item.id ? previewOriginals[item.id] : undefined;
        return {
          alt: item.label || item.prompt || item.id || "image",
          src: original?.src,
          mediaType: original?.mimeType || item.mimeType || "image/png",
          filename: `${item.id}.${item.format === "jpeg" ? "jpg" : item.format || "png"}`,
          loading: !original,
        };
      }),
    [previewOriginals, succeededItems],
  );

  const handleOpenPreview = useCallback(
    async (item: ImageGalleryDisplayItem, _trigger: HTMLButtonElement | null) => {
      const idx = succeededItems.findIndex((candidate) => candidate.id === item.id);
      setPreviewIndex(idx >= 0 ? idx : 0);
      setPreviewOpen(true);
      if (!item.id) return;
      const result = await readImage(item.id, "original");
      if (result.src) {
        const src = result.src;
        setPreviewOriginals((current) => ({
          ...current,
          [item.id!]: { src, ...(result.mimeType ? { mimeType: result.mimeType } : {}) },
        }));
      }
    },
    [readImage, succeededItems],
  );

  const handlePreviewIndexChange = useCallback(
    (index: number) => {
      const item = succeededItems[index];
      if (!item?.id || previewOriginals[item.id]) return;
      void readImage(item.id, "original").then((result) => {
        if (result.src && item.id) {
          const id = item.id;
          const src = result.src;
          setPreviewOriginals((current) => ({
            ...current,
            [id]: { src, ...(result.mimeType ? { mimeType: result.mimeType } : {}) },
          }));
        }
      });
    },
    [previewOriginals, readImage, succeededItems],
  );

  const handleRegenerate = useCallback(
    (prompt: string) => {
      const text = intl.formatMessage({ id: "chat.imageGeneration.regeneratePromptPrefix" }, { prompt });
      useZCodeSessionStore.getState().requestComposerTextInsert(context.workspacePath, text);
    },
    [context.workspacePath, intl],
  );

  const total = running ? inputSlots.length : display?.total || slotCount;
  const gifMode =
    (running && inputSlots.some((slot) => slot.outputFormat === "gif")) ||
    slots.some((item) => item?.isAnimated || item?.format === "gif");

  const title = inspect
    ? running
      ? intl.formatMessage({ id: "chat.imageGeneration.inspecting" }, { count: Math.max(1, readInputImageIds(tool.input).length) })
      : intl.formatMessage({ id: "chat.imageGeneration.inspected" }, { count: display?.total || inputSlots.length })
    : running
      ? gifMode
        ? intl.formatMessage({ id: "chat.imageGeneration.generatingGif" }, { count: total })
        : intl.formatMessage({ id: "chat.imageGeneration.generating" }, { count: total })
      : gifMode
        ? intl.formatMessage({ id: "chat.imageGeneration.generatedGif" }, { count: succeededItems.length || total })
        : intl.formatMessage({ id: "chat.imageGeneration.generated" }, { count: succeededItems.length });

  if (inspect) {
    const errorText = context.errorText || display?.error;
    return (
      <div className="my-1 flex items-center gap-2 text-ui-sm text-foreground-subtle" data-testid="inspect-image-status">
        {running ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
        <span>{title}</span>
        {errorText ? <span className="text-ui-xs text-destructive">{errorText}</span> : null}
      </div>
    );
  }

  const unconfigured = !running && isNotConfigured(display, context);
  const topError = !running && display && !display.ok && succeededItems.length === 0 && !unconfigured ? display.error : context.errorText;

  return (
    <div className="my-3 grid gap-2" data-testid="generate-image-gallery">
      <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
        <div className="flex items-center gap-2">
          {running ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
          <span>{title}</span>
        </div>
        {!running && succeededItems.length > 0 ? (
          <div className="flex items-center gap-1">
            <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-ui-xs text-foreground-subtle" onClick={() => setDetailsOpen((value) => !value)}>
              {intl.formatMessage({ id: detailsOpen ? "chat.imageGeneration.hideDetails" : "chat.imageGeneration.showDetails" })}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-ui-xs text-foreground-subtle"
              onClick={() => setGalleryCollapsed((value) => !value)}
            >
              {intl.formatMessage({ id: galleryCollapsed ? "chat.imageGeneration.expandImages" : "chat.imageGeneration.collapseImages" })}
            </Button>
          </div>
        ) : null}
      </div>
      {unconfigured ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3 py-3 text-ui-sm">
          <span>{intl.formatMessage({ id: "chat.imageGeneration.notConfigured" })}</span>
          <OpenImageSettingsButton />
        </div>
      ) : topError ? (
        <div className="rounded-xl border border-destructive/30 bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground">
          {topError}
        </div>
      ) : null}
      {!unconfigured && !galleryCollapsed ? (
        <div
          className={
            !running && slotCount === 1
              ? "grid grid-cols-1 gap-2"
              : "grid grid-cols-1 gap-2 sm:grid-cols-2"
          }
        >
          {Array.from({ length: slotCount }, (_, index) => {
            const item = slots[index];
            if (!item || running) {
              if (item && item.status === "failed") {
                return <GalleryImageCard key={`failed-${index}`} item={item} single={slotCount === 1} onOpenPreview={handleOpenPreview} onRegenerate={handleRegenerate} />;
              }
              const inputSlot = inputSlots[index];
              const skeletonSource = {
                aspectRatio: inputSlot?.aspectRatio,
                size: inputSlot?.size,
              };
              return (
                <div
                  key={`skeleton-${index}`}
                  className="relative flex w-full flex-col items-center justify-center gap-2 overflow-hidden rounded-xl border border-border bg-surface"
                  style={
                    slotCount === 1
                      ? singleFrameStyle(skeletonSource)
                      : {
                          aspectRatio: computeAspectRatioCss(skeletonSource),
                          maxHeight: `${MULTI_IMAGE_MAX_HEIGHT_REM}rem`,
                        }
                  }
                >
                  <div className="absolute inset-0 animate-pulse bg-surface-hover" />
                  <Sparkles className="relative size-5 text-foreground-subtlest" />
                  <span className="relative px-3 text-center text-ui-xs text-foreground-subtle">{inputSlot?.label || inputSlot?.prompt.slice(0, 40)}</span>
                </div>
              );
            }
            return (
              <GalleryImageCard
                key={`${item.id || "slot"}-${index}`}
                item={item}
                single={slotCount === 1}
                onOpenPreview={(target, trigger) => void handleOpenPreview(target, trigger)}
                onRegenerate={handleRegenerate}
              />
            );
          })}
        </div>
      ) : null}
      {detailsOpen && !running ? (
        <div className="grid gap-2 rounded-xl border border-border bg-card p-3 text-ui-xs text-foreground-subtle">
          {succeededItems.map((item) => (
            <div key={item.id} className="grid gap-1 border-b border-border pb-2 last:border-b-0 last:pb-0">
              <div className="font-medium text-foreground">{item.label || item.id}</div>
              {item.fallbackFrom?.length ? (
                <p className="text-warning">
                  {intl.formatMessage(
                    { id: "chat.imageGeneration.modelFallbackNote" },
                    { from: item.fallbackFrom.join(", "), to: item.model ?? "" },
                  )}
                </p>
              ) : null}
              {item.revisedPrompt ? <p>{intl.formatMessage({ id: "chat.imageGeneration.revisedPrompt" })}: {item.revisedPrompt}</p> : null}
              <p className="line-clamp-3">{item.prompt}</p>
              <div className="text-foreground-subtlest">
                {[item.model, item.format?.toUpperCase(), item.width && item.height ? `${item.width}×${item.height}` : null, item.isAnimated ? `${item.frameCount ?? "?"} frames · ${item.frameDurationMs ?? "?"}ms` : null]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      <ImagePreviewDialog
        open={previewOpen}
        initialIndex={previewIndex}
        items={previewItems}
        onOpenChange={setPreviewOpen}
        onActiveIndexChange={handlePreviewIndexChange}
      />
    </div>
  );
}
