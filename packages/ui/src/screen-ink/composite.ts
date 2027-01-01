/**
 * 合图尺寸计算与可选 Canvas 合成辅助（工单 04 §2.5）。
 * - 1080p（长边 ≤1920）1:1 原分辨率；2K/4K 等比缩到长边 ≤1920。
 * - 底图 + perfect-freehand 墨迹 + 带 #1/#2 编号的旁注气泡合成为 1 张图。
 * - 产物 Blob 由调用方存为 zcode-artifact://，不把 base64 常驻 store。
 */
import { outlineToSvgPath, strokeOutlineForStroke } from "./geometry.js";
import {
  DEFAULT_LABEL_METRICS,
  labelLayout,
  resolveLabelMetrics,
  type LabelMetrics,
} from "./labelLayout.js";
import { isInkLabel, isInkStroke, type InkItem, type InkLabel, type Size } from "./types.js";

export const SCREEN_INK_COMPOSITE_MAX_LONG_EDGE = 1920;

export interface CompositeSize {
  width: number;
  height: number;
  /** 实际应用的长边缩放比例（1080p 为 1） */
  scale: number;
}

export interface ComputeCompositeSizeOptions {
  maxLongEdge?: number;
}

/** 1080p 及以下 1:1；2K/4K 等比缩到长边 ≤ 1920（2K→1920×1080，4K→1920×1080）。 */
export function computeCompositeSize(
  screen: Size,
  options: ComputeCompositeSizeOptions = {},
): CompositeSize {
  const limit =
    typeof options.maxLongEdge === "number" &&
    Number.isFinite(options.maxLongEdge) &&
    options.maxLongEdge > 0
      ? options.maxLongEdge
      : SCREEN_INK_COMPOSITE_MAX_LONG_EDGE;
  const width = Number.isFinite(screen.width) && screen.width > 0 ? screen.width : 1;
  const height = Number.isFinite(screen.height) && screen.height > 0 ? screen.height : 1;
  const longEdge = Math.max(width, height);
  if (longEdge <= limit) {
    return { width: Math.round(width), height: Math.round(height), scale: 1 };
  }
  const ratio = limit / longEdge;
  let targetWidth = Math.max(1, Math.round(width * ratio));
  let targetHeight = Math.max(1, Math.round(height * ratio));
  const targetLongEdge = Math.max(targetWidth, targetHeight);
  if (targetLongEdge > limit) {
    const correction = limit / targetLongEdge;
    targetWidth = Math.max(1, Math.floor(targetWidth * correction));
    targetHeight = Math.max(1, Math.floor(targetHeight * correction));
  }
  return {
    width: targetWidth,
    height: targetHeight,
    scale: Math.min(targetWidth / width, targetHeight / height),
  };
}

