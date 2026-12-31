/**
 * 后台小浮窗纯窗口控制器（Track G，工单 05 §1 / Spec §2.7）。
 *
 * 单一所有者：本控制器拥有小浮窗实例生命周期、置顶图钉、全局快捷键、几何防抖持久化与 Host attachment 句柄。
 * 约束：
 * - 不 import electron 运行时、不 import main/index.ts、绝不 spawn 第二个 Local Host / CLI 进程；
 * - 不拥有会话/任务业务状态：会话投影仍归主窗口 Host，小浮窗仅通过 attachToHost 挂载为第二个 attachment；
 * - 收回只来自全局快捷键、关闭按钮或显式 expandToMain / hide()；blur 绝不隐藏窗口；
 * - showInactive 只用于后台画笔提问回复（不抢焦点、不唤起主窗口）。
 */
import { randomUUID } from "node:crypto";
import {
  CUA_MINI_WINDOW_MIN_HEIGHT,
  CUA_MINI_WINDOW_MIN_WIDTH,
  CUA_SHORTCUT_DEFAULTS,
  type CuaMiniWindowGeometry,
} from "@zcode/shared";
import {
  MINI_WINDOW_GEOMETRY_DEBOUNCE_MS,
  clampMiniWindowBounds,
  resolveInitialMiniWindowBounds,
  resolveMiniWindowWorkArea,
  shouldRevealMiniWindowForBackgroundReply,
} from "./zcodeMiniWindowGeometry.js";
import { MiniWindowShortcutManager } from "./zcodeMiniWindowShortcut.js";
import type {
  MiniWindowHostAttachmentHandle,
  MiniWindowLogger,
  MiniWindowRendererTarget,
  ZCodeMiniWindowController,
  ZCodeMiniWindowControllerOptions,
  ZCodeMiniWindowShortcutUpdateResult,
  ZCodeMiniWindowStateSnapshot,
  MiniWindowWindowLike,
} from "./zcodeMiniWindowTypes.js";
import { buildMiniWindowBrowserWindowOptions } from "./zcodeMiniWindowWindowOptions.js";

function defaultCreateAttachmentId(): string {
  return `mini-window-${randomUUID()}`;
}

function defaultCreateTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, ms);
  timer.unref?.();
  return timer;
}

export function createZCodeMiniWindowController(
  options: ZCodeMiniWindowControllerOptions,
): ZCodeMiniWindowController {
  return new MiniWindowControllerImpl(options);
}

class MiniWindowControllerImpl implements ZCodeMiniWindowController {
  private readonly options: ZCodeMiniWindowControllerOptions;
  private readonly logger: MiniWindowLogger;
  private readonly setTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly geometryDebounceMs: number;
  private readonly createAttachmentId: () => string;
  private readonly shortcut: MiniWindowShortcutManager;

  private windowInstance: MiniWindowWindowLike | null = null;
  private attachment: MiniWindowHostAttachmentHandle | null = null;
  private attachInFlight: Promise<MiniWindowHostAttachmentHandle | null> | null = null;
  private initInFlight: Promise<ZCodeMiniWindowStateSnapshot> | null = null;
  private initialized = false;

  private pinned: boolean;
  private enabled = true;
  private elevatedForScreenInk = false;
  private fullViewAutoReveal: { mainChatOccludedByFullView: boolean; hasRunningSessions: boolean } | null = null;
  private dismissedInFullView = false;

  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistQueue: Promise<void> = Promise.resolve();
  private pendingGeometry: CuaMiniWindowGeometry | null = null;
  private lastSavedGeometry: CuaMiniWindowGeometry | null = null;
  private savedGeometrySeed: Partial<CuaMiniWindowGeometry> | null = null;
  private logicalSize: { width: number; height: number } | null = null;
  private ignoreDragResizeUntil = 0;
  private dragAnchor: {
    bounds: { x: number; y: number; width: number; height: number };
    size: { width: number; height: number };
    cursor: { x: number; y: number } | null;
  } | null = null;

  private mainWindowClosed = false;
  private disposed = false;
  private forceClosing = false;
  private cleanupWindowListeners: (() => void) | null = null;
  private cleanupScreenListeners: (() => void) | null = null;

