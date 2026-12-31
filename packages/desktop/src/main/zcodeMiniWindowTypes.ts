/**
 * 后台小浮窗公开类型契约（Track G）。实现见 zcodeMiniWindowController.ts。
 */
import type { CuaMiniWindowGeometry } from "@zcode/shared";
import type { MiniWindowDisplayLike, MiniWindowRectangle } from "./zcodeMiniWindowGeometry.js";

export interface MiniWindowWebContentsLike {
  readonly id: number;
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
  isDestroyed?(): boolean;
}

export interface MiniWindowBrowserWindowOptions {
  readonly width: number;
  readonly height: number;
  readonly x?: number;
  readonly y?: number;
  readonly minWidth: number;
  readonly minHeight: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly resizable: true;
  readonly frame: false;
  readonly show: boolean;
  readonly alwaysOnTop: boolean;
  readonly minimizable: false;
  readonly maximizable: false;
  readonly fullscreenable: false;
  readonly thickFrame?: boolean;
  readonly skipTaskbar: boolean;
  readonly autoHideMenuBar: boolean;
  readonly title: string;
  readonly backgroundColor: string;
  readonly webPreferences: {
    readonly preload?: string;
    readonly contextIsolation: true;
    readonly nodeIntegration: false;
    readonly webviewTag: false;
    readonly backgroundThrottling?: boolean;
    readonly additionalArguments?: readonly string[];
  };
}

export interface MiniWindowCloseEventLike {
  preventDefault(): void;
}

export interface MiniWindowWindowLike {
  readonly webContents: MiniWindowWebContentsLike;
  loadURL?(url: string, options?: { query?: Record<string, string> }): Promise<void> | void;
  loadFile?(filePath: string, options?: { query?: Record<string, string> }): Promise<void> | void;
  show(): void;
  showInactive(): void;
  hide(): void;
  focus(): void;
  close(): void;
  destroy(): void;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized?(): boolean;
  restore?(): void;
  getBounds(): MiniWindowRectangle;
  setBounds(bounds: MiniWindowRectangle): void;
  setPosition?(x: number, y: number): void;
  setAlwaysOnTop(flag: boolean, level?: string, relativeLevel?: number): void;
  moveTop?(): void;
  setMinimumSize?(width: number, height: number): void;
  getNativeWindowHandle?(): Buffer;
  on(event: string, listener: (...args: never[]) => void): unknown;
  removeListener?(event: string, listener: (...args: never[]) => void): unknown;
}

export interface MiniWindowScreenAdapter {
  getAllDisplays(): readonly MiniWindowDisplayLike[];
  getPrimaryDisplay(): MiniWindowDisplayLike;
  getDisplayNearestPoint?(point: { x: number; y: number }): MiniWindowDisplayLike;
  getCursorScreenPoint?(): { x: number; y: number };
  on?(event: string, listener: () => void): void;
  removeListener?(event: string, listener: () => void): void;
}

export interface MiniWindowGlobalShortcutPort {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  isRegistered?(accelerator: string): boolean;
}

export interface MiniWindowPersistedSettings {
  readonly cuaMiniWindowGeometry?: Partial<CuaMiniWindowGeometry> | null;
  readonly shortcutAccelerator?: string;
  readonly enabled?: boolean;
}

export interface MiniWindowPersistencePort {
  load(): Promise<MiniWindowPersistedSettings> | MiniWindowPersistedSettings;
  save(patch: { cuaMiniWindowGeometry: CuaMiniWindowGeometry }): Promise<void> | void;
  saveShortcut?(accelerator: string): Promise<void> | void;
}

export interface MiniWindowAttachToHostParams {
  /** 新生成的唯一 attachmentId（每次 attach 一个新值，重挂不复用旧值）。 */
  readonly attachmentId: string;
  readonly requestId: string;
  readonly clientMode: "desktop-continuous";
  readonly scope: { readonly kind: "local" };
  /** 小浮窗 renderer 的 webContents（只用于投递 port1，绝不触碰主窗口 renderer）。 */
  readonly webContents: MiniWindowWebContentsLike;
}

export interface MiniWindowHostAttachmentHandle {
  readonly attachmentId: string;
  detach(): void | Promise<void>;
}

/**
 * Track H 注入：把 MessageChannelMain 的 port1 交给小浮窗 renderer、port2 通过
 * HostMessageTypes.AttachServicePort（clientMode: "desktop-continuous", scope: { kind: "local" }）交给主窗口 Host。
 * 可参考 zcodeMiniWindowHostAttachment.ts 的 createMiniWindowAttachToHost。
 */
export type MiniWindowAttachToHost = (
  params: MiniWindowAttachToHostParams,
) => MiniWindowHostAttachmentHandle | Promise<MiniWindowHostAttachmentHandle>;

export interface MiniWindowLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface MiniWindowRendererTarget {
  readonly url?: string;
  readonly filePath?: string;
  readonly query?: Record<string, string>;
}

