/**
 * 有界内存的 PCM16 WAV 打包（工单 04 §2.6）。
 *
 * OpenAI 兼容 `/audio/transcriptions` 需要完整音频文件；桌面端采集的是 16kHz 单声道 PCM16LE。
 * 这里只做两件事：在内存里按上限累积 PCM 字节、结束时封装成 RIFF/WAVE 头 + data。
 * 不落盘、不编码压缩、不重采样；超过上限时由调用方以 `audio_limit_exceeded` 结束会话。
 */

export const PCM16_WAV_SAMPLE_RATE = 16_000;
export const PCM16_WAV_CHANNELS = 1;
export const PCM16_WAV_BITS_PER_SAMPLE = 16;
/** 16kHz × 1ch × 2byte = 32000 B/s */
export const PCM16_WAV_BYTE_RATE = PCM16_WAV_SAMPLE_RATE * PCM16_WAV_CHANNELS * 2;

/** 默认 120 秒（3,840,000 字节）：足够单句语音，又避免无界累积。 */
export const DEFAULT_MAX_AUDIO_BYTES = PCM16_WAV_BYTE_RATE * 120;
/** 默认 50ms（1600 字节）：过短音频直接报 audio_too_short，不发起请求。 */
export const DEFAULT_MIN_AUDIO_BYTES = PCM16_WAV_BYTE_RATE * 0.05;
/** 硬上限 64MB，防止错误配置把内存无界撑大。 */
export const HARD_MAX_AUDIO_BYTES = 64 * 1024 * 1024;

export interface EncodePcm16WavOptions {
  sampleRate?: number;
  channels?: number;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    view.setUint8(offset + index, text.charCodeAt(index));
  }
}

/**
 * 把 PCM16LE 字节封装为 WAV。
 * 奇数长度时在末尾补 0 字节，保证 data 块字对齐且 PCM16 采样完整。
 */
export function encodePcm16Wav(
  pcm: Uint8Array,
  options: EncodePcm16WavOptions = {},
): Uint8Array {
  const sampleRate = options.sampleRate ?? PCM16_WAV_SAMPLE_RATE;
  const channels = options.channels ?? PCM16_WAV_CHANNELS;
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  const dataLength = pcm.byteLength + (pcm.byteLength % 2);
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, PCM16_WAV_BITS_PER_SAMPLE, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataLength, true);
  bytes.set(pcm, 44);
  return bytes;
}

function clampMaxBytes(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_MAX_AUDIO_BYTES;
  return Math.max(2, Math.min(HARD_MAX_AUDIO_BYTES, Math.floor(value)));
}

/**
 * 有界 PCM16 累积器：超过 maxBytes 的 append 不写入并返回 false。
 * 每块数据会复制一份，调用方可以复用底层 buffer。
 */
export class Pcm16AudioBuffer {
  private readonly chunks: Uint8Array[] = [];
  private totalBytes = 0;
  private maxBytes: number;

  constructor(options: { maxBytes?: number } = {}) {
    this.maxBytes = clampMaxBytes(options.maxBytes ?? DEFAULT_MAX_AUDIO_BYTES);
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get maxAudioBytes(): number {
    return this.maxBytes;
  }

  get exceedsLimit(): boolean {
    return this.totalBytes > this.maxBytes;
  }

  setMaxBytes(maxBytes: number): void {
    this.maxBytes = clampMaxBytes(maxBytes);
  }

  /** 追加 PCM16 字节；超过上限时不写入并返回 false。 */
  append(chunk: Uint8Array): boolean {
    if (chunk.byteLength === 0) return true;
    if (this.totalBytes + chunk.byteLength > this.maxBytes) return false;
    this.chunks.push(chunk.slice());
    this.totalBytes += chunk.byteLength;
    return true;
  }

  /** 拼接全部 PCM 字节；奇数长度末尾补 0 字节。 */
  toPcm16(): Uint8Array {
    const padded = this.totalBytes + (this.totalBytes % 2);
    const result = new Uint8Array(padded);
    let offset = 0;
    for (const chunk of this.chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  }

  toWav(): Uint8Array {
    return encodePcm16Wav(this.toPcm16());
  }

  clear(): void {
    this.chunks.length = 0;
    this.totalBytes = 0;
  }
}