  constructor(options: ZCodeMiniWindowControllerOptions) {
    this.options = options;
    this.logger = options.logger ?? {};
    this.setTimer = options.setTimer ?? defaultCreateTimer;
    this.clearTimer =
      options.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
    this.geometryDebounceMs = options.geometryDebounceMs ?? MINI_WINDOW_GEOMETRY_DEBOUNCE_MS;
    this.createAttachmentId = options.createAttachmentId ?? defaultCreateAttachmentId;
    this.pinned = options.initialPinned ?? true;
    this.shortcut = new MiniWindowShortcutManager(
      {
        globalShortcut: options.globalShortcut,
        onTrigger: () => this.handleShortcutTrigger(),
        onConflict: (info) => options.onShortcutConflict?.(info),
        ...(options.persistence.saveShortcut
          ? { saveShortcut: (accelerator: string) => options.persistence.saveShortcut!(accelerator) }
          : {}),
        logger: this.logger,
      },
      options.shortcutAccelerator?.trim() || CUA_SHORTCUT_DEFAULTS.miniWindow,
    );
  }

  private handleShortcutTrigger(): void {
    const win = this.getWindow();
    const isShown =
      win != null && win.isVisible() && !(win.isMinimized?.() ?? false);
    this.options.onShortcutTriggered?.(isShown ? "hide" : "show");
    if (isShown) this.hide();
    else void this.show();
  }

  async initialize(): Promise<ZCodeMiniWindowStateSnapshot> {
    if (this.disposed) return this.getState();
    if (this.initialized) return this.getState();
    if (!this.initInFlight) {
      this.initInFlight = this.doInitialize().finally(() => {
        this.initInFlight = null;
      });
    }
    return this.initInFlight;
  }

  private async doInitialize(): Promise<ZCodeMiniWindowStateSnapshot> {
    let persisted: Awaited<ReturnType<typeof this.options.persistence.load>> | undefined;
    try {
      persisted = await this.options.persistence.load();
    } catch (error) {
      this.logger.warn?.("[mini-window] failed to load persisted geometry, using defaults", error);
    }
    if (this.disposed) return this.getState();

    this.initialized = true;
    if (persisted?.enabled === false) this.enabled = false;
    this.shortcut.initializeFromSettings(persisted?.shortcutAccelerator);
    const savedPinned = persisted?.cuaMiniWindowGeometry?.pinned;
    if (typeof savedPinned === "boolean") this.pinned = savedPinned;
    this.savedGeometrySeed = persisted?.cuaMiniWindowGeometry ?? null;
    this.lastSavedGeometry = this.toCompleteGeometry(this.savedGeometrySeed);

    this.bindScreenListeners();
    if (this.enabled) this.shortcut.enable();
    return this.getState();
  }

  private toCompleteGeometry(
    seed: Partial<CuaMiniWindowGeometry> | null,
  ): CuaMiniWindowGeometry | null {
    if (
      seed &&
      typeof seed.x === "number" &&
      Number.isFinite(seed.x) &&
      typeof seed.y === "number" &&
      Number.isFinite(seed.y) &&
      typeof seed.width === "number" &&
      Number.isFinite(seed.width) &&
      typeof seed.height === "number" &&
      Number.isFinite(seed.height)
    ) {
      return {
        x: Math.round(seed.x),
        y: Math.round(seed.y),
        width: Math.max(CUA_MINI_WINDOW_MIN_WIDTH, Math.round(seed.width)),
        height: Math.max(CUA_MINI_WINDOW_MIN_HEIGHT, Math.round(seed.height)),
        pinned: typeof seed.pinned === "boolean" ? seed.pinned : this.pinned,
      };
    }
    return null;
  }

  getState(): ZCodeMiniWindowStateSnapshot {
    const win = this.windowInstance;
    const alive = win != null && !win.isDestroyed();
    const shortcutState = this.shortcut.getSnapshot();
    return {
      created: alive,
      visible: alive && win.isVisible(),
      pinned: this.pinned,
      enabled: this.enabled,
      shortcutAccelerator: shortcutState.accelerator,
      shortcutRegistered: shortcutState.registered,
      shortcutConflict: shortcutState.conflict,
      attachmentId: this.attachment?.attachmentId ?? null,
      attached: this.attachment != null,
      mainWindowClosed: this.mainWindowClosed,
      disposed: this.disposed,
      bounds: alive ? { ...win.getBounds() } : null,
    };
  }

  isWindow(candidate: unknown): boolean {
    return this.windowInstance !== null && candidate === this.windowInstance;
  }

