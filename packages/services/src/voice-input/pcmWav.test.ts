import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_AUDIO_BYTES,
  Pcm16AudioBuffer,
  encodePcm16Wav,
} from "./pcmWav.js";

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function readUint16(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(offset, true);
}

describe("encodePcm16Wav", () => {
  it("writes a valid 16kHz mono PCM16 RIFF/WAVE header and payload", () => {
    const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    const wav = encodePcm16Wav(pcm);
    expect(wav.byteLength).toBe(44 + pcm.byteLength);
    expect(readAscii(wav, 0, 4)).toBe("RIFF");
    expect(readUint32(wav, 4)).toBe(36 + pcm.byteLength);
    expect(readAscii(wav, 8, 4)).toBe("WAVE");
    expect(readAscii(wav, 12, 4)).toBe("fmt ");
    expect(readUint32(wav, 16)).toBe(16);
    expect(readUint16(wav, 20)).toBe(1);
    expect(readUint16(wav, 22)).toBe(1);
    expect(readUint32(wav, 24)).toBe(16_000);
    expect(readUint32(wav, 28)).toBe(32_000);
    expect(readUint16(wav, 32)).toBe(2);
    expect(readUint16(wav, 34)).toBe(16);
    expect(readAscii(wav, 36, 4)).toBe("data");
    expect(readUint32(wav, 40)).toBe(pcm.byteLength);
    expect(Array.from(wav.slice(44))).toEqual([...pcm]);
  });

  it("pads odd PCM lengths to a complete 16-bit sample", () => {
    const wav = encodePcm16Wav(new Uint8Array([1, 2, 3]));
    expect(wav.byteLength).toBe(44 + 4);
    expect(readUint32(wav, 40)).toBe(4);
    expect(Array.from(wav.slice(44))).toEqual([1, 2, 3, 0]);
  });

  it("honours custom sample rate and channel count", () => {
    const wav = encodePcm16Wav(new Uint8Array([0, 0]), { sampleRate: 8000, channels: 2 });
    expect(readUint16(wav, 22)).toBe(2);
    expect(readUint32(wav, 24)).toBe(8000);
    expect(readUint32(wav, 28)).toBe(32_000);
    expect(readUint16(wav, 32)).toBe(4);
  });
});

describe("Pcm16AudioBuffer", () => {
  it("concatenates chunks across odd boundaries and copies input", () => {
    const buffer = new Pcm16AudioBuffer({ maxBytes: 16 });
    const first = new Uint8Array([1, 2, 3]);
    expect(buffer.append(first)).toBe(true);
    first[0] = 99;
    expect(buffer.append(new Uint8Array([4, 5, 6]))).toBe(true);
    expect(buffer.byteLength).toBe(6);
    expect([...buffer.toPcm16()]).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("pads odd total length and produces a WAV matching encodePcm16Wav", () => {
    const buffer = new Pcm16AudioBuffer({ maxBytes: 16 });
    buffer.append(new Uint8Array([9, 8, 7]));
    const wav = buffer.toWav();
    expect(wav).toEqual(encodePcm16Wav(new Uint8Array([9, 8, 7, 0])));
  });

  it("rejects chunks that exceed the bounded limit without mutating state", () => {
    const buffer = new Pcm16AudioBuffer({ maxBytes: 4 });
    expect(buffer.append(new Uint8Array([1, 2, 3, 4]))).toBe(true);
    expect(buffer.append(new Uint8Array([5]))).toBe(false);
    expect(buffer.byteLength).toBe(4);
    expect([...buffer.toPcm16()]).toEqual([1, 2, 3, 4]);
  });

  it("tracks limit changes and resets on clear", () => {
    const buffer = new Pcm16AudioBuffer();
    expect(buffer.maxAudioBytes).toBe(DEFAULT_MAX_AUDIO_BYTES);
    buffer.append(new Uint8Array([1, 2, 3, 4]));
    buffer.setMaxBytes(2);
    expect(buffer.exceedsLimit).toBe(true);
    expect(buffer.append(new Uint8Array([5, 6]))).toBe(false);
    buffer.clear();
    expect(buffer.byteLength).toBe(0);
    expect(buffer.exceedsLimit).toBe(false);
    expect(buffer.append(new Uint8Array([7, 8]))).toBe(true);
  });
});
