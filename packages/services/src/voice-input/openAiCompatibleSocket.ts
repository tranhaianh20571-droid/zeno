/**
 * OpenAI 兼容 ASR 的 WebSocket 传输（realtime-ws / sensevoice-ws）。
 *
 * 与 createDynamicProxyFetch 同语义：每次连接前读取最新代理/No Proxy/自定义 CA，
 * 经 undici ProxyAgent / Agent 选路；配置无效时 fail-closed，绝不回退直连。
 * 连接支持自定义请求头（Authorization / OpenAI-Beta）。
 */
import { readFile } from "node:fs/promises";
import { rootCertificates } from "node:tls";
import { Agent, ProxyAgent, WebSocket, type Dispatcher } from "undici";
import {
  mergeHostApiCaCertificates,
  resolveHostProxyForUrl,
  type HostApiNetworkOptions,
} from "#src/providers/api/nodeApiNetwork.js";

export interface VoiceInputSocket {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((data: unknown) => void) | null;
  onerror: ((error: unknown) => void) | null;
  onclose: ((info: { code: number; reason: string; wasClean: boolean }) => void) | null;
}

export interface VoiceInputSocketInit {
  headers: Record<string, string>;
  signal: AbortSignal;
}

export type VoiceInputSocketFactory = (
  url: string,
  init: VoiceInputSocketInit,
) => Promise<VoiceInputSocket>;

export interface DynamicProxySocketHandle {
  createSocket: VoiceInputSocketFactory;
  dispose(): Promise<void>;
}

async function createDispatcher(
  route: { kind: "direct" } | { kind: "proxy"; proxyUrl: string },
  caCertPath: string | undefined,
): Promise<Dispatcher> {
  const customCa = caCertPath ? await readFile(caCertPath, "utf8") : undefined;
  const ca = customCa
    ? mergeHostApiCaCertificates(customCa, rootCertificates)
    : undefined;
  if (route.kind === "proxy") {
    return new ProxyAgent({
      uri: route.proxyUrl,
      proxyTls: ca ? { ca } : undefined,
      requestTls: ca ? { ca } : undefined,
    });
  }
  return new Agent({ connect: ca ? { ca } : undefined });
}

export function createDynamicProxySocketFactory(
  resolveOptions: () => Promise<HostApiNetworkOptions>,
): DynamicProxySocketHandle {
  const dispatchers = new Map<string, Promise<Dispatcher>>();
  let disposed = false;

  const createSocket: VoiceInputSocketFactory = async (url, init) => {
    if (disposed) throw new Error("Dynamic proxy socket transport has been disposed");
    if (init.signal.aborted) {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }
    const routeUrl = new URL(url);
    if (routeUrl.protocol === "ws:") routeUrl.protocol = "http:";
    else if (routeUrl.protocol === "wss:") routeUrl.protocol = "https:";
    const options = await resolveOptions();
    if (disposed) throw new Error("Dynamic proxy socket transport has been disposed");
    const route = resolveHostProxyForUrl(routeUrl.href, options);
    if (route.kind === "invalid") throw new Error(route.reason);
    const proxyUrl = route.kind === "proxy" ? route.proxyUrl : "";
    if (proxyUrl && !/^https?:\/\//iu.test(proxyUrl)) {
      throw new Error("unsupported proxy protocol for WebSocket");
    }
    let dispatcher: Dispatcher | undefined;
    if (route.kind === "proxy" || options.caCertPath?.trim()) {
      const caCertPath = options.caCertPath?.trim() || undefined;
      const key = `${proxyUrl}|${caCertPath ?? ""}`;
      let pending = dispatchers.get(key);
      if (!pending) {
        pending = createDispatcher(
          route.kind === "proxy" ? { kind: "proxy", proxyUrl } : { kind: "direct" },
          caCertPath,
        );
        dispatchers.set(key, pending);
        pending.catch(() => {
          if (dispatchers.get(key) === pending) dispatchers.delete(key);
        });
      }
      dispatcher = await pending;
    }
    if (disposed) throw new Error("Dynamic proxy socket transport has been disposed");
    const socket = new WebSocket(url, {
      headers: init.headers,
      ...(dispatcher ? { dispatcher } : {}),
    });
    let abortListener: (() => void) | null = null;
    const removeAbortListener = () => {
      if (abortListener) {
        init.signal.removeEventListener("abort", abortListener);
        abortListener = null;
      }
    };
    const wrapped: VoiceInputSocket = {
      get readyState() {
        return socket.readyState;
      },
      send(data) {
        socket.send(data);
      },
      close(code, reason) {
        socket.close(code, reason);
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    };
    socket.onopen = () => wrapped.onopen?.();
    socket.onmessage = (event) => wrapped.onmessage?.(event.data);
    socket.onerror = (event) => wrapped.onerror?.(event);
    socket.onclose = (event) => {
      removeAbortListener();
      wrapped.onclose?.({
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      });
    };
    abortListener = () => {
      try {
        if (socket.readyState <= 1) socket.close(1000);
      } catch {
        // 已关闭
      }
    };
    if (init.signal.aborted) abortListener();
    else init.signal.addEventListener("abort", abortListener, { once: true });
    return wrapped;
  };

  return {
    createSocket,
    async dispose() {
      if (disposed) return;
      disposed = true;
      const pendingDispatchers = [...dispatchers.values()];
      dispatchers.clear();
      await Promise.allSettled(
        pendingDispatchers.map(async (pending) => {
          const dispatcher = await pending.catch(() => undefined);
          if (dispatcher) await dispatcher.destroy().catch(() => undefined);
        }),
      );
    },
  };
}
