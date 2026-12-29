import { Emitter } from "@zcode/rpc";
import { describe, expect, it, vi } from "vitest";
import type { VoiceInputEvent } from "./contract.js";
import { resolveVoiceInputEarlyActionHint } from "./capabilities.js";
import {
  createRoutedVoiceInputService,
  type LocalSenseVoiceEndpointError,
  type LocalSenseVoiceEndpointResolution,
  type LocalSenseVoiceEndpointResult,
  type RoutedVoiceProvider,
} from "./routedVoiceInputService.js";

function createFakeVoiceService(caps: {
  provider: RoutedVoiceProvider;
  streaming: boolean;
  earlyActionSupported: boolean;
  transport: string;
}) {
  const emitter = new Emitter<VoiceInputEvent>();
  return {
    emitter,
    started: vi.fn(),
    cancelled: vi.fn(),
    onEvent: emitter.event,
    start: vi.fn(async (_params: { attemptId: string }) => undefined),
    sendAudio: vi.fn(async (_params: { attemptId: string; chunk: Uint8Array }) => undefined),
    finish: vi.fn(async (_params: { attemptId: string }) => undefined),
    cancel: vi.fn(async (_params: { attemptId: string }) => undefined),
    async getCapabilities() {
      return caps as never;
    },
    dispose: vi.fn(),
  };
}

function setupRouted(overrides: {
  provider?: RoutedVoiceProvider;
  earlyAction?: boolean;
  desktopContextActive?: boolean;
  capabilitiesStreaming?: boolean;
  localEndpointResolution?: () => Promise<LocalSenseVoiceEndpointResolution>;
  omitLocalSenseVoice?: boolean;
} = {}) {
  let provider: RoutedVoiceProvider = overrides.provider ?? "official";
  let earlyAction = overrides.earlyAction ?? true;
  const desktopContextActive = overrides.desktopContextActive ?? false;

  const official = createFakeVoiceService({
    provider: "official",
    streaming: true,
    earlyActionSupported: true,
    transport: "official-realtime-ws",
  });
  official.start.mockImplementation(async ({ attemptId }: { attemptId: string }) => {
    official.emitter.fire({ attemptId, type: "started" });
  });
  official.cancel.mockImplementation(async ({ attemptId }: { attemptId: string }) => {
    official.emitter.fire({ attemptId, type: "error", code: "canceled" as never });
  });

  const openAiRaw = createFakeVoiceService({
    provider: "openai-compatible",
    streaming: overrides.capabilitiesStreaming ?? true,
    earlyActionSupported: overrides.capabilitiesStreaming ?? true,
    transport: overrides.capabilitiesStreaming === false ? "openai-http" : "openai-sse",
  });
  const localRaw = createFakeVoiceService({
    provider: "local-sensevoice",
    streaming: true,
    earlyActionSupported: true,
    transport: "sensevoice-ws",
  });
  let emitOpenAiAdapterEvent: ((ev: VoiceInputEvent) => void) | null = null;
  let emitLocalAdapterEvent: ((ev: VoiceInputEvent) => void) | null = null;
  let capturedLocalResolveEndpoint: (() => Promise<LocalSenseVoiceEndpointResult>) | null = null;
  const acquiredEndpoints: string[] = [];
  const releasedEndpoints: string[] = [];
  const localErrors: LocalSenseVoiceEndpointError[] = [];
  const brain = {
    onPartialSpeech: vi.fn(async (_id: string | undefined, _text: string) => undefined),
    onFinalSpeech: vi.fn(async (_id: string | undefined, _text: string) => undefined),
  };
  const onVoiceActivityChange = vi.fn();
  const acquireEndpoint = vi.fn(async (sessionId: string): Promise<LocalSenseVoiceEndpointResolution> => {
    acquiredEndpoints.push(sessionId);
    if (overrides.localEndpointResolution) return await overrides.localEndpointResolution();
    return {
      ok: true,
      endpoint: {
        url: "ws://127.0.0.1:43210",
        token: "local-secret-token",
        version: "sherpa-onnx-v2.0.4",
        pid: 4242,
      },
    };
  });
  const releaseEndpoint = vi.fn((sessionId: string) => {
    releasedEndpoints.push(sessionId);
  });
  const service = createRoutedVoiceInputService({
    official: official as never,
    openAiFactory: (hooks) => {
      openAiRaw.start = vi.fn(async ({ attemptId }: { attemptId: string }) => {
        openAiRaw.emitter.fire({ attemptId, type: "started" });
      }) as never;
      emitOpenAiAdapterEvent = (ev: VoiceInputEvent) => {
        openAiRaw.emitter.fire(ev);
        if (ev.type === "result" && hooks.isEnabled()) {
          void hooks.onPartialSpeech(ev.text);
        }
      };
      return openAiRaw as never;
    },
    ...(overrides.omitLocalSenseVoice
      ? {}
      : {
          localSenseVoiceBridge: {
            acquireEndpoint,
            releaseEndpoint,
          },
          localSenseVoiceFactory: (hooks) => {
            capturedLocalResolveEndpoint = hooks.resolveEndpoint;
            localRaw.start = vi.fn(async ({ attemptId }: { attemptId: string }) => {
              await hooks.resolveEndpoint();
              localRaw.emitter.fire({ attemptId, type: "started" });
            }) as never;
            emitLocalAdapterEvent = (ev: VoiceInputEvent) => {
              localRaw.emitter.fire(ev);
              if (ev.type === "result" && hooks.isEnabled()) {
                void hooks.onPartialSpeech(ev.text);
              }
            };
            return localRaw as never;
          },
        }),
    getProvider: async () => provider,
    isEarlyActionEnabled: () => earlyAction,
    isDesktopVoiceContextActive: () => desktopContextActive,
    brain,
    onVoiceActivityChange,
    onLocalSenseVoiceError: (err) => localErrors.push(err),
  });

  return {
    service,
    official,
    openAiRaw,
    localRaw,
    acquireEndpoint,
    releaseEndpoint,
    acquiredEndpoints,
    releasedEndpoints,
    localErrors,
    getLocalEndpoint: () => capturedLocalResolveEndpoint?.(),
    emitOpenAi(ev: VoiceInputEvent) {
      emitOpenAiAdapterEvent?.(ev);
    },
    emitLocal(ev: VoiceInputEvent) {
      emitLocalAdapterEvent?.(ev);
    },
    brain,
    onVoiceActivityChange,
    setProvider: (p: RoutedVoiceProvider) => {
      provider = p;
    },
    setEarlyAction: (v: boolean) => {
      earlyAction = v;
    },
  };
}

