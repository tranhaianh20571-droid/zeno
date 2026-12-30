import { useState } from "react";
import { ExternalLink, ImageOff } from "lucide-react";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";

export interface WebSearchImagePreviewItem {
  imageUrl: string;
  previewUrl?: string;
  sourceUrl?: string;
  title?: string;
  description?: string;
}

export function extractWebSearchImages(output: unknown): WebSearchImagePreviewItem[] {
  if (!output) return [];
  let candidate: unknown = output;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return [];
    }
  }
  if (!candidate || typeof candidate !== "object") return [];
  const obj = candidate as { images?: unknown; result?: unknown; content?: unknown };
  if (Array.isArray(obj.images)) return normalizeItems(obj.images);
  if (typeof obj.content === "string") {
    try {
      const inner = JSON.parse(obj.content) as { images?: unknown };
      if (Array.isArray(inner.images)) return normalizeItems(inner.images);
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeItems(raw: unknown[]): WebSearchImagePreviewItem[] {
  const out: WebSearchImagePreviewItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const imageUrl = typeof item.imageUrl === "string" ? item.imageUrl.trim() : "";
    const previewUrl = typeof item.previewUrl === "string" ? item.previewUrl.trim() : undefined;
    if (!imageUrl && !previewUrl) continue;
    out.push({
      imageUrl: imageUrl || previewUrl!,
      ...(previewUrl ? { previewUrl } : {}),
      ...(typeof item.sourceUrl === "string" && item.sourceUrl.trim()
        ? { sourceUrl: item.sourceUrl.trim() }
        : {}),
      ...(typeof item.title === "string" && item.title.trim() ? { title: item.title.trim() } : {}),
      ...(typeof item.description === "string" && item.description.trim()
        ? { description: item.description.trim() }
        : {}),
    });
  }
  return out.slice(0, 8);
}

function ThumbnailCard({ item }: { item: WebSearchImagePreviewItem }) {
  const platform = useOptionalPlatform();
  const [stage, setStage] = useState<"preview" | "original" | "failed">(
    item.previewUrl ? "preview" : "original",
  );
  const src = stage === "preview" ? item.previewUrl : stage === "original" ? item.imageUrl : undefined;
  const targetUrl = item.sourceUrl || item.imageUrl;

  const openTarget = () => {
    if (!targetUrl) return;
    if (platform?.openExternal) void platform.openExternal(targetUrl);
    else window.open(targetUrl, "_blank", "noopener,noreferrer");
  };

  return (
    <button
      type="button"
      onClick={openTarget}
      title={item.description || item.title || targetUrl}
      className="group relative flex h-24 w-28 shrink-0 cursor-pointer flex-col overflow-hidden rounded-lg border border-border bg-surface text-left transition-colors hover:border-primary/40"
    >
      {stage !== "failed" && src ? (
        <img
          src={src}
          alt={item.title || item.description || "Search image"}
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
          onError={() => {
            if (stage === "preview" && item.imageUrl && item.imageUrl !== item.previewUrl) {
              setStage("original");
            } else {
              setStage("failed");
            }
          }}
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-2 text-center text-ui-xs text-foreground-subtle">
          <ImageOff className="size-3.5 shrink-0 opacity-70" />
          <span className="line-clamp-2 leading-tight">{item.title || "Image"}</span>
        </div>
      )}
      <span className="pointer-events-none absolute right-1 bottom-1 flex size-4 items-center justify-center rounded bg-background/80 text-foreground opacity-0 transition-opacity group-hover:opacity-100">
        <ExternalLink className="size-2.5" />
      </span>
    </button>
  );
}

export function WebSearchImagesStrip({ output }: { output: unknown }) {
  const images = extractWebSearchImages(output);
  if (images.length === 0) return null;
  return (
    <div className="mt-1.5 flex gap-2 overflow-x-auto pb-1">
      {images.map((item, idx) => (
        <ThumbnailCard key={`${item.imageUrl}-${idx}`} item={item} />
      ))}
    </div>
  );
}
