/**
 * MiniSkydive 反馈横栏控制器（Desktop Main 唯一所有者，直连原版 `WS /v1/session`）。
 *
 * 设计要点：
 * - 模型/Worker 调用桌面任务时 **默认不创建也不显示** 本窗口（0 渲染进程内存）；
 * - 仅在用户按「唤出指挥」（默认 Alt+Shift+Space）或「显隐横栏」（默认 Alt+Shift+H）时懒创建并显示；
 * - 内部透明连接 `ws://127.0.0.1:<port>/v1/session?token=...`（绝不要求用户填写任何 WS 地址，API Key 绝不进 Renderer）：
 *   - 实时接收原版 `computer.label.updated` / `say` / `live.state` / `live.activity` / `live.transcript` / `task.updated` / `error`；
 *   - 原生支持持续聆听、`EnergyVAD`/`SileroVAD` 自动断句直发、开口打断（barge-in）、跨轮桌面记忆、慢脑 Bash、边说边预执行、TTS 播报；
 *   - 自动启动原版 `GlobalEscMonitor`（Win32 只读 25ms 轮询，不劫持其他软件 Esc）；
 * - 音频采集支持双源二选一：`renderer`（带回声消除/降噪 30ms PCM16 经 13 字节 MEDIA_HEADER 透传进 WS）或 `python`（原版 `audio/mic.py`）；
 * - 隐藏后无任务且达到空闲回收时间，调用 destroyWindow() 彻底销毁释放 ~60–100 MB 内存；
 * - 拖动采用原生 `app-region: drag` + `moved` 防抖持久化左上角坐标。
 */
import type { IpcMain } from "electron";
import { WebSocket } from "ws";
import {
  InternalChannels,
  PlatformChannels,
  type MiniSkydiveBarGeometry,
  type MiniSkydiveBarSnapshot,
} from "@zcode/shared";
import type { MiniSkydiveProcessManager } from "./miniSkydiveProcessManager.js";

export interface MiniSkydiveBarWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  show(): void;
  hide(): void;
  focus(): void;
  moveTop(): void;
  destroy(): void;
  getBounds(): { x: number; y: number; width: number; height: number };
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void;
  setAlwaysOnTop(flag: boolean, level?: "screen-saver"): void;
  setContentProtection?(enable: boolean): void;
  loadURL(url: string): Promise<unknown>;
  loadFile(path: string, opts?: { query?: Record<string, string> }): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  webContents: {
    id: number;
    isDestroyed(): boolean;
    send(channel: string, payload?: unknown): void;
    postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
    setZoomFactor?(factor: number): void;
    on?(event: "did-finish-load" | "dom-ready", listener: () => void): unknown;
  };
}

export interface MiniSkydiveFeedbackBarOptions {
  processManager: MiniSkydiveProcessManager;
  createWindow: (options: Record<string, unknown>) => MiniSkydiveBarWindowLike;
  getPreloadPath: () => string;
  getRendererDevUrl: () => string | null;
  getRendererHtmlPath: () => string;
  getPrimaryBounds: () => { x: number; y: number; width: number; height: number };
  getSavedGeometry: () => MiniSkydiveBarGeometry | undefined;
  saveGeometry: (geometry: MiniSkydiveBarGeometry) => void;
  /** 将主窗口 Host 的 ServicePort 交给横栏渲染进程。 */
  attachHostServicePort?: (win: MiniSkydiveBarWindowLike) => void;
  detachHostServicePort?: () => void;
  /** 通知 Host 把内存态完整配置（主/备/实时模型 + ASR/VAD/TTS/Agent/Context）注入到 MiniSkydive。 */
  syncHostConfig?: () => Promise<void>;
  /** 仅在开启持续聆听时按需拉起本机 SenseVoice WS 桥并下发给 MiniSkydive（避免冷启动抢内存，修复 WinError 1225）。 */
  ensureAsrReady?: () => Promise<void>;
  /** 停止聆听/关闭横栏时释放 SenseVoice 会话引用以便自动回收。 */
  releaseAsr?: () => void;
  /** 获取当前麦克风采集源（renderer | python）。 */
  getMicSource?: () => "renderer" | "python";
  /** 获取当前 TTS 开关（用于快照同步和快捷切换）。 */
  getTtsEnabled?: () => boolean;
  setTtsEnabled?: (enabled: boolean) => Promise<void>;
  /** 仅用于无 WS 回退场景的 Host 提交/停止兜底。 */
  onSubmitPrompt: (text: string) => Promise<void>;
  onStopTask: () => Promise<void>;
  /** 硬门控：miniSkydiveEnabled && 已安装 且 desktop-local 时返回 true；缺省视为允许（单测兼容）。 */
  canShow?: () => boolean;
  /** 当横栏 WS /v1/session 连接态变化时通知 Main（有活跃 WS 时由原版 GlobalEscMonitor 负责 Esc）。 */
  onSessionWsActiveChanged?: (active: boolean) => void;
  logger?: {
    info?(message: string, ...args: unknown[]): void;
    warn?(message: string, ...args: unknown[]): void;
  };
}

