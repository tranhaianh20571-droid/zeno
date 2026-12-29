/**
 * OpenAI 兼容 `/audio/transcriptions` 语音识别适配器（工单 04 §2.6）。
 *
 * - 复用 `IVoiceInputService` 契约：start / sendAudio / finish / cancel，result 是整句快照；
 * - PCM16 在内存中有界累积并封装 WAV，经 `createDynamicProxyFetch` 发送（尊重代理/No Proxy/CA）；
 * - 无需官方登录态；出错只发出 error，绝不静默改投官方 ASR 或其它端点；
 * - 可选流式：`sse`（stream=true /audio/transcriptions）、`realtime-ws`（/v1/realtime）、
 *   `sensevoice-ws`（本地 SenseVoice/FunASR WS）；partial 通过注入回调转发给 cuaBrainService.onPartialSpeech；
 * - API Key 绝不进入日志、事件或错误消息（日志 detail 统一经 redactSecrets）。
 * 传输实现见 openAiCompatibleHttp.ts（HTTP/SSE）与 openAiCompatibleWs.ts（WebSocket）。
 */
import { Emitter } from "@zcode/rpc";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import {
  createDynamicProxyFetch,
  type DynamicProxyFetchHandle,
  type HostApiNetworkOptions,
} from "#src/providers/api/nodeApiNetwork.js";
import type {
  IVoiceInputService,
  VoiceInputCapabilities,
  VoiceInputErrorCode,
  VoiceInputEvent,
} from "#src/voice-input/contract.js";
import { redactSecrets } from "./asrSecrets.js";
import {
  AsrConfigError,
  isWsTransport,
  normalizeOpenAiCompatibleConfig,
  toCapabilityTransport,
  type NormalizedOpenAiCompatibleConfig,
  type OpenAiCompatibleTransport,
  type OpenAiCompatibleVoiceInputConfig,
} from "./openAiCompatibleConfig.js";
import { runHttpTranscription } from "./openAiCompatibleHttp.js";
import {
  closeQuietly,
  errorMessage,
  type OpenAiCompatibleSession,
  type OpenAiSessionHooks,
} from "./openAiCompatibleSession.js";
import {
  createDynamicProxySocketFactory,
  type VoiceInputSocketFactory,
} from "./openAiCompatibleSocket.js";
import { openSocketSession, sendWsAudio, sendWsFinish } from "./openAiCompatibleWs.js";
import { Pcm16AudioBuffer } from "./pcmWav.js";

export interface OpenAiCompatiblePartialSpeech {
  /**
   * 由 Track F 注入：仅当 `cuaVoiceEarlyAction === true` 且处于桌面语音指挥/纠偏态时返回 true。
   * 为 false 时不调用 onPartialSpeech；onFinalSpeech 仍用于收敛。
   */
  isEnabled: () => boolean;
  /** 注入 `cuaBrainService.onPartialSpeech`：参数是整句快照（替换不追加） */
  onPartialSpeech: (text: string) => void | Promise<void>;
  /** final transcript 收敛（可选）；收到后 Track C 重置单句抢跑计数 */
  onFinalSpeech?: (text: string) => void | Promise<void>;
}

export interface OpenAiCompatibleFetchHandle {
  readonly fetch: typeof fetch;
  dispose?: () => Promise<void> | void;
}

export interface OpenAiCompatibleVoiceInputOptions {
  /** 静态配置（与 resolveConfig 二选一，resolveConfig 优先） */
  config?: OpenAiCompatibleVoiceInputConfig;
  /** 每次 start / getCapabilities 重新读取设置，保证设置页修改即时生效 */
  resolveConfig?: () =>
    | OpenAiCompatibleVoiceInputConfig
    | Promise<OpenAiCompatibleVoiceInputConfig>;
  /** Host 动态代理/CA 选路；不提供时按无代理直连（仍经 createDynamicProxyFetch） */
  resolveNetworkOptions?: () => Promise<HostApiNetworkOptions>;
  /** 测试/嵌入可注入 fetch 工厂；默认 `createDynamicProxyFetch(resolveNetworkOptions)` */
  createFetch?: () => OpenAiCompatibleFetchHandle;
  /** 测试/嵌入可注入 WS 工厂；默认 `createDynamicProxySocketFactory(resolveNetworkOptions)` */
  createSocket?: VoiceInputSocketFactory;
  /** 外部生命周期 signal；abort 时静默取消当前会话且不再接受新的会话 */
  signal?: AbortSignal;
  /** 流式 partial 转发（注入 cuaBrainService.onPartialSpeech） */
  partialSpeech?: OpenAiCompatiblePartialSpeech;
  /** 未传 languageOverride 时的默认语言（读设置 voiceInputLanguage）；支持 "auto" */
  resolveDefaultLanguage?: () => string | undefined;
  /** 日志注入（测试用）；默认 createServiceLogger("voice-input") */
  logger?: ServiceLogger;
}

