/**
 * OpenAI 兼容 ASR 的纯协议解析（无 IO，便于单测）：
 * - SSE（stream=true /audio/transcriptions）事件切分与语义分类；
 * - OpenAI realtime WS 事件分类；
 * - 本地 SenseVoice WS 消息分类；
 * - HTTP 状态 / 上游 error 到 VoiceInputErrorCode 的映射（不静默改投）。
 */
import type { VoiceInputErrorCode } from "#src/voice-input/contract.js";

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

/**
 * 增量 SSE 解析器：按空行切事件，支持 `data:` 多行拼接、注释行与 `\r\n`。
 * 不处理重连（Last-Event-ID）：一次转写只有一个 HTTP 响应。
 */
export class SseParser {
  private buffer = "";
  private dataLines: string[] = [];
  private eventName = "";
  private eventId: string | undefined;

  push(chunk: string): SseEvent[] {
    if (!chunk) return [];
    this.buffer += chunk;
    const events: SseEvent[] = [];
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      this.consumeLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine, events);
      newlineIndex = this.buffer.indexOf("\n");
    }
    return events;
  }

  flush(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer.length > 0) {
      const rawLine = this.buffer;
      this.buffer = "";
      this.consumeLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine, events);
    }
    this.emit(events);
    return events;
  }

  private consumeLine(line: string, events: SseEvent[]): void {
    if (line === "") {
      this.emit(events);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
    else if (field === "event") this.eventName = value;
    else if (field === "id") this.eventId = value;
  }

  private emit(events: SseEvent[]): void {
    if (this.dataLines.length === 0) {
      this.eventName = "";
      this.eventId = undefined;
      return;
    }
    events.push({
      event: this.eventName,
      data: this.dataLines.join("\n"),
      ...(this.eventId !== undefined ? { id: this.eventId } : {}),
    });
    this.dataLines = [];
    this.eventName = "";
    this.eventId = undefined;
  }
}

