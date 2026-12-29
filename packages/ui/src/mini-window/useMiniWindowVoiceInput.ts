/**
 * 小浮窗语音输入 hook：复用 `startPcmCapture`（16kHz PCM16 AudioWorklet）与 `IVoiceInputService`。
 *
 * 遵循契约（`IVoiceInputService`）：
 * - `start({ attemptId, language })` 立即返回，连接结果由 `onEvent` 的 `started`/`error` 推送；
 * - 采集 chunk 经 `sendAudio({ attemptId, chunk })` 发送；
 * - 停止录音：`capture.stop()`（flush 尾块）→ `finish({ attemptId })` → `completed` 事件返回最终整句文本；
 * - 切换会话/卸载时 `cancel({ attemptId })` + `capture.abort()`，迟到事件按 attemptId 过滤忽略；
 * - 识别文本实时写入受控输入框草稿（替换式快照，不追加），由用户确认后发送；不直接自动发送语音原文。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { VoiceInputProvider } from "@zcode/shared";
import { useServices } from "../hooks/useServices.js";
import { useOptionalPlatform } from "../hooks/usePlatform.js";
import { useOptionalZCodeIntl } from "../i18n/IntlProvider.js";
import { logger } from "../logger.js";
import {
  startPcmCapture,
  type PcmCapture,
} from "../voice-input/adapters/pcmCapture.js";
import type { MiniWindowVoiceInputState } from "./types.js";

interface ActiveVoiceAttempt {
  readonly attemptId: string;
  capture: PcmCapture | null;
  unsubscribe: (() => void) | null;
  finished: boolean;
}

export function useMiniWindowVoiceInput(options: {
  readonly sessionId: string | null;
  readonly enabled: boolean;
  readonly isLoggedIn?: boolean;
  readonly draft: string;
  readonly onDraftChange: (next: string) => void;
}): {
  readonly state: MiniWindowVoiceInputState;
  readonly available: boolean;
  readonly toggle: () => Promise<void>;
} {
  const services = useServices();
  const platform = useOptionalPlatform();
  const { locale } = useOptionalZCodeIntl();
  const voiceService = services.voiceInputService;
  const settingService = services.settingService;
  const broadcastService = services.broadcastService;
  // 本地离线 SenseVoice-Small 与 OpenAI 兼容 ASR 均免官方登录即可启用麦克风。
  const [voiceProvider, setVoiceProvider] = useState<VoiceInputProvider>("official");
  useEffect(() => {
    if (!settingService) return;
    let cancelled = false;
    const loadProvider = () => {
      void settingService
        .get()
        .then((settings) => {
          if (!cancelled) {
            setVoiceProvider(
              settings.voiceInputProvider === "openai-compatible" ||
                settings.voiceInputProvider === "local-sensevoice"
                ? settings.voiceInputProvider
                : "official",
            );
          }
        })
        .catch(() => undefined);
    };
    loadProvider();
    const platformSub = platform?.onSettingsChanged?.(loadProvider);
    const broadcastSub = broadcastService?.onMessage((message) => {
      if (message.channel === "settings" || message.channel === "settings:changed") loadProvider();
    });
    return () => {
      cancelled = true;
      platformSub?.();
      broadcastSub?.dispose();
    };
  }, [broadcastService, platform, settingService]);
  const authReady =
    (options.isLoggedIn ?? true) ||
    voiceProvider === "openai-compatible" ||
    voiceProvider === "local-sensevoice";
  const available = Boolean(options.enabled && voiceService && authReady);

  const [state, setState] = useState<MiniWindowVoiceInputState>("idle");
  const attemptRef = useRef<ActiveVoiceAttempt | null>(null);
  // 草稿前缀 = 语音开始前的草稿文本；语音快照始终追加在该前缀之后，避免中途打字被覆盖丢失
  const draftPrefixRef = useRef("");
  const latestDraftRef = useRef(options.draft);
  latestDraftRef.current = options.draft;
  const draftSetterRef = useRef(options.onDraftChange);
  draftSetterRef.current = options.onDraftChange;

  const cleanupAttempt = useCallback((attempt: ActiveVoiceAttempt, cancelRemote: boolean) => {
    if (attemptRef.current !== attempt) return;
    attemptRef.current = null;
    attempt.unsubscribe?.();
    attempt.unsubscribe = null;
    attempt.capture?.abort();
    attempt.capture = null;
    if (cancelRemote && voiceService) {
      void voiceService.cancel({ attemptId: attempt.attemptId }).catch(() => undefined);
    }
    setState("idle");
  }, [voiceService]);

  // 会话切换或卸载时取消进行中的识别
  useEffect(() => {
    return () => {
      const current = attemptRef.current;
      if (current) cleanupAttempt(current, true);
    };
  }, [options.sessionId, cleanupAttempt]);

  const toggle = useCallback(async () => {
    if (!voiceService || !available) return;

    const current = attemptRef.current;
    if (current) {
      if (state === "recording" && !current.finished) {
        current.finished = true;
        setState("finishing");
        try {
          await current.capture?.stop();
          current.capture = null;
          await voiceService.finish({ attemptId: current.attemptId });
        } catch (error) {
          logger.warn("[mini-window] voice finish failed", error);
          cleanupAttempt(current, true);
        }
      }
      return;
    }

    // 先检查系统麦克风权限（通过 IPlatformService.microphone，不直触 window.zcode）
    if (platform?.microphone) {
      try {
        const access = await platform.microphone.ensureAccess();
        if (access !== "granted") {
          logger.warn("[mini-window] microphone access denied", access);
          return;
        }
      } catch (error) {
        logger.warn("[mini-window] microphone permission check failed", error);
      }
    }

    const attemptId = globalThis.crypto?.randomUUID?.() ?? `voice-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const attempt: ActiveVoiceAttempt = {
      attemptId,
      capture: null,
      unsubscribe: null,
      finished: false,
    };
    draftPrefixRef.current = latestDraftRef.current.trimEnd();
    attemptRef.current = attempt;
    setState("requesting");

    const subscription = voiceService.onEvent((event) => {
      if (attemptRef.current !== attempt || event.attemptId !== attempt.attemptId) return;
      if (event.type === "started") {
        setState((prev) => (prev === "requesting" ? "recording" : prev));
      } else if (event.type === "result") {
        const prefix = draftPrefixRef.current;
        draftSetterRef.current(prefix ? `${prefix} ${event.text}` : event.text);
      } else if (event.type === "completed") {
        const prefix = draftPrefixRef.current;
        draftSetterRef.current(prefix ? `${prefix} ${event.text}` : event.text);
        cleanupAttempt(attempt, false);
      } else if (event.type === "error") {
        logger.warn("[mini-window] voice service error", event.code);
        cleanupAttempt(attempt, false);
      }
    });
    attempt.unsubscribe =
      typeof subscription === "function"
        ? (subscription as unknown as () => void)
        : () => subscription.dispose();

    try {
      attempt.capture = await startPcmCapture({
        onChunk: (chunk) => {
          if (attemptRef.current !== attempt) return;
          void voiceService.sendAudio({ attemptId: attempt.attemptId, chunk }).catch(() => undefined);
        },
        onEnded: () => {
          if (attemptRef.current !== attempt || attempt.finished) return;
          attempt.finished = true;
          setState("finishing");
          void voiceService.finish({ attemptId: attempt.attemptId }).catch(() => {
            cleanupAttempt(attempt, true);
          });
        },
      });
      if (attemptRef.current !== attempt) {
        attempt.capture.abort();
        attempt.capture = null;
        return;
      }
      await voiceService.start({
        attemptId: attempt.attemptId,
        language: locale === "en-US" ? "en-US" : "zh-CN",
      });
      setState((prev) => (prev === "requesting" ? "recording" : prev));
    } catch (error) {
      logger.warn("[mini-window] failed to start voice capture", error);
      cleanupAttempt(attempt, true);
    }
  }, [available, cleanupAttempt, locale, platform, state, voiceService]);

  return { state, available, toggle };
}
