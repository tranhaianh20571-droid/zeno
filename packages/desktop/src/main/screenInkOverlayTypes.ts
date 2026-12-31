/**
 * 单屏用户画笔控制器契约与 Host RPC 适配工具（工单 04 Track F）。
 * 单独拆出以遵守 max-lines ≤ 800 工程约束。
 */
import { ChannelClient, MessagePortProtocol, ProxyChannel } from "@zcode/rpc";
import type { MessagePortLike, MessagePortPayload } from "@zcode/rpc";
import type { IpcMain } from "electron";
import type { IBroadcastService } from "@zcode/services";
import {
  CUA_SHORTCUT_DEFAULTS,
  InternalChannels,
  SCREEN_INK_DOUBLE_ESC_MS,
  isValidCuaGlobalShortcut,
  resolveCuaClearShortcut,
  resolveCuaPaletteShortcut,
  type CuaScreenAnnotationPayload,
  type Locale,
  type OpenScreenInkOverlayOptions,
  PlatformChannels,
  type OpenScreenInkOverlayResult,
  type RevealMiniWindowForBackgroundReplyOptions,
  type RevealMiniWindowForBackgroundReplyResult,
  type ScreenInkCuaTaskEndedInfo,
  type ScreenInkCuaTaskSnapshot,
  type ScreenInkOverlayEvent,
  type ScreenInkSessionContext,
  type ScreenInkTargetSession,
} from "@zcode/shared";

export type RevealMiniWindowForBackgroundReplyHandler = (
  options?: RevealMiniWindowForBackgroundReplyOptions,
) => Promise<RevealMiniWindowForBackgroundReplyResult> | RevealMiniWindowForBackgroundReplyResult;

/** 构造发给画笔窗口的任务快照：优先活跃任务进度；无活跃任务时展示最近一次终态结果。 */
export function buildScreenInkCuaTaskSnapshot(input: {
  activeTask: { taskId: string; appName: string } | null;
  activeRaw: {
    step?: number;
    maxSteps?: number;
    softPaused?: boolean;
    summary?: string;
  } | null;
  lastEnded: ScreenInkCuaTaskEndedInfo | null;
}): ScreenInkCuaTaskSnapshot | null {
  if (input.activeTask) {
    return {
      taskId: input.activeTask.taskId,
      appName: input.activeTask.appName,
      ...(input.activeRaw?.step !== undefined ? { step: input.activeRaw.step } : {}),
      ...(input.activeRaw?.maxSteps !== undefined ? { maxSteps: input.activeRaw.maxSteps } : {}),
      ...(input.activeRaw?.softPaused !== undefined
        ? { softPaused: input.activeRaw.softPaused }
        : {}),
      ...(input.activeRaw?.summary ? { summary: input.activeRaw.summary } : {}),
    };
  }
  if (!input.lastEnded) return null;
  return {
    taskId: input.lastEnded.taskId,
    appName: input.lastEnded.targetApp?.trim() || "Desktop",
    ended: input.lastEnded,
  };
}

/** Track H 接线入口：未设置时返回 { revealed: false, reason: "mini_window_not_ready" }，绝不抛错。 */
let revealMiniWindowForBackgroundReplyHandler: RevealMiniWindowForBackgroundReplyHandler | null =
  null;

export function setRevealMiniWindowForBackgroundReplyHandler(
  handler: RevealMiniWindowForBackgroundReplyHandler | null,
): void {
  revealMiniWindowForBackgroundReplyHandler = handler;
}

export function getRevealMiniWindowForBackgroundReplyHandler(): RevealMiniWindowForBackgroundReplyHandler | null {
  return revealMiniWindowForBackgroundReplyHandler;
}

/** 独立画笔模式下不再桥接旧 cuaTransparentOverlay 或 cuaSteerService。 */

export interface ScreenInkLiveFrameRequest {
  sessionId: string;
  inkRevision: number;
  dataBase64: string;
  mime: "image/jpeg" | "image/png";
  width: number;
  height: number;
  screenDip: { width: number; height: number };
  annotationBlock: string;
  cuaTaskId?: string | null;
  structuredAnnotation?: Omit<CuaScreenAnnotationPayload, "imagePath" | "imageArtifactId">;
}