/** 根据 hex 背景色选择高对比前景色（用于 #编号角标）。 */
export function contrastTextColor(hex: string): "#ffffff" | "#111111" {
  const normalized = hex.trim().replace(/^#/, "");
  const full =
    normalized.length === 3
      ? normalized
          .split("")
          .map((char) => `${char}${char}`)
          .join("")
      : normalized;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return "#ffffff";
  const red = Number.parseInt(full.slice(0, 2), 16);
  const green = Number.parseInt(full.slice(2, 4), 16);
  const blue = Number.parseInt(full.slice(4, 6), 16);
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  return luminance > 0.62 ? "#111111" : "#ffffff";
}

function roundedRectPath(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  context.beginPath();
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
}

export function drawInkLabel(
  context: CanvasRenderingContext2D,
  label: InkLabel,
  metrics: LabelMetrics = DEFAULT_LABEL_METRICS,
): void {
  const layout = labelLayout(label, metrics);
  roundedRectPath(context, label.x, label.y, layout.width, layout.height, metrics.radius);
  context.fillStyle = "rgba(17, 17, 17, 0.9)";
  context.fill();
  context.lineWidth = 2;
  context.strokeStyle = label.color;
  context.stroke();

  const badgeX = label.x + layout.paddingX;
  const badgeY = label.y + layout.paddingY + (layout.contentHeight - layout.badgeHeight) / 2;
  roundedRectPath(
    context,
    badgeX,
    badgeY,
    layout.badgeWidth,
    layout.badgeHeight,
    layout.badgeHeight / 2,
  );
  context.fillStyle = label.color;
  context.fill();
  context.fillStyle = contrastTextColor(label.color);
  context.font = `600 ${layout.badgeFontSize}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(
    layout.badgeText,
    badgeX + layout.badgeWidth / 2,
    badgeY + layout.badgeHeight / 2,
  );

  const textX = badgeX + layout.badgeWidth + layout.badgeGap;
  const textTop = label.y + layout.paddingY + (layout.contentHeight - layout.textBlockHeight) / 2;
  context.fillStyle = "#ffffff";
  context.font = `${layout.fontSize}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  context.textAlign = "left";
  context.textBaseline = "middle";
  layout.lines.forEach((line, index) => {
    context.fillText(line, textX, textTop + index * layout.lineHeight + layout.lineHeight / 2);
  });
}

export interface CompositeInkRenderOptions {
  /** 主屏干净底图（抓图后的 ImageBitmap / HTMLImageElement / Canvas 等） */
  baseImage: CanvasImageSource;
  screen: Size;
  items: readonly InkItem[];
  maxLongEdge?: number;
  /** 可选背景色（底图透明区域/JPEG 背景） */
  background?: string;
  metrics?: LabelMetrics;
}

export interface CompositeInkRenderResult {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  scale: number;
}

export interface CompositeInkBlobResult {
  blob: Blob;
  width: number;
  height: number;
  scale: number;
}

/**
 * 把底图 + 墨迹 + 旁注气泡画到一张离屏 canvas。仅在浏览器/DOM 环境可用。
 * 调用方需在抓底图前隐藏工具条与调色面板（chromeHidden）。
 */
export function renderScreenInkComposite(
  options: CompositeInkRenderOptions,
): CompositeInkRenderResult {
  if (typeof document === "undefined") {
    throw new Error("renderScreenInkComposite requires a DOM environment");
  }
  const { width, height, scale } = computeCompositeSize(options.screen, {
    maxLongEdge: options.maxLongEdge,
  });
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("2D canvas context is unavailable");
  if (options.background) {
    context.fillStyle = options.background;
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(options.baseImage, 0, 0, width, height);
  const screenWidth = options.screen.width > 0 ? options.screen.width : 1;
  const screenHeight = options.screen.height > 0 ? options.screen.height : 1;
  context.save();
  context.scale(width / screenWidth, height / screenHeight);
  const metrics = options.metrics ?? DEFAULT_LABEL_METRICS;
  for (const item of options.items) {
    if (isInkStroke(item)) {
      const pathData = outlineToSvgPath(strokeOutlineForStroke(item));
      if (!pathData) continue;
      context.globalAlpha = item.opacity;
      context.fillStyle = item.color;
      context.fill(new Path2D(pathData));
      context.globalAlpha = 1;
    } else if (isInkLabel(item)) {
      // 标签自定义宽度由 resolveLabelMetrics 按物理 metrics 夹紧后生效，避免 DPI 缩放后越界。
      drawInkLabel(context, item, resolveLabelMetrics(item, metrics));
    }
  }
  context.restore();
  return { canvas, width, height, scale };
}

export async function renderScreenInkCompositeBlob(
  options: CompositeInkRenderOptions & {
    type?: "image/png" | "image/jpeg";
    quality?: number;
  },
): Promise<CompositeInkBlobResult> {
  const { canvas, width, height, scale } = renderScreenInkComposite(options);
  const type = options.type ?? "image/png";
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, type, options.quality);
  });
  if (!blob) throw new Error("Failed to encode screen ink composite");
  return { blob, width, height, scale };
}

type CaptureScreen = () => Promise<{ ok: boolean; dataBase64?: string; error?: string }>;

async function captureScreenBase64(capture: CaptureScreen) {
  const shot = await capture();
  if (!shot.ok || !shot.dataBase64) throw new Error(shot.error || "capture_failed");
  return shot.dataBase64;
}

/** 合图优先直接使用画布显示的定格帧，只有没有定格帧时才抓取实时底图。 */
export async function loadScreenInkCompositeBaseImage(
  frozenSrc: string | undefined,
  capture: CaptureScreen,
): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = frozenSrc ?? `data:image/png;base64,${await captureScreenBase64(capture)}`;
  await image.decode();
  return image;
}

/** 手动截屏不合成笔迹；独立的 File 让附件不依赖定格帧 Object URL 的生命周期。 */
export async function captureScreenInkAttachment(frozen: Blob | undefined, capture: CaptureScreen) {
  const png =
    frozen ??
    Uint8Array.from(atob(await captureScreenBase64(capture)), (byte) => byte.charCodeAt(0));
  return new File([png], "screen-capture.png", { type: "image/png" });
}