  ownsWebContents(webContentsId: number): boolean {
    const win = this.getWindow();
    return win != null && win.webContents.id === webContentsId;
  }

  getWindow(): MiniWindowWindowLike | null {
    const win = this.windowInstance;
    return win && !win.isDestroyed() ? win : null;
  }

  getNativeWindowHandle(): Buffer | null {
    return this.getWindow()?.getNativeWindowHandle?.() ?? null;
  }

  private ensureWindow(): MiniWindowWindowLike | null {
    if (this.disposed) return null;
    const existing = this.getWindow();
    if (existing) return existing;
    this.cleanupWindowListeners?.();
    this.cleanupWindowListeners = null;

    const workArea = this.options.screen.getPrimaryDisplay().workArea;
    const bounds = resolveInitialMiniWindowBounds(workArea, this.savedGeometrySeed);
    const win = this.options.createWindow(
      buildMiniWindowBrowserWindowOptions({
        bounds,
        pinned: this.pinned,
        preloadPath: this.options.preloadPath,
        backgroundColor: this.options.backgroundColor,
        title: this.options.title,
      }),
    );
    win.setMinimumSize?.(CUA_MINI_WINDOW_MIN_WIDTH, CUA_MINI_WINDOW_MIN_HEIGHT);
    win.setAlwaysOnTop(this.pinned);
    this.windowInstance = win;
    this.logicalSize = { width: bounds.width, height: bounds.height };

    const onClose = ((event: { preventDefault(): void }) => {
      // 关闭按钮拦截为 hide()，不销毁实例、不断 attachment；
      // 只有主窗关闭或应用 dispose 走 forceClosing → 真正关闭并 detach。
      if (this.forceClosing || this.disposed || this.mainWindowClosed) return;
      event.preventDefault();
      this.hide();
    }) as (...args: never[]) => void;
    const onMove = (() => {
      this.schedulePersistGeometry();
    }) as (...args: never[]) => void;
    const onResize = (() => {
      if (!this.dragAnchor && Date.now() >= this.ignoreDragResizeUntil) {
        const current = win.getBounds();
        this.logicalSize = { width: current.width, height: current.height };
      }
      this.schedulePersistGeometry();
    }) as (...args: never[]) => void;
    const onClosed = (() => {
      this.handleWindowClosed(win);
    }) as (...args: never[]) => void;

    // 刻意不监听 blur 做隐藏/取消置顶：pin=true 始终置顶；pin=false 由系统自然沉底、不隐藏。
    win.on("close", onClose);
    win.on("move", onMove);
    win.on("resize", onResize);
    win.on("closed", onClosed);

    this.cleanupWindowListeners = () => {
      win.removeListener?.("close", onClose);
      win.removeListener?.("move", onMove);
      win.removeListener?.("resize", onResize);
      win.removeListener?.("closed", onClosed);
    };

    this.loadRenderer(win);
    this.options.onWindowCreated?.(win);
    return win;
  }

  private loadRenderer(win: MiniWindowWindowLike): void {
    try {
      const configured = this.options.rendererTarget;
      const target: MiniWindowRendererTarget =
        typeof configured === "function" ? configured() : (configured ?? {});
      const reportError = (error: unknown) =>
        this.logger.error?.("[mini-window] failed to load renderer content", error);
      if (this.options.loadContent) {
        void Promise.resolve(this.options.loadContent(win)).catch(reportError);
      } else if (target.filePath && win.loadFile) {
        void Promise.resolve(
          win.loadFile(target.filePath, target.query ? { query: target.query } : undefined),
        ).catch(reportError);
      } else if (target.url && win.loadURL) {
        void Promise.resolve(win.loadURL(target.url)).catch(reportError);
      } else {
        this.logger.warn?.("[mini-window] no renderer target configured; window left blank");
      }
    } catch (error) {
      this.logger.error?.("[mini-window] failed to load renderer content", error);
    }
  }

  private handleWindowClosed(win: MiniWindowWindowLike): void {
    if (this.windowInstance !== win) return;
    this.cleanupWindowListeners?.();
    this.cleanupWindowListeners = null;
    this.windowInstance = null;
    this.detachHostAttachment();
    this.notifyVisibility(false);
  }