export interface ScreenInkLiveFrameResult {
  ok: boolean;
  status: "accepted" | "ignored" | "failed";
  inkRevision?: number;
  imagePath?: string;
  error?: string;
}

export interface ScreenInkWebContentsLike {
  id: number;
  send(channel: string, ...args: unknown[]): void;
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
  isDestroyed(): boolean;
  setZoomFactor?(factor: number): void;
  setBackgroundThrottling?(allowed: boolean): void;
  invalidate?(): void;
  on?(event: "did-finish-load" | "dom-ready", listener: () => void): unknown;
}

export interface ScreenInkOverlayWindowLike {
  readonly webContents: ScreenInkWebContentsLike;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  getBounds?(): { x: number; y: number; width: number; height: number };
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void;
  getNativeWindowHandle?(): Buffer;
  setContentProtection(enable: boolean): void;
  setOpacity(opacity: number): void;
  setAlwaysOnTop(flag: boolean, level?: string, relativeLevel?: number): void;
  show(): void;
  showInactive(): void;
  focus(): void;
  moveTop(): void;
  hide(): void;
  setIgnoreMouseEvents?(ignore: boolean, options?: { forward?: boolean }): void;
  destroy(): void;
  loadURL(url: string): Promise<unknown>;
  loadFile(filePath: string, options?: { query?: Record<string, string> }): Promise<unknown>;
  on(event: "closed", listener: () => void): unknown;
}

export interface ScreenInkDisplayLike {
  bounds: { x: number; y: number; width: number; height: number };
  size?: { width: number; height: number };
  scaleFactor: number;
  id?: number;
}

export interface ScreenInkDesktopSourceLike {
  id: string;
  display_id?: string;
  thumbnail: {
    isEmpty?(): boolean;
    getSize(): { width: number; height: number };
    toPNG(): Buffer;
  };
}

export interface ScreenInkGlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  isRegistered(accelerator: string): boolean;
}

export interface ScreenInkHostTarget {
  postMessage(message: unknown, transfer?: unknown[]): boolean | void;
}

export interface ScreenInkOverlayLogger {
  debug?(message: string, ...args: unknown[]): void;
  info?(message: string, ...args: unknown[]): void;
  warn?(message: string, ...args: unknown[]): void;
}

export interface ScreenInkSettingsSnapshot {
  cuaEnabled?: boolean;
  cuaInkBrushColor?: string;
  cuaInkQuickColors?: string[];
  cuaInkBrushWidth?: number;
  cuaInkLegend?: string;
  cuaInkAutoClearAfterSend?: boolean;
  cuaShortcuts?: {
    miniWindow: string;
    screenInk: string;
    inkPalette: string;
    inkClear?: string;
    voiceCommand?: string;
  };
  voiceInputProvider?: string;
  voiceInputTransport?: string;
}

export interface ScreenInkOverlayControllerOptions {
  platform: NodeJS.Platform;
  logger: ScreenInkOverlayLogger;
  /** 画笔隐藏后空闲销毁时长（ms），缺省 180_000（3 分钟）；测试可注入更短时长。 */
  idleDestroyMs?: number;
  screen: {
    getPrimaryDisplay(): ScreenInkDisplayLike;
    getCursorScreenPoint?: () => { x: number; y: number };
  };
  globalShortcut: ScreenInkGlobalShortcutLike;
  desktopCapturer: {
    getSources(options: {
      types: Array<"screen">;
      thumbnailSize: { width: number; height: number };
    }): Promise<ScreenInkDesktopSourceLike[]>;
  };
  createWindow(options: Record<string, unknown>): ScreenInkOverlayWindowLike;
  createMessageChannel(): { port1: unknown; port2: unknown };
  getSettings(): Promise<ScreenInkSettingsSnapshot>;
  getLocale(): Locale;
  getPreloadPath(): string;
  getRendererDevUrl(): string | undefined;
  getRendererHtmlPath(): string;
  getMainApplicationWindows(): ScreenInkOverlayWindowLike[];
  getTargetMainWindowId?: () => number | undefined;
  getMiniWindowInitialTarget?: () => ScreenInkTargetSession | null;
  /** 可选：读取主窗口可见/最小化/聚焦/全遮挡状态（用于判定前后台画笔初始模式与联动小浮屏）。 */
  getMainWindowBackgroundState?: () => {
    visible: boolean;
    minimized?: boolean;
    focused?: boolean;
    fullyOccluded?: boolean;
  } | null;
  /** 可选：主窗处于后台时打开画笔的联动回调（唤出小浮屏并临时提升层级）。 */
  onOpenInBackground?: (info: { entrySource: "correction-bar" | "alt-d" }) => void;
  /** 可选：画笔窗口实际可见态切换后通知（关闭/隐藏/销毁时恢复小浮屏层级）。 */
  onVisibilityChanged?: (visible: boolean) => void;
  /** 可选：抓干净底图时一并短暂保护的窗口（如小浮屏，避免被截入发给模型的图片）。 */
  getExtraCaptureProtectionWindows?: () => ScreenInkOverlayWindowLike[];
  /** 可选：获取当前小浮屏窗口（用于暂存草稿同步广播与发送目标路由）。 */
  getMiniWindow?: () => ScreenInkOverlayWindowLike | null;
  getWindowHost(originWebContentsId?: number): {
    process: ScreenInkHostTarget;
    webContentsId: number;
  } | null;
  getTempDir(): string;
  delay(ms: number): Promise<void>;
  isShortcutRecordingActive?(): boolean;
}

