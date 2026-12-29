import type { ImageGenerationFormat } from "@zcode/shared";

export interface ImageBinaryInfo {
  format: ImageGenerationFormat;
  mimeType: string;
  width: number;
  height: number;
  isAnimated: boolean;
  frameCount: number;
}

const MIME_BY_FORMAT: Record<ImageGenerationFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const EXT_BY_FORMAT: Record<ImageGenerationFormat, string> = {
  png: "png",
  jpeg: "jpg",
  webp: "webp",
  gif: "gif",
};

export function formatToMimeType(format: ImageGenerationFormat): string {
  return MIME_BY_FORMAT[format];
}

export function formatToExtension(format: ImageGenerationFormat): string {
  return EXT_BY_FORMAT[format];
}

export function mimeTypeToFormat(mimeType: string | null | undefined): ImageGenerationFormat | null {
  if (!mimeType) return null;
  const normalized = mimeType.toLowerCase().split(";")[0]?.trim();
  switch (normalized) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpeg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return null;
  }
}

/** 按二进制文件头魔数识别真实格式，绝不依赖代理返回的扩展名或 MIME。 */
export function sniffImageFormat(buffer: Uint8Array): ImageGenerationFormat | null {
  if (buffer.length >= 8) {
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return "png";
    }
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpeg";
  }
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return "webp";
  }
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return "gif";
  }
  return null;
}

function readU16LE(buffer: Uint8Array, offset: number): number {
  return buffer[offset]! | (buffer[offset + 1]! << 8);
}

function readU16BE(buffer: Uint8Array, offset: number): number {
  return (buffer[offset]! << 8) | buffer[offset + 1]!;
}

function readU32BE(buffer: Uint8Array, offset: number): number {
  return (
    ((buffer[offset]! << 24) |
      (buffer[offset + 1]! << 16) |
      (buffer[offset + 2]! << 8) |
      buffer[offset + 3]!) >>>
    0
  );
}

function readPngDimensions(buffer: Uint8Array): { width: number; height: number } {
  if (buffer.length < 24) return { width: 0, height: 0 };
  // 标准 PNG：IHDR 紧随 8 字节签名 + 4 字节长度 + 4 字节类型。
  return { width: readU32BE(buffer, 16), height: readU32BE(buffer, 20) };
}

function readJpegDimensions(buffer: Uint8Array): { width: number; height: number } {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = buffer[offset + 1]!;
    while (marker === 0xff && offset + 2 < buffer.length) {
      offset += 1;
      marker = buffer[offset + 1]!;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const segmentLength = readU16BE(buffer, offset + 2);
    if (segmentLength < 2) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 9 <= buffer.length) {
      return {
        height: readU16BE(buffer, offset + 5),
        width: readU16BE(buffer, offset + 7),
      };
    }
    offset += 2 + segmentLength;
  }
  return { width: 0, height: 0 };
}

function readWebpDimensions(buffer: Uint8Array): { width: number; height: number } {
  if (buffer.length < 16) return { width: 0, height: 0 };
  const chunk = String.fromCharCode(buffer[12]!, buffer[13]!, buffer[14]!, buffer[15]!);
  if (chunk === "VP8X" && buffer.length >= 30) {
    const width = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
    const height = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
    return { width, height };
  }
  if (chunk === "VP8 " && buffer.length >= 30) {
    // frame tag (3) + start code 9D 01 2A (3) + width/height (LE 14 bits)
    const width = readU16LE(buffer, 26) & 0x3fff;
    const height = readU16LE(buffer, 28) & 0x3fff;
    return { width, height };
  }
  if (chunk === "VP8L" && buffer.length >= 25) {
    const bits =
      buffer[21]! | (buffer[22]! << 8) | (buffer[23]! << 16) | (buffer[24]! << 24);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  return { width: 0, height: 0 };
}

function skipGifSubBlocks(buffer: Uint8Array, start: number): number {
  let offset = start;
  while (offset < buffer.length) {
    const blockSize = buffer[offset]!;
    offset += 1;
    if (blockSize === 0) return offset;
    offset += blockSize;
  }
  return offset;
}

function readGifInfo(buffer: Uint8Array): {
  width: number;
  height: number;
  frameCount: number;
} {
  if (buffer.length < 13) return { width: 0, height: 0, frameCount: 0 };
  const width = readU16LE(buffer, 6);
  const height = readU16LE(buffer, 8);
  const packed = buffer[10]!;
  let offset = 13;
  if (packed & 0x80) {
    const globalColorTableSize = 3 * (1 << ((packed & 0x07) + 1));
    offset += globalColorTableSize;
  }
  let frameCount = 0;
  while (offset < buffer.length) {
    const introducer = buffer[offset]!;
    if (introducer === 0x3b) break;
    if (introducer === 0x21) {
      // extension: 0x21 <label> <sub-blocks...>
      offset += 2;
      offset = skipGifSubBlocks(buffer, offset);
      continue;
    }
    if (introducer === 0x2c) {
      frameCount += 1;
      if (offset + 10 > buffer.length) break;
      const imagePacked = buffer[offset + 9]!;
      offset += 10;
      if (imagePacked & 0x80) {
        offset += 3 * (1 << ((imagePacked & 0x07) + 1));
      }
      offset += 1; // LZW minimum code size
      offset = skipGifSubBlocks(buffer, offset);
      continue;
    }
    // 未知字节：尝试跳到下一个块，避免死循环。
    offset += 1;
  }
  return { width, height, frameCount };
}

/** 解析真实图像宽高、是否动图与帧数；未知格式返回 null。 */
export function inspectImageBinary(buffer: Uint8Array): ImageBinaryInfo | null {
  const format = sniffImageFormat(buffer);
  if (!format) return null;
  if (format === "png") {
    const { width, height } = readPngDimensions(buffer);
    return {
      format,
      mimeType: MIME_BY_FORMAT[format],
      width,
      height,
      isAnimated: false,
      frameCount: 1,
    };
  }
  if (format === "jpeg") {
    const { width, height } = readJpegDimensions(buffer);
    return {
      format,
      mimeType: MIME_BY_FORMAT[format],
      width,
      height,
      isAnimated: false,
      frameCount: 1,
    };
  }
  if (format === "webp") {
    const { width, height } = readWebpDimensions(buffer);
    return {
      format,
      mimeType: MIME_BY_FORMAT[format],
      width,
      height,
      isAnimated: false,
      frameCount: 1,
    };
  }
  const gif = readGifInfo(buffer);
  return {
    format,
    mimeType: MIME_BY_FORMAT[format],
    width: gif.width,
    height: gif.height,
    isAnimated: gif.frameCount > 1,
    frameCount: Math.max(gif.frameCount, 1),
  };
}

/** 计算宽高比字符串（如 "16:9" / "1:1"），无法计算时回退 "1:1"。 */
export function computeAspectRatio(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return "1:1";
  }
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(Math.round(width), Math.round(height));
  const w = Math.round(width / divisor);
  const h = Math.round(height / divisor);
  // 太大时回退到两位小数比例，避免画廊骨架用超大整数。
  if (w > 32 || h > 32) return (width / height).toFixed(2);
  return `${w}:${h}`;
}