export interface OpenAiCompatibleVoiceInputService extends IVoiceInputService {
  getCapabilities(): Promise<VoiceInputCapabilities>;
  dispose(): Promise<void>;
}

function isAsyncResult(value: unknown): value is Promise<void> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Promise<void>).then === "function"
  );
}

export function createOpenAiCompatibleVoiceInputService(
  options: OpenAiCompatibleVoiceInputOptions,
): OpenAiCompatibleVoiceInputService {
  const emitter = new Emitter<VoiceInputEvent>();
  const log = options.logger ?? createServiceLogger("voice-input");
  let current: OpenAiCompatibleSession | null = null;
  let knownApiKey = options.config?.apiKey?.trim() ?? "";
  let fetchHandle: OpenAiCompatibleFetchHandle | null = null;
  let socketHandle: {
    createSocket: VoiceInputSocketFactory;
    dispose?: () => Promise<void> | void;
  } | null = null;
  let disposed = false;

  function sanitizeText(text: string): string {
    return redactSecrets(text, [knownApiKey, options.config?.apiKey]).slice(0, 500);
  }

  function sanitizeDetail(detail: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(detail)) {
      if (typeof value === "string") out[key] = sanitizeText(value);
      else if (value instanceof Error) out[key] = sanitizeText(value.message);
      else if (
        typeof value === "number" ||
        typeof value === "boolean" ||
        value === undefined ||
        value === null
      ) {
        out[key] = value;
      } else out[key] = sanitizeText(String(value));
    }
    return out;
  }

  function warnCallbackFailure(message: string, session: OpenAiCompatibleSession, error: unknown) {
    log.warn(undefined, message, {
      attemptId: session.attemptId,
      message: sanitizeText(errorMessage(error)),
    });
  }

  async function resolveRawConfig(): Promise<OpenAiCompatibleVoiceInputConfig | undefined> {
    const raw = options.resolveConfig ? await options.resolveConfig() : options.config;
    if (raw && typeof raw.apiKey === "string" && raw.apiKey.trim()) {
      knownApiKey = raw.apiKey.trim();
    }
    return raw;
  }

  function getFetchHandle(): OpenAiCompatibleFetchHandle {
    if (!fetchHandle) {
      if (options.createFetch) fetchHandle = options.createFetch();
      else {
        const handle: DynamicProxyFetchHandle = createDynamicProxyFetch(
          options.resolveNetworkOptions ?? (async () => ({})),
        );
        fetchHandle = handle;
      }
    }
    return fetchHandle;
  }

  function getSocketFactory(): {
    createSocket: VoiceInputSocketFactory;
    dispose?: () => Promise<void> | void;
  } {
    if (!socketHandle) {
      if (options.createSocket) socketHandle = { createSocket: options.createSocket };
      else
        socketHandle = createDynamicProxySocketFactory(
          options.resolveNetworkOptions ?? (async () => ({})),
        );
    }
    return socketHandle;
  }

  function release(session: OpenAiCompatibleSession): void {
    if (current === session) current = null;
    if (session.timeoutHandle !== null) {
      clearTimeout(session.timeoutHandle);
      session.timeoutHandle = null;
    }
    const socket = session.socket;
    session.socket = null;
    closeQuietly(socket);
    if (!session.controller.signal.aborted) session.controller.abort();
    session.pendingAudio.length = 0;
    session.buffer.clear();
  }

  function fail(
    session: OpenAiCompatibleSession,
    code: VoiceInputErrorCode,
    detail: Record<string, unknown>,
  ): void {
    if (current !== session || session.settled) return;
    log.warn(undefined, "voice input failed", {
      attemptId: session.attemptId,
      provider: "openai-compatible",
      transport: session.config?.transport,
      code,
      elapsedMs: Date.now() - session.startedAt,
      ...sanitizeDetail(detail),
    });
    session.settled = true;
    emitter.fire({ attemptId: session.attemptId, type: "error", code });
    release(session);
  }

  function notifyFinalSpeech(session: OpenAiCompatibleSession, text: string): void {
    if (session.finalNotified) return;
    session.finalNotified = true;
    const callback = options.partialSpeech?.onFinalSpeech;
    if (!callback) return;
    try {
      const result = callback(text);
      if (isAsyncResult(result)) {
        void Promise.resolve(result).catch((error: unknown) =>
          warnCallbackFailure("voice input final speech callback failed", session, error),
        );
      }
    } catch (error) {
      warnCallbackFailure("voice input final speech callback failed", session, error);
    }
  }

  function forwardPartial(session: OpenAiCompatibleSession, text: string): void {
    const forwarder = options.partialSpeech;
    if (!forwarder) return;
    let enabled = false;
    try {
      enabled = forwarder.isEnabled() === true;
    } catch {
      enabled = false;
    }
    if (!enabled) return;
    const key = text.trim();
    if (!key || key === session.lastForwarded) return;
    session.lastForwarded = key;
    try {
      const result = forwarder.onPartialSpeech(text);
      if (isAsyncResult(result)) {
        void Promise.resolve(result).catch((error: unknown) =>
          warnCallbackFailure("partial speech forward failed", session, error),
        );
      }
    } catch (error) {
      warnCallbackFailure("partial speech forward failed", session, error);
    }
  }

  function emitPartialResult(session: OpenAiCompatibleSession, text: string): void {
    if (current !== session || session.settled) return;
    // result 是整句快照：与上一条相同就不再重复发出（也避免重复转发 partial）。
    if (text === session.lastSnapshot) return;
    session.lastSnapshot = text;
    log.debug(undefined, "voice input partial", {
      attemptId: session.attemptId,
      length: text.length,
    });
    emitter.fire({ attemptId: session.attemptId, type: "result", text });
    forwardPartial(session, text);
  }

  function complete(session: OpenAiCompatibleSession, rawText: string): void {
    if (current !== session || session.settled) return;
    const text = rawText ?? "";
    session.settled = true;
    try {
      if (text !== session.lastSnapshot) {
        session.lastSnapshot = text;
        emitter.fire({ attemptId: session.attemptId, type: "result", text });
      }
      notifyFinalSpeech(session, text);
      log.info(undefined, "voice input completed", {
        attemptId: session.attemptId,
        provider: "openai-compatible",
        transport: session.config?.transport,
        length: text.length,
        bytes: session.buffer.byteLength,
        elapsedMs: Date.now() - session.startedAt,
      });
      emitter.fire({ attemptId: session.attemptId, type: "completed", text });
    } finally {
      release(session);
    }
  }

  function cancelCurrent(reason: string): void {
    const session = current;
    if (!session) return;
    if (!session.settled) {
      log.info(undefined, "voice input cancelled", {
        attemptId: session.attemptId,
        provider: "openai-compatible",
        reason,
      });
    }
    session.settled = true;
    release(session);
  }

  const hooks: OpenAiSessionHooks = {
    log,
    isCurrent: (session) => current === session,
    emitPartial: emitPartialResult,
    complete,
    fail,
    sanitize: sanitizeText,
  };

  function beginFinish(session: OpenAiCompatibleSession): void {
    if (current !== session || session.settled || session.finishHandled) return;
    const config = session.config;
    if (!config) return;
    session.finishHandled = true;
    const bytes = session.buffer.byteLength;
    if (bytes < config.minAudioBytes) {
      fail(session, "audio_too_short", {
        stage: "finish",
        bytes,
        minBytes: config.minAudioBytes,
      });
      return;
    }
    switch (config.transport) {
      case "http":
        void runHttpTranscription(session, false, getFetchHandle().fetch, hooks);
        return;
      case "sse":
        void runHttpTranscription(session, true, getFetchHandle().fetch, hooks);
        return;
      case "realtime-ws":
      case "sensevoice-ws":
        if (session.socket && session.socketOpened) sendWsFinish(session);
        return;
    }
  }

  const onExternalAbort = () => {
    cancelCurrent("external-abort");
  };
  if (options.signal) {
    if (options.signal.aborted) disposed = true;
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  return {
    onEvent: emitter.event,
    async start({ attemptId, language, languageOverride }) {
      cancelCurrent("replaced");
      const effectiveLanguageCode =
        languageOverride?.trim() || options.resolveDefaultLanguage?.()?.trim() || language;
      const session: OpenAiCompatibleSession = {
        attemptId,
        language,
        ...(effectiveLanguageCode ? { languageCode: effectiveLanguageCode } : {}),
        startedAt: Date.now(),
        config: null,
        buffer: new Pcm16AudioBuffer(),
        controller: new AbortController(),
        timeoutHandle: null,
        timedOut: false,
        settled: false,
        startedEmitted: false,
        finishRequested: false,
        finishHandled: false,
        socket: null,
        socketOpened: false,
        pendingAudio: [],
        streamText: "",
        lastSnapshot: "",
        lastForwarded: "",
        finalNotified: false,
      };
      current = session;
      log.info(undefined, "voice input start", {
        attemptId,
        language,
        provider: "openai-compatible",
      });
      if (disposed || options.signal?.aborted) {
        session.settled = true;
        release(session);
        return;
      }
      let config: NormalizedOpenAiCompatibleConfig;
      try {
        const raw = await resolveRawConfig();
        config = normalizeOpenAiCompatibleConfig(raw);
      } catch (error) {
        if (current !== session) return;
        fail(session, "failed", {
          stage: "config",
          message: error instanceof AsrConfigError ? error.message : errorMessage(error),
        });
        return;
      }
      if (current !== session || session.settled) return;
      session.config = config;
      session.buffer.setMaxBytes(config.maxAudioBytes);
      if (session.buffer.exceedsLimit) {
        fail(session, "audio_limit_exceeded", {
          stage: "audio",
          bytes: session.buffer.byteLength,
          limit: config.maxAudioBytes,
        });
        return;
      }
      log.info(undefined, "voice input config", {
        attemptId,
        transport: config.transport,
        model: config.model,
        hasApiKey: config.apiKey.length > 0,
      });
      emitter.fire({ attemptId, type: "started" });
      session.startedEmitted = true;
      if (isWsTransport(config.transport)) {
        void openSocketSession(session, hooks, getSocketFactory().createSocket);
      } else {
        session.pendingAudio.length = 0;
      }
      if (session.finishRequested) beginFinish(session);
    },
    async sendAudio({ attemptId, chunk }) {
      const session = current;
      if (
        !session ||
        session.attemptId !== attemptId ||
        session.finishRequested ||
        session.settled
      ) {
        return;
      }
      if (!chunk || chunk.byteLength === 0) return;
      const limit = session.config?.maxAudioBytes ?? session.buffer.maxAudioBytes;
      const nextBytes = session.buffer.byteLength + chunk.byteLength;
      if (nextBytes > limit || !session.buffer.append(chunk)) {
        fail(session, "audio_limit_exceeded", {
          stage: "audio",
          bytes: nextBytes,
          limit,
        });
        return;
      }
      const config = session.config;
      if (!config) {
        // 配置尚未解析完成：先缓存原始块，WS 传输在 started 后按 pendingAudio 补发。
        session.pendingAudio.push(chunk.slice());
        return;
      }
      if (!isWsTransport(config.transport)) return;
      if (!sendWsAudio(session, chunk)) session.pendingAudio.push(chunk.slice());
    },
    async finish({ attemptId }) {
      const session = current;
      if (
        !session ||
        session.attemptId !== attemptId ||
        session.finishRequested ||
        session.settled
      ) {
        return;
      }
      session.finishRequested = true;
      if (session.startedEmitted && session.config) beginFinish(session);
    },
    async cancel({ attemptId }) {
      const session = current;
      if (!session || session.attemptId !== attemptId) return;
      cancelCurrent("cancel");
    },
    async getCapabilities(): Promise<VoiceInputCapabilities> {
      let transport: OpenAiCompatibleTransport = "http";
      try {
        const raw = await resolveRawConfig();
        const candidate = raw?.transport;
        if (
          candidate === "http" ||
          candidate === "sse" ||
          candidate === "realtime-ws" ||
          candidate === "sensevoice-ws"
        ) {
          transport = candidate;
        }
      } catch {
        transport = "http";
      }
      const streaming = transport !== "http";
      return {
        provider: "openai-compatible",
        streaming,
        earlyActionSupported: streaming,
        transport: toCapabilityTransport(transport),
      };
    },
    async dispose() {
      disposed = true;
      cancelCurrent("dispose");
      options.signal?.removeEventListener("abort", onExternalAbort);
      const fetcher = fetchHandle;
      fetchHandle = null;
      const sockets = socketHandle;
      socketHandle = null;
      await Promise.allSettled([
        Promise.resolve(fetcher?.dispose?.()),
        Promise.resolve(sockets?.dispose?.()),
      ]);
      emitter.dispose();
    },
  };
}