export interface TrackedScreenInkSession {
  sessionId: string;
  context: ScreenInkSessionContext;
  win: ScreenInkOverlayWindowLike;
  entrySource: "correction-bar" | "alt-d";
  requestedCuaTaskId?: string;
  originWebContentsId?: number;
}

export interface ScreenInkOverlayController {
  open(options?: OpenScreenInkOverlayOptions): Promise<OpenScreenInkOverlayResult>;
  close(reason?: string): Promise<void>;
  cancelFromPlatform(reason?: string): Promise<void>;
  ownsWindow(candidate: object): boolean;
  isOpen(): boolean;
  isMainChatOccludedByFullView(): boolean;
  getMainTarget(): ScreenInkTargetSession | null;
  forgetMainWindow(id: number): void;
  refreshShortcut(): Promise<void>;
  registerIpc(ipcMain: import("electron").IpcMain): void;
  refreshActiveTask(): Promise<void>;
  handleHostPushMessage(msg: unknown): void;
  softPauseActiveTask(reason?: string): void;
  setDesktopVoiceActive(active: boolean): void;
  isDesktopVoiceActive(): boolean;
  toggleVoiceCommand(): Promise<boolean>;
  handleRevealMiniWindow(
    senderWebContentsId: number | undefined,
    options?: RevealMiniWindowForBackgroundReplyOptions,
  ): Promise<RevealMiniWindowForBackgroundReplyResult>;
  dispose(): void;
}

export function wrapMessagePortMain(port: unknown): MessagePortLike {
  const p = port as {
    on(event: string, listener: (...args: unknown[]) => void): void;
    off(event: string, listener: (...args: unknown[]) => void): void;
    postMessage(data: unknown): void;
    start(): void;
    close(): void;
  };
  return {
    addEventListener(_type: "message", listener: (e: { data: MessagePortPayload }) => void) {
      p.on("message", listener as (...args: unknown[]) => void);
    },
    removeEventListener(_type: "message", listener: (e: { data: MessagePortPayload }) => void) {
      p.off("message", listener as (...args: unknown[]) => void);
    },
    postMessage(data: MessagePortPayload) {
      p.postMessage(data);
    },
    start() {
      p.start();
    },
    close() {
      p.close();
    },
  };
}

export function createDefaultBroadcastClient(port: unknown): {
  broadcast: Pick<IBroadcastService, "onMessage" | "send">;
  dispose(): void;
} {
  const protocol = new MessagePortProtocol(wrapMessagePortMain(port));
  const client = new ChannelClient(protocol);
  const broadcast = ProxyChannel.toService<Pick<IBroadcastService, "onMessage" | "send">>(
    client.getChannel("broadcast"),
  );
  return {
    broadcast,
    dispose: () => {
      client.dispose();
      protocol.disconnect();
      try {
        (port as { close?: () => void } | null)?.close?.();
      } catch {
        // ignore
      }
    },
  };
}

