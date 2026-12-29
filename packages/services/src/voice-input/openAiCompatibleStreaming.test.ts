import { describe, expect, it, vi } from "vitest";
import { resolveVoiceInputEarlyActionHint } from "./capabilities.js";
import {
  createOpenAiCompatibleVoiceInputService,
  type OpenAiCompatibleVoiceInputOptions,
} from "./openAiCompatibleAsr.js";
import { createVoiceInputService } from "./voiceInputService.js";
import {
  audioChunk,
  baseConfig,
  collect,
  makeFetch,
  makeLogger,
  makeSocketFactory,
  sseResponse,
  tick,
  waitFor,
} from "./openAiCompatibleAsrTestHelpers.js";

describe("OpenAI-compatible ASR: SSE streaming", () => {
  it("parses partial snapshots and converges on final transcript", async () => {
    const sseChunks = [
      'event: transcript.text.delta\ndata: {"type":"transcript.text.delta","delta":"你"}\n\n',
      'data: {"type":"transcript.text.delta","delta":"好"}\n\nevent: transcript.text.done\ndata: {"type":"transcript.text.done","text":"你好世界"}\n\ndata: [DONE]\n\n',
    ];
    // Split one event across chunk boundaries to verify the incremental parser.
    const splitAt = sseChunks[1]!.indexOf("你好世界") + 2;
    const chunks = [
      sseChunks[0]!,
      sseChunks[1]!.slice(0, splitAt),
      sseChunks[1]!.slice(splitAt),
    ];
    const { calls, createFetch } = makeFetch(() => sseResponse(chunks));
    const partials: string[] = [];
    const finals: string[] = [];
    let gate = true;
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ transport: "sse" }),
      createFetch,
      partialSpeech: {
        isEnabled: () => gate,
        onPartialSpeech: (text) => {
          partials.push(text);
        },
        onFinalSpeech: (text) => {
          finals.push(text);
        },
      },
    });
    const { events } = collect(service);
    await service.start({ attemptId: "sse", language: "zh-CN" });
    await service.sendAudio({ attemptId: "sse", chunk: audioChunk(32) });
    await service.finish({ attemptId: "sse" });
    await waitFor(() => events.some((event) => event.type === "completed"));

    expect((calls[0]!.init.body as FormData).get("stream")).toBe("true");
    expect((calls[0]!.init.headers as Record<string, string>).Accept).toBe("text/event-stream");
    expect(events).toEqual([
      { attemptId: "sse", type: "started" },
      { attemptId: "sse", type: "result", text: "你" },
      { attemptId: "sse", type: "result", text: "你好" },
      { attemptId: "sse", type: "result", text: "你好世界" },
      { attemptId: "sse", type: "completed", text: "你好世界" },
    ]);
    expect(partials).toEqual(["你", "你好"]);
    expect(finals).toEqual(["你好世界"]);
    const capabilities = await service.getCapabilities();
    expect(capabilities.streaming).toBe(true);
    expect(capabilities.earlyActionSupported).toBe(true);
    expect(capabilities.transport).toBe("openai-sse");
    expect(resolveVoiceInputEarlyActionHint(capabilities)).toBe("available");

    // Gate off: snapshots still emitted, partial forwarding suppressed.
    partials.length = 0;
    gate = false;
    await service.start({ attemptId: "sse-off", language: "zh-CN" });
    await service.sendAudio({ attemptId: "sse-off", chunk: audioChunk(32) });
    await service.finish({ attemptId: "sse-off" });
    await waitFor(() =>
      events.some((event) => event.attemptId === "sse-off" && event.type === "completed"),
    );
    expect(partials).toEqual([]);
    expect(
      events.filter((event) => event.attemptId === "sse-off" && event.type === "result"),
    ).toHaveLength(3);
  });

  it("treats generic snapshot events as replacements and dedupes forwarded partials", async () => {
    const chunks = [
      'data: {"text":"你好"}\n\n',
      'data: {"text":"你好"}\n\n',
      'data: {"text":"你好世界","is_final":true}\n\n',
    ];
    const { createFetch } = makeFetch(() => sseResponse(chunks));
    const partials: string[] = [];
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ transport: "sse" }),
      createFetch,
      partialSpeech: {
        isEnabled: () => true,
        onPartialSpeech: (text) => {
          partials.push(text);
        },
      },
    });
    const { events } = collect(service);
    await service.start({ attemptId: "snap", language: "zh-CN" });
    await service.sendAudio({ attemptId: "snap", chunk: audioChunk(16) });
    await service.finish({ attemptId: "snap" });
    await waitFor(() => events.some((event) => event.type === "completed"));
    expect(events).toEqual([
      { attemptId: "snap", type: "started" },
      { attemptId: "snap", type: "result", text: "你好" },
      { attemptId: "snap", type: "result", text: "你好世界" },
      { attemptId: "snap", type: "completed", text: "你好世界" },
    ]);
    expect(partials).toEqual(["你好"]);
  });

  it("maps SSE error events to error codes without completing", async () => {
    const chunks = [
      'data: {"type":"transcript.text.delta","delta":"你"}\n\n',
      'data: {"type":"error","error":{"code":"rate_limit_exceeded","message":"slow down"}}\n\n',
    ];
    const { calls, createFetch } = makeFetch(() => sseResponse(chunks));
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ transport: "sse" }),
      createFetch,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "sse-err", language: "zh-CN" });
    await service.sendAudio({ attemptId: "sse-err", chunk: audioChunk(16) });
    await service.finish({ attemptId: "sse-err" });
    await waitFor(() => events.some((event) => event.type === "error"));
    expect(events).toEqual([
      { attemptId: "sse-err", type: "started" },
      { attemptId: "sse-err", type: "result", text: "你" },
      { attemptId: "sse-err", type: "error", code: "rate_limited" },
    ]);
    expect(calls).toHaveLength(1);
  });

  it("accepts a JSON response to a stream=true request from compatible servers", async () => {
    const { calls, createFetch } = makeFetch(
      () => new Response(JSON.stringify({ text: "json-ok" }), { status: 200 }),
    );
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ transport: "sse" }),
      createFetch,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "sse-json", language: "zh-CN" });
    await service.sendAudio({ attemptId: "sse-json", chunk: audioChunk(16) });
    await service.finish({ attemptId: "sse-json" });
    await waitFor(() => events.some((event) => event.type === "completed"));
    expect(calls).toHaveLength(1);
    expect(events.at(-1)).toEqual({ attemptId: "sse-json", type: "completed", text: "json-ok" });
  });
});