const BAR_WIDTH = 596;
const BAR_HEIGHT = 300;

function packMediaHeader(kind: number, ts: number, seq: number): Buffer {
  const buf = Buffer.allocUnsafe(13);
  buf.writeUInt8(kind, 0);
  buf.writeDoubleBE(ts, 1);
  buf.writeUInt32BE(seq >>> 0, 9);
  return buf;
}

function resolveInitialBounds(
  display: { x: number; y: number; width: number; height: number },
  saved: MiniSkydiveBarGeometry | undefined,
): { x: number; y: number; width: number; height: number } {
  if (
    saved &&
    Number.isFinite(saved.x) &&
    Number.isFinite(saved.y) &&
    saved.x >= display.x - BAR_WIDTH + 60 &&
    saved.x <= display.x + display.width - 60 &&
    saved.y >= display.y &&
    saved.y <= display.y + display.height - 60
  ) {
    return { x: Math.round(saved.x), y: Math.round(saved.y), width: BAR_WIDTH, height: BAR_HEIGHT };
  }
  return {
    x: Math.round(display.x + (display.width - BAR_WIDTH) / 2),
    y: Math.round(display.y + display.height - BAR_HEIGHT - 24),
    width: BAR_WIDTH,
    height: BAR_HEIGHT,
  };
}

function mapLabelToPhase(label: string): MiniSkydiveBarSnapshot["phase"] {
  const lower = label.trim().toLowerCase();
  if (lower.includes("listen") || lower.includes("hear")) return "listening";
  if (lower.includes("think") || lower.includes("plan")) return "thinking";
  if (lower.includes("work") || lower.includes("act") || lower.includes("search")) return "acting";
  if (lower.includes("pause")) return "paused";
  if (lower.includes("error") || lower.includes("fail")) return "error";
  return "idle";
}

