/**
 * OpenAI 兼容 ASR 会话状态与传输层共享钩子（HTTP/SSE/WS 共用）。
 * 只描述一次 attempt 的可变状态与回调，不包含服务生命周期。
 */
import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import type { VoiceInputErrorCode } from "#src/voice-input/contract.js";
import type { NormalizedOpenAiCompatibleConfig } from "./openAiCompatibleConfig.js";
import type { VoiceInputSocket } from "./openAiCompatibleSocket.js";
import type { Pcm16AudioBuffer } from "./pcmWav.js";

export interface OpenAiCompatibleSession {
  attemptId: string;
  language: "zh-CN" | "en-US";
  /** 用户设置的语言覆盖（ISO 或 "auto"）；"auto" 时请求不发送 language 字段 */
  languageCode?: string;
  startedAt: number;
  config: NormalizedOpenAiCompatibleConfig | null;
  buffer: Pcm16AudioBuffer;
  controller: AbortController;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
  timedOut: boolean;
  settled: boolean;
  startedEmitted: boolean;
  finishRequested: boolean;
  finishHandled: boolean;
  socket: VoiceInputSocket | null;
  socketOpened: boolean;
  pendingAudio: Uint8Array[];
  /** delta 协议的累计文本；snapshot 协议直接覆盖 */
  streamText: string;
  lastSnapshot: string;
  lastForwarded: string;
  finalNotified: boolean;
}

export interface OpenAiSessionHooks {
  readonly log: ServiceLogger;
  isCurrent(session: OpenAiCompatibleSession): boolean;
  emitPartial(session: OpenAiCompatibleSession, text: string): void;
  complete(session: OpenAiCompatibleSession, text: string): void;
  fail(
    session: OpenAiCompatibleSession,
    code: VoiceInputErrorCode,
    detail: Record<string, unknown>,
  ): void;
  /** 密钥脱敏（传输层日志/错误 detail 写日志前使用） */
  sanitize(text: string): string;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function isAbortLike(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

export function isSessionActive(
  session: OpenAiCompatibleSession,
  hooks: OpenAiSessionHooks,
): boolean {
  return hooks.isCurrent(session) && !session.settled;
}

export function closeQuietly(socket: VoiceInputSocket | null): void {
  if (!socket) return;
  try {
    if (socket.readyState <= 1) socket.close(1000);
  } catch {
    // 已关闭
  }
}

export function socketDataToText(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return null;
}

/** 仅在显式配置 requestTimeoutMs 时计时；超时以 upstream_timeout 结束。 */
export function startRequestTimeout(
  session: OpenAiCompatibleSession,
  stage: string,
  hooks: OpenAiSessionHooks,
): void {
  const timeoutMs = session.config?.requestTimeoutMs ?? 0;
  if (timeoutMs <= 0 || session.timeoutHandle !== null) return;
  session.timeoutHandle = setTimeout(() => {
    session.timeoutHandle = null;
    if (!isSessionActive(session, hooks)) return;
    session.timedOut = true;
    hooks.fail(session, "upstream_timeout", { stage, timeoutMs });
  }, timeoutMs);
}

export function handleRequestError(
  session: OpenAiCompatibleSession,
  error: unknown,
  stage: string,
  hooks: OpenAiSessionHooks,
): void {
  if (!isSessionActive(session, hooks)) return;
  if (session.timedOut) {
    hooks.fail(session, "upstream_timeout", { stage, message: errorMessage(error) });
    return;
  }
  if (isAbortLike(error) || session.controller.signal.aborted) return;
  hooks.fail(session, "network", { stage, message: errorMessage(error) });
}
