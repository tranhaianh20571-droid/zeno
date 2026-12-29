/**
 * 小浮窗紧凑原生生图画廊（复用无 Store 的 generate-image-helpers 与 useGeneratedImageReader）。
 * 支持 1–4 图网格、GIF 原生循环播放、生成中骨架、删除墓碑态与点击灯箱大图预览（复用 MiniWindowImageGallery）。
 */
import { useEffect, useMemo, useState } from "react";
import { ImageOff, Loader2, Sparkles } from "lucide-react";
import {
  IMAGE_GENERATION_ERROR_CODES,
  type ImageGalleryDisplayItem,
} from "@zcode/shared";
import {
  OVERSIZED_GIF_BYTES,
  computeAspectRatioCss,
  readGalleryDisplay,
  readInputImageIds,
  readInputSlots,
  readProgressSlots,
} from "../ToolCallBlocks/renderers/generate-image-helpers.js";
import { Button } from "../components/ui/button.js";
import { useGeneratedImageReader } from "../hooks/useImageGeneration.js";
import { useOptionalZCodeIntl } from "../i18n/IntlProvider.js";
import { MiniWindowImageGallery, type MiniWindowImageItemView } from "./MiniWindowImageGallery.js";
import type { MiniWindowLabels, MiniWindowToolCallSummary } from "./types.js";

interface LoadedSlotState {
  readonly status: "loading" | "ready" | "deleted" | "failed" | "oversized";
  readonly src?: string;
  readonly isGif?: boolean;
}

export interface MiniWindowGeneratedImageCardProps {
  readonly tool: MiniWindowToolCallSummary;
  readonly labels: MiniWindowLabels;
}