export async function resolveScreenInkShortcuts(
  getSettings: () => Promise<ScreenInkSettingsSnapshot>,
): Promise<{ screenInk: string; voiceCommand: string }> {
  const fallback = {
    screenInk: CUA_SHORTCUT_DEFAULTS.screenInk || "Alt+D",
    voiceCommand: CUA_SHORTCUT_DEFAULTS.voiceCommand || "Alt+Shift+Space",
  };
  try {
    const settings = await getSettings();
    const rawScreenInk = settings.cuaShortcuts?.screenInk?.trim() || "";
    const rawVoice = settings.cuaShortcuts?.voiceCommand?.trim() || "";
    return {
      screenInk: isValidCuaGlobalShortcut(rawScreenInk) ? rawScreenInk : fallback.screenInk,
      voiceCommand: isValidCuaGlobalShortcut(rawVoice) ? rawVoice : fallback.voiceCommand,
    };
  } catch {
    return fallback;
  }
}

export function registerGlobalShortcutSlot(input: {
  globalShortcut: ScreenInkGlobalShortcutLike;
  logger: ScreenInkOverlayLogger;
  label: string;
  accelerator: string;
  current: string | null;
  handler: () => void;
}): string | null {
  if (input.current === input.accelerator) return input.current;
  // 冲突优雅降级：先尝试注册新键；失败则保留仍在生效的旧键（无旧键则降级为未注册）。
  let registered = false;
  try {
    registered = input.globalShortcut.register(input.accelerator, input.handler);
  } catch (error) {
    input.logger.warn?.(
      `[screen-ink] register ${input.label} shortcut ${input.accelerator} failed`,
      error,
    );
    return input.current;
  }
  if (!registered) {
    input.logger.warn?.(
      `[screen-ink] global ${input.label} shortcut ${input.accelerator} unavailable (occupied by another app)`,
    );
    return input.current;
  }
  if (input.current) {
    try {
      if (input.globalShortcut.isRegistered(input.current)) {
        input.globalShortcut.unregister(input.current);
      }
    } catch (error) {
      input.logger.warn?.(`[screen-ink] unregister ${input.label} shortcut failed`, error);
    }
  }
  return input.accelerator;
}

export function notifyScreenInkMainWindowsClosed(
  getMainApplicationWindows: () => ScreenInkOverlayWindowLike[],
  sessionId: string,
  reason: string,
): void {
  for (const mainWin of getMainApplicationWindows()) {
    if (!mainWin || mainWin.isDestroyed()) continue;
    try {
      mainWin.webContents.send(PlatformChannels.ScreenInkOverlayResult, {
        kind: "closed",
        sessionId,
        reason,
      } satisfies ScreenInkOverlayEvent);
    } catch {
      // 主窗口正在销毁时忽略
    }
  }
}

