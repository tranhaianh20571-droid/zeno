/**
 * OpenAI 兼容 ASR 单测共享夹具（fetch / WebSocket 假实现、事件收集、SSE 响应构造）。
 */
import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import type { VoiceInputEvent } from "./contract.js";
import type { OpenAiCompatibleVoiceInputConfig } from "./openAiCompatibleConfig.js";
import type {
  VoiceInputSocket,
  VoiceInputSocketFactory,
  VoiceInputSocketInit,
} from "./openAiCompatibleSocket.js";

export const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("waitFor timed out");
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

export interface FetchCall {
  url: string;
  init: RequestInit;
}

export function makeFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { calls: FetchCall[]; createFetch: () => { fetch: typeof fetch } } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  }) as typeof fetch;
  return { calls, createFetch: () => ({ fetch: fetchImpl }) };
}

export class FakeSocket implements VoiceInputSocket {
  readyState = 0;
  sent: Array<string | Uint8Array> = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((data: unknown) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onclose: ((info: { code: number; reason: string; wasClean: boolean }) => void) | null = null;

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "", wasClean: true });
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(data: unknown): void {
    this.onmessage?.(data);
  }

  serverClose(info?: { code: number; reason: string; wasClean: boolean }): void {
    this.readyState = 3;
    this.onclose?.(info ?? { code: 1006, reason: "", wasClean: false });
  }

  jsonMessages(): Array<Record<string, unknown>> {
    return this.sent
      .filter((item): item is string => typeof item === "string")
      .map((item) => JSON.parse(item) as Record<string, unknown>);
  }
}

export function makeSocketFactory(): {
  sockets: FakeSocket[];
  connections: Array<{ url: string; init: VoiceInputSocketInit }>;
  createSocket: VoiceInputSocketFactory;
} {
  const sockets: FakeSocket[] = [];
  const connections: Array<{ url: string; init: VoiceInputSocketInit }> = [];
  const createSocket: VoiceInputSocketFactory = async (url, init) => {
    const socket = new FakeSocket();
    sockets.push(socket);
    connections.push({ url, init });
    return socket;
  };
  return { sockets, connections, createSocket };
}

export function collect(service: {
  onEvent: (listener: (event: VoiceInputEvent) => void) => { dispose(): void };
}): { events: VoiceInputEvent[]; dispose: () => void } {
  const events: VoiceInputEvent[] = [];
  const subscription = service.onEvent((event) => events.push(event));
  return { events, dispose: () => subscription.dispose() };
}

export function makeLogger(): { logger: ServiceLogger; lines: string[] } {
  const lines: string[] = [];
  const write = (...args: unknown[]) => {
    lines.push(args.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(" "));
  };
  const logger: ServiceLogger = {
    debug: (...args) => write(...args),
    info: (...args) => write(...args),
    warn: (...args) => write(...args),
    error: (...args) => write(...args),
  };
  return { logger, lines };
}

export function sseResponse(chunks: string[], contentType = "text/event-stream"): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": contentType } });
}

export function baseConfig(overrides: Partial<OpenAiCompatibleVoiceInputConfig> = {}): OpenAiCompatibleVoiceInputConfig {
  return {
    baseUrl: "https://asr.example.test/v1/",
    apiKey: "sk-test-secret-key",
    model: "whisper-1",
    minAudioBytes: 0,
    ...overrides,
  };
}

export function audioChunk(bytes = 3200): Uint8Array {
  return new Uint8Array(bytes).fill(1);
}
