/**
 * 可插拔语音输入门面（工单 04 Track F & 本地语音工单 02 Wave 2 集成，契约见 voice-input/CONTRACT.md 与 spec §2.3/§2.6）。
 *
 * 状态唯一所有者：
 * - 当前活跃 attempt（provider、attemptId、是否桌面语音态、是否已发过 partial）只保存在本门面内存；
 * - 底层官方 ASR、OpenAI 兼容 ASR 与本地离线 SenseVoice（sensevoice-ws）各自遵守「单实例单会话」约束；
 *   门面保证切换 provider 或新 start 时先取消另一侧，跨三路 provider 维持全局单识别会话互斥；
 * - 本地离线 SenseVoice 仅按需申请本机 127.0.0.1 + 私有 token 端点；未安装/远端阻断时发出结构化 error，
 *   绝不静默改投官方或云端 OpenAI 端点；
 * - 转发给 cuaBrainService 的规则：
 *   - partial（result 快照）：仅当 cuaVoiceEarlyAction 开启且处于桌面语音态（设置桌面语音上下文开启或画笔内语音态）；
 *   - final（completed）：仅当本次 attempt 处于桌面语音态或已发过 partial 时调 onFinalSpeech 收敛重置计数；
 *   - cancel / error：绝不调 onFinalSpeech（避免把半截话当成用户指令执行），只清理桌面语音态并释放本地端点。
 */
import { Emitter } from "@zcode/rpc";
import type {
  IVoiceInputService,
  VoiceInputCapabilities,
  VoiceInputEvent,
} from "./contract.js";
import type { OpenAiCompatibleVoiceInputService } from "./openAiCompatibleAsr.js";

export type RoutedVoiceProvider = "official" | "openai-compatible" | "local-sensevoice";

export type LocalSenseVoiceEndpointErrorCode =
  | "not_installed"
  | "remote-fail-closed"
  | "startup_failed"
  | "disposed"
  | "aborted"
  | "invalid_endpoint";

export interface LocalSenseVoiceEndpointResult {
  readonly url: string;
  readonly token: string;
  readonly version?: string;
  readonly pid?: number | null;
}

export interface LocalSenseVoiceEndpointError {
  readonly code: LocalSenseVoiceEndpointErrorCode;
  readonly message: string;
}

export type LocalSenseVoiceEndpointResolution =
  | { readonly ok: true; readonly endpoint: LocalSenseVoiceEndpointResult }
  | { readonly ok: false; readonly error: LocalSenseVoiceEndpointError };

export interface LocalSenseVoiceHostBridge {
  acquireEndpoint(sessionId: string): Promise<LocalSenseVoiceEndpointResolution>;
  releaseEndpoint?(sessionId: string): Promise<void> | void;
}

export interface RoutedVoiceBrainPort {
  onPartialSpeech(taskIdOrContext: string | undefined, partialText: string): Promise<void>;
  onFinalSpeech(taskIdOrContext: string | undefined, finalText: string): Promise<void>;
}

export interface RoutedVoiceInputOptions {
  official: IVoiceInputService & { dispose?: () => void };
  /** 懒创建 OpenAI 兼容实例（注入 partialSpeech 钩子后返回）；由门面持有并复用 */
  openAiFactory: (hooks: {
    isEnabled: () => boolean;
    onPartialSpeech: (text: string) => void | Promise<void>;
  }) => OpenAiCompatibleVoiceInputService;
  /** 按需申请/释放本地离线 SenseVoice（127.0.0.1 + 私有 token）端点 */
  localSenseVoiceBridge?: LocalSenseVoiceHostBridge;
  /** 懒创建本地 SenseVoice（sensevoice-ws）实例；缺省不可用且 fail-closed 不改投 */
  localSenseVoiceFactory?: (hooks: {
    isEnabled: () => boolean;
    onPartialSpeech: (text: string) => void | Promise<void>;
    resolveEndpoint: () => Promise<LocalSenseVoiceEndpointResult>;
  }) => OpenAiCompatibleVoiceInputService;
  getProvider: () => Promise<RoutedVoiceProvider>;
  getVoiceLanguage?: () => Promise<string>;
  isEarlyActionEnabled: () => boolean;
  brain?: RoutedVoiceBrainPort;
  /** 桌面语音活动变化通知（供 Track D cuaOverlayController.notifyVoiceSpeaking 联动） */
  onVoiceActivityChange?: (speaking: boolean) => void;
  /** 桌面语音上下文显式开关（如外部语音指挥态）；画笔内部录音自动属于桌面语音态 */
  isDesktopVoiceContextActive?: () => boolean;
  onOpenAiConfigError?: (message: string) => void;
  onLocalSenseVoiceError?: (error: LocalSenseVoiceEndpointError) => void;
}