export function buildScreenInkSessionContext(input: {
  sessionId: string;
  entrySource: "correction-bar" | "alt-d";
  settings: ScreenInkSettingsSnapshot;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
  locale: Locale;
  hasHostAttachment: boolean;
  cuaTaskId?: string;
  originWebContentsId?: number;
  desktopVoiceCommandActive?: boolean;
  initialMousePassThrough?: boolean;
  openSequence?: number;
  defaultTargetSession?: ScreenInkTargetSession | null;
}): ScreenInkSessionContext {
  const { sessionId, entrySource, settings, bounds, scaleFactor, locale, hasHostAttachment } =
    input;
  const resolvedScreenInk = settings.cuaShortcuts?.screenInk?.trim() ?? "";
  const resolvedVoice = settings.cuaShortcuts?.voiceCommand?.trim() ?? "";
  return {
    sessionId,
    entrySource,
    ...(input.cuaTaskId ? { requestedCuaTaskId: input.cuaTaskId } : {}),
    ...(input.originWebContentsId !== undefined
      ? { originWebContentsId: input.originWebContentsId }
      : {}),
    screenDip: {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      scaleFactor,
    },
    screenPhysical: {
      width: Math.max(1, Math.round(bounds.width * scaleFactor)),
      height: Math.max(1, Math.round(bounds.height * scaleFactor)),
    },
    settings: {
      cuaEnabled: settings.cuaEnabled === true,
      cuaInkBrushColor: settings.cuaInkBrushColor,
      cuaInkQuickColors: settings.cuaInkQuickColors,
      cuaInkBrushWidth: settings.cuaInkBrushWidth,
      cuaInkLegend: settings.cuaInkLegend,
      cuaInkAutoClearAfterSend: settings.cuaInkAutoClearAfterSend !== false,
      cuaShortcuts: {
        miniWindow: settings.cuaShortcuts?.miniWindow ?? CUA_SHORTCUT_DEFAULTS.miniWindow,
        screenInk: isValidCuaGlobalShortcut(resolvedScreenInk)
          ? resolvedScreenInk
          : CUA_SHORTCUT_DEFAULTS.screenInk,
        inkPalette: resolveCuaPaletteShortcut(settings.cuaShortcuts?.inkPalette),
        inkClear: resolveCuaClearShortcut(settings.cuaShortcuts?.inkClear),
        voiceCommand: isValidCuaGlobalShortcut(resolvedVoice)
          ? resolvedVoice
          : CUA_SHORTCUT_DEFAULTS.voiceCommand,
      },
      voiceInputProvider: settings.voiceInputProvider,
      voiceInputTransport: settings.voiceInputTransport,
    },
    locale,
    desktopVoiceCommandActive: input.desktopVoiceCommandActive === true,
    hasHostAttachment,
    ...(input.initialMousePassThrough !== undefined
      ? { initialMousePassThrough: input.initialMousePassThrough }
      : {}),
    ...(input.openSequence !== undefined ? { openSequence: input.openSequence } : {}),
    ...(input.defaultTargetSession !== undefined
      ? { defaultTargetSession: input.defaultTargetSession }
      : {}),
  };
}

export function unregisterGlobalShortcuts(
  globalShortcut: ScreenInkGlobalShortcutLike,
  shortcuts: readonly (string | null)[],
): void {
  for (const shortcut of shortcuts) {
    if (!shortcut) continue;
    try {
      if (globalShortcut.isRegistered(shortcut)) {
        globalShortcut.unregister(shortcut);
      }
    } catch {
      // ignore
    }
  }
}

/** 注册鼠标穿透 IPC：仅允许画笔窗口自身或主应用窗口请求，避免其他渲染页误改穿透状态。 */
/**
 * 鼠标穿透原生状态机（根因修复）：
 * 实测 Windows 下 penWindow.setIgnoreMouseEvents(true, { forward: true }) 开启后，
 * Chromium 窗口内收不到转发的 mousemove/pointermove，且用户点击底下应用后焦点离开画笔窗导致 Esc 也收不到。
 * 因此改为 Main 进程原生能力保证切换可靠：
 * 1. 轮询 screen.getCursorScreenPoint()（25ms）与 renderer 上报的 UI 矩形比对，移入 UI 临时恢复鼠标、离开恢复穿透；
 * 2. 临时注册全局 Escape 快捷键：无论焦点在不在画笔窗，按 Esc 立即退出鼠标穿透模式并通知 renderer 恢复。
 */
