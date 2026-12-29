import { describe, expect, it } from "vitest";
import { resolveVoiceInputEarlyActionHint } from "./capabilities.js";
import { createOpenAiCompatibleVoiceInputService } from "./openAiCompatibleAsr.js";
import type { OpenAiCompatibleVoiceInputConfig } from "./openAiCompatibleConfig.js";
import { redactSecrets } from "./asrSecrets.js";
import {
  audioChunk,
  baseConfig,
  collect,
  makeFetch,
  makeLogger,
  tick,
  waitFor,
} from "./openAiCompatibleAsrTestHelpers.js";

describe("OpenAI-compatible ASR: non-streaming HTTP", () => {
  it("posts bounded WAV to /audio/transcriptions without official login and emits result then completed", async () => {
    const { calls, createFetch } = makeFetch(
      () =>
        new Response(JSON.stringify({ text: "你好世界" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig(),
      createFetch,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "a1", language: "zh-CN" });
    expect(events).toEqual([{ attemptId: "a1", type: "started" }]);
    await service.sendAudio({ attemptId: "a1", chunk: audioChunk(3200) });
    await service.finish({ attemptId: "a1" });
    await waitFor(() => events.some((event) => event.type === "completed"));

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://asr.example.test/v1/audio/transcriptions");
    expect(call.init.method).toBe("POST");
    expect(call.init.redirect).toBe("error");
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    const headers = call.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-test-secret-key");
    expect(headers.Accept).toBe("application/json");

    const form = call.init.body as FormData;
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("language")).toBe("zh");
    expect(form.get("stream")).toBeNull();
    const file = form.get("file") as Blob;
    expect(file.type).toBe("audio/wav");
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
    expect(bytes.byteLength).toBe(44 + 3200);

    expect(events).toEqual([
      { attemptId: "a1", type: "started" },
      { attemptId: "a1", type: "result", text: "你好世界" },
      { attemptId: "a1", type: "completed", text: "你好世界" },
    ]);
    const capabilities = await service.getCapabilities();
    expect(capabilities).toEqual({
      provider: "openai-compatible",
      streaming: false,
      earlyActionSupported: false,
      transport: "openai-http",
    });
    expect(resolveVoiceInputEarlyActionHint(capabilities)).toBe("unavailable-non-streaming");
  });

  it("omits Authorization header when apiKey is empty (local service, no official login)", async () => {
    const { calls, createFetch } = makeFetch(
      () => new Response(JSON.stringify({ text: "local" }), { status: 200 }),
    );
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ apiKey: "", baseUrl: "http://127.0.0.1:8000/v1" }),
      createFetch,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "local", language: "en-US" });
    await service.sendAudio({ attemptId: "local", chunk: audioChunk(8) });
    await service.finish({ attemptId: "local" });
    await waitFor(() => events.some((event) => event.type === "completed"));
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    const form = calls[0]!.init.body as FormData;
    expect(form.get("language")).toBe("en");
    expect(events.at(-1)).toEqual({ attemptId: "local", type: "completed", text: "local" });
  });

  it("validates config before any network call and never falls back to official ASR", async () => {
    const { calls, createFetch } = makeFetch(() => new Response(JSON.stringify({ text: "x" })));
    const cases: Array<Partial<OpenAiCompatibleVoiceInputConfig>> = [
      { baseUrl: "" },
      { baseUrl: "not a url" },
      { baseUrl: "https://user:pass@asr.example.test/v1" },
      { model: "   " },
      { baseUrl: "ws://asr.example.test/v1", transport: "http" },
    ];
    for (const overrides of cases) {
      const service = createOpenAiCompatibleVoiceInputService({
        config: baseConfig(overrides),
        createFetch,
      });
      const { events } = collect(service);
      await service.start({ attemptId: "bad", language: "zh-CN" });
      await tick();
      expect(events).toEqual([{ attemptId: "bad", type: "error", code: "failed" }]);
      expect(events.some((event) => event.type === "started")).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it("returns audio_too_short when finish has fewer bytes than minAudioBytes", async () => {
    const { calls, createFetch } = makeFetch(() => new Response(JSON.stringify({ text: "x" })));
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ minAudioBytes: 100 }),
      createFetch,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "short", language: "zh-CN" });
    await service.sendAudio({ attemptId: "short", chunk: new Uint8Array(10) });
    await service.finish({ attemptId: "short" });
    await tick();
    expect(events).toEqual([
      { attemptId: "short", type: "started" },
      { attemptId: "short", type: "error", code: "audio_too_short" },
    ]);
    expect(calls).toHaveLength(0);
  });

  it("fails with audio_limit_exceeded once the bounded buffer is exceeded", async () => {
    const { calls, createFetch } = makeFetch(() => new Response(JSON.stringify({ text: "x" })));
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ maxAudioBytes: 4 }),
      createFetch,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "big", language: "zh-CN" });
    await service.sendAudio({ attemptId: "big", chunk: new Uint8Array(4) });
    await service.sendAudio({ attemptId: "big", chunk: new Uint8Array(1) });
    await tick();
    expect(events).toEqual([
      { attemptId: "big", type: "started" },
      { attemptId: "big", type: "error", code: "audio_limit_exceeded" },
    ]);
    expect(calls).toHaveLength(0);
  });
});