export interface RoutedVoiceInputService extends IVoiceInputService {
  /** 外部（如画笔 IPC）通知当前正处于桌面语音输入中（覆盖所有底层实例的 partial 转发门控） */
  setDesktopVoiceSessionActive(active: boolean): void;
  dispose(): Promise<void>;
}

const KNOWN_LOCAL_ERROR_CODES = new Set<LocalSenseVoiceEndpointErrorCode>([
  "not_installed",
  "remote-fail-closed",
  "startup_failed",
  "disposed",
  "aborted",
  "invalid_endpoint",
]);

function isLoopbackEndpointUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    const protocol = parsed.protocol.toLowerCase();
    if (
      protocol !== "ws:" &&
      protocol !== "wss:" &&
      protocol !== "http:" &&
      protocol !== "https:"
    ) {
      return false;
    }
    return parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function toStructuredLocalError(error: unknown): LocalSenseVoiceEndpointError {
  if (typeof error === "object" && error !== null) {
    const candidateCode = (error as { code?: unknown }).code;
    const candidateMessage = (error as { message?: unknown }).message;
    if (
      typeof candidateCode === "string" &&
      KNOWN_LOCAL_ERROR_CODES.has(candidateCode as LocalSenseVoiceEndpointErrorCode)
    ) {
      return {
        code: candidateCode as LocalSenseVoiceEndpointErrorCode,
        message: typeof candidateMessage === "string" ? candidateMessage : candidateCode,
      };
    }
  }
  return {
    code: "startup_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

export const LOCAL_SENSEVOICE_CAPABILITIES: VoiceInputCapabilities = Object.freeze({
  provider: "local-sensevoice",
  streaming: true,
  earlyActionSupported: true,
  transport: "sensevoice-ws",
});

export function createRoutedVoiceInputService(
  options: RoutedVoiceInputOptions,
): RoutedVoiceInputService {
  const { official, brain } = options;
  let openAi: OpenAiCompatibleVoiceInputService | null = null;
  let localSenseVoice: OpenAiCompatibleVoiceInputService | null = null;
  let activeAttempt:
    | {
        attemptId: string;
        provider: RoutedVoiceProvider;
        forwardedPartial: boolean;
        voiceSessionActive: boolean;
        ready: boolean;
        finishPending: boolean;
        endpointAcquired: boolean;
        pendingAudio: Uint8Array[];
      }
    | null = null;
  const localEndpoints = new Map<string, LocalSenseVoiceEndpointResult>();
  /** 外部显式打开的桌面语音会话（如画笔内语音条或桌面语音指挥快捷键） */
  let externalVoiceSessionActive = false;
  let disposed = false;

  const isVoiceSessionActive = (): boolean =>
    externalVoiceSessionActive ||
    activeAttempt?.voiceSessionActive === true ||
    options.isDesktopVoiceContextActive?.() === true;

  const notifyActivity = (speaking: boolean): void => {
    try {
      options.onVoiceActivityChange?.(speaking);
    } catch {
      // 展示旁路失败不影响语音链路
    }
  };

  const notifyLocalError = (error: LocalSenseVoiceEndpointError): void => {
    try {
      options.onLocalSenseVoiceError?.(error);
    } catch {
      // 展示旁路失败不影响语音链路
    }
  };

  const canForwardPartial = (): boolean =>
    !disposed && options.isEarlyActionEnabled() && isVoiceSessionActive();

  const forwardPartialToBrain = (text: string): void | Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || !canForwardPartial() || !brain) return;
    if (activeAttempt) activeAttempt.forwardedPartial = true;
    return brain.onPartialSpeech(undefined, text);
  };

  const releaseLocalEndpoint = (attemptId: string): void => {
    localEndpoints.delete(attemptId);
    const release = options.localSenseVoiceBridge?.releaseEndpoint;
    if (!release) return;
    try {
      void Promise.resolve(release(attemptId)).catch(() => undefined);
    } catch {
      // 释放旁路失败不影响会话收敛
    }
  };

  const getOpenAi = (): OpenAiCompatibleVoiceInputService => {
    if (!openAi) {
      openAi = options.openAiFactory({
        isEnabled: canForwardPartial,
        onPartialSpeech: forwardPartialToBrain,
      });
    }
    return openAi;
  };

  const getLocalSenseVoice = (): OpenAiCompatibleVoiceInputService | null => {
    if (!options.localSenseVoiceFactory) return null;
    if (!localSenseVoice) {
      localSenseVoice = options.localSenseVoiceFactory({
        isEnabled: canForwardPartial,
        onPartialSpeech: forwardPartialToBrain,
        resolveEndpoint: async () => {
          const attemptId = activeAttempt?.attemptId;
          const endpoint = attemptId ? localEndpoints.get(attemptId) : undefined;
          if (!endpoint) {
            throw Object.assign(new Error("Local SenseVoice endpoint unavailable"), {
              code: "not_installed",
            });
          }
          return endpoint;
        },
      });
    }
    return localSenseVoice;
  };

  const disposeOrCancelAttempt = async (
    attempt: NonNullable<typeof activeAttempt>,
    mode: "cancel",
  ): Promise<void> => {
    if (mode === "cancel") {
      attempt.pendingAudio.length = 0;
      try {
        if (attempt.provider === "official") {
          await official.cancel({ attemptId: attempt.attemptId });
        } else if (attempt.provider === "openai-compatible") {
          await openAi?.cancel({ attemptId: attempt.attemptId });
        } else {
          await localSenseVoice?.cancel({ attemptId: attempt.attemptId });
        }
      } catch {
        // 旧实例已关闭时忽略
      }
      if (attempt.provider === "local-sensevoice" && attempt.endpointAcquired) {
        attempt.endpointAcquired = false;
        releaseLocalEndpoint(attempt.attemptId);
      }
    }
    if (activeAttempt === attempt) {
      activeAttempt = null;
      if (!externalVoiceSessionActive && options.isDesktopVoiceContextActive?.() !== true) {
        notifyActivity(false);
      }
    }
  };

  const emitter = new Emitter<VoiceInputEvent>();

  const emitToUi = (event: VoiceInputEvent): void => {
    // 只把当前活跃 attempt 的事件发给 UI，杜绝旧 attempt 迟到事件污染界面。
    if (!activeAttempt || activeAttempt.attemptId !== event.attemptId) {
      return;
    }
    emitter.fire(event);
  };

  const failLocalAttempt = (
    attempt: NonNullable<typeof activeAttempt>,
    error: LocalSenseVoiceEndpointError,
  ): void => {
    if (activeAttempt !== attempt) return;
    attempt.pendingAudio.length = 0;
    if (attempt.endpointAcquired) {
      attempt.endpointAcquired = false;
      releaseLocalEndpoint(attempt.attemptId);
    } else {
      localEndpoints.delete(attempt.attemptId);
    }
    notifyLocalError(error);
    // 绝不静默改投官方或云端 OpenAI；发出结构化 error 并清理语音活动态（不触发 onFinalSpeech）。
    emitToUi({ attemptId: attempt.attemptId, type: "error", code: "unavailable" });
    activeAttempt = null;
    notifyActivity(false);
  };

  const handleOfficialEvent = (event: VoiceInputEvent): void => {
    const attempt = activeAttempt;
    if (!attempt || attempt.provider !== "official" || attempt.attemptId !== event.attemptId) return;
    if (event.type === "result") {
      // 整句快照（替换不追加）只在桌面语音态转发给 cuaBrainService.onPartialSpeech。
      if (canForwardPartial() && event.text.trim()) {
        attempt.forwardedPartial = true;
        if (brain) {
          void Promise.resolve(brain.onPartialSpeech(undefined, event.text)).catch(() => undefined);
        }
      }
      emitToUi(event);
      return;
    }
    if (event.type === "completed") {
      emitToUi(event);
      activeAttempt = null;
      notifyActivity(false);
      const shouldConverge =
        attempt.voiceSessionActive ||
        attempt.forwardedPartial ||
        options.isDesktopVoiceContextActive?.() === true;
      if (shouldConverge && brain) {
        void Promise.resolve(brain.onFinalSpeech(undefined, event.text)).catch(() => undefined);
      }
      return;
    }
    if (event.type === "error") {
      emitToUi(event);
      activeAttempt = null;
      notifyActivity(false);
      // error 绝不调用 onFinalSpeech，避免把半截话当成指令提交。
      return;
    }
    emitToUi(event);
  };

  const handleAdapterEvent = (
    provider: "openai-compatible" | "local-sensevoice",
    event: VoiceInputEvent,
  ): void => {
    const attempt = activeAttempt;
    if (!attempt || attempt.provider !== provider || attempt.attemptId !== event.attemptId) return;
    // partial 已由适配器工厂的 partialSpeech 钩子转发给 brain，这里绝不重复转发 result。
    if (event.type === "completed") {
      emitToUi(event);
      activeAttempt = null;
      if (provider === "local-sensevoice" && attempt.endpointAcquired) {
        attempt.endpointAcquired = false;
        releaseLocalEndpoint(attempt.attemptId);
      }
      notifyActivity(false);
      const shouldConverge =
        attempt.voiceSessionActive ||
        attempt.forwardedPartial ||
        options.isDesktopVoiceContextActive?.() === true;
      if (shouldConverge && brain) {
        void Promise.resolve(brain.onFinalSpeech(undefined, event.text)).catch(() => undefined);
      }
      return;
    }
    if (event.type === "error") {
      emitToUi(event);
      activeAttempt = null;
      if (provider === "local-sensevoice" && attempt.endpointAcquired) {
        attempt.endpointAcquired = false;
        releaseLocalEndpoint(attempt.attemptId);
      }
      notifyActivity(false);
      return;
    }
    emitToUi(event);
  };

  const officialSubscription = official.onEvent(handleOfficialEvent);
  let openAiSubscription: { dispose(): void } | null = null;
  let localSenseVoiceSubscription: { dispose(): void } | null = null;
  const ensureOpenAiSubscribed = (service: OpenAiCompatibleVoiceInputService) => {
    if (!openAiSubscription) {
      openAiSubscription = service.onEvent((event) => handleAdapterEvent("openai-compatible", event));
    }
  };
  const ensureLocalSubscribed = (service: OpenAiCompatibleVoiceInputService) => {
    if (!localSenseVoiceSubscription) {
      localSenseVoiceSubscription = service.onEvent((event) =>
        handleAdapterEvent("local-sensevoice", event),
      );
    }
  };

  return {
    onEvent: emitter.event,

    async start(params) {
      if (disposed) return;
      const previous = activeAttempt;
      if (previous) await disposeOrCancelAttempt(previous, "cancel");
      if (disposed) return;
      const provider = await options.getProvider().catch(() => "official" as const);
      if (disposed) return;
      const voiceLanguage = (await options.getVoiceLanguage?.().catch(() => undefined))?.trim();
      const languageOverride = params.languageOverride ?? (voiceLanguage || undefined);
      const voiceSessionActive =
        externalVoiceSessionActive || options.isDesktopVoiceContextActive?.() === true;
      const attempt: NonNullable<typeof activeAttempt> = {
        attemptId: params.attemptId,
        provider,
        forwardedPartial: false,
        voiceSessionActive,
        ready: provider !== "local-sensevoice",
        finishPending: false,
        endpointAcquired: false,
        pendingAudio: [],
      };
      activeAttempt = attempt;

      if (provider === "local-sensevoice") {
        const bridge = options.localSenseVoiceBridge;
        const service = getLocalSenseVoice();
        if (!bridge || !service) {
          failLocalAttempt(attempt, {
            code: "not_installed",
            message:
              "Local offline SenseVoice runtime is not installed. Install it in Settings → Computer Use → Voice Input.",
          });
          return;
        }
        ensureLocalSubscribed(service);
        let resolution: LocalSenseVoiceEndpointResolution;
        try {
          resolution = await bridge.acquireEndpoint(params.attemptId);
        } catch (error) {
          resolution = { ok: false, error: toStructuredLocalError(error) };
        }
        if (disposed || activeAttempt !== attempt) {
          if (resolution.ok) releaseLocalEndpoint(params.attemptId);
          return;
        }
        if (!resolution.ok) {
          failLocalAttempt(attempt, resolution.error);
          return;
        }
        const endpointUrl = resolution.endpoint.url?.trim() ?? "";
        const endpointToken = resolution.endpoint.token?.trim() ?? "";
        if (!isLoopbackEndpointUrl(endpointUrl) || !endpointToken) {
          attempt.endpointAcquired = true;
          failLocalAttempt(attempt, {
            code: "invalid_endpoint",
            message: "Local SenseVoice endpoint must use 127.0.0.1 and a non-empty private token",
          });
          return;
        }
        attempt.endpointAcquired = true;
        localEndpoints.set(params.attemptId, {
          ...resolution.endpoint,
          url: endpointUrl,
          token: endpointToken,
        });
        if (voiceSessionActive) notifyActivity(true);
        await service.start({ ...params, ...(languageOverride ? { languageOverride } : {}) });
        if (disposed || activeAttempt !== attempt) {
          return;
        }
        attempt.ready = true;
        for (const chunk of attempt.pendingAudio.splice(0)) {
          await service.sendAudio({ attemptId: params.attemptId, chunk });
          if (disposed || activeAttempt !== attempt) return;
        }
        if (attempt.finishPending) {
          attempt.finishPending = false;
          await service.finish({ attemptId: params.attemptId });
        }
        return;
      }

      if (provider === "openai-compatible") {
        const service = getOpenAi();
        ensureOpenAiSubscribed(service);
        if (voiceSessionActive) notifyActivity(true);
        await service.start({ ...params, ...(languageOverride ? { languageOverride } : {}) });
        return;
      }
      // 官方实时 ASR 的协议语言只支持 zh-CN / en-US
      const officialLanguage =
        languageOverride && languageOverride.toLowerCase().startsWith("en")
          ? "en-US"
          : params.language;
      if (voiceSessionActive) notifyActivity(true);
      await official.start({ ...params, language: officialLanguage });
    },

    async sendAudio(params) {
      const attempt = activeAttempt;
      if (!attempt || attempt.attemptId !== params.attemptId) return;
      if (attempt.provider === "local-sensevoice") {
        if (!attempt.ready) {
          attempt.pendingAudio.push(params.chunk.slice());
          return;
        }
        if (localSenseVoice) await localSenseVoice.sendAudio(params);
        return;
      }
      if (attempt.provider === "openai-compatible") {
        if (openAi) await openAi.sendAudio(params);
        return;
      }
      await official.sendAudio(params);
    },

    async finish(params) {
      const attempt = activeAttempt;
      if (!attempt || attempt.attemptId !== params.attemptId) return;
      if (attempt.provider === "local-sensevoice") {
        if (!attempt.ready) {
          attempt.finishPending = true;
          return;
        }
        if (localSenseVoice) await localSenseVoice.finish(params);
        return;
      }
      if (attempt.provider === "openai-compatible") {
        if (openAi) await openAi.finish(params);
        return;
      }
      await official.finish(params);
    },

    async cancel(params) {
      const attempt = activeAttempt;
      if (!attempt || attempt.attemptId !== params.attemptId) return;
      await disposeOrCancelAttempt(attempt, "cancel");
    },

    async getCapabilities(): Promise<VoiceInputCapabilities> {
      const provider = await options.getProvider().catch(() => "official" as const);
      if (provider === "local-sensevoice") {
        return { ...LOCAL_SENSEVOICE_CAPABILITIES };
      }
      if (provider === "official") {
        return (
          (await official.getCapabilities?.()) ?? {
            provider: "official",
            streaming: true,
            earlyActionSupported: true,
            transport: "official-realtime-ws",
          }
        );
      }
      return getOpenAi().getCapabilities();
    },

    setDesktopVoiceSessionActive(active: boolean) {
      externalVoiceSessionActive = active === true;
      if (activeAttempt) activeAttempt.voiceSessionActive = externalVoiceSessionActive;
      if (!isVoiceSessionActive()) notifyActivity(false);
      else notifyActivity(true);
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      const previous = activeAttempt;
      activeAttempt = null;
      officialSubscription.dispose();
      openAiSubscription?.dispose();
      openAiSubscription = null;
      localSenseVoiceSubscription?.dispose();
      localSenseVoiceSubscription = null;
      if (previous?.provider === "local-sensevoice" && previous.endpointAcquired) {
        previous.endpointAcquired = false;
        releaseLocalEndpoint(previous.attemptId);
      }
      localEndpoints.clear();
      externalVoiceSessionActive = false;
      await Promise.allSettled([
        openAi?.dispose() ?? Promise.resolve(),
        localSenseVoice?.dispose() ?? Promise.resolve(),
      ]);
      openAi = null;
      localSenseVoice = null;
      official.dispose?.();
      emitter.dispose();
    },
  };
}
