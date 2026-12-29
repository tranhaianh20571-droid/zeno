/**
 * 把 MiniWindowMessageItem.parts 分组合并：
 * 相邻 text 合并为一段 Markdown，相邻 image 合并为一组单/多图画廊，tool 独立成精简工具卡。
 * 纯函数，便于单测。
 */
import { isSafeMiniWindowImageSrc } from "./formatters.js";
import type {
  MiniWindowImageAttachment,
  MiniWindowMessageItem,
  MiniWindowMessagePart,
  MiniWindowToolCallSummary,
} from "./types.js";

export type MiniWindowContentSegment =
  | { readonly kind: "text"; readonly key: string; readonly text: string }
  | { readonly kind: "images"; readonly key: string; readonly images: MiniWindowImageAttachment[] }
  | { readonly kind: "tool"; readonly key: string; readonly tool: MiniWindowToolCallSummary };

export function segmentMiniWindowMessageParts(
  message: MiniWindowMessageItem,
): MiniWindowContentSegment[] {
  const rawParts: readonly MiniWindowMessagePart[] =
    message.parts && message.parts.length > 0
      ? message.parts
      : message.content
        ? [{ type: "text", text: message.content }]
        : [];

  const segments: MiniWindowContentSegment[] = [];
  rawParts.forEach((part, index) => {
    const previous = segments.at(-1);
    if (part.type === "text") {
      if (!part.text) return;
      if (previous?.kind === "text") {
        segments[segments.length - 1] = {
          ...previous,
          text: `${previous.text}\n\n${part.text}`,
        };
        return;
      }
      segments.push({ kind: "text", key: `${message.id}:text:${index}`, text: part.text });
      return;
    }
    if (part.type === "image") {
      const hasSafeSrc = Boolean(part.image.src && isSafeMiniWindowImageSrc(part.image.src));
      const hasArtifactRef = Boolean(part.image.artifactRef?.startsWith("zcode-artifact://"));
      if (!hasSafeSrc && !hasArtifactRef) return;
      if (previous?.kind === "images") {
        segments[segments.length - 1] = {
          ...previous,
          images: [...previous.images, part.image],
        };
        return;
      }
      segments.push({
        kind: "images",
        key: `${message.id}:images:${index}`,
        images: [part.image],
      });
      return;
    }
    segments.push({
      kind: "tool",
      key: `${message.id}:tool:${part.tool.id || index}`,
      tool: part.tool,
    });
  });

  return segments;
}