describe("OpenAI-compatible ASR: errors and secrets", () => {
  it("passes HTTP status through to VoiceInputErrorCode without retrying or rerouting", async () => {
    const cases: Array<{ status: number; body: string; expected: string }> = [
      { status: 401, body: '{"error":{"message":"bad key"}}', expected: "unauthorized" },
      { status: 403, body: '{"error":{"message":"forbidden"}}', expected: "unauthorized" },
      { status: 429, body: '{"error":{"message":"slow down"}}', expected: "rate_limited" },
      { status: 503, body: "unavailable", expected: "unavailable" },
      {
        status: 400,
        body: '{"error":{"message":"Audio is too short"}}',
        expected: "audio_too_short",
      },
      { status: 500, body: "boom", expected: "failed" },
    ];
    for (const testCase of cases) {
      const { calls, createFetch } = makeFetch(
        () => new Response(testCase.body, { status: testCase.status }),
      );
      const service = createOpenAiCompatibleVoiceInputService({
        config: baseConfig(),
        createFetch,
      });
      const { events } = collect(service);
      await service.start({ attemptId: "err", language: "zh-CN" });
      await service.sendAudio({ attemptId: "err", chunk: audioChunk(16) });
      await service.finish({ attemptId: "err" });
      await waitFor(() => events.some((event) => event.type === "error"));
      expect(calls).toHaveLength(1);
      expect(events).toEqual([
        { attemptId: "err", type: "started" },
        { attemptId: "err", type: "error", code: testCase.expected },
      ]);
    }
  });

  it("redacts API keys from logs and error details", async () => {
    const apiKey = "sk-super-secret-key-123456";
    const { logger, lines } = makeLogger();
    const { createFetch } = makeFetch(
      () =>
        new Response(
          JSON.stringify({
            error: { message: `rejected key ${apiKey} with Bearer ${apiKey}` },
          }),
          { status: 401 },
        ),
    );
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ apiKey }),
      createFetch,
      logger,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "secret", language: "zh-CN" });
    await service.sendAudio({ attemptId: "secret", chunk: audioChunk(16) });
    await service.finish({ attemptId: "secret" });
    await waitFor(() => events.some((event) => event.type === "error"));
    const output = lines.join("\n");
    expect(output).not.toContain(apiKey);
    expect(output).toContain("[REDACTED]");
    expect(JSON.stringify(events)).not.toContain(apiKey);
  });

  it("redacts network error messages that echo the key", async () => {
    const apiKey = "sk-network-secret-abcdef";
    const { logger, lines } = makeLogger();
    const { createFetch } = makeFetch(() => {
      throw new Error(`connect failed for Bearer ${apiKey}`);
    });
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ apiKey }),
      createFetch,
      logger,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "net", language: "zh-CN" });
    await service.sendAudio({ attemptId: "net", chunk: audioChunk(16) });
    await service.finish({ attemptId: "net" });
    await waitFor(() => events.some((event) => event.type === "error"));
    expect(events.at(-1)).toEqual({ attemptId: "net", type: "error", code: "network" });
    expect(lines.join("\n")).not.toContain(apiKey);
  });

  it("redactSecrets removes exact keys and common credential shapes", () => {
    const text = "Authorization: Bearer abc123 api_key=xyz sk-livekey999 secret-token";
    const redacted = redactSecrets(text, ["secret-token"]);
    expect(redacted).not.toContain("secret-token");
    expect(redacted).not.toContain("abc123");
    expect(redacted).not.toContain("xyz");
    expect(redacted).not.toContain("sk-livekey999");
    expect(redacted).toContain("[REDACTED]");
    expect(redactSecrets("plain text", ["", "   "])).toBe("plain text");
  });
});