export interface ScreenInkChromeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function createScreenInkMousePassThroughManager(input: {
  getPenWindow: () => ScreenInkOverlayWindowLike | null;
  getMainApplicationWindows: () => ReadonlyArray<{
    isDestroyed(): boolean;
    webContents: { id: number };
  }>;
  registerEscapeInterceptor?: (handler: () => boolean) => void;
  globalShortcut?: ScreenInkGlobalShortcutLike;
  platform?: NodeJS.Platform;
  isShortcutRecordingActive?: () => boolean;
  onStepTool?: (direction: "prev" | "next") => void;
  onDoubleEscape?: () => void;
  screen: ScreenInkOverlayControllerOptions["screen"] & {
    getCursorScreenPoint?: () => { x: number; y: number };
  };
  logger: ScreenInkOverlayLogger;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}) {
  let enabled = false;
  let chromeRects: ScreenInkChromeRect[] = [];
  let nativeIgnoreApplied = false;
  let pollTimer: unknown = null;
  let escapeInterceptor: (() => boolean) | null = null;
  let lastEscapeAt = 0;
  const ownedGlobalShortcuts = new Set<string>();
  const setIntervalImpl =
    input.setIntervalFn ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clearIntervalImpl =
    input.clearIntervalFn ?? ((h: unknown) => clearInterval(h as NodeJS.Timeout));

  const registerOwnedShortcut = (accelerator: string, handler: () => void): void => {
    const gs = input.globalShortcut;
    if (!gs || ownedGlobalShortcuts.has(accelerator)) return;
    try {
      // 不抢占其他模块（如 MiniSkydive）已注册的全局快捷键。
      if (gs.isRegistered(accelerator)) return;
      if (gs.register(accelerator, handler)) {
        ownedGlobalShortcuts.add(accelerator);
      }
    } catch (error) {
      input.logger.warn?.(`[screen-ink] register temp shortcut ${accelerator} failed`, error);
    }
  };

  const unregisterOwnedShortcuts = (): void => {
    const gs = input.globalShortcut;
    if (!gs || ownedGlobalShortcuts.size === 0) return;
    for (const accelerator of ownedGlobalShortcuts) {
      try {
        if (gs.isRegistered(accelerator)) gs.unregister(accelerator);
      } catch (error) {
        input.logger.warn?.(`[screen-ink] unregister temp shortcut ${accelerator} failed`, error);
      }
    }
    ownedGlobalShortcuts.clear();
  };

  const applyNativeIgnore = (ignore: boolean) => {
    if (nativeIgnoreApplied === ignore) return;
    nativeIgnoreApplied = ignore;
    const win = input.getPenWindow();
    if (!win || win.isDestroyed()) return;
    try {
      win.setIgnoreMouseEvents?.(ignore, ignore ? { forward: true } : undefined);
    } catch (error) {
      input.logger.warn?.("[screen-ink] setIgnoreMouseEvents failed", error);
    }
  };

  const pointInRect = (p: { x: number; y: number }, r: ScreenInkChromeRect): boolean =>
    p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;

  const syncCursorHit = () => {
    if (!enabled) return;
    const win = input.getPenWindow();
    if (!win || win.isDestroyed()) {
      setEnabled(false);
      return;
    }
    // bounds 左上角偏移换算为屏幕绝对 DIP 坐标（含工具栏被拖动后的偏移）
    const bounds = (
      win as unknown as { getBounds?: () => { x: number; y: number } }
    ).getBounds?.() ?? { x: 0, y: 0 };
    const point = input.screen.getCursorScreenPoint?.();
    if (!point) {
      // 无 getCursorScreenPoint 环境下（单测）默认只要非穿透命令即恢复鼠标
      applyNativeIgnore(enabled);
      return;
    }
    const overChrome = chromeRects.some((r) =>
      pointInRect(point, { ...r, x: r.x + bounds.x, y: r.y + bounds.y }),
    );
    applyNativeIgnore(!overChrome);
  };

  const setEnabled = (next: boolean) => {
    enabled = next;
    if (pollTimer !== null) {
      clearIntervalImpl(pollTimer);
      pollTimer = null;
    }
    if (next) {
      nativeIgnoreApplied = false;
      syncCursorHit();
      if (input.screen.getCursorScreenPoint) {
        applyNativeIgnore(true);
        pollTimer = setIntervalImpl(syncCursorHit, 25);
      }
      escapeInterceptor = () => {
        if (!enabled) return false;
        const now = Date.now();
        // 穿透态下双击 Esc 直接退出画笔与小浮窗（单击仅记录时间戳，不切回画笔态吞掉第二击）。
        if (now - lastEscapeAt <= SCREEN_INK_DOUBLE_ESC_MS) {
          lastEscapeAt = 0;
          input.onDoubleEscape?.();
          return true;
        }
        lastEscapeAt = now;
        return true;
      };
      input.registerEscapeInterceptor?.(escapeInterceptor);
      // 仅在鼠标穿透态临时注册未占用的 Escape 与 Ctrl+方向键（macOS 避让系统空间切换）。
      registerOwnedShortcut("Escape", () => {
        if (input.isShortcutRecordingActive?.()) return;
        escapeInterceptor?.();
      });
      if (input.platform !== "darwin" && input.onStepTool) {
        const triggerStep = (direction: "prev" | "next") => {
          if (!enabled || input.isShortcutRecordingActive?.()) return;
          input.onStepTool?.(direction);
        };
        registerOwnedShortcut("Control+Right", () => triggerStep("next"));
        registerOwnedShortcut("Control+Down", () => triggerStep("next"));
        registerOwnedShortcut("Control+Left", () => triggerStep("prev"));
        registerOwnedShortcut("Control+Up", () => triggerStep("prev"));
      }
    } else {
      chromeRects = [];
      lastEscapeAt = 0;
      applyNativeIgnore(false);
      escapeInterceptor = null;
      unregisterOwnedShortcuts();
      input.registerEscapeInterceptor?.(() => false);
    }
    const win = input.getPenWindow();
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send(InternalChannels.ScreenInkMouseModeChanged, { active: enabled });
      } catch {
        // ignore
      }
    }
  };

  return {
    setEnabled,
    isEnabled: () => enabled,
    setChromeRects: (rects: ScreenInkChromeRect[]) => {
      chromeRects = rects.filter(
        (r) =>
          Number.isFinite(r.x) &&
          Number.isFinite(r.y) &&
          Number.isFinite(r.width) &&
          Number.isFinite(r.height) &&
          r.width > 0 &&
          r.height > 0,
      );
      syncCursorHit();
    },
    dispose: () => {
      setEnabled(false);
    },
  };
}

