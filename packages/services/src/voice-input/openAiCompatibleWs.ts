/**
 * OpenAI 兼容 ASR 的 WebSocket 传输：`realtime-ws`（/v1/realtime）与 `sensevoice-ws`（本地 SenseVoice/FunASR）。
 * 连接由注入的 socket 工厂建立（默认经 Host 动态代理/CA 选路），握手后按协议发送 PCM 并解析 partial/final。
 */
import {
  mapUpstreamErrorCode,
  parseRealtimeWsEvent,
  parseSenseVoiceWsEvent,
} from "./asrProtocol.js";
import {
  buildRealtimeWsUrl,
  buildSenseVoiceWsUrl,
  type NormalizedOpenAiCompatibleConfig,
} from "./openAiCompatibleConfig.js";
import {
  closeQuietly,
  handleRequestError,
  isSessionActive,
  socketDataToText,
  startRequestTimeout,
  type OpenAiCompatibleSession,
  type OpenAiSessionHooks,
} from "./openAiCompatibleSession.js";
import type {
  VoiceInputSocket,
  VoiceInputSocketFactory,
} from "./openAiCompatibleSocket.js";

function buildRealtimeWsTarget(
  config: NormalizedOpenAiCompatibleConfig,
): { url: string; headers: Record<string, string> } {
  const headers: Record<string, string> = { "OpenAI-Beta": "realtime=v1" };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  return { url: buildRealtimeWsUrl(config.baseUrl, config.model), headers };
}

function buildSenseVoiceWsTarget(
  config: NormalizedOpenAiCompatibleConfig,
): { url: string; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  return { url: buildSenseVoiceWsUrl(config.baseUrl), headers };
}

function buildSenseVoiceInitMessage(): Record<string, unknown> {
  return {
    mode: "online",
    chunk_size: [5, 10, 5],
    wav_name: "microphone",
    wav_format: "pcm",
    is_speaking: true,
    chunk_interval: 10,
    itn: true,
  };
}

function sendJson(socket: VoiceInputSocket, payload: unknown): void {
  socket.send(JSON.stringify(payload));
}

function sendRealtimeAudio(socket: VoiceInputSocket, chunk: Uint8Array): void {
  sendJson(socket, {
    type: "input_audio_buffer.append",
    audio: Buffer.from(chunk).toString("base64"),
  });
}

export function sendWsFinish(session: OpenAiCompatibleSession): void {
  const socket = session.socket;
  const config = session.config;
  if (!socket || !session.socketOpened || !config) return;
  if (config.transport === "realtime-ws") {
    sendJson(socket, { type: "input_audio_buffer.commit" });
  } else {
    sendJson(socket, { is_speaking: false });
  }
}

/** 已握手的 WS 会话直接发送音频；未握手或非 WS 返回 false（由调用方缓存到 pendingAudio）。 */
export function sendWsAudio(
  session: OpenAiCompatibleSession,
  chunk: Uint8Array,
): boolean {
  const config = session.config;
  const socket = session.socket;
  if (!config || !socket || !session.socketOpened) return false;
  if (config.transport === "realtime-ws") sendRealtimeAudio(socket, chunk);
  else socket.send(chunk.slice());
  return true;
}

function handleSocketOpen(
  session: OpenAiCompatibleSession,
  socket: VoiceInputSocket,
  hooks: OpenAiSessionHooks,
): void {
  if (!isSessionActive(session, hooks)) return;
  if (session.socket !== socket || session.socketOpened) return;
  const config = session.config;
  if (!config) return;
  session.socketOpened = true;
  hooks.log.info(undefined, "voice input socket open", {
    attemptId: session.attemptId,
    provider: "openai-compatible",
    transport: config.transport,
    elapsedMs: Date.now() - session.startedAt,
  });
  if (config.transport === "realtime-ws") {
    sendJson(socket, {
      type: "session.update",
      session: {
        input_audio_format: "pcm16",
        input_audio_transcription: { model: config.model },
        turn_detection: null,
      },
    });
    for (const chunk of session.pendingAudio.splice(0)) sendRealtimeAudio(socket, chunk);
  } else {
    sendJson(socket, buildSenseVoiceInitMessage());
    for (const chunk of session.pendingAudio.splice(0)) socket.send(chunk);
  }
  if (session.finishRequested) sendWsFinish(session);
}

