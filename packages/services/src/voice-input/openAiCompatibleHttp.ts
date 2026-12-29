/**
 * OpenAI 兼容 ASR 的 HTTP / SSE 传输（非流式 `http` 与 `stream=true` 的 `sse`）。
 * 只在 finish 后发起一次请求：PCM16 已封装为 WAV，整段上传。
 */
import {
  extractErrorMessage,
  mapHttpStatusToErrorCode,
  mapUpstreamErrorCode,
  parseSseTranscriptEvent,
  parseTranscriptionJson,
  SseParser,
  type SseEvent,
} from "./asrProtocol.js";
import { buildTranscriptionUrl, languageToIsoCode } from "./openAiCompatibleConfig.js";
import {
  handleRequestError,
  isSessionActive,
  startRequestTimeout,
  type OpenAiCompatibleSession,
  type OpenAiSessionHooks,
} from "./openAiCompatibleSession.js";

interface SseState {
  accumulated: string;
}

function handleSseEvents(
  session: OpenAiCompatibleSession,
  events: readonly SseEvent[],
  state: SseState,
  hooks: OpenAiSessionHooks,
): void {
  for (const event of events) {
    if (!isSessionActive(session, hooks)) return;
    const update = parseSseTranscriptEvent(event.data);
    switch (update.type) {
      case "delta":
        state.accumulated += update.delta;
        if (state.accumulated) hooks.emitPartial(session, state.accumulated);
        break;
      case "snapshot":
        state.accumulated = update.text;
        if (update.final) {
          hooks.complete(session, update.text || state.accumulated);
          return;
        }
        hooks.emitPartial(session, update.text);
        break;
      case "final":
        hooks.complete(session, update.text || state.accumulated);
        return;
      case "done":
        finishSseStream(session, state.accumulated, hooks);
        return;
      case "error":
        hooks.fail(session, mapUpstreamErrorCode(update), {
          stage: "stream",
          code: update.code,
          message: update.message,
        });
        return;
      case "ignore":
        break;
    }
  }
}

function finishSseStream(
  session: OpenAiCompatibleSession,
  accumulated: string,
  hooks: OpenAiSessionHooks,
): void {
  if (!isSessionActive(session, hooks)) return;
  const text = accumulated || session.lastSnapshot;
  if (text.trim()) hooks.complete(session, text);
  else
    hooks.fail(session, "failed", {
      stage: "stream",
      message: "stream ended without transcript",
    });
}

async function consumeSseResponse(
  session: OpenAiCompatibleSession,
  response: Response,
  hooks: OpenAiSessionHooks,
): Promise<void> {
  const body = response.body;
  if (!body) {
    hooks.fail(session, "failed", { stage: "stream", message: "empty response body" });
    return;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  const state: SseState = { accumulated: "" };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!isSessionActive(session, hooks)) {
        void reader.cancel().catch(() => undefined);
        return;
      }
      const chunk = value ? decoder.decode(value, { stream: true }) : "";
      handleSseEvents(session, parser.push(chunk), state, hooks);
      if (!isSessionActive(session, hooks)) {
        void reader.cancel().catch(() => undefined);
        return;
      }
    }
    if (!isSessionActive(session, hooks)) return;
    const tail = decoder.decode();
    handleSseEvents(session, [...parser.push(tail), ...parser.flush()], state, hooks);
    if (!isSessionActive(session, hooks)) return;
    finishSseStream(session, state.accumulated, hooks);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // reader 可能已被取消
    }
  }
}

function consumeSseText(
  session: OpenAiCompatibleSession,
  text: string,
  hooks: OpenAiSessionHooks,
): void {
  const parser = new SseParser();
  const state: SseState = { accumulated: "" };
  handleSseEvents(session, [...parser.push(text), ...parser.flush()], state, hooks);
  if (!isSessionActive(session, hooks)) return;
  finishSseStream(session, state.accumulated, hooks);
}

function buildTranscriptionForm(
  session: OpenAiCompatibleSession,
  streaming: boolean,
): FormData {
  const config = session.config!;
  const wav = session.buffer.toWav();
  const wavBuffer = wav.buffer.slice(
    wav.byteOffset,
    wav.byteOffset + wav.byteLength,
  ) as ArrayBuffer;
  const form = new FormData();
  form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "audio.wav");
  form.append("model", config.model);
  // "auto"（或未配置语言）不传 language 让模型自动检测；其余按 ISO-639-1 传递。
  const isoLanguage = languageToIsoCode(session.languageCode ?? session.language);
  if (isoLanguage) form.append("language", isoLanguage);
  if (streaming) form.append("stream", "true");
  return form;
}

export async function runHttpTranscription(
  session: OpenAiCompatibleSession,
  streaming: boolean,
  fetchImpl: typeof fetch,
  hooks: OpenAiSessionHooks,
): Promise<void> {
  const config = session.config;
  if (!config) return;
  startRequestTimeout(session, streaming ? "stream" : "request", hooks);
  let response: Response;
  try {
    const headers: Record<string, string> = {
      Accept: streaming ? "text/event-stream" : "application/json",
    };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    hooks.log.debug(undefined, "voice input request", {
      attemptId: session.attemptId,
      transport: config.transport,
      streaming,
      bytes: session.buffer.byteLength,
    });
    response = await fetchImpl(buildTranscriptionUrl(config.baseUrl), {
      method: "POST",
      headers,
      body: buildTranscriptionForm(session, streaming),
      signal: session.controller.signal,
      redirect: "error",
    });
  } catch (error) {
    handleRequestError(session, error, "request", hooks);
    return;
  }
  if (!isSessionActive(session, hooks)) return;
  if (!response.ok) {
    let bodyText = "";
    try {
      bodyText = await response.text();
    } catch {
      // 错误响应体读取失败时只保留状态码
    }
    if (!isSessionActive(session, hooks)) return;
    hooks.fail(session, mapHttpStatusToErrorCode(response.status, bodyText), {
      stage: streaming ? "stream-response" : "response",
      status: response.status,
      message: extractErrorMessage(bodyText),
    });
    return;
  }
  try {
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (streaming && contentType.includes("text/event-stream")) {
      await consumeSseResponse(session, response, hooks);
      return;
    }
    const text = await response.text();
    if (!isSessionActive(session, hooks)) return;
    if (streaming) {
      const trimmed = text.trimStart();
      if (trimmed.startsWith("data:") || trimmed.startsWith("event:")) {
        consumeSseText(session, text, hooks);
        return;
      }
    }
    const parsed = parseTranscriptionJson(text);
    if (parsed === null) {
      hooks.fail(session, "failed", {
        stage: "response-parse",
        message: "response is not a transcript",
      });
      return;
    }
    hooks.complete(session, parsed);
  } catch (error) {
    handleRequestError(session, error, "response-body", hooks);
  }
}
