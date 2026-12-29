import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  buildSherpaOnnxOfflineServerArgs,
  createLocalSenseVoiceWsBridge,
  packSherpaOfflineAudioFrame,
  type LocalSenseVoiceWsBridge,
} from "../src/main/localSenseVoiceBridge.js";

function makePcm16(sampleCount: number, amplitude = 16384): Buffer {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  }
  return buf;
}

describe("localSenseVoiceBridge (sherpa-onnx v2.0.4 offline-websocket-server 协议桥)", () => {
  const serversToClose: WebSocketServer[] = [];
  const bridgesToClose: LocalSenseVoiceWsBridge[] = [];

  afterEach(async () => {
    for (const bridge of bridgesToClose.splice(0)) bridge.close();
    await Promise.all(
      serversToClose.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            for (const c of srv.clients) c.terminate();
            srv.close(() => resolve());
          }),
      ),
    );
  });

  it("buildSherpaOnnxOfflineServerArgs 只传 sherpa-onnx v2.0.4 支持的真实参数（无 --host / --silero-vad-model）", () => {
    const args = buildSherpaOnnxOfflineServerArgs({
      host: "127.0.0.1",
      port: 19001,
      runtime: {
        version: "v2.0.4",
        executablePath: "C:/tools/bin/sherpa-onnx-offline-websocket-server.exe",
        modelPath: "C:/tools/model/model.int8.onnx",
        tokensPath: "C:/tools/model/tokens.txt",
        vadModelPath: "C:/tools/vad/silero_vad.int8.onnx",
      },
    });
    expect(args).toContain("--port=19001");
    expect(args).toContain("--tokens=C:/tools/model/tokens.txt");
    expect(args).toContain("--sense-voice-model=C:/tools/model/model.int8.onnx");
    expect(args).toContain("--sense-voice-use-itn=true");
    expect(args.some((a) => a.startsWith("--host"))).toBe(false);
    expect(args.some((a) => a.includes("silero-vad"))).toBe(false);
  });

  it("packSherpaOfflineAudioFrame 生成 8 字节小端头 <ii(sampleRate, floatBytes) + 归一化 float32 LE", () => {
    const pcm = Buffer.alloc(6);
    pcm.writeInt16LE(0, 0);
    pcm.writeInt16LE(16384, 2);
    pcm.writeInt16LE(-32768, 4);
    const frame = packSherpaOfflineAudioFrame(pcm, 16_000);
    expect(frame.byteLength).toBe(8 + 3 * 4);
    expect(frame.readInt32LE(0)).toBe(16_000);
    expect(frame.readInt32LE(4)).toBe(12);
    expect(frame.readFloatLE(8)).toBeCloseTo(0, 5);
    expect(frame.readFloatLE(12)).toBeCloseTo(0.5, 5);
    expect(frame.readFloatLE(16)).toBeCloseTo(-1, 5);
  });

  it("校验 Bearer Token（缺/错返 401），合法连接转换 PCM16 → header8-f32le 并回推 partial 与 final + Done", async () => {
    const receivedSampleRates: number[] = [];
    const receivedFloatByteSizes: number[] = [];
    let sawDone = false;
    let decodeCall = 0;

    const mockBackend = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    serversToClose.push(mockBackend);
    await new Promise<void>((resolve) => mockBackend.once("listening", () => resolve()));
    const backendAddr = mockBackend.address();
    if (!backendAddr || typeof backendAddr === "string") throw new Error("missing backend port");

    mockBackend.on("connection", (sock) => {
      sock.on("message", (data: RawData, isBinary: boolean) => {
        if (!isBinary) {
          if (data.toString() === "Done") sawDone = true;
          return;
        }
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        receivedSampleRates.push(buf.readInt32LE(0));
        receivedFloatByteSizes.push(buf.readInt32LE(4));
        decodeCall += 1;
        sock.send(
          JSON.stringify({ text: decodeCall === 1 ? "打开记事" : "打开记事本" }),
        );
      });
    });

    const token = "secret-bearer-token-123";
    const bridge = createLocalSenseVoiceWsBridge({
      resolveBackend: () => ({ url: `ws://127.0.0.1:${backendAddr.port}`, token }),
      partialIntervalMs: 30,
      minNewAudioBytes: 64,
    });
    bridgesToClose.push(bridge);
    const bridgeUrl = await bridge.ensureStarted();

    // 1. 错 token 被 401 拒绝
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(bridgeUrl, { headers: { Authorization: "Bearer wrong" } });
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("open", () => {
        ws.close();
        reject(new Error("should not open without valid token"));
      });
    });
    expect(unauthStatus).toBe(401);

    // 2. 合法 token：发 init + PCM16 → 收到 is_final: false → 发 is_speaking: false → 收到 is_final: true
    const messages: Array<{ text?: string; is_final?: boolean }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(bridgeUrl, { headers: { Authorization: `Bearer ${token}` } });
      ws.once("error", reject);
      ws.once("open", () => {
        ws.send(JSON.stringify({ mode: "online", wav_format: "pcm", is_speaking: true }));
        ws.send(makePcm16(64));
      });
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as { text?: string; is_final?: boolean };
        messages.push(parsed);
        if (parsed.is_final === false) {
          ws.send(makePcm16(32));
          ws.send(JSON.stringify({ is_speaking: false }));
        }
      });
      ws.once("close", () => resolve());
    });

    expect(messages).toEqual([
      { text: "打开记事", is_final: false },
      { text: "打开记事本", is_final: true },
    ]);
    expect(receivedSampleRates).toEqual([16_000, 16_000]);
    expect(receivedFloatByteSizes).toEqual([64 * 4, 96 * 4]);
    expect(sawDone).toBe(true);
  });
});