export interface ZCodeMiniWindowControllerOptions {
  readonly createWindow: (options: MiniWindowBrowserWindowOptions) => MiniWindowWindowLike;
  readonly attachToHost: MiniWindowAttachToHost;
  readonly screen: MiniWindowScreenAdapter;
  readonly globalShortcut: MiniWindowGlobalShortcutPort;
  readonly persistence: MiniWindowPersistencePort;
  readonly rendererTarget?: MiniWindowRendererTarget | (() => MiniWindowRendererTarget);
  /** 自定义页面加载（覆盖默认 loadURL/loadFile）。 */
  readonly loadContent?: (window: MiniWindowWindowLike) => Promise<void> | void;
  readonly preloadPath?: string;
  readonly backgroundColor?: string;
  readonly title?: string;
  /** 主窗口可见/最小化探测：revealForBackgroundReply 据此决定是否 showInactive。 */
  readonly getMainWindowState?: () => { visible: boolean; minimized?: boolean; mainChatOccludedByFullView?: boolean };
  /** 「在主窗口展开」回调：Track H 负责把主窗定位到 sessionId 并激活主窗；控制器随后隐藏小浮窗。 */
  readonly onExpandToMain?: (input: {
    sessionId?: string;
    workspacePath?: string;
    workspaceIdentity?: string;
    pinned: boolean;
  }) => void | Promise<void>;
  /** 全局快捷键注册冲突（优雅降级）回调。 */
  readonly onShortcutConflict?: (info: { accelerator: string; reason: "register-failed" }) => void;
  readonly onShortcutTriggered?: (action: "show" | "hide") => void;
  readonly onWindowCreated?: (window: MiniWindowWindowLike) => void;
  readonly onVisibilityChanged?: (visible: boolean) => void;
  readonly logger?: MiniWindowLogger;
  readonly shortcutAccelerator?: string;
  readonly initialPinned?: boolean;
  readonly geometryDebounceMs?: number;
  readonly setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  readonly createAttachmentId?: () => string;
}

export interface ZCodeMiniWindowStateSnapshot {
  readonly created: boolean;
  readonly visible: boolean;
  readonly pinned: boolean;
  readonly enabled: boolean;
  readonly shortcutAccelerator: string;
  readonly shortcutRegistered: boolean;
  readonly shortcutConflict: boolean;
  readonly attachmentId: string | null;
  readonly attached: boolean;
  readonly mainWindowClosed: boolean;
  readonly disposed: boolean;
  readonly bounds: MiniWindowRectangle | null;
}

export interface ZCodeMiniWindowShortcutUpdateResult {
  readonly ok: boolean;
  readonly accelerator: string;
  readonly conflict: boolean;
}

export interface ZCodeMiniWindowController {
  initialize(): Promise<ZCodeMiniWindowStateSnapshot>;
  getState(): ZCodeMiniWindowStateSnapshot;
  isWindow(candidate: unknown): boolean;
  ownsWebContents(webContentsId: number): boolean;
  getWindow(): MiniWindowWindowLike | null;
  getNativeWindowHandle(): Buffer | null;
  show(): Promise<void>;
  showInactive(): void;
  hide(options?: { automatic?: boolean }): void;
  toggle(): void;
  setPinned(pinned: boolean): void;
  togglePinned(): void;
  drag?(input: { phase: "start" | "move" | "end"; dx?: number; dy?: number }): void;
  setEnabled(enabled: boolean): void;
  expandToMain(input?: {
    sessionId?: string;
    workspacePath?: string;
    workspaceIdentity?: string;
  }): Promise<void>;
  revealForBackgroundReply(context?: {
    mainWindowVisible?: boolean;
    mainWindowMinimized?: boolean;
    mainChatOccludedByFullView?: boolean;
  }): void;
  updateFullViewAutoReveal(input: { mainChatOccludedByFullView: boolean; hasRunningSessions: boolean }): void;
  /** 后台打开画笔时唤出小浮屏（不抢焦点、已显示时不闪烁、尊重 enabled）。 */
  revealForBackgroundScreenInk(): boolean;
  /** 画笔打开期间临时提升小浮屏层级（不修改用户 pinned 偏好）。 */
  setElevatedForScreenInk(elevated: boolean): void;
  setShortcutAccelerator(accelerator: string): Promise<ZCodeMiniWindowShortcutUpdateResult>;
  handleDisplayMetricsChanged(): void;
  /** 主窗关闭：先 detach attachment，再销毁小浮窗实例（不拉起主窗）。 */
  notifyMainWindowClosed(): void;
  /** 主窗最小化/隐藏/reload：Host 仍存活，小浮窗保持可用（不 detach、不隐藏）。 */
  notifyMainWindowBackgroundState(): void;
  /** 主窗 Host 进程重建后重新 attach（旧 attachment 先释放）。 */
  reattachToHost(): Promise<void>;
  flushPendingPersistence(): Promise<void>;
  dispose(): Promise<void>;
}
