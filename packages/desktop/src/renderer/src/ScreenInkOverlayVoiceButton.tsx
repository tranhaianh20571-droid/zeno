/**
 * 单屏画笔内语音输入按钮（工单 04 §2.6）。
 * - 画笔内语音天然属于「桌面语音态」：开始/结束时通知 Main overlay（notifyVoiceSpeaking）
 *   并经 `DESKTOP_VOICE_INPUT_SIGNAL_CHANNEL` 广播给本机 Host 语音路由门面开启/关闭 partial 抢跑；
 * - 复用统一 `startPcmCapture`（16kHz PCM16）与 `IVoiceInputService`（官方/OpenAI 兼容门面）；
 * - 非流式能力时展示「安全抢跑不可用（说完后执行）」降级提示，不阻断正常转写；
 * - 语音转写整句快照实时写入底部指令框（可继续编辑后再发送）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { MicIcon, SquareIcon } from "lucide-react";
import { Button } from "@zcode/ui/button";

import { useServices } from "../../../../ui/src/hooks/useServices.js";
import { usePlatform } from "../../../../ui/src/hooks/usePlatform.js";
import { useZCodeIntl } from "../../../../ui/src/i18n/IntlProvider.js";
import { logger } from "../../../../ui/src/logger.js";
import { Spinner } from "../../../../ui/src/components/ui/spinner.js";
import { startPcmCapture, type PcmCapture } from "@zcode/ui/voice-input";
import { resolveVoiceInputEarlyActionHint } from "@zcode/services";
import { DESKTOP_VOICE_INPUT_SIGNAL_CHANNEL } from "@zcode/shared";
import { getPenOverlayBridge } from "./screenInkOverlayBridge.js";

type VoiceState = "idle" | "requesting" | "recording" | "finishing";

export function ScreenInkOverlayVoiceButton(props: {
  sessionId: string;
  disabled?: boolean;
  /** 桌面语音指挥快捷键（Alt+Shift+Space）开关态：true 自动开录、false 自动停止收尾；undefined 仅手动 */
  autoRecordActive?: boolean;
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
}): JSX.Element {
  const { sessionId, disabled = false, autoRecordActive, onTranscript, onError } = props;
  const services = useServices();
  const platform = usePlatform();
  const { intl, locale } = useZCodeIntl();
  const voiceService = services.voiceInputService;
  const [state, setState] = useState<VoiceState>("idle");
  const [nonStreaming, setNonStreaming] = useState(false);
  const attemptIdRef = useRef<string | null>(null);
  const captureRef = useRef<PcmCapture | null>(null);
  // 用 ref 转发最新回调，避免订阅回调闭包过期触发 exhaustive-deps 误报。
  const transcriptRef = useRef(onTranscript);
  transcriptRef.current = onTranscript;
  const errorRef = useRef(onError);
  errorRef.current = onError;

  useEffect(() => {
    if (!voiceService?.getCapabilities) return;
    let cancelled = false;
    void voiceService
      .getCapabilities()
      .then((cap) => {
        if (!cancelled) {
          setNonStreaming(resolveVoiceInputEarlyActionHint(cap) === "unavailable-non-streaming");
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [voiceService]);

  const signalVoiceActivity = useCallback(
    (speaking: boolean) => {
      getPenOverlayBridge()?.notifyVoiceSpeaking(sessionId, speaking);
      void services.broadcastService
        ?.send({
          channel: DESKTOP_VOICE_INPUT_SIGNAL_CHANNEL,
          payload: { active: speaking },
        })
        .catch(() => undefined);
    },
    [services.broadcastService, sessionId],
  );

  const cleanupAttempt = useCallback(
    (cancelHost: boolean, notifyExternal = true) => {
      const attemptId = attemptIdRef.current;
      attemptIdRef.current = null;
      captureRef.current?.abort();
      captureRef.current = null;
      if (cancelHost && attemptId && voiceService) {
        void voiceService.cancel({ attemptId }).catch(() => undefined);
      }
      // 仅本地清理时不广播 active=false：否则 Host 连接建立导致 voiceService 引用切换时，
      // effect cleanup 会把外部「桌面语音指挥」刚下发的开录意图反向冲掉。
      if (notifyExternal) signalVoiceActivity(false);
      setState("idle");
    },
    [signalVoiceActivity, voiceService],
  );

  useEffect(() => {
    if (!voiceService) return;
    const subscription = voiceService.onEvent((event) => {
      if (attemptIdRef.current !== event.attemptId) return;
      if (event.type === "started") {
        setState((prev) => (prev === "finishing" ? prev : "recording"));
        return;
      }
      if (event.type === "result") {
        transcriptRef.current(event.text);
        return;
      }
      if (event.type === "completed") {
        transcriptRef.current(event.text);
        cleanupAttempt(false);
        return;
      }
      if (event.type === "error") {
        cleanupAttempt(false);
        errorRef.current(intl.formatMessage({ id: `voiceInput.error.${event.code}` }));
      }
    });
    return () => {
      subscription.dispose();
      cleanupAttempt(true, false);
    };
  }, [cleanupAttempt, intl, voiceService]);

  // 画布全局 Esc 会关闭窗口；录音态按 Esc 优先取消录音（不关闭画布）。
  useEffect(() => {
    if (state === "idle") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      cleanupAttempt(true);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cleanupAttempt, state]);

  const finishRecording = useCallback(async () => {
    const attemptId = attemptIdRef.current;
    if (!attemptId || !voiceService) return;
    setState("finishing");
    const capture = captureRef.current;
    captureRef.current = null;
    if (!capture) {
      cleanupAttempt(true);
      return;
    }
    const stats = await capture.stop().catch(() => null);
    if (attemptIdRef.current !== attemptId) return;
    if (!stats || stats.peak === 0) {
      cleanupAttempt(true);
      return;
    }
    await voiceService.finish({ attemptId }).catch(() => cleanupAttempt(false));
  }, [cleanupAttempt, voiceService]);

  const startRecording = useCallback(async () => {
    if (!voiceService) return;
    const attemptId = crypto.randomUUID();
    attemptIdRef.current = attemptId;
    setState("requesting");
    // 先广播进入桌面语音态，再启动底层识别
    signalVoiceActivity(true);

    const access =
      (await platform.microphone?.ensureAccess().catch(() => "unsupported")) ?? "unsupported";
    if (attemptIdRef.current !== attemptId) return;
    if (access === "denied") {
      cleanupAttempt(true);
      errorRef.current(intl.formatMessage({ id: "voiceInput.error.permissionDenied" }));
      return;
    }

    try {
      await voiceService.start({
        attemptId,
        language: locale.startsWith("zh") ? "zh-CN" : "en-US",
      });
      const capture = await startPcmCapture({
        onChunk: (chunk) => {
          if (attemptIdRef.current !== attemptId) return;
          void voiceService.sendAudio({ attemptId, chunk }).catch(() => undefined);
        },
        onEnded: () => {
          if (attemptIdRef.current !== attemptId) return;
          cleanupAttempt(true);
          errorRef.current(intl.formatMessage({ id: "voiceInput.error.device_ended" }));
        },
      });
      if (attemptIdRef.current !== attemptId) {
        capture.abort();
        return;
      }
      captureRef.current = capture;
      setState((prev) => (prev === "finishing" ? prev : "recording"));
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      cleanupAttempt(true);
      logger.warn("[screen-ink] voice capture failed", { name });
      const key =
        name === "NotAllowedError" || name === "SecurityError"
          ? "voiceInput.error.permissionDenied"
          : name === "NotFoundError"
            ? "voiceInput.error.no_device"
            : "voiceInput.error.device_busy";
      errorRef.current(intl.formatMessage({ id: key }));
    }
  }, [cleanupAttempt, intl, locale, platform.microphone, signalVoiceActivity, voiceService]);

  // 外部「桌面语音指挥」全局快捷键驱动自动开录/停录；用 ref 读最新 state 避免状态推进时 effect 反复触发。
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    if (!voiceService || disabled) return;
    if (autoRecordActive && stateRef.current === "idle") {
      void startRecording();
    } else if (
      !autoRecordActive &&
      (stateRef.current === "recording" || stateRef.current === "requesting")
    ) {
      void finishRecording();
    }
  }, [autoRecordActive, disabled, finishRecording, startRecording, voiceService]);

  const handleClick = useCallback(() => {
    if (disabled || !voiceService) return;
    if (state === "idle") void startRecording();
    else if (state === "recording") void finishRecording();
  }, [disabled, finishRecording, startRecording, state, voiceService]);

  if (!voiceService) return <></>;

  const title = nonStreaming
    ? `${intl.formatMessage({ id: "voiceInput.button.start" })} · ${intl.formatMessage({ id: "voiceInput.earlyAction.unavailableHint" })}`
    : intl.formatMessage({
        id:
          state === "idle"
            ? "voiceInput.button.start"
            : state === "requesting"
              ? "voiceInput.button.connecting"
              : state === "recording"
                ? "voiceInput.button.stop"
                : "voiceInput.button.recognizing",
      });

  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {nonStreaming ? (
        <span
          className="hidden max-w-40 text-ui-xs leading-tight text-muted-foreground @sm:inline"
          data-testid="screen-ink-voice-non-streaming-hint"
        >
          {intl.formatMessage({ id: "voiceInput.earlyAction.unavailableHint" })}
        </span>
      ) : null}
      <Button
        type="button"
        size="icon-lg"
        variant={state === "recording" ? "destructive" : "ghost"}
        className="size-8 shrink-0 rounded-lg"
        title={title}
        aria-label={title}
        data-testid="screen-ink-voice-button"
        data-voice-state={state}
        disabled={disabled || state === "finishing"}
        onClick={handleClick}
      >
        {state === "requesting" || state === "finishing" ? (
          <Spinner className="size-4" />
        ) : state === "recording" ? (
          <SquareIcon className="size-3.5 fill-current" />
        ) : (
          <MicIcon className="size-4" />
        )}
      </Button>
    </span>
  );
}