function handleSocketMessage(
  session: OpenAiCompatibleSession,
  data: unknown,
  hooks: OpenAiSessionHooks,
): void {
  if (!isSessionActive(session, hooks)) return;
  const config = session.config;
  if (!config) return;
  const text = socketDataToText(data);
  if (text === null) return;
  if (config.transport === "realtime-ws") {
    const event = parseRealtimeWsEvent(text);
    switch (event.type) {
      case "delta":
        session.streamText += event.delta;
        hooks.emitPartial(session, session.streamText);
        return;
      case "final":
        hooks.complete(session, event.text || session.streamText);
        return;
      case "error":
        hooks.fail(session, mapUpstreamErrorCode(event), {
          stage: "socket",
          code: event.code,
          message: event.message,
        });
        return;
      case "session-updated":
        hooks.log.debug(undefined, "voice input session updated", {
          attemptId: session.attemptId,
        });
        return;
      case "ignore":
        return;
    }
  }
  const event = parseSenseVoiceWsEvent(text);
  switch (event.type) {
    case "delta":
      session.streamText += event.delta;
      hooks.emitPartial(session, session.streamText);
      return;
    case "snapshot":
      session.streamText = event.text;
      if (event.final) {
        hooks.complete(session, event.text || session.lastSnapshot);
        return;
      }
      hooks.emitPartial(session, event.text);
      return;
    case "error":
      hooks.fail(session, mapUpstreamErrorCode(event), {
        stage: "socket",
        code: event.code,
        message: event.message,
      });
      return;
    case "ignore":
      return;
  }
}

function handleSocketClose(
  session: OpenAiCompatibleSession,
  info: { code: number; reason: string; wasClean: boolean },
  hooks: OpenAiSessionHooks,
): void {
  if (!isSessionActive(session, hooks)) return;
  const config = session.config;
  if (config && session.finishRequested && session.finishHandled) {
    const text = session.streamText || session.lastSnapshot;
    if (text.trim()) {
      hooks.complete(session, text);
      return;
    }
  }
  hooks.fail(session, "failed", {
    stage: "socket-close",
    opened: session.socketOpened,
    finishRequested: session.finishRequested,
    closeCode: info.code,
    reason: info.reason,
    wasClean: info.wasClean,
  });
}

export async function openSocketSession(
  session: OpenAiCompatibleSession,
  hooks: OpenAiSessionHooks,
  createSocket: VoiceInputSocketFactory,
): Promise<void> {
  const config = session.config;
  if (!config) return;
  const target =
    config.transport === "realtime-ws"
      ? buildRealtimeWsTarget(config)
      : buildSenseVoiceWsTarget(config);
  startRequestTimeout(session, "socket", hooks);
  let socket: VoiceInputSocket;
  try {
    socket = await createSocket(target.url, {
      headers: target.headers,
      signal: session.controller.signal,
    });
  } catch (error) {
    handleRequestError(session, error, "socket-create", hooks);
    return;
  }
  if (!isSessionActive(session, hooks)) {
    closeQuietly(socket);
    return;
  }
  session.socket = socket;
  socket.onopen = () => handleSocketOpen(session, socket, hooks);
  socket.onmessage = (data) => handleSocketMessage(session, data, hooks);
  socket.onerror = () => {
    if (!isSessionActive(session, hooks)) return;
    hooks.fail(session, "failed", {
      stage: session.socketOpened ? "socket" : "handshake",
      message: "websocket error",
    });
  };
  socket.onclose = (info) => handleSocketClose(session, info, hooks);
  if (socket.readyState === 1) handleSocketOpen(session, socket, hooks);
}