  private async ensureHostAttachment(): Promise<MiniWindowHostAttachmentHandle | null> {
    if (this.disposed || this.mainWindowClosed) return null;
    const win = this.getWindow();
    if (!win) return null;
    if (this.attachment) return this.attachment;
    if (this.attachInFlight) return this.attachInFlight;

    const attachmentId = this.createAttachmentId();
    const pending = Promise.resolve(
      this.options.attachToHost({
        attachmentId,
        requestId: `${attachmentId}-request`,
        clientMode: "desktop-continuous",
        scope: { kind: "local" },
        webContents: win.webContents,
      }),
    )
      .then(async (handle) => {
        if (this.attachInFlight !== pending) {
          // 已被 dispose / reattach 取代的陈旧 attach：立即释放，绝不残留第二个 attachment。
          await this.safeDetachHandle(handle, "stale-attach");
          return null;
        }
        if (this.disposed || this.mainWindowClosed || win.isDestroyed() || this.getWindow() !== win) {
          await this.safeDetachHandle(handle, "window-gone");
          return null;
        }
        const previous = this.attachment;
        this.attachment = handle;
        if (previous && previous.attachmentId !== handle.attachmentId) {
          await this.safeDetachHandle(previous, "superseded");
        }
        return handle;
      })
      .catch((error: unknown) => {
        if (this.attachInFlight === pending) {
          this.logger.warn?.("[mini-window] attachToHost failed", error);
        }
        return null;
      });

    this.attachInFlight = pending;
    void pending.finally(() => {
      if (this.attachInFlight === pending) this.attachInFlight = null;
    });
    return pending;
  }

  private async safeDetachHandle(
    handle: MiniWindowHostAttachmentHandle,
    reason: string,
  ): Promise<void> {
    try {
      await handle.detach();
    } catch (error) {
      this.logger.warn?.(`[mini-window] detach failed (${reason})`, error);
    }
  }

  private detachHostAttachment(): void {
    const current = this.attachment;
    this.attachment = null;
    if (!current) return;
    void this.safeDetachHandle(current, "detach");
  }

  async show(): Promise<void> {
    await this.initialize();
    if (this.disposed || this.mainWindowClosed || !this.enabled) return;
    const win = this.ensureWindow();
    if (!win) return;
    // 显示前先夹紧到 workArea，再 show/focus；绝不触碰主窗口的 show/focus。
    this.clampWindowToWorkArea(win);
    this.applyWindowTopLevel(win);
    const wasVisible = win.isVisible() && !win.isMinimized?.();
    if (win.isMinimized?.()) win.restore?.();
    win.show();
    win.focus();
    if (!wasVisible) this.notifyVisibility(true);
    await this.ensureHostAttachment();
  }

  private applyWindowTopLevel(win: MiniWindowWindowLike): void {
    if (this.elevatedForScreenInk) {
      // 原因：画笔窗口位于 screen-saver (relativeLevel=0)，小浮窗抬高一级确保后台点击画笔也不压住小浮窗。
      win.setAlwaysOnTop(true, "screen-saver", 1);
      return;
    }
    if (this.pinned) {
      win.setAlwaysOnTop(true, "floating");
    } else {
      win.setAlwaysOnTop(false, "normal");
    }
  }

  showInactive(): void {
    if (this.disposed || this.mainWindowClosed || !this.enabled) return;
    // 首次显示必须等 persistence.load() 读完记忆几何（否则首次后台画笔回复会落在默认位置而非记忆位置）；
    // 初始化完成后的后续调用走纯同步 0ms 路径。
    if (!this.initialized) {
      void this.initialize().then(() => this.showInactive());
      return;
    }
    const win = this.ensureWindow();
    if (!win) return;
    this.clampWindowToWorkArea(win);
    this.applyWindowTopLevel(win);
    const wasVisible = win.isVisible() && !win.isMinimized?.();
    if (win.isMinimized?.()) win.restore?.();
    // showInactive 不抢焦点：后台画笔提问回复时只把回复展示在记忆位置。
    win.showInactive();
    if (!wasVisible) this.notifyVisibility(true);
    void this.ensureHostAttachment();
  }

  revealForBackgroundScreenInk(): boolean {
    if (this.disposed || this.mainWindowClosed || !this.enabled) return false;
    this.elevatedForScreenInk = true;
    const existing = this.getWindow();
    if (existing && existing.isVisible() && !(existing.isMinimized?.() ?? false)) {
      this.applyWindowTopLevel(existing);
      existing.showInactive();
      existing.moveTop?.();
      this.logger.info?.("[mini-window] revealed existing window for background screen-ink");
      return true;
    }
    this.logger.info?.("[mini-window] showing inactive window for background screen-ink");
    this.showInactive();
    return true;
  }

