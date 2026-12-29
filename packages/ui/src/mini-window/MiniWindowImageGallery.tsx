/**
 * 单图 / 多图内联预览 + 小浮窗内轻量大图查看层（纯展示，不依赖外部 store/服务）。
 */
import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, ImageOff, Loader2, X } from "lucide-react";
import { Button } from "../components/ui/button.js";
import { cn } from "../components/lib/utils.js";
import { clampImageGalleryIndex } from "./formatters.js";
import type { MiniWindowAttachmentReader, MiniWindowLabels } from "./types.js";

export interface MiniWindowImageItemView {
  readonly id: string;
  readonly src: string;
  readonly artifactRef?: string;
  readonly alt?: string;
}

export interface MiniWindowImageGalleryProps {
  readonly images: readonly MiniWindowImageItemView[];
  readonly labels: MiniWindowLabels;
  readonly sessionId?: string;
  readonly readAttachment?: MiniWindowAttachmentReader;
}

export function MiniWindowImageGallery({
  images,
  labels,
  sessionId,
  readAttachment,
}: MiniWindowImageGalleryProps) {
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [resolvedArtifacts, setResolvedArtifacts] = useState<Record<string, string | null>>({});

  useEffect(() => {
    const pending = images.filter(
      (image) =>
        !image.src &&
        Boolean(image.artifactRef?.startsWith("zcode-artifact://")),
    );
    if (pending.length === 0 || !sessionId || !readAttachment) return;
    let disposed = false;
    const controller = new AbortController();
    const objectUrls: string[] = [];

    void Promise.all(
      pending.map(async (image) => {
        const ref = image.artifactRef!;
        try {
          const result = await readAttachment({ sessionId, ref, signal: controller.signal });
          if (disposed) return;
          const url =
            "url" in result
              ? result.url
              : URL.createObjectURL(
                  new Blob([Uint8Array.from(result.bytes)], { type: result.mediaType }),
                );
          if (!("url" in result)) objectUrls.push(url);
          setResolvedArtifacts((current) => ({ ...current, [ref]: url }));
        } catch {
          if (!disposed && !controller.signal.aborted) {
            setResolvedArtifacts((current) => ({ ...current, [ref]: null }));
          }
        }
      }),
    );

    return () => {
      disposed = true;
      controller.abort();
      for (const url of objectUrls) URL.revokeObjectURL(url);
    };
  }, [images, readAttachment, sessionId]);

  const resolvedImages = images
    .map((image) => {
      if (image.src) return { ...image, state: "ready" as const };
      const ref = image.artifactRef;
      if (!ref || !ref.startsWith("zcode-artifact://")) return null;
      if (!sessionId || !readAttachment || resolvedArtifacts[ref] === null) {
        return { ...image, src: "", state: "failed" as const };
      }
      const resolved = resolvedArtifacts[ref];
      if (resolved) return { ...image, src: resolved, state: "ready" as const };
      return { ...image, src: "", state: "loading" as const };
    })
    .filter((image): image is NonNullable<typeof image> => image !== null);

  const validImages = resolvedImages.filter((image) => image.state === "ready" && Boolean(image.src));

  useEffect(() => {
    if (previewIndex === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setPreviewIndex(null);
      } else if (event.key === "ArrowLeft") {
        setPreviewIndex((current) =>
          current === null ? null : clampImageGalleryIndex(current - 1, validImages.length),
        );
      } else if (event.key === "ArrowRight") {
        setPreviewIndex((current) =>
          current === null ? null : clampImageGalleryIndex(current + 1, validImages.length),
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewIndex, validImages.length]);

  if (resolvedImages.length === 0) return null;

  const currentPreview = previewIndex !== null ? validImages[previewIndex] : undefined;

  return (
    <>
      <div
        data-testid="mini-window-image-gallery"
        data-image-count={resolvedImages.length}
        className={cn(
          "my-1.5 grid w-full gap-1.5 [app-region:no-drag]",
          resolvedImages.length === 1 ? "grid-cols-1" : "grid-cols-2",
        )}
      >
        {resolvedImages.map((image, index) => {
          const readyIndex =
            image.state === "ready"
              ? validImages.findIndex((candidate) => candidate.id === image.id && candidate.src === image.src)
              : -1;
          return image.state === "ready" ? (
            <button
              key={`${image.id}:${index}`}
              type="button"
              aria-label={labels.previewImageLabel(index + 1, resolvedImages.length)}
              title={image.alt || labels.previewImageLabel(index + 1, resolvedImages.length)}
              data-testid={`mini-window-image-item-${index}`}
              onClick={() => {
                if (readyIndex >= 0) setPreviewIndex(readyIndex);
              }}
              className={cn(
                "group relative overflow-hidden rounded-lg border border-card-border bg-surface text-left focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
                resolvedImages.length > 1 ? "aspect-[4/3]" : "max-h-48",
              )}
            >
              <img
                src={image.src}
                alt={image.alt || labels.previewImageLabel(index + 1, resolvedImages.length)}
                loading="lazy"
                className={cn(
                  "w-full object-contain",
                  resolvedImages.length > 1 ? "h-full" : "max-h-48",
                )}
              />
              {resolvedImages.length > 1 ? (
                <span className="absolute right-1 bottom-1 rounded-sm bg-black/60 px-1 text-ui-xs text-white">
                  {index + 1}/{resolvedImages.length}
                </span>
              ) : null}
            </button>
          ) : (
            <div
              key={`${image.id}:${index}`}
              data-testid={`mini-window-image-item-${index}`}
              className={cn(
                "flex items-center justify-center rounded-lg border border-card-border bg-surface text-foreground-subtle",
                resolvedImages.length > 1 ? "aspect-[4/3]" : "h-24",
              )}
            >
              {image.state === "loading" ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <ImageOff className="size-4" aria-hidden="true" />
              )}
            </div>
          );
        })}
      </div>

      {currentPreview ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={labels.previewImageLabel(previewIndex! + 1, validImages.length)}
          data-testid="mini-window-image-lightbox"
          className="fixed inset-0 z-[70] flex flex-col bg-black/80 p-2 [app-region:no-drag]"
          onClick={() => setPreviewIndex(null)}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 pb-1">
            <span className="text-ui-caption text-white">
              {previewIndex! + 1} / {validImages.length}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={labels.closePreviewLabel}
              title={labels.closePreviewLabel}
              className="text-white hover:bg-white/15 hover:text-white"
              onClick={(event) => {
                event.stopPropagation();
                setPreviewIndex(null);
              }}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <div
            className="flex min-h-0 flex-1 items-center justify-center"
            onClick={(event) => event.stopPropagation()}
          >
            <img
              src={currentPreview.src}
              alt={currentPreview.alt || labels.previewImageLabel(previewIndex! + 1, validImages.length)}
              className="max-h-full max-w-full rounded-lg object-contain"
            />
          </div>
          {validImages.length > 1 ? (
            <div className="flex shrink-0 items-center justify-between pt-1" onClick={(event) => event.stopPropagation()}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={previewIndex === 0}
                aria-label={labels.previousImageLabel}
                title={labels.previousImageLabel}
                className="text-white hover:bg-white/15 hover:text-white"
                onClick={() =>
                  setPreviewIndex((current) =>
                    current === null
                      ? null
                      : clampImageGalleryIndex(current - 1, validImages.length),
                  )
                }
              >
                <ChevronLeft className="size-4" aria-hidden="true" />
                {labels.previousImageLabel}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={previewIndex === validImages.length - 1}
                aria-label={labels.nextImageLabel}
                title={labels.nextImageLabel}
                className="text-white hover:bg-white/15 hover:text-white"
                onClick={() =>
                  setPreviewIndex((current) =>
                    current === null
                      ? null
                      : clampImageGalleryIndex(current + 1, validImages.length),
                  )
                }
              >
                {labels.nextImageLabel}
                <ChevronRight className="size-4" aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
