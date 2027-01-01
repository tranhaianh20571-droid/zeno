/* eslint-disable max-lines -- 单屏画笔控制器契约、Host attachment 与冻结/穿透转换共享同一组类型边界，拆分会扩大桌面端模块依赖面。 */
import type { MessagePortLike, MessagePortPayload } from "@zcode/rpc";
/**
 * 单屏用户画笔控制器契约与 Host RPC 适配工具（工单 04 Track F）。
 * 单独拆出以遵守 max-lines ≤ 800 工程约束。
 */
import type { IpcMain } from "electron";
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
  type ScreenInkFreezeCommand,
  type ScreenInkFreezeEvent,
  type ScreenInkOverlayEvent,
  type ScreenInkSessionContext,
  type ScreenInkSendResultRequest,
  type ScreenInkTargetSession,
} from "@zcode/shared";

export type RevealMiniWindowForBackgroundReplyHandler = (
  options?: RevealMiniWindowForBackgroundReplyOptions,
) => Promise<RevealMiniWindowForBackgroundReplyResult> | RevealMiniWindowForBackgroundReplyResult;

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
  isContentProtected?(): boolean;
  setContentProtection(enable: boolean): void;
  setOpacity(opacity: number): void;
  setAlwaysOnTop(flag: boolean, level?: string, relativeLevel?: number): void;
  show(): void;
  showInactive(): void;
  focus(): void;
  blur(): void;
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
  workArea?: ScreenInkChromeRect;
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
  /** MiniSkydive 开关：未启用时画笔窗口常驻 setContentProtection(true)，避免抓屏时反复切换触发 DWM 重建闪屏。 */
  miniSkydiveEnabled?: boolean;
  cuaInkBrushColor?: string;
  cuaInkQuickColors?: string[];
  cuaInkBrushWidth?: number;
  cuaInkLegend?: string;
  cuaInkAutoClearAfterSend?: boolean;
  cuaInkMiddleClickToggle?: boolean;
  cuaInkSurfaceGeometry?: ScreenInkGeometry;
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
  readMiddleButtonDown?: () => boolean | undefined;
  readForegroundWindow?: (exclude: Buffer | undefined) => bigint | null;
  restoreForegroundWindow?: (hwnd: bigint) => void;
  openInMain?: (target: ScreenInkTargetSession) => void;
  saveGeometry?: (geometry: ScreenInkGeometry) => void;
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
  /** 可选：读取主窗口可见/最小化/聚焦/全遮挡状态（用于判定前后台画笔初始模式）。 */
  getMainWindowBackgroundState?: () => {
    visible: boolean;
    minimized?: boolean;
    focused?: boolean;
    fullyOccluded?: boolean;
  } | null;
  /** 可选：画笔窗口实际可见态切换后通知（用于主窗悬浮层可见性广播）。 */
  onVisibilityChanged?: (visible: boolean) => void;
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

export interface ScreenInkGeometry {
  x: number;
  bottom: number;
  width: number;
  drawerHeight: number;
}

