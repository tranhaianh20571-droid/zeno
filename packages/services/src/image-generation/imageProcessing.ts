import { Jimp, JimpMime, ResizeStrategy } from "jimp";
// sharp 为可选原生加速（部分桌面宿主未内置 libvips）；动态加载失败时回退纯 JS Jimp。
// GIF 关键帧若宿主无 sharp 则按 Spec 退化为首帧 + 动图帧元数据，绝不改写原 GIF。
type SharpFactory = (typeof import("sharp"))["default"];
let sharpLoaderPromise: Promise<SharpFactory | null> | null = null;
function loadSharp(): Promise<SharpFactory | null> {
  if (!sharpLoaderPromise) {
    sharpLoaderPromise = import("sharp")
      .then((mod) => (mod.default ?? mod) as SharpFactory)
      .catch(() => null);
  }
  return sharpLoaderPromise;
}

export const IMAGE_THUMBNAIL_MAX_EDGE = 512;
export const IMAGE_CONTACT_SHEET_MAX_EDGE = 1024;
type JimpImage = Awaited<ReturnType<typeof Jimp.read>>;
const CONTACT_SHEET_JPEG_QUALITY = 80;
/** 缩略图统一输出静态 WebP（spec §2.1：thumbs/<imageId>.webp）。 */
export const THUMBNAIL_MIME_TYPE = "image/webp" as const;
const THUMBNAIL_WEBP_QUALITY = 78;
/** GIF 验图关键帧条带最多抽 3 帧（首/中/尾）。 */
export const GIF_KEYFRAME_MAX_FRAMES = 3;

export interface ProcessedImage {
  data: Buffer;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  width: number;
  height: number;
}

/**
 * 静态图缩略图：最大边 ≤ 512px 的 WebP。
 * GIF 绝不调用此函数——调用方必须保证仅对静态图生成缩略图，避免把动图压平为第一帧。
 */
export async function createStaticThumbnail(
  input: Uint8Array,
  maxEdge = IMAGE_THUMBNAIL_MAX_EDGE,
): Promise<ProcessedImage | null> {
  try {
    const sharp = await loadSharp();
    if (sharp) {
      const image = sharp(Buffer.from(input), { animated: false });
      const meta = await image.metadata();
      const width = meta.width ?? 0;
      const height = meta.height ?? 0;
      if (!width || !height) return null;
      const needsResize = Math.max(width, height) > maxEdge;
      const pipeline = needsResize
        ? image.resize({ width: maxEdge, height: maxEdge, fit: "inside" })
        : image;
      const data = await pipeline.webp({ quality: THUMBNAIL_WEBP_QUALITY }).toBuffer();
      const outMeta = await sharp(data).metadata();
      return {
        data,
        mimeType: THUMBNAIL_MIME_TYPE,
        width: outMeta.width ?? width,
        height: outMeta.height ?? height,
      };
    }
    // Jimp 不支持编码 WebP，宿主无 sharp 时返回 null 由上层回退原图展示，避免伪 WebP 后缀。
    return null;
  } catch {
    // 失败时优雅回退：调用方保留原图展示。
    return null;
  }
}

interface ContactSheetCell {
  data: Uint8Array;
  label?: string;
}