  setElevatedForScreenInk(elevated: boolean): void {
    this.elevatedForScreenInk = elevated;
    const win = this.getWindow();
    if (!win) return;
    this.applyWindowTopLevel(win);
    if (elevated && win.isVisible()) win.moveTop?.();
  }

  hide(options?: { automatic?: boolean }): void {
    this.dragAnchor = null;
    const win = this.getWindow();
    if (!win || !win.isVisible()) return;
    // 同一次全视图遮挡内，手动收回后不能被 Host 计数刷新再次唤出。
    if (!options?.automatic && this.fullViewAutoReveal?.mainChatOccludedByFullView) {
      this.dismissedInFullView = true;
    }
    win.hide();
    this.notifyVisibility(false);
  }

  drag(input: { phase: "start" | "move" | "end"; dx?: number; dy?: number }): void {
    const win = this.getWindow();
    if (!win || this.disposed) {
      this.dragAnchor = null;
      return;
    }
    if (input.phase === "start") {
      const current = win.getBounds();
      // 实测 Electron 44.7.0 在 Windows 非整数缩放（如 150% / 2.115x）下：
      // setPosition() 会使 thickFrame 无边框窗 20 帧暴涨 +30x+28px；
      // 仅固定传同一逻辑 size 的 setBounds() 可在 10 轮 200 次移动后保持 0 累积漂移。
      const size = this.logicalSize
        ? { ...this.logicalSize }
        : { width: current.width, height: current.height };
      this.logicalSize = size;
      this.dragAnchor = {
        bounds: { ...current },
        size,
        cursor: this.options.screen.getCursorScreenPoint?.() ?? null,
      };
      return;
    }
    if (input.phase === "end") {
      const anchor = this.dragAnchor;
      this.dragAnchor = null;
      this.ignoreDragResizeUntil = Date.now() + 150;
      if (anchor) {
        const current = win.getBounds();
        win.setBounds({
          x: current.x,
          y: current.y,
          width: anchor.size.width,
          height: anchor.size.height,
        });
      }
      this.schedulePersistGeometry();
      return;
    }
    if (!this.dragAnchor) {
      const current = win.getBounds();
      const size = this.logicalSize
        ? { ...this.logicalSize }
        : { width: current.width, height: current.height };
      this.logicalSize = size;
      this.dragAnchor = {
        bounds: { ...current },
        size,
        cursor: this.options.screen.getCursorScreenPoint?.() ?? null,
      };
    }
    const currentCursor =
      this.dragAnchor.cursor && this.options.screen.getCursorScreenPoint
        ? this.options.screen.getCursorScreenPoint()
        : null;
    const rawDx =
      currentCursor && this.dragAnchor.cursor
        ? currentCursor.x - this.dragAnchor.cursor.x
        : (input.dx ?? 0);
    const rawDy =
      currentCursor && this.dragAnchor.cursor
        ? currentCursor.y - this.dragAnchor.cursor.y
        : (input.dy ?? 0);
    if (!Number.isFinite(rawDx) || !Number.isFinite(rawDy)) return;
    const nextX = Math.round(this.dragAnchor.bounds.x + rawDx);
    const nextY = Math.round(this.dragAnchor.bounds.y + rawDy);
    this.ignoreDragResizeUntil = Date.now() + 150;
    win.setBounds({
      x: nextX,
      y: nextY,
      width: this.dragAnchor.size.width,
      height: this.dragAnchor.size.height,
    });
  }

  toggle(): void {
    if (this.disposed || this.mainWindowClosed || !this.enabled) return;
    this.handleShortcutTrigger();
  }

  setPinned(pinned: boolean): void {
    this.pinned = pinned;
    const win = this.getWindow();
    if (win) this.applyWindowTopLevel(win);
    this.schedulePersistGeometry();
  }

  togglePinned(): void {
    this.setPinned(!this.pinned);
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (enabled) {
      this.shortcut.enable();
      this.maybeRevealForFullView();
    } else this.shortcut.disable();
  }

