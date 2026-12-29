// 本机 127.0.0.1 sensevoice-ws ↔ sherpa-onnx v2.0.4 offline-websocket-server 协议桥。
//
// Bug 根因与设计依据（见 localSenseVoiceManifest.ts upstreamProtocolNotes）：
// - 上游 sherpa-onnx v2.0.4 C++ offline-websocket-server 不支持 `--host` / `--silero-vad-model` 参数，
//   也不校验 Bearer Token；
// - 它接收 `[int32 sample_rate, int32 byte_size]` 8 字节小端头 + float32 LE PCM（[-1, 1]），
//   每次请求返回一帧 OfflineRecognitionResult JSON（无 is_final 字段），结束时接收文本 `"Done"`；
// - 本桥严格监听 127.0.0.1 随机空闲端口，在 HTTP upgrade 阶段校验私有 Bearer Token，
//   承接 Host `sensevoice-ws` 的 PCM16 音频流，周期性做单飞滚动 partial 识别（is_final: false）
//   并在 `{ is_speaking: false }` 时输出最终结果（is_final: true），日志严禁写入语音原文与 token。
import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { LocalSenseVoiceRuntimePaths } from "./localSenseVoiceProcessManager.js";

export const SHERPA_OFFLINE_SAMPLE_RATE = 16_000;
export const SHERPA_BRIDGE_DEFAULT_PARTIAL_INTERVAL_MS = 450;
export const SHERPA_BRIDGE_DEFAULT_MIN_NEW_AUDIO_BYTES = 8_000; // 250ms @ 16kHz PCM16
export const SHERPA_BRIDGE_MAX_BUFFER_BYTES = 1_920_000; // 60s @ 16kHz PCM16

export interface LocalSenseVoiceBackendTarget {
  readonly url: string;
  readonly token: string;
}

export interface LocalSenseVoiceBridgeLogger {
  debug?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
}

export interface LocalSenseVoiceWsBridgeOptions {
  readonly resolveBackend: () => LocalSenseVoiceBackendTarget | null;
  readonly partialIntervalMs?: number;
  readonly minNewAudioBytes?: number;
  readonly maxBufferBytes?: number;
  readonly decodeTimeoutMs?: number;
  readonly logger?: LocalSenseVoiceBridgeLogger;
}

export interface LocalSenseVoiceWsBridge {
  ensureStarted(): Promise<string>;
  getUrl(): string | null;
  close(): void;
}

/**
 * 构造上游 sherpa-onnx v2.0.4 `sherpa-onnx-offline-websocket-server.exe` 的真实启动参数：
 * 仅传上游已验证支持的参数（不传 v2.0.4 不存在的 `--host` / `--silero-vad-model`）。
 */
export function buildSherpaOnnxOfflineServerArgs(input: {
  host: string;
  port: number;
  runtime: LocalSenseVoiceRuntimePaths;
}): string[] {
  void input.host;
  return [
    `--port=${input.port}`,
    "--num-work-threads=2",
    "--num-io-threads=1",
    `--tokens=${input.runtime.tokensPath}`,
    `--sense-voice-model=${input.runtime.modelPath}`,
    "--sense-voice-use-itn=true",
  ];
}

/** 将 16kHz 小端 PCM16 字节打包为 sherpa-onnx offline-websocket-server 的 8 字节头 + float32 LE 帧。 */
export function packSherpaOfflineAudioFrame(
  pcm16: Uint8Array,
  sampleRate = SHERPA_OFFLINE_SAMPLE_RATE,
): Buffer {
  const sampleCount = Math.floor(pcm16.byteLength / 2);
  const floatBytes = sampleCount * 4;
  const frame = Buffer.allocUnsafe(8 + floatBytes);
  frame.writeInt32LE(sampleRate, 0);
  frame.writeInt32LE(floatBytes, 4);
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true) / 32768;
    const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
    frame.writeFloatLE(clamped, 8 + i * 4);
  }
  return frame;
}

function isBearerAuthorized(header: string | undefined, expectedToken: string): boolean {
  if (!header?.startsWith("Bearer ") || !expectedToken) return false;
  const provided = Buffer.from(header.slice(7).trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function parseSherpaResponseText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as { text?: unknown };
    return typeof parsed.text === "string" ? parsed.text.trim() : "";
  } catch {
    return trimmed;
  }
}