const GLYPHS: Record<string, string[]> = {
  "#": ["01010", "11111", "01010", "01010", "11111", "01010", "01010"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
};

function drawGlyphText(
  image: JimpImage,
  text: string,
  originX: number,
  originY: number,
  scale: number,
  color: number,
): void {
  let cursorX = originX;
  for (const char of text) {
    const glyph = GLYPHS[char];
    if (glyph) {
      for (let row = 0; row < glyph.length; row += 1) {
        const line = glyph[row]!;
        for (let col = 0; col < line.length; col += 1) {
          if (line[col] !== "1") continue;
          for (let dy = 0; dy < scale; dy += 1) {
            for (let dx = 0; dx < scale; dx += 1) {
              const x = cursorX + col * scale + dx;
              const y = originY + row * scale + dy;
              if (x >= 0 && y >= 0 && x < image.bitmap.width && y < image.bitmap.height) {
                image.setPixelColor(color, x, y);
              }
            }
          }
        }
      }
    }
    cursorX += 6 * scale;
  }
}

function drawBadge(
  image: JimpImage,
  label: string,
  x: number,
  y: number,
): void {
  const scale = 3;
  const padding = 8;
  const textWidth = label.length * 6 * scale;
  const textHeight = 7 * scale;
  const boxWidth = textWidth + padding * 2;
  const boxHeight = textHeight + padding * 2;
  for (let dy = 0; dy < boxHeight; dy += 1) {
    for (let dx = 0; dx < boxWidth; dx += 1) {
      const px = x + dx;
      const py = y + dy;
      if (px < 0 || py < 0 || px >= image.bitmap.width || py >= image.bitmap.height) continue;
      image.setPixelColor(0x000000cc, px, py);
    }
  }
  drawGlyphText(image, label, x + padding, y + padding, scale, 0xffffffff);
}

async function decodeStaticFrame(input: Uint8Array) {
  const image = await Jimp.read(Buffer.from(input));
  return image;
}

async function placeContained(
  target: JimpImage,
  source: JimpImage,
  cellX: number,
  cellY: number,
  cellSize: number,
  background: number,
): Promise<void> {
  // 先填充单元格背景（深色），再等比缩放居中合成。
  for (let dy = 0; dy < cellSize; dy += 1) {
    for (let dx = 0; dx < cellSize; dx += 1) {
      const px = cellX + dx;
      const py = cellY + dy;
      if (px >= 0 && py >= 0 && px < target.bitmap.width && py < target.bitmap.height) {
        target.setPixelColor(background, px, py);
      }
    }
  }
  const scale = Math.min(cellSize / source.bitmap.width, cellSize / source.bitmap.height);
  const drawWidth = Math.max(1, Math.round(source.bitmap.width * scale));
  const drawHeight = Math.max(1, Math.round(source.bitmap.height * scale));
  const resized = source.clone();
  resized.resize({ w: drawWidth, h: drawHeight, mode: ResizeStrategy.BICUBIC });
  target.composite(resized, cellX + Math.floor((cellSize - drawWidth) / 2), cellY + Math.floor((cellSize - drawHeight) / 2));
}

/**
 * 按需验图合成：
 * - 1 张：缩放到最大边 ≤ maxEdge 的单张 JPEG；
 * - 2–4 张：2×2 Contact Sheet（总尺寸 ≤ maxEdge×maxEdge），每格带 #1..#4 角标；
 * GIF 已在 service 层提取首帧后传入，保持静态条带/首帧语义。
 */
export async function composeInspectionImage(
  cells: readonly ContactSheetCell[],
  options: { maxEdge?: number } = {},
): Promise<ProcessedImage | null> {
  const maxEdge = options.maxEdge ?? IMAGE_CONTACT_SHEET_MAX_EDGE;
  const nonEmpty = cells.filter((cell) => cell.data.byteLength > 0);
  if (nonEmpty.length === 0) return null;

  if (nonEmpty.length === 1) {
    try {
      const image = await decodeStaticFrame(nonEmpty[0]!.data);
      if (Math.max(image.bitmap.width, image.bitmap.height) > maxEdge) {
        image.scaleToFit({ w: maxEdge, h: maxEdge, mode: ResizeStrategy.BICUBIC });
      }
      const data = await image.getBuffer(JimpMime.jpeg, {
        quality: CONTACT_SHEET_JPEG_QUALITY,
      });
      return {
        data,
        mimeType: "image/jpeg",
        width: image.bitmap.width,
        height: image.bitmap.height,
      };
    } catch {
      return null;
    }
  }

  const cellSize = Math.floor(maxEdge / 2);
  const canvasSize = cellSize * 2;
  try {
    const canvas = new Jimp({
      width: canvasSize,
      height: canvasSize,
      color: 0x111111ff,
    }) as unknown as JimpImage;
    for (let index = 0; index < Math.min(nonEmpty.length, 4); index += 1) {
      const cell = nonEmpty[index]!;
      const source = await decodeStaticFrame(cell.data);
      const column = index % 2;
      const row = Math.floor(index / 2);
      const cellX = column * cellSize;
      const cellY = row * cellSize;
      await placeContained(canvas, source, cellX, cellY, cellSize, 0x1a1a1aff);
      drawBadge(canvas, `#${index + 1}`, cellX + 12, cellY + 12);
    }
    const data = await canvas.getBuffer(JimpMime.jpeg, { quality: CONTACT_SHEET_JPEG_QUALITY });
    return { data, mimeType: "image/jpeg", width: canvas.bitmap.width, height: canvas.bitmap.height };
  } catch {
    return null;
  }
}

/** 提取 GIF 首帧为静态 JPEG（解码器仅支持首帧时的优雅降级）。 */
export async function extractGifFirstFrame(input: Uint8Array): Promise<Buffer | null> {
  try {
    const image = await Jimp.read(Buffer.from(input));
    return await image.getBuffer(JimpMime.jpeg, { quality: CONTACT_SHEET_JPEG_QUALITY });
  } catch {
    return null;
  }
}

/**
 * GIF 关键帧抽取：sharp 按 animated pages 解出首/中/尾最多 3 帧静态 PNG。
 * 解码失败时由调用方退化为 Jimp 首帧。
 */
export async function extractGifKeyframes(
  input: Uint8Array,
  maxFrames = GIF_KEYFRAME_MAX_FRAMES,
): Promise<Buffer[] | null> {
  try {
    const sharp = await loadSharp();
    if (!sharp) return null;
    const buffer = Buffer.from(input);
    const meta = await sharp(buffer, { animated: true }).metadata();
    const pages = meta.pages ?? 1;
    if (pages <= 1 || !meta.width || !meta.height) return null;
    const frameIndexes = [0, Math.floor((pages - 1) / 2), pages - 1]
      .slice(0, Math.max(1, Math.min(maxFrames, GIF_KEYFRAME_MAX_FRAMES)))
      .filter((value, index, all) => all.indexOf(value) === index);
    const frames: Buffer[] = [];
    for (const pageIndex of frameIndexes) {
      const frame = await sharp(buffer, { page: pageIndex }).png().toBuffer();
      frames.push(frame);
    }
    return frames.length > 0 ? frames : null;
  } catch {
    return null;
  }
}

/** 关键帧条带：横向等高拼接（总宽 ≤ maxEdge），用于单张动图验图。 */
export async function composeKeyframeStrip(
  frames: readonly Buffer[],
  maxEdge = IMAGE_CONTACT_SHEET_MAX_EDGE,
): Promise<ProcessedImage | null> {
  if (frames.length === 0) return null;
  try {
    const sharp = await loadSharp();
    if (!sharp) return null;
    const metas = await Promise.all(
      frames.map(async (frame) => await sharp(frame).metadata()),
    );
    const frameWidth = Math.max(1, ...metas.map((meta) => meta.width ?? 0));
    const frameHeight = Math.max(1, ...metas.map((meta) => meta.height ?? 0));
    const count = frames.length;
    const cellWidth = Math.max(1, Math.floor(maxEdge / count));
    const scale = Math.min(cellWidth / frameWidth, maxEdge / frameHeight);
    const drawWidth = Math.max(1, Math.round(frameWidth * scale));
    const drawHeight = Math.max(1, Math.round(frameHeight * scale));
    const composites: Array<{ input: Buffer; left: number; top: number }> = [];
    for (let index = 0; index < count; index += 1) {
      const resized = await sharp(frames[index]!)
        .resize({ width: drawWidth, height: drawHeight, fit: "fill" })
        .png()
        .toBuffer();
      composites.push({ input: resized, left: index * drawWidth, top: 0 });
    }
    const data = await sharp({
      create: {
        width: drawWidth * count,
        height: drawHeight,
        channels: 3,
        background: { r: 0x11, g: 0x11, b: 0x11 },
      },
    })
      .composite(composites)
      .jpeg({ quality: CONTACT_SHEET_JPEG_QUALITY })
      .toBuffer();
    return { data, mimeType: "image/jpeg", width: drawWidth * count, height: drawHeight };
  } catch {
    return null;
  }
}