describe("OpenAI-compatible ASR: AbortSignal and session lifecycle", () => {
  it("cancel aborts the in-flight request signal and emits no terminal event", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }) as typeof fetch;
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig(),
      createFetch: () => ({ fetch: fetchImpl }),
    });
    const { events } = collect(service);
    await service.start({ attemptId: "abort", language: "zh-CN" });
    await service.sendAudio({ attemptId: "abort", chunk: audioChunk(16) });
    await service.finish({ attemptId: "abort" });
    await waitFor(() => requestSignal !== undefined);
    expect(requestSignal?.aborted).toBe(false);
    await service.cancel({ attemptId: "abort" });
    expect(requestSignal?.aborted).toBe(true);
    await tick();
    expect(events).toEqual([{ attemptId: "abort", type: "started" }]);
  });

  it("aborting the external signal cancels silently and blocks new sessions", async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }) as typeof fetch;
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig(),
      createFetch: () => ({ fetch: fetchImpl }),
      signal: controller.signal,
    });
    const { events } = collect(service);
    await service.start({ attemptId: "ext", language: "zh-CN" });
    await service.sendAudio({ attemptId: "ext", chunk: audioChunk(16) });
    await service.finish({ attemptId: "ext" });
    await waitFor(() => requestSignal !== undefined);
    controller.abort();
    expect(requestSignal?.aborted).toBe(true);
    await tick();
    expect(events).toEqual([{ attemptId: "ext", type: "started" }]);
    await service.start({ attemptId: "after", language: "zh-CN" });
    await tick();
    expect(events).toEqual([{ attemptId: "ext", type: "started" }]);
  });

  it("times out a stalled request with upstream_timeout when requestTimeoutMs is set", async () => {
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }) as typeof fetch;
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig({ requestTimeoutMs: 20 }),
      createFetch: () => ({ fetch: fetchImpl }),
    });
    const { events } = collect(service);
    await service.start({ attemptId: "slow", language: "zh-CN" });
    await service.sendAudio({ attemptId: "slow", chunk: audioChunk(16) });
    await service.finish({ attemptId: "slow" });
    await waitFor(() => events.some((event) => event.type === "error"));
    expect(events.at(-1)).toEqual({ attemptId: "slow", type: "error", code: "upstream_timeout" });
  });

  it("replaces the previous session silently on a new start", async () => {
    const signals: AbortSignal[] = [];
    let callCount = 0;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const signal = init?.signal;
      if (signal) signals.push(signal);
      if (callCount === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      }
      return new Response(JSON.stringify({ text: "second" }), { status: 200 });
    }) as typeof fetch;
    const service = createOpenAiCompatibleVoiceInputService({
      config: baseConfig(),
      createFetch: () => ({ fetch: fetchImpl }),
    });
    const { events } = collect(service);
    await service.start({ attemptId: "first", language: "zh-CN" });
    await service.sendAudio({ attemptId: "first", chunk: audioChunk(16) });
    await service.finish({ attemptId: "first" });
    await waitFor(() => signals.length === 1);
    await service.start({ attemptId: "second", language: "zh-CN" });
    await service.sendAudio({ attemptId: "second", chunk: audioChunk(16) });
    await service.finish({ attemptId: "second" });
    await waitFor(() => events.some((event) => event.type === "completed"));
    expect(signals[0]?.aborted).toBe(true);
    expect(events.filter((event) => event.attemptId === "first")).toEqual([
      { attemptId: "first", type: "started" },
    ]);
    expect(events.filter((event) => event.attemptId === "second")).toEqual([
      { attemptId: "second", type: "started" },
      { attemptId: "second", type: "result", text: "second" },
      { attemptId: "second", type: "completed", text: "second" },
    ]);
  });
});

