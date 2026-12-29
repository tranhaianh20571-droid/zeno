/**
 * MiniSkydive 悬浮反馈横栏（直连原版 `WS /v1/session`，由 Main 透明桥接，零用户手填 WS 地址）。
 * - 560px 磨砂胶囊横栏 + 左侧圆点拖拽把手（原生 Electron app-region: drag，消除反向漂移）；
 * - 左侧状态/语音胶囊为可点击 LIVE 持续聆听开关：
 *   - micSource="renderer"：启用 Chromium 原生回声消除/降噪 30ms PCM16 直传 WS /v1/session；
 *   - micSource="python"：由原版 Python audio/mic.py 直接采集；
 *   - 断句、流式 partial、开口打断（barge-in）、边说边预执行、跨轮记忆、TTS 播报均由原版 skydive_session 驱动；
 * - 中间单行输入框（Enter 下指令或运行中直接插话）；
 * - 右侧智能主按钮：运行中且输入为空 → 红色「停止」，有文字 → 「↑ 发送」；
 * - 最右侧：TTS 播报开关 + 活动记录抽屉 + 隐藏按钮（Alt+Shift+H）。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
} from "react";
import {
  ArrowUp,
  EyeOff,
  GripVertical,
  History,
  Mic,
  MicOff,
  Square,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { MiniSkydiveBarSnapshot } from "@zcode/shared";
import { startPcmCapture, type PcmCapture } from "@zcode/ui/voice-input";

interface MiniSkydiveBarBridge {
  ready(): Promise<MiniSkydiveBarSnapshot | null>;
  onStateChanged(cb: (snapshot: MiniSkydiveBarSnapshot) => void): () => void;
  submit(text: string): Promise<{ ok: boolean; error?: string }>;
  stop(): Promise<{ ok: boolean }>;
  hide(): void;
  setLive(on: boolean): Promise<{ ok: boolean; error?: string }>;
  sendAudioChunk(chunk: Uint8Array): void;
  endAudio(): void;
  setTtsEnabled(enabled: boolean): Promise<{ ok: boolean }>;
}

function getBarBridge(): MiniSkydiveBarBridge | undefined {
  return (window as unknown as { zcodeMiniSkydiveBar?: MiniSkydiveBarBridge }).zcodeMiniSkydiveBar;
}

const PHASE_META: Record<
  MiniSkydiveBarSnapshot["phase"],
  { label: string; dotClass: string; textClass: string }
> = {
  idle: { label: "就绪", dotClass: "bg-muted-foreground", textClass: "text-muted-foreground" },
  listening: { label: "聆听中", dotClass: "animate-pulse bg-emerald-500", textClass: "text-emerald-500" },
  thinking: { label: "思考中", dotClass: "animate-pulse bg-indigo-500", textClass: "text-indigo-400" },
  acting: { label: "执行中", dotClass: "animate-pulse bg-sky-500", textClass: "text-sky-400" },
  paused: { label: "已暂停", dotClass: "bg-amber-500", textClass: "text-amber-500" },
  error: { label: "出错", dotClass: "bg-rose-500", textClass: "text-rose-500" },
};

const DRAG_STYLE = { WebkitAppRegion: "drag" } as CSSProperties;
const NO_DRAG_STYLE = { WebkitAppRegion: "no-drag" } as CSSProperties;

export function MiniSkydiveFeedbackBarApp(): JSX.Element {
  const [snapshot, setSnapshot] = useState<MiniSkydiveBarSnapshot>({
    visible: true,
    phase: "idle",
    liveOn: false,
    speaking: false,
    ttsEnabled: false,
    micSource: "renderer",
    recentActivity: [],
  });
  const [draft, setDraft] = useState("");
  const [showActivity, setShowActivity] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [micActive, setMicActive] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const captureRef = useRef<PcmCapture | null>(null);
  const liveDesiredRef = useRef(false);

  const stopRendererMic = useCallback(() => {
    const cap = captureRef.current;
    captureRef.current = null;
    cap?.abort();
    setMicActive(false);
  }, []);

  const startRendererMic = useCallback(async () => {
    if (captureRef.current) return;
    const bridge = getBarBridge();
    if (!bridge) return;
    try {
      const cap = await startPcmCapture({
        chunkMs: 30,
        onChunk: (chunk) => {
          bridge.sendAudioChunk(chunk);
        },
        onEnded: () => {
          captureRef.current = null;
          setMicActive(false);
          setLocalError("麦克风输入已中断");
        },
      });
      if (!liveDesiredRef.current) {
        cap.abort();
        return;
      }
      captureRef.current = cap;
      setMicActive(true);
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      setLocalError(
        name === "NotAllowedError" || name === "SecurityError"
          ? "麦克风权限被拒绝"
          : name === "NotFoundError"
            ? "未检测到可用麦克风"
            : "无法开启麦克风",
      );
      liveDesiredRef.current = false;
      void bridge.setLive(false);
    }
  }, []);

  useEffect(() => {
    const bridge = getBarBridge();
    if (!bridge) return;
    void bridge.ready().then((initial) => {
      if (initial) setSnapshot(initial);
    });
    const unsubscribe = bridge.onStateChanged((next) => {
      setSnapshot(next);
      // 若 Python 侧（如双击 Esc 或 WS 断开）关闭了 live，立即释放浏览器麦克风。
      if (!next.liveOn && liveDesiredRef.current) {
        liveDesiredRef.current = false;
        stopRendererMic();
      }
    });
    inputRef.current?.focus();
    return () => {
      unsubscribe();
      liveDesiredRef.current = false;
      stopRendererMic();
    };
  }, [stopRendererMic]);

  const handleToggleLive = useCallback(async () => {
    const bridge = getBarBridge();
    if (!bridge) return;
    setLocalError(null);
    const nextOn = !snapshot.liveOn && !micActive;
    liveDesiredRef.current = nextOn;
    if (!nextOn) {
      stopRendererMic();
      await bridge.setLive(false);
      return;
    }
    const res = await bridge.setLive(true);
    if (!res.ok) {
      liveDesiredRef.current = false;
      setLocalError(res.error || "开启聆听失败");
      return;
    }
    if ((snapshot.micSource ?? "renderer") === "renderer") {
      await startRendererMic();
    }
  }, [micActive, snapshot.liveOn, snapshot.micSource, startRendererMic, stopRendererMic]);

  const handleToggleTts = useCallback(async () => {
    const bridge = getBarBridge();
    if (!bridge) return;
    await bridge.setTtsEnabled(!(snapshot.ttsEnabled === true));
  }, [snapshot.ttsEnabled]);

  const submitTextToBar = useCallback(async (rawText: string) => {
    const text = rawText.trim();
    if (!text) return;
    const bridge = getBarBridge();
    if (!bridge) return;
    setSubmitting(true);
    setDraft("");
    setLocalError(null);
    try {
      const res = await bridge.submit(text);
      if (!res.ok) setLocalError(res.error || "提交失败");
    } finally {
      setSubmitting(false);
      inputRef.current?.focus();
    }
  }, []);

  const handleSubmit = useCallback(async () => {
    if (submitting || !draft.trim()) return;
    await submitTextToBar(draft);
  }, [draft, submitTextToBar, submitting]);

  const handleStop = useCallback(async () => {
    await getBarBridge()?.stop();
  }, []);

  const handleHide = useCallback(() => {
    getBarBridge()?.hide();
  }, []);

  const isLive = snapshot.liveOn === true || micActive;
  const busy = snapshot.phase === "thinking" || snapshot.phase === "acting";
  const hasText = draft.trim().length > 0;
  const meta =
    snapshot.speaking
      ? { label: "识别中", dotClass: "animate-pulse bg-emerald-400", textClass: "text-emerald-400" }
      : (PHASE_META[snapshot.phase] ?? PHASE_META.idle);
  const displayError = localError || snapshot.error;
  const bubbleText = displayError || snapshot.partialTranscript || snapshot.summary;
  const pillLabel =
    snapshot.activeStep && busy ? `${meta.label} ${snapshot.activeStep}` : meta.label;

  return (
    <div
      className="flex h-screen w-screen flex-col items-center justify-end gap-2 px-4 pb-3 select-none"
      style={{ background: "transparent" }}
    >
      {showActivity && snapshot.recentActivity.length > 0 ? (
        <div
          style={NO_DRAG_STYLE}
          className="max-h-44 w-[560px] overflow-y-auto rounded-xl border border-border bg-popover/95 px-3 py-2 text-xs leading-relaxed text-popover-foreground shadow-xl backdrop-blur-xl select-text"
          data-testid="miniskydive-activity-drawer"
        >
          {snapshot.recentActivity.map((item, idx) => (
            <div key={`${item.at}-${idx}`} className="break-words whitespace-pre-wrap py-0.5 text-muted-foreground">
              {item.text}
            </div>
          ))}
        </div>
      ) : null}

      {bubbleText && !showActivity ? (
        <div
          style={NO_DRAG_STYLE}
          className={`max-h-44 w-[560px] overflow-y-auto rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed break-words whitespace-pre-wrap shadow-lg backdrop-blur-xl select-text ${
            displayError
              ? "border-rose-500/40 bg-rose-950/85 text-rose-100"
              : "border-border bg-popover/95 text-popover-foreground"
          }`}
          data-testid="miniskydive-bubble"
        >
          {bubbleText}
        </div>
      ) : null}

      <div
        className="flex h-[52px] w-[560px] items-center gap-2 rounded-xl border border-border bg-popover/92 px-2 text-popover-foreground shadow-2xl backdrop-blur-xl"
        data-testid="miniskydive-bar"
      >
        <div
          style={DRAG_STYLE}
          className="flex h-9 w-5 shrink-0 cursor-grab items-center justify-center text-muted-foreground active:cursor-grabbing"
          title="拖动移动位置"
          data-testid="miniskydive-drag-handle"
        >
          <GripVertical className="size-4" />
        </div>

        <button
          type="button"
          style={NO_DRAG_STYLE}
          onClick={() => void handleToggleLive()}
          title={
            isLive
              ? "持续聆听中（说完自动断句执行，再点暂停）"
              : "点击开启持续聆听（自动断句、支持打断）"
          }
          aria-label={isLive ? "暂停持续聆听" : "开启持续聆听"}
          data-testid="miniskydive-status-pill"
          data-voice-state={isLive ? (snapshot.speaking ? "speaking" : "listening") : "idle"}
          className={`flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 transition-colors ${
            isLive
              ? "border-emerald-500/70 bg-emerald-500/15 hover:bg-emerald-500/20"
              : "border-border/80 bg-background/50 hover:bg-hover"
          }`}
        >
          {isLive ? (
            <Mic className={`size-3.5 text-emerald-500 ${snapshot.speaking ? "animate-pulse" : ""}`} aria-hidden="true" />
          ) : snapshot.phase === "idle" ? (
            <MicOff className="size-3.5 text-muted-foreground" aria-hidden="true" />
          ) : (
            <span className={`size-2 rounded-full ${meta.dotClass}`} aria-hidden="true" />
          )}
          <span className={`text-xs font-medium whitespace-nowrap ${meta.textClass}`}>
            {pillLabel}
          </span>
        </button>

        <input
          ref={inputRef}
          type="text"
          style={NO_DRAG_STYLE}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void handleSubmit();
          }}
          placeholder={
            isLive
              ? "正在持续聆听… 直接说话或输入指令"
              : busy
                ? "继续输入以插话或改指令…"
                : "输入指令或点左侧开启语音…"
          }
          data-testid="miniskydive-input"
          className="h-9 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
        />

        {busy && !hasText ? (
          <button
            type="button"
            style={NO_DRAG_STYLE}
            className="flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-rose-500 px-3 text-xs font-semibold text-white transition-opacity hover:opacity-90"
            title="停止当前任务 (Esc)"
            data-testid="miniskydive-stop"
            onClick={() => void handleStop()}
          >
            <Square className="size-2.5 fill-current" />
            <span>停止</span>
          </button>
        ) : (
          <button
            type="button"
            style={NO_DRAG_STYLE}
            disabled={!hasText || submitting}
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-primary text-primary-foreground transition-opacity disabled:cursor-not-allowed disabled:opacity-40"
            title="发送 (Enter)"
            data-testid="miniskydive-send"
            onClick={() => void handleSubmit()}
          >
            <ArrowUp className="size-4" />
          </button>
        )}

        <button
          type="button"
          style={NO_DRAG_STYLE}
          className={`flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-hover ${
            snapshot.ttsEnabled ? "text-emerald-500" : "text-muted-foreground"
          }`}
          title={snapshot.ttsEnabled ? "关闭语音播报" : "开启语音播报（默认关）"}
          data-testid="miniskydive-tts-toggle"
          onClick={() => void handleToggleTts()}
        >
          {snapshot.ttsEnabled ? <Volume2 className="size-3.5" /> : <VolumeX className="size-3.5" />}
        </button>

        <button
          type="button"
          style={NO_DRAG_STYLE}
          className={`flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-hover ${
            showActivity ? "text-foreground" : "text-muted-foreground"
          }`}
          title="活动记录"
          data-testid="miniskydive-activity-toggle"
          onClick={() => setShowActivity((prev) => !prev)}
        >
          <History className="size-3.5" />
        </button>

        <button
          type="button"
          style={NO_DRAG_STYLE}
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
          title="隐藏横栏 (Alt+Shift+H)"
          data-testid="miniskydive-hide"
          onClick={handleHide}
        >
          <EyeOff className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