  async expandToMain(input?: {
    sessionId?: string;
    workspacePath?: string;
    workspaceIdentity?: string;
  }): Promise<void> {
    if (this.disposed) return;
    const context: {
      sessionId?: string;
      workspacePath?: string;
      workspaceIdentity?: string;
      pinned: boolean;
    } = { pinned: this.pinned };
    if (input?.sessionId !== undefined) context.sessionId = input.sessionId;
    if (input?.workspacePath !== undefined) context.workspacePath = input.workspacePath;
    if (input?.workspaceIdentity !== undefined) {
      context.workspaceIdentity = input.workspaceIdentity;
    }
    try {
      await this.options.onExpandToMain?.(context);
    } finally {
      this.hide();
    }
  }

  updateFullViewAutoReveal(input: { mainChatOccludedByFullView: boolean; hasRunningSessions: boolean }): void {
    if (!input.mainChatOccludedByFullView) this.dismissedInFullView = false;
    this.fullViewAutoReveal = input;
    this.maybeRevealForFullView();
  }

  private maybeRevealForFullView(): void {
    if (
      !this.enabled || this.disposed || this.mainWindowClosed || this.dismissedInFullView ||
      !this.fullViewAutoReveal?.mainChatOccludedByFullView || !this.fullViewAutoReveal.hasRunningSessions ||
      this.getState().visible
    ) return;
    // 异步读取几何和开关后重新核对条件；期间离开全视图不能迟到唤出。
    if (!this.initialized) {
      void this.initialize().then(() => this.maybeRevealForFullView());
      return;
    }
    this.showInactive();
  }

  revealForBackgroundReply(context?: {
    mainWindowVisible?: boolean;
    mainWindowMinimized?: boolean;
    mainChatOccludedByFullView?: boolean;
  }): void {
    if (this.disposed || this.mainWindowClosed || !this.enabled) return;
    let mainWindowVisible: boolean;
    let mainWindowMinimized: boolean | undefined;
    let mainChatOccludedByFullView = context?.mainChatOccludedByFullView;
    if (context && typeof context.mainWindowVisible === "boolean") {
      mainWindowVisible = context.mainWindowVisible;
      mainWindowMinimized = context.mainWindowMinimized;
    } else {
      const probed = this.options.getMainWindowState?.();
      mainWindowVisible = probed?.visible ?? false;
      mainWindowMinimized = probed?.minimized;
      mainChatOccludedByFullView ??= probed?.mainChatOccludedByFullView;
    }
    if (
      !shouldRevealMiniWindowForBackgroundReply({
        mainWindowVisible,
        mainWindowMinimized,
        mainChatOccludedByFullView,
      })
    ) {
      return;
    }
    this.showInactive();
  }

  private schedulePersistGeometry(): void {
    if (this.disposed) return;
    const win = this.getWindow();
    if (win) {
      const bounds = win.getBounds();
      const width = this.logicalSize?.width ?? bounds.width;
      const height = this.logicalSize?.height ?? bounds.height;
      this.pendingGeometry = {
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(width),
        height: Math.round(height),
        pinned: this.pinned,
      };
    } else {
      // 窗口尚未创建时只更新 pinned，绝不把未持久化的位置覆盖成 (0,0)。
      const seed = this.lastSavedGeometry ?? this.toCompleteGeometry(this.savedGeometrySeed);
      if (!seed) return;
      this.pendingGeometry = { ...seed, pinned: this.pinned };
    }
    if (this.persistTimer !== null) this.clearTimer(this.persistTimer);
    this.persistTimer = this.setTimer(() => {
      this.persistTimer = null;
      if (this.disposed) return;
      this.enqueuePersistPending();
    }, this.geometryDebounceMs);
  }

  private enqueuePersistPending(): Promise<void> {
    const pending = this.pendingGeometry;
    this.pendingGeometry = null;
    if (!pending) return this.persistQueue;
    const last = this.lastSavedGeometry;
    if (
      last &&
      last.x === pending.x &&
      last.y === pending.y &&
      last.width === pending.width &&
      last.height === pending.height &&
      last.pinned === pending.pinned
    ) {
      return this.persistQueue;
    }
    const geometry: CuaMiniWindowGeometry = { ...pending };
    this.lastSavedGeometry = geometry;
    this.persistQueue = this.persistQueue
      .then(() => this.options.persistence.save({ cuaMiniWindowGeometry: geometry }))
      .then(() => undefined)
      .catch((error: unknown) => {
        this.logger.warn?.("[mini-window] failed to persist mini window geometry", error);
      });
    return this.persistQueue;
  }