export function MiniWindowGeneratedImageCard({
  tool,
  labels,
}: MiniWindowGeneratedImageCardProps) {
  const { intl } = useOptionalZCodeIntl();
  const format = (id: string, fallback: string, values?: Record<string, string | number>) => {
    const text = intl?.formatMessage({ id }, values);
    return text && text !== id ? text : fallback;
  };
  const { readImage } = useGeneratedImageReader();
  const imageGen = tool.imageGen;
  const inspect = imageGen?.tool === "inspect";
  const running = tool.status === "running" || tool.status === "pending";

  const inputSlots = useMemo(() => readInputSlots(imageGen?.input), [imageGen?.input]);
  const display = useMemo(
    () =>
      imageGen
        ? readGalleryDisplay(
            { input: imageGen.input, output: imageGen.output, raw: imageGen.raw },
            inspect,
          )
        : null,
    [imageGen, inspect],
  );
  const progressItems = useMemo(() => readProgressSlots(imageGen?.raw), [imageGen?.raw]);

  const slots = useMemo<Array<ImageGalleryDisplayItem | undefined>>(() => {
    if (!running && display) {
      const bySlot = new Map<number, ImageGalleryDisplayItem>();
      display.images.forEach((item, index) => bySlot.set(item.slot ?? index, item));
      const maxSlot = Math.max(display.total - 1, ...bySlot.keys(), 0);
      return Array.from({ length: maxSlot + 1 }, (_, index) => bySlot.get(index));
    }
    const bySlot = new Map<number, ImageGalleryDisplayItem>();
    progressItems.forEach((item) => bySlot.set(item.slot, item));
    return inputSlots.map((_, index) => bySlot.get(index));
  }, [display, inputSlots, progressItems, running]);

  const [loadedById, setLoadedById] = useState<Record<string, LoadedSlotState>>({});

  useEffect(() => {
    const targets = slots.filter(
      (item): item is ImageGalleryDisplayItem =>
        Boolean(item && item.status === "succeeded" && item.id),
    );
    if (targets.length === 0) return;
    let cancelled = false;
    void Promise.all(
      targets.map(async (item) => {
        const id = item.id!;
        const isGif = item.isAnimated || item.format === "gif";
        const oversizedGif = isGif && (item.bytes ?? 0) > OVERSIZED_GIF_BYTES;
        if (oversizedGif) {
          if (!cancelled) {
            setLoadedById((prev) =>
              prev[id]?.status === "ready" ? prev : { ...prev, [id]: { status: "oversized", isGif: true } },
            );
          }
          return;
        }
        try {
          // 常规 GIF 直读原图保留动画帧；静态图先读轻量缩略图，失败回退原图。
          const primary = await readImage(id, isGif ? "original" : "thumb");
          if (cancelled) return;
          if (primary.deleted) {
            setLoadedById((prev) => ({ ...prev, [id]: { status: "deleted", isGif } }));
            return;
          }
          if (primary.src) {
            setLoadedById((prev) => ({ ...prev, [id]: { status: "ready", src: primary.src!, isGif } }));
            return;
          }
          const original = await readImage(id, "original");
          if (cancelled) return;
          if (original.deleted || !original.src) {
            setLoadedById((prev) => ({ ...prev, [id]: { status: "deleted", isGif } }));
            return;
          }
          setLoadedById((prev) => ({ ...prev, [id]: { status: "ready", src: original.src!, isGif } }));
        } catch {
          if (!cancelled) {
            setLoadedById((prev) => ({ ...prev, [id]: { status: "failed", isGif } }));
          }
        }
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [readImage, slots]);

  const handleLoadOversizedGif = async (id: string) => {
    setLoadedById((prev) => ({ ...prev, [id]: { status: "loading", isGif: true } }));
    try {
      const original = await readImage(id, "original");
      if (original.deleted || !original.src) {
        setLoadedById((prev) => ({ ...prev, [id]: { status: "deleted", isGif: true } }));
        return;
      }
      setLoadedById((prev) => ({ ...prev, [id]: { status: "ready", src: original.src!, isGif: true } }));
    } catch {
      setLoadedById((prev) => ({ ...prev, [id]: { status: "failed", isGif: true } }));
    }
  };

  const succeededItems = useMemo(
    () =>
      slots.filter(
        (item): item is ImageGalleryDisplayItem =>
          Boolean(item && item.status === "succeeded" && item.id),
      ),
    [slots],
  );

  const total = running ? inputSlots.length : display?.total || Math.max(slots.length, 1);
  const gifMode =
    (running && inputSlots.some((slot) => slot.outputFormat === "gif")) ||
    slots.some((item) => item?.isAnimated || item?.format === "gif");

  const title = inspect
    ? running
      ? format(
          "chat.imageGeneration.inspecting",
          `Inspecting ${Math.max(1, readInputImageIds(imageGen?.input).length)} image(s)…`,
          { count: Math.max(1, readInputImageIds(imageGen?.input).length) },
        )
      : format(
          "chat.imageGeneration.inspected",
          `Inspected ${display?.total || inputSlots.length} image(s)`,
          { count: display?.total || inputSlots.length },
        )
    : running
      ? gifMode
        ? format("chat.imageGeneration.generatingGif", `Generating ${total} GIF…`, { count: total })
        : format("chat.imageGeneration.generating", `Generating ${total} image(s)…`, { count: total })
      : gifMode
        ? format(
            "chat.imageGeneration.generatedGif",
            `Generated ${succeededItems.length || total} GIF`,
            { count: succeededItems.length || total },
          )
        : format(
            "chat.imageGeneration.generated",
            `Generated ${succeededItems.length} image(s)`,
            { count: succeededItems.length },
          );

  if (inspect) {
    const errorText = imageGen?.error || display?.error;
    return (
      <div
        className="my-1 flex items-center gap-1.5 text-ui-xs text-foreground-subtle"
        data-testid="mini-window-inspect-image-status"
      >
        {running ? (
          <Loader2 className="size-3 animate-spin" aria-hidden="true" />
        ) : (
          <Sparkles className="size-3" aria-hidden="true" />
        )}
        <span>{title}</span>
        {errorText ? <span className="truncate text-destructive">{errorText}</span> : null}
      </div>
    );
  }

  const unconfigured =
    !running &&
    (display?.errorCode === IMAGE_GENERATION_ERROR_CODES.notConfigured ||
      display?.errorCode === "image_generation_unavailable" ||
      display?.images.some((item) => item.errorCode === IMAGE_GENERATION_ERROR_CODES.notConfigured));
  const topError =
    !running && display && !display.ok && succeededItems.length === 0 && !unconfigured
      ? display.error
      : imageGen?.error;

  const readyImages: MiniWindowImageItemView[] = succeededItems.flatMap((item) => {
    const state = item.id ? loadedById[item.id] : undefined;
    if (state?.status !== "ready" || !state.src) return [];
    return [
      {
        id: item.id!,
        src: state.src,
        alt: item.label || item.prompt || item.id!,
      },
    ];
  });

  const nonReadySlots = slots.filter((item) => {
    if (!item || running) return true;
    if (item.status === "failed" || !item.id) return true;
    return loadedById[item.id]?.status !== "ready";
  });

  const hasReadyGif = succeededItems.some(
    (item) => (item.isAnimated || item.format === "gif") && item.id && loadedById[item.id]?.status === "ready",
  );

  return (
    <div
      className="my-1.5 grid w-full min-w-0 gap-1.5 [app-region:no-drag]"
      data-testid="mini-window-generate-image-card"
    >
      <div className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
        {running ? (
          <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
        ) : (
          <Sparkles className="size-3 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate">{title}</span>
        {hasReadyGif ? (
          <span className="shrink-0 rounded-sm bg-tag px-1 py-0.5 text-ui-xs font-medium text-foreground">
            GIF
          </span>
        ) : null}
      </div>

      {unconfigured ? (
        <div className="rounded-lg border border-card-border bg-surface px-2.5 py-2 text-ui-xs text-foreground-subtle">
          {format("chat.imageGeneration.notConfigured", "Image generation is not configured.")}
        </div>
      ) : topError ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive-surface px-2.5 py-2 text-ui-xs text-destructive-surface-foreground">
          {topError}
        </div>
      ) : null}

      {!unconfigured && readyImages.length > 0 ? (
        <MiniWindowImageGallery images={readyImages} labels={labels} />
      ) : null}

      {!unconfigured && nonReadySlots.length > 0 ? (
        <div
          className={
            !running && slots.length === 1 ? "grid grid-cols-1 gap-1.5" : "grid grid-cols-2 gap-1.5"
          }
        >
          {slots.map((item, index) => {
            if (!running && item?.id && loadedById[item.id]?.status === "ready") return null;
            if (!item || running) {
              const inputSlot = inputSlots[index];
              return (
                <div
                  key={`skeleton-${index}`}
                  data-testid="mini-window-generate-image-skeleton"
                  className="relative flex min-h-20 w-full flex-col items-center justify-center gap-1 overflow-hidden rounded-lg border border-card-border bg-surface px-2 py-3 text-center"
                  style={{ aspectRatio: computeAspectRatioCss({ aspectRatio: inputSlot?.aspectRatio, size: inputSlot?.size }), maxHeight: "10rem" }}
                >
                  <div className="absolute inset-0 animate-pulse bg-surface-hover" />
                  <Sparkles className="relative size-4 text-foreground-subtlest" aria-hidden="true" />
                  {inputSlot?.label || inputSlot?.prompt ? (
                    <span className="relative line-clamp-2 text-ui-xs text-foreground-subtle">
                      {inputSlot.label || inputSlot.prompt.slice(0, 32)}
                    </span>
                  ) : null}
                </div>
              );
            }
            if (item.status === "failed" || !item.id) {
              return (
                <div
                  key={`failed-${index}`}
                  className="flex min-h-20 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-destructive/40 bg-destructive-surface px-2 py-3 text-center text-ui-xs text-destructive-surface-foreground"
                >
                  <span>{format("chat.imageGeneration.slotFailed", "Generation failed")}</span>
                  {item.error ? <span className="line-clamp-2 opacity-90">{item.error}</span> : null}
                </div>
              );
            }
            const loaded = loadedById[item.id];
            if (loaded?.status === "deleted") {
              return (
                <div
                  key={`deleted-${item.id}`}
                  data-testid="mini-window-generate-image-tombstone"
                  className="flex min-h-20 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-card-border bg-surface px-2 py-3 text-center text-ui-xs text-foreground-subtle"
                >
                  <ImageOff className="size-4 text-foreground-subtlest" aria-hidden="true" />
                  <span>{format("chat.imageGeneration.deleted", "Image deleted")}</span>
                </div>
              );
            }
            if (loaded?.status === "oversized") {
              return (
                <div
                  key={`oversized-${item.id}`}
                  className="flex min-h-20 flex-col items-center justify-center gap-1 rounded-lg border border-card-border bg-surface px-2 py-3 text-center"
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleLoadOversizedGif(item.id!)}
                  >
                    {format(
                      "chat.imageGeneration.playLargeGif",
                      `Load GIF (${((item.bytes ?? 0) / (1024 * 1024)).toFixed(1)} MB)`,
                      { sizeMb: ((item.bytes ?? 0) / (1024 * 1024)).toFixed(1) },
                    )}
                  </Button>
                </div>
              );
            }
            return (
              <div
                key={`loading-${item.id}`}
                className="flex min-h-20 flex-col items-center justify-center gap-1 rounded-lg border border-card-border bg-surface px-2 py-3 text-ui-xs text-foreground-subtle"
              >
                <Loader2 className="size-4 animate-spin text-foreground-subtlest" aria-hidden="true" />
                <span className="truncate">{item.label || item.id}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