export function createLocalSenseVoiceWsBridge(
  options: LocalSenseVoiceWsBridgeOptions,
): LocalSenseVoiceWsBridge {
  const partialIntervalMs =
    options.partialIntervalMs ?? SHERPA_BRIDGE_DEFAULT_PARTIAL_INTERVAL_MS;
  const minNewAudioBytes =
    options.minNewAudioBytes ?? SHERPA_BRIDGE_DEFAULT_MIN_NEW_AUDIO_BYTES;
  const maxBufferBytes = options.maxBufferBytes ?? SHERPA_BRIDGE_MAX_BUFFER_BYTES;
  const decodeTimeoutMs = options.decodeTimeoutMs ?? 15_000;

  let httpServer: HttpServer | null = null;
  let wsServer: WebSocketServer | null = null;
  let bridgeUrl: string | null = null;
  let startPromise: Promise<string> | null = null;

  const handleClientConnection = (
    client: WebSocket,
    backendUrl: string,
  ): void => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let lastDecodedBytes = 0;
    let lastEmittedText = "";
    let finishing = false;
    let closed = false;
    let inFlight: Promise<void> | null = null;
    let upstream: WebSocket | null = null;
    let upstreamReady: Promise<WebSocket> | null = null;
    let partialTimer: ReturnType<typeof setInterval> | null = null;

    const cleanupUpstream = (sendDone: boolean) => {
      const sock = upstream;
      upstream = null;
      upstreamReady = null;
      if (!sock) return;
      try {
        if (sendDone && sock.readyState === WebSocket.OPEN) {
          sock.send("Done");
        }
      } catch {
        // 忽略关闭期发送异常
      }
      try {
        sock.close();
      } catch {
        // 忽略关闭异常
      }
    };

    const stopPartialTimer = () => {
      if (partialTimer !== null) {
        clearInterval(partialTimer);
        partialTimer = null;
      }
    };

    const ensureUpstream = (): Promise<WebSocket> => {
      if (upstream && upstream.readyState === WebSocket.OPEN) {
        return Promise.resolve(upstream);
      }
      if (upstreamReady) return upstreamReady;
      const promise = new Promise<WebSocket>((resolve, reject) => {
        const sock = new WebSocket(backendUrl);
        upstream = sock;
        const onOpen = () => {
          sock.removeListener("error", onError);
          resolve(sock);
        };
        const onError = (error: Error) => {
          sock.removeListener("open", onOpen);
          if (upstream === sock) {
            upstream = null;
            upstreamReady = null;
          }
          reject(error);
        };
        sock.once("open", onOpen);
        sock.once("error", onError);
        sock.once("close", () => {
          if (upstream === sock) {
            upstream = null;
            upstreamReady = null;
          }
        });
      });
      upstreamReady = promise;
      return promise;
    };

    const decodePcmSnapshot = async (pcm16: Buffer): Promise<string> => {
      const sock = await ensureUpstream();
      const frame = packSherpaOfflineAudioFrame(pcm16, SHERPA_OFFLINE_SAMPLE_RATE);
      return await new Promise<string>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          sock.removeListener("message", onMessage);
          sock.removeListener("error", onError);
          sock.removeListener("close", onClose);
          reject(new Error("local SenseVoice decode timeout"));
        }, decodeTimeoutMs);
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sock.removeListener("message", onMessage);
          sock.removeListener("error", onError);
          sock.removeListener("close", onClose);
          fn();
        };
        const onMessage = (data: RawData) => {
          finish(() => resolve(parseSherpaResponseText(rawDataToBuffer(data).toString("utf8"))));
        };
        const onError = (error: Error) => {
          finish(() => reject(error));
        };
        const onClose = () => {
          finish(() => reject(new Error("local SenseVoice backend closed unexpectedly")));
        };
        sock.once("message", onMessage);
        sock.once("error", onError);
        sock.once("close", onClose);
        sock.send(frame, (sendErr) => {
          if (sendErr) finish(() => reject(sendErr));
        });
      });
    };

    const sendClientJson = (payload: Record<string, unknown>) => {
      if (closed || client.readyState !== WebSocket.OPEN) return;
      try {
        client.send(JSON.stringify(payload));
      } catch {
        // 忽略客户端已断开的写入异常
      }
    };

    const runPartialDecode = () => {
      if (closed || finishing || inFlight) return;
      if (totalBytes - lastDecodedBytes < minNewAudioBytes) return;
      const snapshot = Buffer.concat(chunks);
      const snapshotBytes = snapshot.byteLength;
      inFlight = decodePcmSnapshot(snapshot)
        .then((text) => {
          lastDecodedBytes = snapshotBytes;
          if (closed || finishing) return;
          if (text && text !== lastEmittedText) {
            lastEmittedText = text;
            sendClientJson({ text, is_final: false });
          }
        })
        .catch((error: unknown) => {
          options.logger?.warn?.("[local-sensevoice-bridge] partial decode failed", {
            errorType: error instanceof Error ? error.name : "unknown",
          });
        })
        .finally(() => {
          inFlight = null;
        });
    };

    const runFinalDecode = async () => {
      if (finishing) return;
      finishing = true;
      stopPartialTimer();
      try {
        if (inFlight) await inFlight;
        if (closed) return;
        const text =
          totalBytes > 0 ? await decodePcmSnapshot(Buffer.concat(chunks)) : lastEmittedText;
        if (!closed) {
          sendClientJson({ text: text || lastEmittedText, is_final: true });
        }
      } catch (error) {
        options.logger?.warn?.("[local-sensevoice-bridge] final decode failed", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        sendClientJson({
          error: { code: "upstream_error", message: "local SenseVoice decode failed" },
        });
      } finally {
        cleanupUpstream(true);
        if (!closed && client.readyState === WebSocket.OPEN) {
          client.close(1000);
        }
      }
    };

    partialTimer = setInterval(runPartialDecode, partialIntervalMs);
    partialTimer.unref?.();

    client.on("message", (data: RawData, isBinary: boolean) => {
      if (closed || finishing) return;
      if (isBinary) {
        const chunk = rawDataToBuffer(data);
        if (chunk.byteLength === 0) return;
        const remaining = maxBufferBytes - totalBytes;
        if (remaining <= 0) return;
        const accepted =
          chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining - (remaining % 2));
        if (accepted.byteLength > 0) {
          chunks.push(accepted);
          totalBytes += accepted.byteLength;
        }
        return;
      }
      const text = rawDataToBuffer(data).toString("utf8").trim();
      if (!text) return;
      try {
        const parsed = JSON.parse(text) as { is_speaking?: unknown; type?: unknown };
        // 兼容上游 MiniSkydive WebSocketStreamingASR 发送的 {"type": "eof"} 结束帧。
        if (parsed.is_speaking === false || parsed.type === "eof") {
          void runFinalDecode();
        }
      } catch {
        // 忽略非 JSON 控制消息
      }
    });

    const onClientEnd = () => {
      closed = true;
      stopPartialTimer();
      cleanupUpstream(true);
    };
    client.once("close", onClientEnd);
    client.once("error", onClientEnd);
  };

  const ensureStarted = async (): Promise<string> => {
    if (bridgeUrl && httpServer) return bridgeUrl;
    if (startPromise) return startPromise;
    const promise = new Promise<string>((resolve, reject) => {
      const server = createHttpServer((_req, res) => {
        res.writeHead(426, { "content-type": "text/plain; charset=utf-8" });
        res.end("WebSocket upgrade required");
      });
      const wss = new WebSocketServer({ noServer: true });
      server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const backend = options.resolveBackend();
        if (!backend) {
          socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
          socket.destroy();
          return;
        }
        if (!isBearerAuthorized(req.headers.authorization, backend.token)) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          handleClientConnection(ws, backend.url);
        });
      });
      server.once("error", (error) => {
        startPromise = null;
        reject(error);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          startPromise = null;
          reject(new Error("failed to bind local SenseVoice bridge port"));
          return;
        }
        server.unref();
        httpServer = server;
        wsServer = wss;
        bridgeUrl = `ws://127.0.0.1:${address.port}`;
        startPromise = null;
        resolve(bridgeUrl);
      });
    });
    startPromise = promise;
    return promise;
  };

  const close = () => {
    const wss = wsServer;
    const server = httpServer;
    wsServer = null;
    httpServer = null;
    bridgeUrl = null;
    startPromise = null;
    if (wss) {
      for (const client of wss.clients) {
        try {
          client.close();
        } catch {
          // 忽略关闭异常
        }
      }
      try {
        wss.close();
      } catch {
        // 忽略关闭异常
      }
    }
    try {
      server?.close();
    } catch {
      // 忽略关闭异常
    }
  };

  return {
    ensureStarted,
    getUrl: () => bridgeUrl,
    close,
  };
}