  async flushPendingPersistence(): Promise<void> {
    if (this.persistTimer !== null) {
      this.clearTimer(this.persistTimer);
      this.persistTimer = null;
    }
    await this.enqueuePersistPending();
    await this.persistQueue;
  }

  private bindScreenListeners(): void {
    if (!this.options.screen.on || this.cleanupScreenListeners) return;
    const onDisplayChanged = () => {
      this.handleDisplayMetricsChanged();
    };
    this.options.screen.on("display-metrics-changed", onDisplayChanged);
    this.options.screen.on("display-removed", onDisplayChanged);
    this.cleanupScreenListeners = () => {
      this.options.screen.removeListener?.("display-metrics-changed", onDisplayChanged);
      this.options.screen.removeListener?.("display-removed", onDisplayChanged);
    };
  }

  handleDisplayMetricsChanged(): void {
    const win = this.getWindow();
    if (!win) return;
    if (this.clampWindowToWorkArea(win)) this.schedulePersistGeometry();
  }

  private clampWindowToWorkArea(win: MiniWindowWindowLike): boolean {
    const bounds = win.getBounds();
    const workArea = resolveMiniWindowWorkArea(
      bounds,
      this.options.screen.getAllDisplays(),
      this.options.screen.getPrimaryDisplay().workArea,
      this.options.screen.getDisplayNearestPoint
        ? (point) => this.options.screen.getDisplayNearestPoint!(point)
        : undefined,
    );
    const clamped = clampMiniWindowBounds(bounds, workArea);
    const changed =
      clamped.x !== Math.round(bounds.x) ||
      clamped.y !== Math.round(bounds.y) ||
      clamped.width !== Math.round(bounds.width) ||
      clamped.height !== Math.round(bounds.height);
    if (changed) win.setBounds(clamped);
    return changed;
  }

  async setShortcutAccelerator(
    accelerator: string,
  ): Promise<ZCodeMiniWindowShortcutUpdateResult> {
    await this.initialize();
    return this.shortcut.setAccelerator(accelerator);
  }

  notifyMainWindowClosed(): void {
    if (this.mainWindowClosed || this.disposed) return;
    this.mainWindowClosed = true;
    // 顺序契约：先 detach Host attachment（避免窗口销毁期间 RPC 还在投递），再销毁小浮窗。
    this.detachHostAttachment();
    this.forceClosing = true;
    try {
      const win = this.windowInstance;
      if (win && !win.isDestroyed()) {
        win.close();
        if (!win.isDestroyed()) win.destroy();
      }
    } finally {
      this.forceClosing = false;
      this.windowInstance = null;
      this.cleanupWindowListeners?.();
      this.cleanupWindowListeners = null;
    }
    this.notifyVisibility(false);
  }

  notifyMainWindowBackgroundState(): void {
    // 主窗最小化/隐藏/reload 时 Host 存活：保持 attachment 与小浮窗实例不动。
  }

  async reattachToHost(): Promise<void> {
    if (this.disposed || this.mainWindowClosed) return;
    this.detachHostAttachment();
    if (this.attachInFlight) {
      await this.attachInFlight.catch(() => null);
    }
    if (this.getWindow()) {
      await this.ensureHostAttachment();
    }
  }

  private notifyVisibility(visible: boolean): void {
    this.options.onVisibilityChanged?.(visible);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    await this.flushPendingPersistence().catch(() => undefined);
    this.disposed = true;
    this.enabled = false;
    if (this.persistTimer !== null) {
      this.clearTimer(this.persistTimer);
      this.persistTimer = null;
    }
    this.shortcut.dispose();
    this.cleanupScreenListeners?.();
    this.cleanupScreenListeners = null;

    this.detachHostAttachment();
    if (this.attachInFlight) {
      await this.attachInFlight.catch(() => null);
      this.attachment = null;
    }

    this.forceClosing = true;
    try {
      const win = this.windowInstance;
      if (win && !win.isDestroyed()) {
        win.close();
        if (!win.isDestroyed()) win.destroy();
      }
    } finally {
      this.forceClosing = false;
      this.windowInstance = null;
      this.cleanupWindowListeners?.();
      this.cleanupWindowListeners = null;
    }
  }
}