export function createMiniSkydiveFeedbackBarController(options: MiniSkydiveFeedbackBarOptions) {
  let barWindow: MiniSkydiveBarWindowLike | null = null;
  let visible = false;
  let ipcRegistered = false;
  let savePosTimer: ReturnType<typeof setTimeout> | null = null;
  let sessionWs: WebSocket | null = null;
  let sessionWsConnecting: Promise<WebSocket> | null = null;
  let sessionId: string | null = null;
  let audioSeq = 0;
  let snapshot: MiniSkydiveBarSnapshot = {
    visible: false,
    phase: "idle",
    liveOn: false,
    speaking: false,
    recentActivity: [],
  };

  const isAlive = (win: MiniSkydiveBarWindowLike | null): win is MiniSkydiveBarWindowLike =>
    Boolean(win && !win.isDestroyed() && !win.webContents.isDestroyed());

  const pushSnapshot = (): void => {
    const cfg = options.processManager.getStatus();
    snapshot = {
      ...snapshot,
      visible,
      vadBackend: snapshot.vadBackend ?? "energy",
      micSource: options.getMicSource?.() ?? "renderer",
      ttsEnabled: options.getTtsEnabled?.() ?? false,
      pythonMicActive: cfg.pythonMicActive ?? false,
      realtimeProvider: cfg.realtimeProvider ?? null,
    };
    if (isAlive(barWindow)) {
      barWindow.webContents.send(InternalChannels.MiniSkydiveBarStateChanged, snapshot);
    }
  };

  const updateState = (patch: Partial<Omit<MiniSkydiveBarSnapshot, "visible">>): void => {
    const nextActivity = patch.recentActivity ?? snapshot.recentActivity;
    snapshot = {
      ...snapshot,
      ...patch,
      visible,
      recentActivity: nextActivity.slice(-30),
    };
    pushSnapshot();
  };

  const appendActivity = (text: string): void => {
    const clean = text.trim();
    if (!clean) return;
    snapshot = {
      ...snapshot,
      recentActivity: [...snapshot.recentActivity, { at: Date.now(), text: clean.slice(0, 200) }].slice(-30),
    };
  };

  const closeSessionWs = (): void => {
    const ws = sessionWs;
    sessionWs = null;
    sessionWsConnecting = null;
    sessionId = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    void options.processManager.setPythonMic(false).catch(() => undefined);
    options.releaseAsr?.();
    options.onSessionWsActiveChanged?.(false);
    updateState({ liveOn: false, speaking: false, partialTranscript: undefined });
    options.processManager.notifyBarVisibilityChanged(visible);
  };

  const sendWsJson = (type: string, data: Record<string, unknown>): boolean => {
    if (!sessionWs || sessionWs.readyState !== WebSocket.OPEN) return false;
    try {
      sessionWs.send(JSON.stringify({ type, data }));
      return true;
    } catch {
      return false;
    }
  };

  const handleSessionEvent = (raw: string): void => {
    let msg: { type?: string; data?: Record<string, unknown> };
    try {
      msg = JSON.parse(raw) as { type?: string; data?: Record<string, unknown> };
    } catch {
      return;
    }
    const type = msg.type;
    const d = msg.data ?? {};
    if (!type) return;

    if (type === "session.created") {
      if (typeof d.session === "string") sessionId = d.session;
      return;
    }
    if (type === "computer.label.updated") {
      const label = typeof d.label === "string" ? d.label : "";
      updateState({ phase: mapLabelToPhase(label), error: undefined });
      return;
    }
    if (type === "live.state") {
      const on = d.on === true;
      updateState({
        liveOn: on,
        ...(on ? { phase: "listening" as const, error: undefined } : { speaking: false }),
      });
      // 语音流状态变化后重估空闲回收（关闭 LIVE 且横栏已隐藏时可立即进入保活倒计时）。
      options.processManager.notifyBarVisibilityChanged(visible);
      return;
    }
    if (type === "live.activity") {
      updateState({ speaking: d.active === true });
      return;
    }
    if (type === "live.transcript") {
      const text = typeof d.text === "string" ? d.text.trim() : "";
      const isFinal = d.final === true;
      if (isFinal) {
        if (text) appendActivity(`> ${text}`);
        updateState({
          partialTranscript: undefined,
          summary: text || snapshot.summary,
          phase: text ? "thinking" : snapshot.liveOn ? "listening" : "idle",
        });
      } else {
        updateState({ partialTranscript: text || undefined, phase: "listening" });
      }
      return;
    }
    if (type === "say") {
      const text = typeof d.text === "string" ? d.text.trim() : "";
      if (text) {
        appendActivity(text);
        updateState({ summary: text, error: undefined });
      }
      return;
    }
    if (type === "task.updated") {
      const taskId = typeof d.task_id === "string" ? d.task_id : undefined;
      const state = typeof d.state === "string" ? d.state : "";
      const title = typeof d.title === "string" ? d.title : "";
      const doneSummary = typeof d.summary === "string" ? d.summary.trim() : "";
      const step = typeof d.step === "number" ? d.step : undefined;
      if (title && state === "running") {
        appendActivity(`• ${title}`);
      }
      if (state === "done" && doneSummary) {
        const last = snapshot.recentActivity[snapshot.recentActivity.length - 1]?.text;
        if (last !== doneSummary) appendActivity(doneSummary);
      }
      updateState({
        ...(taskId ? { taskId } : {}),
        ...(step !== undefined ? { activeStep: step } : {}),
        ...(state === "running"
          ? { phase: "acting", summary: title || snapshot.summary, error: undefined }
          : state === "done"
            ? {
                phase: snapshot.liveOn ? "listening" : "idle",
                ...(doneSummary ? { summary: doneSummary, error: undefined } : {}),
              }
            : state === "stopped"
              ? { phase: snapshot.liveOn ? "listening" : "paused" }
              : {}),
      });
      return;
    }
    if (type === "user.esc") {
      // 仅在横栏可见时响应物理 Esc 分级退出（无需焦点在横栏上）：
      // ① 任务运行中 → 由 Python 立即停任务；
      // ② 语音持续聆听中（第一次 Esc）→ 退出语音并保留横栏；
      // ③ 空闲且未开麦（第二次 Esc）→ 隐藏横栏。
      if (!visible) return;
      const wasBusy = d.was_busy === true;
      if (wasBusy || snapshot.phase === "thinking" || snapshot.phase === "acting") {
        updateState({ phase: snapshot.liveOn ? "listening" : "paused", summary: "已停止" });
        return;
      }
      if (snapshot.liveOn) {
        void options.processManager.setPythonMic(false).catch(() => undefined);
        sendWsJson("live.stop", {});
        options.releaseAsr?.();
        updateState({ liveOn: false, speaking: false, partialTranscript: undefined, phase: "idle" });
        return;
      }
      hide();
      return;
    }
    if (type === "error") {
      const message = typeof d.message === "string" ? d.message.trim() : "MiniSkydive error";
      appendActivity(`! ${message}`);
      updateState({ phase: "error", error: message });
    }
  };

  /** 透明连接到原版 WS /v1/session（含 ?token= 鉴权与内存态完整模型/ASR/VAD/TTS 配置注入）。 */
  const ensureSessionWs = async (): Promise<WebSocket> => {
    if (sessionWs && sessionWs.readyState === WebSocket.OPEN) return sessionWs;
    if (sessionWsConnecting) return sessionWsConnecting;
    sessionWsConnecting = (async () => {
      const ep = await options.processManager.ensureStarted();
      await options.syncHostConfig?.().catch((err) => {
        options.logger?.warn?.("[miniskydive-bar] syncHostConfig warning", err);
      });
      const wsUrl = `${ep.url.replace(/^http/i, "ws")}/v1/session?token=${encodeURIComponent(ep.token)}`;
      const ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("MiniSkydive WS /v1/session connect timed out"));
        }, 8_000);
        ws.once("open", () => {
          clearTimeout(timer);
          resolve();
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      sessionWs = ws;
      audioSeq = 0;
      ws.on("message", (data, isBinary) => {
        if (!isBinary) handleSessionEvent(data.toString("utf8"));
      });
      ws.on("close", () => {
        if (sessionWs === ws) {
          sessionWs = null;
          sessionId = null;
          options.onSessionWsActiveChanged?.(false);
          updateState({ liveOn: false, speaking: false, partialTranscript: undefined });
          options.processManager.notifyBarVisibilityChanged(visible);
        }
      });
      ws.on("error", (err) => {
        options.logger?.warn?.("[miniskydive-bar] WS /v1/session error", err);
      });
      sendWsJson("session.create", {
        modes: ["drive", "dry-run"],
        mode: "drive",
        capabilities: ["pcm16k", "hardware_aec"],
        live: false,
      });
      options.onSessionWsActiveChanged?.(true);
      return ws;
    })().finally(() => {
      sessionWsConnecting = null;
    });
    return sessionWsConnecting;
  };

  const ensureWindow = (): MiniSkydiveBarWindowLike => {
    if (isAlive(barWindow)) return barWindow;
    const bounds = resolveInitialBounds(options.getPrimaryBounds(), options.getSavedGeometry());
    const win = options.createWindow({
      ...bounds,
      transparent: true,
      frame: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      focusable: true,
      alwaysOnTop: true,
      backgroundColor: "#00000000",
      show: false,
      title: "Zeno MiniSkydive",
      webPreferences: {
        preload: options.getPreloadPath(),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
        zoomFactor: 1,
      },
    });
    win.setContentProtection?.(true);
    win.setAlwaysOnTop(true, "screen-saver");
    // 强制固定 1x 缩放，避免继承主窗口在 localhost:5174 上保存的页面缩放比例导致横栏缩小。
    win.webContents.setZoomFactor?.(1);
    win.webContents.on?.("did-finish-load", () => {
      if (isAlive(win)) win.webContents.setZoomFactor?.(1);
    });
    // 原生 app-region: drag + moved 事件防抖落盘，消除渲染端 screenX 增量追赶导致的反向偏移/抖动。
    win.on("moved", () => {
      if (!isAlive(win)) return;
      if (savePosTimer) clearTimeout(savePosTimer);
      savePosTimer = setTimeout(() => {
        savePosTimer = null;
        if (!isAlive(win)) return;
        const nextBounds = win.getBounds();
        options.saveGeometry({ x: Math.round(nextBounds.x), y: Math.round(nextBounds.y) });
      }, 200);
    });
    win.on("closed", () => {
      if (savePosTimer) {
        clearTimeout(savePosTimer);
        savePosTimer = null;
      }
      if (barWindow === win) {
        barWindow = null;
        visible = false;
        closeSessionWs();
        options.detachHostServicePort?.();
        options.processManager.notifyBarVisibilityChanged(false);
      }
    });
    barWindow = win;
    const devUrl = options.getRendererDevUrl();
    const loadPromise = devUrl
      ? win.loadURL(`${devUrl.replace(/\/$/u, "")}/miniskydive/index.html`)
      : win.loadFile(options.getRendererHtmlPath(), { query: { windowKind: "miniskydive-bar" } });
    void loadPromise.catch((error) => {
      options.logger?.warn?.("[miniskydive-bar] failed to load renderer", error);
    });
    return win;
  };

  const show = (): void => {
    // 未启用或未安装时绝不创建浮条 BrowserWindow 或启动 Python。
    if (options.canShow && !options.canShow()) return;
    const win = ensureWindow();
    visible = true;
    win.setAlwaysOnTop(true, "screen-saver");
    win.show();
    win.moveTop();
    win.focus();
    options.processManager.notifyBarVisibilityChanged(true);
    pushSnapshot();
    // 后台懒连 WS /v1/session（不阻塞首帧显示）。
    void ensureSessionWs().catch((err) => {
      options.logger?.warn?.("[miniskydive-bar] lazy WS connect skipped", err);
    });
  };

  const hide = (): void => {
    visible = false;
    if (isAlive(barWindow)) {
      barWindow.hide();
    }
    options.processManager.notifyBarVisibilityChanged(false);
    pushSnapshot();
  };

  const toggle = (): boolean => {
    if (visible && isAlive(barWindow)) {
      hide();
      return false;
    }
    if (options.canShow && !options.canShow()) return false;
    show();
    return true;
  };

  const destroyWindow = (): void => {
    visible = false;
    if (savePosTimer) {
      clearTimeout(savePosTimer);
      savePosTimer = null;
    }
    closeSessionWs();
    options.detachHostServicePort?.();
    const win = barWindow;
    barWindow = null;
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // ignore
      }
    }
  };

  const isSenderBar = (event: unknown): boolean => {
    const senderId = (event as { sender?: { id?: number } } | null)?.sender?.id;
    return Boolean(isAlive(barWindow) && senderId === barWindow.webContents.id);
  };

  const registerIpc = (ipcMain: IpcMain): void => {
    if (ipcRegistered) return;
    ipcRegistered = true;

    ipcMain.handle(PlatformChannels.ToggleMiniSkydiveBar, () => toggle());
    ipcMain.handle(PlatformChannels.ShowMiniSkydiveBar, () => {
      show();
    });
    ipcMain.handle(PlatformChannels.HideMiniSkydiveBar, () => {
      hide();
    });
    ipcMain.handle(PlatformChannels.StopMiniSkydiveTask, async () => {
      if (sendWsJson("computer.input.nack", { scope: "user" })) return;
      await options.onStopTask();
    });

    ipcMain.handle(InternalChannels.MiniSkydiveBarReady, (event) => {
      if (!isSenderBar(event)) return null;
      if (isAlive(barWindow)) {
        options.attachHostServicePort?.(barWindow);
      }
      return snapshot;
    });

    ipcMain.handle(InternalChannels.MiniSkydiveBarSubmit, async (event, rawText: unknown) => {
      if (!isSenderBar(event)) return { ok: false, error: "forbidden" };
      const text = typeof rawText === "string" ? rawText.trim() : "";
      if (!text) return { ok: false, error: "empty" };
      appendActivity(`> ${text}`);
      updateState({ phase: "thinking", summary: text, error: undefined, partialTranscript: undefined });
      try {
        await ensureSessionWs();
        if (sendWsJson("input.text.append", { text })) {
          return { ok: true };
        }
        await options.onSubmitPrompt(text);
        return { ok: true };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        updateState({ phase: "error", error: msg });
        return { ok: false, error: msg };
      }
    });

    ipcMain.handle(InternalChannels.MiniSkydiveBarStop, async (event) => {
      if (!isSenderBar(event)) return { ok: false };
      if (!sendWsJson("computer.input.nack", { scope: "user" })) {
        await options.onStopTask();
      }
      updateState({ phase: snapshot.liveOn ? "listening" : "paused", summary: "已停止" });
      return { ok: true };
    });

    ipcMain.handle(InternalChannels.MiniSkydiveBarLiveToggle, async (event, rawOn: unknown) => {
      if (!isSenderBar(event)) return { ok: false, error: "forbidden" };
      const turnOn = rawOn === true;
      try {
        await ensureSessionWs();
        const micSource = options.getMicSource?.() ?? "renderer";
        if (turnOn) {
          // 按需拉起本机 SenseVoice WS 桥并注入 endpoint/token，避免 Python 默认连空端口 8001 报 WinError 1225。
          await options.ensureAsrReady?.();
          sendWsJson("live.start", {});
          if (micSource === "python") {
            const ok = await options.processManager.setPythonMic(true, sessionId ?? undefined);
            if (!ok) {
              sendWsJson("live.stop", {});
              options.releaseAsr?.();
              updateState({ liveOn: false, phase: "error", error: "Python 麦克风启动失败，请安装音频组件或切回前端采集" });
              return { ok: false, error: "python_mic_failed" };
            }
          }
          updateState({ liveOn: true, phase: "listening", error: undefined });
        } else {
          await options.processManager.setPythonMic(false).catch(() => undefined);
          sendWsJson("live.stop", {});
          options.releaseAsr?.();
          updateState({ liveOn: false, speaking: false, partialTranscript: undefined, phase: "idle" });
        }
        return { ok: true };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        updateState({ liveOn: false, phase: "error", error: msg });
        return { ok: false, error: msg };
      }
    });

    ipcMain.on(InternalChannels.MiniSkydiveBarAudioChunk, (event, rawChunk: unknown) => {
      if (!isSenderBar(event)) return;
      if (!sessionWs || sessionWs.readyState !== WebSocket.OPEN) return;
      const bytes =
        rawChunk instanceof Uint8Array
          ? Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
          : Buffer.isBuffer(rawChunk)
            ? rawChunk
            : null;
      if (!bytes || bytes.byteLength === 0) return;
      audioSeq += 1;
      const frame = Buffer.concat([packMediaHeader(2, 0, audioSeq), bytes]);
      try {
        sessionWs.send(frame, { binary: true });
      } catch {
        // ignore transient send error
      }
    });

    ipcMain.on(InternalChannels.MiniSkydiveBarAudioEnd, (event) => {
      if (!isSenderBar(event)) return;
      sendWsJson("input.audio.end", {});
    });

    ipcMain.handle(InternalChannels.MiniSkydiveBarTtsToggle, async (event, rawEnabled: unknown) => {
      if (!isSenderBar(event)) return { ok: false };
      const enabled = rawEnabled === true;
      await options.setTtsEnabled?.(enabled);
      await options.processManager.applyLiveConfig({ tts: { enabled } });
      updateState({ ttsEnabled: enabled });
      return { ok: true };
    });

    ipcMain.on(InternalChannels.MiniSkydiveBarHide, (event) => {
      if (!isSenderBar(event)) return;
      hide();
    });
  };

  return {
    show,
    hide,
    toggle,
    isVisible: () => visible && isAlive(barWindow),
    isSessionWsActive: () => Boolean(sessionWs && sessionWs.readyState === WebSocket.OPEN),
    /** 是否正在 LIVE 语音或语音输出中（空闲回收守卫）。 */
    isVoiceActive: () => Boolean(snapshot.liveOn || snapshot.speaking),
    hasWindow: () => isAlive(barWindow),
    ownsWindow: (candidate: object) => Boolean(barWindow && candidate === barWindow),
    updateState,
    destroyWindow,
    registerIpc,
  };
}

export type MiniSkydiveFeedbackBarController = ReturnType<
  typeof createMiniSkydiveFeedbackBarController
>;