describe("OpenAI-compatible ASR: WebSocket streaming", () => {
  it("streams PCM to OpenAI /v1/realtime and forwards partial snapshots", async () => {
    const { sockets, connections, createSocket } = makeSocketFactory();
    const partials: string[] = [];
    const finals: string[] = [];
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ transport: "realtime-ws", model: "gpt-4o-transcribe" }),
      createSocket,
      partialSpeech: {
        isEnabled: () => true,
        onPartialSpeech: (text) => {
          partials.push(text);
        },
        onFinalSpeech: (text) => {
          finals.push(text);
        },
      },
    });
    const { events } = collect(service);
    await service.start({ attemptId: "rt", language: "zh-CN" });
    await waitFor(() => sockets.length === 1);
    const socket = sockets[0]!;
    expect(connections[0]!.url).toBe(
      "wss://asr.example.test/v1/realtime?model=gpt-4o-transcribe",
    );
    expect(connections[0]!.init.headers.Authorization).toBe("Bearer sk-test-secret-key");
    expect(connections[0]!.init.headers["OpenAI-Beta"]).toBe("realtime=v1");

    socket.open();
    expect(socket.jsonMessages()[0]).toEqual({
      type: "session.update",
      session: {
        input_audio_format: "pcm16",
        input_audio_transcription: { model: "gpt-4o-transcribe" },
        turn_detection: null,
      },
    });

    await service.sendAudio({ attemptId: "rt", chunk: new Uint8Array([1, 2, 3, 4]) });
    expect(socket.jsonMessages()[1]).toEqual({
      type: "input_audio_buffer.append",
      audio: "AQIDBA==",
    });
    await service.finish({ attemptId: "rt" });
    expect(socket.jsonMessages()[2]).toEqual({ type: "input_audio_buffer.commit" });

    socket.receive(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.delta",
        delta: "你",
      }),
    );
    socket.receive(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.delta",
        delta: "好",
      }),
    );
    socket.receive(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "你好世界",
      }),
    );
    await tick();
    expect(events).toEqual([
      { attemptId: "rt", type: "started" },
      { attemptId: "rt", type: "result", text: "你" },
      { attemptId: "rt", type: "result", text: "你好" },
      { attemptId: "rt", type: "result", text: "你好世界" },
      { attemptId: "rt", type: "completed", text: "你好世界" },
    ]);
    expect(partials).toEqual(["你", "你好"]);
    expect(finals).toEqual(["你好世界"]);
    expect(socket.closed).toBe(true);
    // Late events after completion are ignored.
    socket.receive(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.delta",
        delta: "late",
      }),
    );
    expect(events).toHaveLength(5);
    const capabilities = await service.getCapabilities();
    expect(capabilities.transport).toBe("openai-realtime-ws");
    expect(capabilities.streaming).toBe(true);
  });

  it("maps realtime error events and redacts keys", async () => {
    const { sockets, createSocket } = makeSocketFactory();
    const { logger, lines } = makeLogger();
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ transport: "realtime-ws" }),
      createSocket,
      logger,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "rt-err", language: "zh-CN" });
    await waitFor(() => sockets.length === 1);
    const socket = sockets[0]!;
    socket.open();
    await service.sendAudio({ attemptId: "rt-err", chunk: new Uint8Array([1, 2]) });
    await service.finish({ attemptId: "rt-err" });
    socket.receive(
      JSON.stringify({
        type: "error",
        error: {
          code: "invalid_api_key",
          message: "bad key sk-test-secret-key",
        },
      }),
    );
    await tick();
    expect(events).toEqual([
      { attemptId: "rt-err", type: "started" },
      { attemptId: "rt-err", type: "error", code: "unauthorized" },
    ]);
    expect(lines.join("\n")).not.toContain("sk-test-secret-key");
  });

  it("fails when the socket closes before a final transcript", async () => {
    const { sockets, createSocket } = makeSocketFactory();
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ transport: "realtime-ws" }),
      createSocket,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "rt-close", language: "zh-CN" });
    await waitFor(() => sockets.length === 1);
    const socket = sockets[0]!;
    socket.open();
    await service.sendAudio({ attemptId: "rt-close", chunk: new Uint8Array([1, 2]) });
    await service.finish({ attemptId: "rt-close" });
    socket.serverClose();
    await tick();
    expect(events).toEqual([
      { attemptId: "rt-close", type: "started" },
      { attemptId: "rt-close", type: "error", code: "failed" },
    ]);
  });

  it("streams PCM to a local SenseVoice WebSocket and converges on is_final", async () => {
    const { sockets, connections, createSocket } = makeSocketFactory();
    const partials: string[] = [];
    const service = createOpenAiCompatibleVoiceInputService({
      config: {
        baseUrl: "http://127.0.0.1:10095",
        model: "sensevoice",
        transport: "sensevoice-ws",
        minAudioBytes: 0,
      },
      createSocket,
      partialSpeech: {
        isEnabled: () => true,
        onPartialSpeech: (text) => {
          partials.push(text);
        },
      },
    });
    const { events } = collect(service);
    await service.start({ attemptId: "sv", language: "zh-CN" });
    await waitFor(() => sockets.length === 1);
    const socket = sockets[0]!;
    expect(connections[0]!.url).toBe("ws://127.0.0.1:10095/");
    expect(connections[0]!.init.headers.Authorization).toBeUndefined();
    socket.open();
    const init = socket.jsonMessages()[0]!;
    expect(init.is_speaking).toBe(true);
    expect(init.wav_format).toBe("pcm");
    expect(init.mode).toBe("online");

    const chunk = new Uint8Array([5, 6, 7, 8]);
    await service.sendAudio({ attemptId: "sv", chunk });
    const binary = socket.sent.find((item): item is Uint8Array => item instanceof Uint8Array);
    expect(binary && [...binary]).toEqual([5, 6, 7, 8]);
    await service.finish({ attemptId: "sv" });
    expect(socket.jsonMessages().at(-1)).toEqual({ is_speaking: false });

    socket.receive(JSON.stringify({ text: "你好", is_final: false }));
    socket.receive(JSON.stringify({ text: "你好世界", is_final: true }));
    await tick();
    expect(events).toEqual([
      { attemptId: "sv", type: "started" },
      { attemptId: "sv", type: "result", text: "你好" },
      { attemptId: "sv", type: "result", text: "你好世界" },
      { attemptId: "sv", type: "completed", text: "你好世界" },
    ]);
    expect(partials).toEqual(["你好"]);
    const capabilities = await service.getCapabilities();
    expect(capabilities.transport).toBe("openai-sensevoice-ws");
    expect(capabilities.streaming).toBe(true);
  });

  it("converges to the last partial snapshot when a finished socket closes cleanly", async () => {
    const { sockets, createSocket } = makeSocketFactory();
    const service = createOpenAiCompatibleVoiceInputService({
      config: {
        baseUrl: "http://127.0.0.1:10095",
        model: "sensevoice",
        transport: "sensevoice-ws",
        minAudioBytes: 0,
      },
      createSocket,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "sv-close", language: "zh-CN" });
    await waitFor(() => sockets.length === 1);
    const socket = sockets[0]!;
    socket.open();
    await service.sendAudio({ attemptId: "sv-close", chunk: new Uint8Array([1, 2]) });
    await service.finish({ attemptId: "sv-close" });
    socket.receive(JSON.stringify({ text: "最后快照", is_final: false }));
    socket.serverClose({ code: 1000, reason: "", wasClean: true });
    await tick();
    expect(events).toEqual([
      { attemptId: "sv-close", type: "started" },
      { attemptId: "sv-close", type: "result", text: "最后快照" },
      { attemptId: "sv-close", type: "completed", text: "最后快照" },
    ]);
  });
});

