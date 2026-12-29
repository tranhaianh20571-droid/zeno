/**
 * OpenAI 兼容 ASR 适配器的配置校验与 URL 推导（工单 04 §2.6）。
 *
 * 配置来自设置项（voiceInputBaseUrl / voiceInputApiKey / voiceInputModel / voiceInputLanguage），
 * 每次 start 重新读取，校验失败直接以 failed 结束，不静默改投官方 ASR 或其它端点。
 */
import type { VoiceInputStreamingTransport } from "#src/voice-input/contract.js";
import {
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_MIN_AUDIO_BYTES,
  HARD_MAX_AUDIO_BYTES,
} from "./pcmWav.js";

export type OpenAiCompatibleTransport = "http" | "sse" | "realtime-ws" | "sensevoice-ws";

export interface OpenAiCompatibleVoiceInputConfig {
  /** 服务根地址，例如 https://api.openai.com/v1 或 http://127.0.0.1:8000/v1 */
  baseUrl: string;
  /** API Key；本地离线服务可留空。绝不写日志、事件或错误消息 */
  apiKey?: string;
  /** 模型名，例如 whisper-1 / gpt-4o-transcribe / sensevoice-small */
  model: string;
  /** 传输方式；默认 "http"（非流式，安全抢跑不可用） */
  transport?: OpenAiCompatibleTransport;
  /** 单次录音 PCM 字节上限，默认 120 秒（3,840,000 字节） */
  maxAudioBytes?: number;
  /** 最短 PCM 字节数，低于此值返回 audio_too_short，默认 50ms（1600 字节） */
  minAudioBytes?: number;
  /** 可选请求超时（毫秒）；0 或未设置表示不设客户端超时 */
  requestTimeoutMs?: number;
}

export interface NormalizedOpenAiCompatibleConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  transport: OpenAiCompatibleTransport;
  maxAudioBytes: number;
  minAudioBytes: number;
  requestTimeoutMs: number;
}

export class AsrConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AsrConfigError";
  }
}

const TRANSPORTS: readonly OpenAiCompatibleTransport[] = [
  "http",
  "sse",
  "realtime-ws",
  "sensevoice-ws",
];

export function isWsTransport(transport: OpenAiCompatibleTransport): boolean {
  return transport === "realtime-ws" || transport === "sensevoice-ws";
}

export function toCapabilityTransport(
  transport: OpenAiCompatibleTransport,
): VoiceInputStreamingTransport {
  switch (transport) {
    case "sse":
      return "openai-sse";
    case "realtime-ws":
      return "openai-realtime-ws";
    case "sensevoice-ws":
      return "openai-sensevoice-ws";
    default:
      return "openai-http";
  }
}

export function languageToIsoCode(language: string): string | undefined {
  const trimmed = language.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return undefined;
  if (trimmed.toLowerCase().startsWith("zh")) return "zh";
  if (trimmed.toLowerCase().startsWith("en")) return "en";
  const base = trimmed.split(/[-_]/, 1)[0]!;
  return base.toLowerCase();
}

function readInteger(
  value: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new AsrConfigError(`${field} must be an integer`);
  }
  if (value < min || value > max) {
    throw new AsrConfigError(`${field} must be between ${min} and ${max}`);
  }
  return value;
}

export function normalizeOpenAiCompatibleConfig(
  raw: OpenAiCompatibleVoiceInputConfig | undefined | null,
): NormalizedOpenAiCompatibleConfig {
  if (!raw) throw new AsrConfigError("OpenAI-compatible ASR config is required");
  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
  if (!baseUrl) throw new AsrConfigError("baseUrl is required");
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new AsrConfigError("baseUrl is not a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new AsrConfigError("baseUrl must not contain credentials");
  }
  const transport = raw.transport ?? "http";
  if (!TRANSPORTS.includes(transport)) {
    throw new AsrConfigError("transport is not supported");
  }
  const protocol = parsed.protocol.toLowerCase();
  const allowedProtocols =
    transport === "http" || transport === "sse"
      ? ["http:", "https:"]
      : ["http:", "https:", "ws:", "wss:"];
  if (!allowedProtocols.includes(protocol)) {
    throw new AsrConfigError(
      `baseUrl protocol ${protocol} is not supported for transport ${transport}`,
    );
  }
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!model) throw new AsrConfigError("model is required");
  const maxAudioBytes = readInteger(
    raw.maxAudioBytes,
    "maxAudioBytes",
    DEFAULT_MAX_AUDIO_BYTES,
    2,
    HARD_MAX_AUDIO_BYTES,
  );
  const minAudioBytes = readInteger(
    raw.minAudioBytes,
    "minAudioBytes",
    Math.min(DEFAULT_MIN_AUDIO_BYTES, maxAudioBytes),
    0,
    maxAudioBytes,
  );
  const requestTimeoutMs = readInteger(
    raw.requestTimeoutMs,
    "requestTimeoutMs",
    0,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const apiKey =
    typeof raw.apiKey === "string" ? raw.apiKey.trim().replace(/^Bearer\s+/i, "") : "";
  return {
    baseUrl,
    apiKey,
    model,
    transport,
    maxAudioBytes,
    minAudioBytes,
    requestTimeoutMs,
  };
}

/** `POST {baseUrl}/audio/transcriptions`；已带路径时不再重复拼接。 */
export function buildTranscriptionUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return /\/audio\/transcriptions$/i.test(trimmed)
    ? trimmed
    : `${trimmed}/audio/transcriptions`;
}

/** `WS {baseUrl}/realtime?model={model}`（baseUrl 通常是 https://host/v1）。 */
export function buildRealtimeWsUrl(baseUrl: string, model: string): string {
  const url = new URL(baseUrl.trim());
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = /\/realtime$/i.test(path) ? path : `${path}/realtime`;
  url.searchParams.set("model", model);
  return url.href;
}

/** 本地 SenseVoice WS：baseUrl 直接作为 WS 根地址，仅做 http(s)→ws(s) 协议转换。 */
export function buildSenseVoiceWsUrl(baseUrl: string): string {
  const url = new URL(baseUrl.trim());
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  return url.href;
}
