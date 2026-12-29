/**
 * 小浮窗纯格式化与视图状态推导函数（无 React、无 IO，方便直接穷举单测）。
 */
import type {
  MiniWindowMessageItem,
  MiniWindowMessagePart,
  MiniWindowToolCallSummary,
} from "./types.js";

export function canSubmitMiniWindowDraft(draft: string, isVoiceBusy = false): boolean {
  if (isVoiceBusy) return false;
  return draft.trim().length > 0;
}

export function isMiniWindowComposerSubmitKey(event: {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}): boolean {
  if (event.key !== "Enter") return false;
  if (event.shiftKey) return false;
  // 中文/日文/韩文输入法组词期间 Enter 只确认候选词，不发送消息。
  if (event.isComposing || event.keyCode === 229) return false;
  return true;
}

/** 会话下拉去重 + 按 updatedAt 降序（缺省保持原顺序）。 */
export function normalizeMiniWindowSessionOptions(
  options: ReadonlyArray<{ id: string; title: string; updatedAt?: number }>,
  currentTitle?: string,
): Array<{ id: string; label: string; updatedAt?: number }> {
  const seen = new Set<string>();
  const result: Array<{ id: string; label: string; updatedAt?: number; order: number }> = [];
  options.forEach((option, index) => {
    const id = option.id.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const trimmedTitle = option.title.trim();
    result.push({
      id,
      label: trimmedTitle || id,
      ...(typeof option.updatedAt === "number" ? { updatedAt: option.updatedAt } : {}),
      order: index,
    });
  });
  if (currentTitle !== undefined && currentTitle.trim() && !seen.has("__current__")) {
    // 当前会话不在列表中（如刚新建尚未落盘）时提供占位显示
  }
  result.sort((a, b) => {
    if (a.updatedAt !== undefined && b.updatedAt !== undefined && a.updatedAt !== b.updatedAt) {
      return b.updatedAt - a.updatedAt;
    }
    return a.order - b.order;
  });
  return result.map(({ id, label, updatedAt }) =>
    updatedAt !== undefined ? { id, label, updatedAt } : { id, label },
  );
}

export function normalizeMiniWindowMessageParts(
  message: MiniWindowMessageItem,
): MiniWindowMessagePart[] {
  if (message.parts && message.parts.length > 0) return [...message.parts];
  const text = message.content ?? "";
  return text ? [{ type: "text", text }] : [];
}

export function collectMiniWindowImages(message: MiniWindowMessageItem): Array<{
  id: string;
  src: string;
  alt?: string;
}> {
  const images: Array<{ id: string; src: string; alt?: string }> = [];
  for (const part of normalizeMiniWindowMessageParts(message)) {
    if (part.type !== "image") continue;
    if (!part.image.src || !isSafeMiniWindowImageSrc(part.image.src)) continue;
    images.push({
      id: part.image.id,
      src: part.image.src,
      ...(part.image.alt ? { alt: part.image.alt } : {}),
    });
  }
  return images;
}

/** 仅允许 data:image/、https:、blob:、zcode-media: 等可预览协议，拒绝 javascript:/file: 直链。 */
export function isSafeMiniWindowImageSrc(src: string): boolean {
  const trimmed = src.trim().toLowerCase();
  return (
    trimmed.startsWith("data:image/") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://localhost") ||
    trimmed.startsWith("http://127.0.0.1") ||
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("zcode-media:") ||
    trimmed.startsWith("/")
  );
}

export function isSafeMiniWindowExternalUrl(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  return trimmed.startsWith("https://") || trimmed.startsWith("http://");
}

export function clampImageGalleryIndex(index: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(total - 1, index));
}

export function toolStatusTone(
  status: MiniWindowToolCallSummary["status"],
): "progress" | "success" | "warning" | "destructive" {
  switch (status) {
    case "running":
    case "pending":
      return "progress";
    case "success":
      return "success";
    case "error":
      return "destructive";
    case "cancelled":
      return "warning";
  }
}