describe("voice input capabilities", () => {
  it("reports the official service as streaming with early action support", async () => {
    const service = createVoiceInputService({
      apiClient: {} as never,
      getToken: async () => null,
      resolveOrigin: async () => "https://example.test",
      createSocket: async () => {
        throw new Error("not used");
      },
    });
    const capabilities = await service.getCapabilities?.();
    expect(capabilities).toEqual({
      provider: "official",
      streaming: true,
      earlyActionSupported: true,
      transport: "official-realtime-ws",
    });
    expect(resolveVoiceInputEarlyActionHint(capabilities)).toBe("available");
    service.dispose();
  });

  it("reports non-streaming transport when config is missing or invalid", async () => {
    const service = createOpenAiCompatibleVoiceInputService({
      resolveConfig: () => {
        throw new Error("settings unavailable");
      },
    });
    const capabilities = await service.getCapabilities();
    expect(capabilities.streaming).toBe(false);
    expect(capabilities.earlyActionSupported).toBe(false);
    expect(capabilities.transport).toBe("openai-http");
    await service.dispose();
  });

  it("supports resolveConfig for live settings updates and dispose cleanup", async () => {
    let transport: "http" | "sse" = "http";
    const { calls, createFetch } = makeFetch(
      () => new Response(JSON.stringify({ text: "ok" }), { status: 200 }),
    );
    const options: OpenAiCompatibleVoiceInputOptions = {
      resolveConfig: () => baseConfig({ transport }),
      createFetch,
    };
    const service = createOpenAiCompatibleVoiceInputService(options);
    expect((await service.getCapabilities()).streaming).toBe(false);
    transport = "sse";
    expect((await service.getCapabilities()).streaming).toBe(true);
    const disposeSpy = vi.fn(async () => undefined);
    const serviceWithDispose = createOpenAiCompatibleVoiceInputService({
      config: baseConfig(),
      createFetch: () => ({ fetch: createFetch().fetch, dispose: disposeSpy }),
    });
    await serviceWithDispose.start({ attemptId: "d", language: "zh-CN" });
    await serviceWithDispose.sendAudio({ attemptId: "d", chunk: audioChunk(8) });
    await serviceWithDispose.finish({ attemptId: "d" });
    await waitFor(() => calls.length === 1);
    await serviceWithDispose.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    await service.dispose();
  });
});