describe("routedVoiceInputService 语音门面与 partial/final 转发门控（工单 04 §2.6）", () => {
  it("cuaVoiceEarlyAction=true 且桌面语音态开启：官方 result 快照转发 onPartialSpeech，completed 收敛一次 onFinalSpeech", async () => {
    const h = setupRouted();
    const uiEvents: VoiceInputEvent[] = [];
    h.service.onEvent((e) => uiEvents.push(e));

    h.service.setDesktopVoiceSessionActive(true);
    await h.service.start({ attemptId: "a1", language: "zh-CN" });
    h.official.emitter.fire({ attemptId: "a1", type: "result", text: "把背景" });
    h.official.emitter.fire({ attemptId: "a1", type: "result", text: "把背景改成深灰" });
    h.official.emitter.fire({ attemptId: "a1", type: "completed", text: "把背景改成深灰" });
    await Promise.resolve();

    expect(h.brain.onPartialSpeech).toHaveBeenCalledTimes(2);
    expect(h.brain.onPartialSpeech).toHaveBeenNthCalledWith(1, undefined, "把背景");
    expect(h.brain.onPartialSpeech).toHaveBeenNthCalledWith(2, undefined, "把背景改成深灰");
    expect(h.brain.onFinalSpeech).toHaveBeenCalledTimes(1);
    expect(h.brain.onFinalSpeech).toHaveBeenCalledWith(undefined, "把背景改成深灰");
    // UI 只收到一份 started/result/result/completed（不重复 emit）
    expect(uiEvents.filter((e) => e.type === "result")).toHaveLength(2);
    expect(uiEvents.filter((e) => e.type === "completed")).toHaveLength(1);
  });

  it("普通 Composer 非桌面语音态：即使 cuaVoiceEarlyAction=true 也不向大脑转发 partial", async () => {
    const h = setupRouted({ desktopContextActive: false });
    await h.service.start({ attemptId: "a2", language: "zh-CN" });
    h.official.emitter.fire({ attemptId: "a2", type: "result", text: "帮我写封邮件" });
    h.official.emitter.fire({ attemptId: "a2", type: "completed", text: "帮我写封邮件" });
    await Promise.resolve();

    expect(h.brain.onPartialSpeech).not.toHaveBeenCalled();
    expect(h.brain.onFinalSpeech).not.toHaveBeenCalled();
  });

  it("cuaVoiceEarlyAction=false 时桌面语音态也不转发 partial", async () => {
    const h = setupRouted({ earlyAction: false });
    h.service.setDesktopVoiceSessionActive(true);
    await h.service.start({ attemptId: "a3", language: "zh-CN" });
    h.official.emitter.fire({ attemptId: "a3", type: "result", text: "点击保存" });
    await Promise.resolve();
    expect(h.brain.onPartialSpeech).not.toHaveBeenCalled();
  });

  it("error / cancel 绝不触发 onFinalSpeech，只清理语音活动态", async () => {
    const h = setupRouted({ desktopContextActive: true });
    await h.service.start({ attemptId: "a4", language: "zh-CN" });
    h.official.emitter.fire({ attemptId: "a4", type: "result", text: "半截话" });
    h.official.emitter.fire({ attemptId: "a4", type: "error", code: "network" });
    await Promise.resolve();

    expect(h.brain.onPartialSpeech).toHaveBeenCalledTimes(1);
    expect(h.brain.onFinalSpeech).not.toHaveBeenCalled();
    expect(h.onVoiceActivityChange).toHaveBeenLastCalledWith(false);

    // cancel：不调用 onFinalSpeech
    await h.service.start({ attemptId: "a5", language: "zh-CN" });
    await h.service.cancel({ attemptId: "a5" });
    await Promise.resolve();
    expect(h.brain.onFinalSpeech).not.toHaveBeenCalled();
  });

  it("OpenAI provider 经 partialSpeech 钩子转发且不重复；http 非流式能力提示 unavailable-non-streaming", async () => {
    const h = setupRouted({
      provider: "openai-compatible",
      capabilitiesStreaming: false,
    });
    const cap = await h.service.getCapabilities!();
    expect(cap.streaming).toBe(false);
    expect(resolveVoiceInputEarlyActionHint(cap)).toBe("unavailable-non-streaming");

    const uiEvents: VoiceInputEvent[] = [];
    h.service.onEvent((e) => uiEvents.push(e));
    h.service.setDesktopVoiceSessionActive(true);
    await h.service.start({ attemptId: "o1", language: "en-US", languageOverride: "en-US" });
    h.emitOpenAi({ attemptId: "o1", type: "result", text: "click save" });
    await Promise.resolve();

    // 仅适配器 partialSpeech 钩子转发 1 次，门面层不对 OpenAI result 二次转发
    expect(h.brain.onPartialSpeech).toHaveBeenCalledTimes(1);
    expect(h.brain.onPartialSpeech).toHaveBeenCalledWith(undefined, "click save");
    expect(uiEvents.filter((e) => e.type === "result")).toHaveLength(1);
  });

  it("跨 provider / 连续 start 互斥：前一个 attempt 被取消，迟到旧事件不进 UI 也不进大脑", async () => {
    const h = setupRouted({ desktopContextActive: true });
    const uiEvents: VoiceInputEvent[] = [];
    h.service.onEvent((e) => uiEvents.push(e));

    await h.service.start({ attemptId: "first", language: "zh-CN" });
    h.setProvider("openai-compatible");
    await h.service.start({ attemptId: "second", language: "zh-CN" });
    // first 已被 cancel，后续官方迟到 result 被忽略
    h.official.emitter.fire({ attemptId: "first", type: "result", text: "旧话" });
    await Promise.resolve();

    expect(h.brain.onPartialSpeech).not.toHaveBeenCalledWith(undefined, "旧话");
    expect(uiEvents.some((e) => e.attemptId === "first" && e.type === "result")).toBe(false);
  });

  it("local-sensevoice：getCapabilities 返回 streaming/earlyActionSupported/sensevoice-ws，按需申请与释放 127.0.0.1 端点", async () => {
    const h = setupRouted({ provider: "local-sensevoice", desktopContextActive: true });
    const cap = await h.service.getCapabilities!();
    expect(cap).toEqual({
      provider: "local-sensevoice",
      streaming: true,
      earlyActionSupported: true,
      transport: "sensevoice-ws",
    });

    const uiEvents: VoiceInputEvent[] = [];
    h.service.onEvent((e) => uiEvents.push(e));
    await h.service.start({ attemptId: "sv1", language: "zh-CN" });
    expect(h.acquireEndpoint).toHaveBeenCalledWith("sv1");
    expect(await h.getLocalEndpoint()).toMatchObject({
      url: "ws://127.0.0.1:43210",
      token: "local-secret-token",
    });

    h.emitLocal({ attemptId: "sv1", type: "result", text: "打开记事" });
    h.emitLocal({ attemptId: "sv1", type: "result", text: "打开记事本" });
    h.emitLocal({ attemptId: "sv1", type: "completed", text: "打开记事本" });
    await Promise.resolve();

    expect(h.official.start).not.toHaveBeenCalled();
    expect(h.openAiRaw.start).not.toHaveBeenCalled();
    // 仅经适配器 partialSpeech 钩子转发，门面不重复转发。
    expect(h.brain.onPartialSpeech).toHaveBeenCalledTimes(2);
    expect(h.brain.onFinalSpeech).toHaveBeenCalledTimes(1);
    expect(h.brain.onFinalSpeech).toHaveBeenCalledWith(undefined, "打开记事本");
    expect(h.releasedEndpoints).toEqual(["sv1"]);
    expect(uiEvents.filter((e) => e.type === "completed")).toHaveLength(1);
  });

  it("local-sensevoice 未安装或非 127.0.0.1 端点 fail-closed：返回结构化错误，绝不静默改投", async () => {
    const missing = setupRouted({
      provider: "local-sensevoice",
      desktopContextActive: true,
      localEndpointResolution: async () => ({
        ok: false,
        error: { code: "not_installed", message: "missing sherpa-onnx" },
      }),
    });
    const missingEvents: VoiceInputEvent[] = [];
    missing.service.onEvent((e) => missingEvents.push(e));
    await missing.service.start({ attemptId: "sv-miss", language: "zh-CN" });

    expect(missing.official.start).not.toHaveBeenCalled();
    expect(missing.openAiRaw.start).not.toHaveBeenCalled();
    expect(missing.localRaw.start).not.toHaveBeenCalled();
    expect(missing.brain.onFinalSpeech).not.toHaveBeenCalled();
    expect(missing.localErrors).toEqual([
      { code: "not_installed", message: "missing sherpa-onnx" },
    ]);
    expect(missingEvents).toEqual([
      { attemptId: "sv-miss", type: "error", code: "unavailable" },
    ]);

    const nonLoopback = setupRouted({
      provider: "local-sensevoice",
      localEndpointResolution: async () => ({
        ok: true,
        endpoint: { url: "ws://example.com:9000", token: "tok" },
      }),
    });
    const nonLoopbackEvents: VoiceInputEvent[] = [];
    nonLoopback.service.onEvent((e) => nonLoopbackEvents.push(e));
    await nonLoopback.service.start({ attemptId: "sv-bad", language: "zh-CN" });
    expect(nonLoopback.localRaw.start).not.toHaveBeenCalled();
    expect(nonLoopback.releasedEndpoints).toEqual(["sv-bad"]);
    expect(nonLoopback.localErrors[0]?.code).toBe("invalid_endpoint");
    expect(nonLoopbackEvents).toEqual([
      { attemptId: "sv-bad", type: "error", code: "unavailable" },
    ]);
  });

  it("三路互斥切换与获取端点期间缓存音频/延迟 finish", async () => {
    let resolveAcquire!: (value: LocalSenseVoiceEndpointResolution) => void;
    const h = setupRouted({
      provider: "official",
      desktopContextActive: true,
      localEndpointResolution: () =>
        new Promise((resolve) => {
          resolveAcquire = resolve;
        }),
    });
    await h.service.start({ attemptId: "off-1", language: "zh-CN" });
    h.setProvider("local-sensevoice");
    const startPromise = h.service.start({ attemptId: "sv-2", language: "zh-CN" });
    await vi.waitFor(() => expect(h.acquireEndpoint).toHaveBeenCalledWith("sv-2"));
    expect(h.official.cancel).toHaveBeenCalledWith({ attemptId: "off-1" });

    const chunk = new Uint8Array([1, 2, 3, 4]);
    await h.service.sendAudio({ attemptId: "sv-2", chunk });
    await h.service.finish({ attemptId: "sv-2" });
    resolveAcquire({
      ok: true,
      endpoint: { url: "ws://127.0.0.1:44444", token: "tok-2" },
    });
    await startPromise;
    expect(h.localRaw.sendAudio).toHaveBeenCalledWith({ attemptId: "sv-2", chunk });
    expect(h.localRaw.finish).toHaveBeenCalledWith({ attemptId: "sv-2" });

    h.setProvider("openai-compatible");
    await h.service.start({ attemptId: "oa-3", language: "en-US" });
    expect(h.localRaw.cancel).toHaveBeenCalledWith({ attemptId: "sv-2" });
    expect(h.releasedEndpoints).toEqual(["sv-2"]);
  });
});