export function registerScreenInkPassThroughIpc(
  ipcMain: IpcMain,
  input: {
    getPenWindow: () => ScreenInkOverlayWindowLike | null;
    getMainApplicationWindows: () => ReadonlyArray<{
      isDestroyed(): boolean;
      webContents: { id: number };
    }>;
    getMiniWindow?: () => ScreenInkOverlayWindowLike | null;
    logger: ScreenInkOverlayLogger;
    manager: ReturnType<typeof createScreenInkMousePassThroughManager>;
    onMouseModeSet?: (ignore: boolean) => void;
  },
): void {
  ipcMain.handle(PlatformChannels.SetScreenInkMousePassThrough, (event, rawIgnore: unknown) => {
    const win = input.getPenWindow();
    if (!win || win.isDestroyed()) return;
    const senderId = event.sender?.id;
    const isPenSender = senderId !== undefined && senderId === win.webContents.id;
    const isMainSender = input
      .getMainApplicationWindows()
      .some((mainWin) => !mainWin.isDestroyed() && mainWin.webContents.id === senderId);
    const miniWin = input.getMiniWindow?.();
    const isMiniSender = Boolean(
      miniWin && !miniWin.isDestroyed() && senderId === miniWin.webContents.id,
    );
    if (!isPenSender && !isMainSender && !isMiniSender) return;
    const ignore = rawIgnore === true;
    input.manager.setEnabled(ignore);
    input.onMouseModeSet?.(ignore);
  });

  ipcMain.handle(PlatformChannels.SetScreenInkMouseChromeRegions, (event, payload: unknown) => {
    const win = input.getPenWindow();
    if (!win || win.isDestroyed() || event.sender?.id !== win.webContents.id) return;
    const rects = (payload as { rects?: ScreenInkChromeRect[] } | null)?.rects;
    input.manager.setChromeRects(Array.isArray(rects) ? rects : []);
  });
}

export function createHandleRevealMiniWindow(
  options: Pick<ScreenInkOverlayControllerOptions, "getMainApplicationWindows">,
  logger: ScreenInkOverlayLogger,
) {
  return async (
    senderWebContentsId: number | undefined,
    opts?: RevealMiniWindowForBackgroundReplyOptions,
  ): Promise<RevealMiniWindowForBackgroundReplyResult> => {
    const mainWins = options
      .getMainApplicationWindows()
      .filter((w): w is NonNullable<typeof w> => Boolean(w) && !w.isDestroyed());
    const win =
      (senderWebContentsId !== undefined
        ? mainWins.find((w) => w.webContents.id === senderWebContentsId)
        : undefined) ?? mainWins.find((w) => w.isFocused());
    if (win && win.isVisible() && win.isFocused()) {
      return { revealed: false, reason: "main_window_foreground" };
    }
    const handler = getRevealMiniWindowForBackgroundReplyHandler();
    if (handler) {
      try {
        return await handler(opts);
      } catch (error) {
        logger.warn?.("[screen-ink] revealMiniWindowForBackgroundReply handler failed", error);
        return { revealed: false, reason: "handler_error" };
      }
    }
    return { revealed: false, reason: "mini_window_not_ready" };
  };
}