export interface ScreenInkOverlayController {
  revealConversation(): Promise<OpenScreenInkOverlayResult>;
  closeForHost(id: number): void;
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

export async function resolveScreenInkShortcuts(
  getSettings: () => Promise<ScreenInkSettingsSnapshot>,
): Promise<{ screenInk: string; drawer: string; voiceCommand: string; middleClick?: boolean }> {
  const fallback = {
    screenInk: CUA_SHORTCUT_DEFAULTS.screenInk || "Alt+X",
    drawer: CUA_SHORTCUT_DEFAULTS.miniWindow,
    voiceCommand: CUA_SHORTCUT_DEFAULTS.voiceCommand || "Alt+Shift+Space",
  };
  try {
    const settings = await getSettings();
    const rawScreenInk = settings.cuaShortcuts?.screenInk?.trim() || "";
    const rawVoice = settings.cuaShortcuts?.voiceCommand?.trim() || "";
    return {
      middleClick: settings.cuaInkMiddleClickToggle !== false,
      drawer: isValidCuaGlobalShortcut(settings.cuaShortcuts?.miniWindow ?? "")
        ? settings.cuaShortcuts!.miniWindow
        : fallback.drawer,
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
  readMiddleButtonDown?: () => boolean | undefined;
  onCursorSample?: () => void;
  onMiddleClick?: (point: { x: number; y: number }) => void;
  screen: ScreenInkOverlayControllerOptions["screen"] & {
    getCursorScreenPoint?: () => { x: number; y: number };
  };
  logger: ScreenInkOverlayLogger;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}) {
  let enabled = false;
  // 点击穿透与鼠标态后台守护解耦：普通局部窗 hitTestPassThrough=false 锁定可点，
  // 仅 popup 透明安全区按 chromeRects 穿透窗内空白，后台仍采样窗外中键/前窗 HWND/双击 Esc。
  let hitTestPassThrough = false;
  let chromeRects: ScreenInkChromeRect[] = [];
  // 首次同步也显式下发原生状态，确保普通局部窗启动即锁定 setIgnoreMouseEvents(false)。
  let nativeIgnoreApplied: boolean | null = null;
  let draggingChrome = false;
  let middleClickEnabled = true;
  let middleWasDown: boolean | undefined;
  let heldForCapture = false;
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

  const pointInWindow = (
    p: { x: number; y: number },
    bounds: { x: number; y: number; width?: number; height?: number },
  ): boolean =>
    typeof bounds.width === "number" &&
    typeof bounds.height === "number" &&
    p.x >= bounds.x &&
    p.x <= bounds.x + bounds.width &&
    p.y >= bounds.y &&
    p.y <= bounds.y + bounds.height;

  const syncCursorHit = (sampleButton = false) => {
    if (!enabled || heldForCapture) return;
    const win = input.getPenWindow();
    if (!win || win.isDestroyed() || !win.isVisible()) {
      setEnabled(false);
      return;
    }
    const bounds = win.getBounds?.() ?? { x: 0, y: 0, width: 0, height: 0 };
    const point = input.screen.getCursorScreenPoint?.();
    if (hitTestPassThrough) {
      const overChrome =
        point &&
        chromeRects.some(
          (r) => pointInRect(point, { ...r, x: r.x + bounds.x, y: r.y + bounds.y }),
        );
      applyNativeIgnore(!overChrome && !draggingChrome);
    } else {
      // 普通局部窗（胶囊/抽屉）常驻可点：绝不因光标瞬间离开命中矩形而把窗口切成穿透。
      applyNativeIgnore(false);
    }
    if (sampleButton && input.platform === "win32") {
      const insideWindow = point ? pointInWindow(point, bounds) : false;
      if (point && !insideWindow) input.onCursorSample?.();
      if (point && middleClickEnabled) {
        const down = input.readMiddleButtonDown?.();
        const pressed = middleWasDown === false && down === true;
        middleWasDown = down;
        if (pressed && !insideWindow) input.onMiddleClick?.(point);
      }
    }
  };

  const setEnabled = (next: boolean, notify = true) => {
    const win = input.getPenWindow();
    enabled = next && Boolean(win && !win.isDestroyed() && win.isVisible());
    middleWasDown = undefined;
    heldForCapture = false;
    if (pollTimer !== null) {
      clearIntervalImpl(pollTimer);
      pollTimer = null;
    }
    if (enabled) {
      syncCursorHit();
      if (input.screen.getCursorScreenPoint) {
        pollTimer = setIntervalImpl(() => syncCursorHit(true), 25);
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
      draggingChrome = false;
      lastEscapeAt = 0;
      applyNativeIgnore(false);
      escapeInterceptor = null;
      unregisterOwnedShortcuts();
      input.registerEscapeInterceptor?.(() => false);
    }
    if (notify && win && !win.isDestroyed()) {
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
    setMiddleClickEnabled: (next: boolean) => {
      if (next === middleClickEnabled) return;
      middleClickEnabled = next;
      middleWasDown = undefined;
    },
    setHitTestPassThrough: (active: boolean) => {
      if (hitTestPassThrough === active) return;
      hitTestPassThrough = active;
      if (!hitTestPassThrough) draggingChrome = false;
      syncCursorHit();
    },
    isHitTestPassThrough: () => hitTestPassThrough,
    holdForCapture: (hold: boolean) => {
      if (heldForCapture === (hold && enabled)) return;
      heldForCapture = hold && enabled;
      // 抓屏与等待 painted 期间临时穿透免误点；painted 后由 setEnabled(false)/syncCursorHit 恢复。
      if (heldForCapture) applyNativeIgnore(true);
      else syncCursorHit();
    },
    setDraggingChrome: (dragging: boolean) => {
      draggingChrome = dragging;
      syncCursorHit();
    },
    clearChromeRects: () => {
      chromeRects = [];
      syncCursorHit();
    },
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
      hitTestPassThrough = false;
      draggingChrome = false;
      chromeRects = [];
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
    logger: ScreenInkOverlayLogger;
    manager: ReturnType<typeof createScreenInkMousePassThroughManager>;
    onMouseModeSet?: (ignore: boolean) => void;
    willSetMouseMode?: (ignore: boolean) => boolean;
    /** 拒绝模式切换时回发的权威鼠标态（true=鼠标态，false=画笔态），用于纠正 Renderer 乐观切换。 */
    getAuthoritativeMouseMode?: () => boolean;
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
    if (!isPenSender && !isMainSender) return;
    const ignore = rawIgnore === true;
    if (input.willSetMouseMode?.(ignore) === false) {
      // 根因：Renderer 乐观切换工具态后若被 Main 拒绝且无回执，会出现画笔/鼠标状态劈叉；
      // 修复：立即回发 Main 权威模式事件，强制 Renderer 回到 !drawing 对应的真实状态。
      try {
        win.webContents.send(InternalChannels.ScreenInkMouseModeChanged, {
          active: input.getAuthoritativeMouseMode?.() ?? input.manager.isEnabled(),
        });
      } catch {
        // ignore
      }
      return;
    }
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

/** 在途帧只持有到投递；进画笔须等匹配的画布回执，关闭/解冻立即作废。 */
export function createScreenInkFreezeTransition(input: {
  getWindow(): ScreenInkOverlayWindowLike | null;
  onSettled(ok: boolean, enter: boolean, cursor?: { x: number; y: number }): void;
  capture(): Promise<{ ok: boolean; dataBase64?: string }>;
  prepareSurface(id: number): Promise<boolean>;
  holdMouse(hold: boolean): void;
  logger: ScreenInkOverlayLogger;
}) {
  let ready = false;
  let sequence = 0;
  let current: {
    id: number;
    enter: boolean;
    cursor?: { x: number; y: number };
    delivered: boolean;
    installed: boolean;
  } | null = null;
  let queued: Extract<ScreenInkFreezeEvent, { kind: "frame" }> | null = null;
  const send = (event: ScreenInkFreezeEvent) => {
    const win = input.getWindow();
    if (!win) return false;
    try {
      win.webContents.send(InternalChannels.ScreenInkFreezeChanged, event);
      return true;
    } catch (error) {
      input.logger.debug?.("[screen-ink] publish freeze event failed", error);
      return false;
    }
  };
  const deliver = () => {
    if (!ready || !queued || !current) return;
    const frame = queued;
    queued = null;
    current.delivered = true;
    if (!send(frame)) clear();
  };
  const clear = () => {
    if (!current) return;
    const delivered = current.delivered;
    current = null;
    queued = null;
    if (ready && delivered) send({ kind: "clear" });
    input.holdMouse(false);
  };
  const start = async (enter: boolean, cursor?: { x: number; y: number }) => {
    if (current) return;
    const id = ++sequence;
    current = { id, enter, cursor, delivered: false, installed: false };
    if (enter) input.holdMouse(true);
    try {
      const shot = await input.capture();
      if (current?.id !== id) return;
      if (!shot.ok || !shot.dataBase64 || !(await input.prepareSurface(id))) {
        if (current?.id === id) clear();
        return;
      }
      if (current?.id !== id) return;
      queued = { kind: "frame", id, dataBase64: shot.dataBase64 };
      deliver();
    } catch (error) {
      if (current?.id === id) clear();
      input.logger.warn?.("[screen-ink] transition to frozen canvas failed", error);
    }
  };
  const acknowledge = (command: Extract<ScreenInkFreezeCommand, { kind: "painted" }>) => {
    if (!current || current.id !== command.id || current.installed || !current.delivered) return;
    const { enter, cursor } = current;
    if (command.ok) current.installed = true;
    else clear();
    input.onSettled(command.ok, enter, cursor);
  };
  return {
    start,
    getId: () => current?.id,
    isPending: () => current !== null && !current.installed,
    clear,
    resetRenderer() {
      clear();
      ready = false;
    },
    registerIpc(
      ipcMain: IpcMain,
      isSender: (event: unknown) => boolean,
      requestFreeze: () => void,
    ) {
      ipcMain.handle(InternalChannels.ScreenInkFreezeCommand, (event, raw: unknown) => {
        if (!isSender(event) || !raw || typeof raw !== "object") return;
        const command = raw as ScreenInkFreezeCommand;
        switch (command.kind) {
          case "ready":
            ready = true;
            deliver();
            break;
          case "freeze":
            requestFreeze();
            break;
          case "live":
            clear();
            break;
          case "painted":
            if (Number.isSafeInteger(command.id) && typeof command.ok === "boolean")
              acknowledge(command);
            break;
        }
      });
    },
  };
}

/** 校验画笔合图投递 IPC 载荷（纯函数，与 screenInkOverlay.ts 共享）。 */
export function isValidScreenInkSubmitCompositeRequest(
  raw: unknown,
): raw is ScreenInkSendResultRequest {
  const req = raw as ScreenInkSendResultRequest | null;
  if (!req || typeof req.sessionId !== "string") return false;
  if (req.target !== "current-chat" && req.target !== "correct-cua-task") return false;
  if (req.kind === "text") {
    // 纯文字暂存请求不携带合图与 `<screen_annotation>`。
    return typeof req.instruction === "string" || typeof req.payloadText === "string";
  }
  return typeof req.dataBase64 === "string";
}

/** 校验画笔实时帧 IPC 载荷（纯函数，与 screenInkOverlay.ts 共享）。 */
export function isValidScreenInkLiveFrameRequest(raw: unknown): raw is ScreenInkLiveFrameRequest {
  const req = raw as ScreenInkLiveFrameRequest | null;
  return Boolean(
    req &&
    typeof req.sessionId === "string" &&
    typeof req.inkRevision === "number" &&
    typeof req.dataBase64 === "string" &&
    typeof req.annotationBlock === "string" &&
    (req.mime === "image/jpeg" || req.mime === "image/png"),
  );
}