export type SseTranscriptEvent =
  | { type: "delta"; delta: string }
  | { type: "snapshot"; text: string; final: boolean }
  | { type: "final"; text: string }
  | { type: "done" }
  | { type: "error"; code?: string; message?: string }
  | { type: "ignore" };

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function readErrorPayload(record: Record<string, unknown>): {
  code?: string;
  message?: string;
} {
  const nested = asRecord(record.error);
  const source = nested ?? record;
  const code =
    stringField(source, "code") ??
    stringField(source, "type") ??
    (typeof record.error === "string" ? record.error : undefined);
  const message = stringField(source, "message") ?? stringField(record, "message");
  return {
    ...(code !== undefined ? { code } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

/** 解析单个 SSE `data` 负载为转写语义。 */
export function parseSseTranscriptEvent(data: string): SseTranscriptEvent {
  const trimmed = data.trim();
  if (!trimmed) return { type: "ignore" };
  if (trimmed === "[DONE]") return { type: "done" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { type: "ignore" };
  }
  const record = asRecord(parsed);
  if (!record) return { type: "ignore" };
  const type = stringField(record, "type") ?? "";
  if (type === "error" || (record.error !== undefined && type !== "transcript.text.delta")) {
    return { type: "error", ...readErrorPayload(record) };
  }
  if (type.endsWith(".delta")) {
    const delta = stringField(record, "delta") ?? "";
    return delta ? { type: "delta", delta } : { type: "ignore" };
  }
  if (type.endsWith(".done")) {
    const text = stringField(record, "text") ?? stringField(record, "transcript") ?? "";
    return { type: "final", text };
  }
  const text = stringField(record, "text") ?? stringField(record, "transcript");
  const finalFlag = record.is_final === true || record.final === true || type === "final";
  if (text !== undefined) {
    if (type === "final") return { type: "final", text };
    return { type: "snapshot", text, final: finalFlag };
  }
  const delta = stringField(record, "delta");
  if (delta) return { type: "delta", delta };
  return { type: "ignore" };
}

export type RealtimeWsEvent =
  | { type: "delta"; delta: string }
  | { type: "final"; text: string }
  | { type: "error"; code?: string; message?: string }
  | { type: "session-updated" }
  | { type: "ignore" };

/** OpenAI `/v1/realtime` 转写事件。 */
export function parseRealtimeWsEvent(raw: string): RealtimeWsEvent {
  const record = asRecord(safeJsonParse(raw));
  if (!record) return { type: "ignore" };
  const type = stringField(record, "type") ?? "";
  switch (type) {
    case "session.updated":
      return { type: "session-updated" };
    case "conversation.item.input_audio_transcription.delta": {
      const delta = stringField(record, "delta") ?? "";
      return delta ? { type: "delta", delta } : { type: "ignore" };
    }
    case "conversation.item.input_audio_transcription.completed": {
      const text = stringField(record, "transcript") ?? stringField(record, "text") ?? "";
      return { type: "final", text };
    }
    case "conversation.item.input_audio_transcription.failed":
    case "error":
      return { type: "error", ...readErrorPayload(record) };
    default:
      return { type: "ignore" };
  }
}

export type SenseVoiceWsEvent =
  | { type: "delta"; delta: string }
  | { type: "snapshot"; text: string; final: boolean }
  | { type: "error"; code?: string; message?: string }
  | { type: "ignore" };

/**
 * sherpa-onnx（SenseVoice-Small / OnlineRecognizer）真实 WebSocket 事件：
 * 严格遵循「整句快照替换、不追加」不变量，绝不发出 delta 增量。
 */
export type SherpaOnnxWsEvent =
  | {
      type: "snapshot";
      text: string;
      final: boolean;
      isEof: boolean;
      segment?: number;
      startTime?: number;
      lang?: string;
      emotion?: string;
      event?: string;
    }
  | { type: "done" }
  | { type: "error"; code?: string; message?: string }
  | { type: "ignore" };

const SENSEVOICE_META_TAG_PATTERN = /<\|[a-zA-Z0-9_-]+\|>/g;

/** 清理 SenseVoice 可能残留的 `<|zh|>` / `<|NEUTRAL|>` / `<|Speech|>` / `<|withitn|>` 元数据标签。 */
export function stripSenseVoiceTags(text: string): string {
  if (!text.includes("<|")) return text;
  return text.replace(SENSEVOICE_META_TAG_PATTERN, "").trim();
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * 识别 sherpa-onnx OfflineRecognitionResult::AsJsonString() 帧形态：
 * 上游 C++ `offline-websocket-server` 不输出 `is_final` 字段，完整结果含 lang/emotion/event + 数组字段。
 */
function hasSherpaOfflineResultShape(record: Record<string, unknown>): boolean {
  const hasOfflineMeta =
    typeof record.lang === "string" ||
    typeof record.emotion === "string" ||
    typeof record.event === "string";
  const hasOfflineArrays =
    Array.isArray(record.tokens) ||
    Array.isArray(record.timestamps) ||
    Array.isArray(record.durations) ||
    Array.isArray(record.ys_log_probs) ||
    Array.isArray(record.lang_probs);
  return hasOfflineMeta && hasOfflineArrays;
}

function isExplicitFalse(value: unknown): boolean {
  return value === false;
}

function resolveSherpaFinalFlag(record: Record<string, unknown>): boolean {
  if (record.is_final === true || record.final === true || record.is_eof === true) {
    return true;
  }
  if (isExplicitFalse(record.is_final) || isExplicitFalse(record.final)) {
    return false;
  }
  return hasSherpaOfflineResultShape(record);
}

/**
 * 解析 sherpa-onnx / SenseVoice-Small 原生 WS 帧（strict snapshot semantics）：
 * - `"Done!"` / `"Done"` 控制帧 → `{ type: "done" }`（绝不当作识别文本输出）；
 * - OnlineRecognizerResult JSON（含 `text` / `is_final` / `is_eof` / `segment` / `start_time`）→ 整句快照；
 * - OfflineRecognitionResult JSON（含 `text` / `lang` / `emotion` / `event`）→ 未显式标 `is_final: false` 时判为 final 快照。
 */
export function parseSherpaOnnxWsEvent(raw: string): SherpaOnnxWsEvent {
  const trimmed = raw.trim();
  if (!trimmed) return { type: "ignore" };
  if (trimmed === "Done!" || trimmed === "Done") return { type: "done" };
  const parsed = safeJsonParse(trimmed);
  const record = asRecord(parsed);
  if (!record) return { type: "snapshot", text: stripSenseVoiceTags(trimmed), final: false, isEof: false };
  if (record.error !== undefined || record.type === "error") {
    return { type: "error", ...readErrorPayload(record) };
  }
  const rawText = stringField(record, "text") ?? stringField(record, "transcript");
  if (rawText === undefined) return { type: "ignore" };
  const text = stripSenseVoiceTags(rawText);
  const isEof = record.is_eof === true;
  const finalFlag = resolveSherpaFinalFlag(record);
  const segment = numberField(record, "segment");
  const startTime = numberField(record, "start_time");
  const lang = stringField(record, "lang");
  const emotion = stringField(record, "emotion");
  const event = stringField(record, "event");
  return {
    type: "snapshot",
    text,
    final: finalFlag,
    isEof,
    ...(segment !== undefined ? { segment } : {}),
    ...(startTime !== undefined ? { startTime } : {}),
    ...(lang !== undefined ? { lang } : {}),
    ...(emotion !== undefined ? { emotion } : {}),
    ...(event !== undefined ? { event } : {}),
  };
}

/**
 * 本地 SenseVoice / FunASR / sherpa-onnx runtime WS 消息：
 * `{ text, is_final }`、sherpa-onnx Online/Offline JSON 的 text 均视为整句快照（替换不追加）；
 * 仅在传统兼容包装器显式发送 `delta` 字段时按增量处理；`"Done!"` / `"Done"` 控制帧忽略。
 * 非 JSON 文本按快照处理，兼容最简本地服务。
 */
export function parseSenseVoiceWsEvent(raw: string): SenseVoiceWsEvent {
  const trimmed = raw.trim();
  if (!trimmed) return { type: "ignore" };
  if (trimmed === "Done!" || trimmed === "Done") return { type: "ignore" };
  const parsed = safeJsonParse(trimmed);
  const record = asRecord(parsed);
  if (!record) return { type: "snapshot", text: stripSenseVoiceTags(trimmed), final: false };
  if (record.error !== undefined || record.type === "error") {
    return { type: "error", ...readErrorPayload(record) };
  }
  const delta = stringField(record, "delta");
  if (delta) return { type: "delta", delta };
  const text = stringField(record, "text") ?? stringField(record, "transcript");
  if (text === undefined) return { type: "ignore" };
  return {
    type: "snapshot",
    text: stripSenseVoiceTags(text),
    final: resolveSherpaFinalFlag(record),
  };
}

/**
 * 将解析后的事件归约到当前显示文本：
 * - `snapshot` 严格整句替换（绝不追加）；
 * - `delta` 仅用于兼容旧包装器；`done` / `error` / `ignore` 保持原快照不变。
 */
export function applySenseVoiceSnapshot(
  currentText: string,
  event: SenseVoiceWsEvent | SherpaOnnxWsEvent,
): string {
  if (event.type === "snapshot") return event.text;
  if (event.type === "delta") return currentText + event.delta;
  return currentText;
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 上游 JSON 转写响应：必须包含 string 类型的 text（空串也算合法结果）。 */
export function parseTranscriptionJson(raw: string): string | null {
  const record = asRecord(safeJsonParse(raw));
  if (!record) return null;
  const text = stringField(record, "text");
  if (text !== undefined) return text;
  const nested = asRecord(record.data);
  if (nested && typeof nested.text === "string") return nested.text;
  return null;
}

/** 从错误响应体提取可读消息（调用方必须再做密钥脱敏与截断）。 */
export function extractErrorMessage(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return "";
  const record = asRecord(safeJsonParse(trimmed));
  if (record) {
    const nested = asRecord(record.error);
    const message =
      (nested ? stringField(nested, "message") : undefined) ??
      stringField(record, "message") ??
      (typeof record.error === "string" ? record.error : undefined);
    if (message) return message.slice(0, 500);
  }
  return trimmed.slice(0, 500);
}

export function mapHttpStatusToErrorCode(
  status: number,
  bodyText = "",
): VoiceInputErrorCode {
  const lower = bodyText.toLowerCase();
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate_limited";
  if (status === 408 || status === 504) return "upstream_timeout";
  if (status === 413) return "audio_limit_exceeded";
  if (status === 502 || status === 503 || status === 529) return "unavailable";
  if (status === 400 || status === 422) {
    if (/too short|empty audio|no speech|audio_too_short|empty_audio/.test(lower)) {
      return "audio_too_short";
    }
    if (/too long|too large|maximum|audio_limit|exceeds/.test(lower)) {
      return "audio_limit_exceeded";
    }
    return "failed";
  }
  return "failed";
}

export function mapUpstreamErrorCode(error: {
  code?: string;
  message?: string;
}): VoiceInputErrorCode {
  const code = (error.code ?? "").toLowerCase();
  const message = (error.message ?? "").toLowerCase();
  if (
    code.includes("invalid_api_key") ||
    code.includes("authentication") ||
    code.includes("unauthorized") ||
    code.includes("permission")
  ) {
    return "unauthorized";
  }
  if (
    code.includes("rate_limit") ||
    code.includes("too_many_requests") ||
    code.includes("insufficient_quota")
  ) {
    return "rate_limited";
  }
  if (
    code.includes("audio_too_long") ||
    code.includes("audio_limit") ||
    code.includes("file_too_large")
  ) {
    return "audio_limit_exceeded";
  }
  if (code.includes("audio_too_short") || code.includes("empty_audio")) {
    return "audio_too_short";
  }
  if (code.includes("timeout")) return "upstream_timeout";
  if (code.includes("unavailable") || code.includes("overloaded") || code.includes("server_error")) {
    return "unavailable";
  }
  if (/too short|empty audio|no speech/.test(message)) return "audio_too_short";
  if (/too long|too large|maximum|exceeds/.test(message)) return "audio_limit_exceeded";
  if (/timeout|timed out/.test(message)) return "upstream_timeout";
  return "failed";
}

