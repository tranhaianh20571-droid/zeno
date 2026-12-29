/**
 * 小浮窗自包含 IPlatformService 基础实现（不 import 主窗 desktopPlatform.ts / desktopBrowserPlatformBridge.ts）。
 *
 * 原则：
 * - 只暴露小浮窗需要的真实平台能力（外链、文件选择、系统语言、设备 ID、microphone 权限、主题/全屏通知）；
 * - 主窗专属订阅（OAuth 回调、远控状态、更新检查等）统一返回 no-op 取消函数（小浮窗不挂载主窗那套订阅逻辑）；
 * - 所有真实调用经注入的 `MiniWindowBasePlatformBridge`（在 mini.tsx 入口从 window.zcode 桥接），不直触 `window.zcode`。
 */
import {
  DEFAULT_LOCALE,
  type DesktopCommandId,
  type DesktopTitleBarTheme,
  type EditorInfo,
  type IPlatformService,
  type Locale,
  type MicrophoneAccessResetResult,
  type MicrophoneAccessResult,
  type MicrophoneSettingsTarget,
  type OAuthStateRegistration,
  type RemoteTarget,
  type TaskNotificationPayload,
} from "@zcode/shared";
import type {
  OpenCuaPermissionOnboardingOptions,
  CuaAccessibilitySettingsResult,
  PrepareCuaHelperPermissionDragResult,
} from "@zcode/shared";
import type { GenUiSandboxPlatformPort } from "@zcode/shared/gen-ui";

export interface MiniWindowBasePlatformBridge {
  openScreenInkOverlay?(
    options?: import("@zcode/shared").OpenScreenInkOverlayOptions,
  ): Promise<import("@zcode/shared").OpenScreenInkOverlayResult>;
  cancelScreenInkOverlay?(reason?: string): Promise<void>;
  getScreenInkStagedDraft?(): Promise<import("@zcode/shared").ScreenInkStagedDraftSnapshot>;
  removeScreenInkStagedItem?(
    stageId: string,
  ): Promise<import("@zcode/shared").ScreenInkStagedDraftSnapshot>;
  clearScreenInkStagedDraft?(
    stageIds?: string[],
  ): Promise<import("@zcode/shared").ScreenInkStagedDraftSnapshot>;
  onScreenInkStagedDraftChanged?(
    callback: (snapshot: import("@zcode/shared").ScreenInkStagedDraftSnapshot) => void,
  ): () => void;
  onScreenInkResult?(
    callback: (event: import("@zcode/shared").ScreenInkOverlayEvent) => void,
  ): () => void;
  onScreenInkSendStagedDraft?(
    callback: (event: import("@zcode/shared").ScreenInkSendStagedDraftEvent) => void,
  ): () => void;
  reportDisplayedSession?(input: {
    surface: "main" | "mini";
    target: import("@zcode/shared").ScreenInkTargetSession | null;
    mainChatOccludedByFullView?: boolean;
  }): void;
  getMiniWindowInitialTarget?(): Promise<import("@zcode/shared").ScreenInkTargetSession | null>;
  revealMiniWindowForBackgroundReply?(
    options?: import("@zcode/shared").RevealMiniWindowForBackgroundReplyOptions,
  ): Promise<import("@zcode/shared").RevealMiniWindowForBackgroundReplyResult>;
  selectDirectory?(): Promise<string | null>;
  selectFile?(): Promise<string | null>;
  openExternal?(url: string): Promise<void> | void;
  openInFileManager?(path: string): Promise<{ success: boolean; error?: string }>;
  openInEditor?(
    editorId: string,
    path: string,
    options?: Parameters<IPlatformService["openInEditor"]>[2],
  ): Promise<{ success: boolean; error?: string }>;
  getInstalledEditors?(filePath?: string): Promise<EditorInfo[]>;
  executeDesktopCommand?(command: DesktopCommandId): Promise<unknown>;
  getSystemLocale?(): Promise<Locale>;
  getSystemLanguageTag?(): Promise<string | null>;
  setApplicationLocale?(locale: Locale): Promise<void>;
  setTitleBarTheme?(theme: DesktopTitleBarTheme): Promise<void>;
  ensureMicrophoneAccess?(): Promise<MicrophoneAccessResult>;
  resetMicrophoneAccess?(): Promise<MicrophoneAccessResetResult>;
  openMicrophoneSettings?(target: MicrophoneSettingsTarget): Promise<boolean>;
  getCuaAccessibilitySettings?(
    options?: OpenCuaPermissionOnboardingOptions,
  ): Promise<CuaAccessibilitySettingsResult>;
  prepareCuaHelperPermissionDrag?(
    options?: OpenCuaPermissionOnboardingOptions,
  ): Promise<PrepareCuaHelperPermissionDragResult>;
  onWindowFocusChanged?(callback: (focused: boolean) => void): () => void;
  onWindowFullscreenChanged?(callback: (isFullscreen: boolean) => void): () => void;
  onSettingsChanged?(callback: () => void): () => void;
  onApplicationLocaleChanged?(callback: (locale: Locale) => void): () => void;
  genUiSandbox?: GenUiSandboxPlatformPort;
}

const noopUnsubscribe = () => {};

export function createMiniWindowBasePlatform(input: {
  readonly bridge: MiniWindowBasePlatformBridge;
  readonly deviceId?: string;
  readonly initialLocale?: Locale;
}): IPlatformService {
  const { bridge } = input;
  const deviceId =
    input.deviceId?.trim() ||
    ((globalThis as typeof globalThis & { __ZCODE_DEVICE_ID__?: string }).__ZCODE_DEVICE_ID__ ??
      "mini-window");

  return {
    canSelectFilePath: true,
    canOpenLocalFiles: true,
    openScreenInkOverlay: (options) => bridge.openScreenInkOverlay?.(options) ?? Promise.resolve({ opened: false, entrySource: options?.source ?? "alt-d", reason: "unsupported" }),
    cancelScreenInkOverlay: (reason) => bridge.cancelScreenInkOverlay?.(reason) ?? Promise.resolve(),
    getScreenInkStagedDraft: () =>
      bridge.getScreenInkStagedDraft?.() ??
      Promise.resolve({ revision: 0, entries: [], formattedText: "" }),
    removeScreenInkStagedItem: (stageId) =>
      bridge.removeScreenInkStagedItem?.(stageId) ??
      Promise.resolve({ revision: 0, entries: [], formattedText: "" }),
    clearScreenInkStagedDraft: (stageIds) =>
      bridge.clearScreenInkStagedDraft?.(stageIds) ??
      Promise.resolve({ revision: 0, entries: [], formattedText: "" }),
    onScreenInkStagedDraftChanged: (callback) =>
      bridge.onScreenInkStagedDraftChanged
        ? bridge.onScreenInkStagedDraftChanged(callback)
        : noopUnsubscribe,
    onScreenInkResult: (callback) =>
      bridge.onScreenInkResult ? bridge.onScreenInkResult(callback) : noopUnsubscribe,
    onScreenInkSendStagedDraft: (callback) =>
      bridge.onScreenInkSendStagedDraft
        ? bridge.onScreenInkSendStagedDraft(callback)
        : noopUnsubscribe,
    reportDisplayedSession: (input) => {
      bridge.reportDisplayedSession?.(input);
    },
    getMiniWindowInitialTarget: () =>
      bridge.getMiniWindowInitialTarget?.() ?? Promise.resolve(null),
    revealMiniWindowForBackgroundReply: (options) => bridge.revealMiniWindowForBackgroundReply?.(options) ?? Promise.resolve({ revealed: false, reason: "unsupported" }),
    selectDirectory: () => bridge.selectDirectory?.() ?? Promise.resolve(null),
    selectFile: () => bridge.selectFile?.() ?? Promise.resolve(null),

    onRemoteConnectionLog: () => noopUnsubscribe,
    onRemoteSessionClosed: () => noopUnsubscribe,
    onWindowFocusChanged: (callback) =>
      bridge.onWindowFocusChanged ? bridge.onWindowFocusChanged(callback) : noopUnsubscribe,
    onWindowFullscreenChanged: (callback) =>
      bridge.onWindowFullscreenChanged ? bridge.onWindowFullscreenChanged(callback) : noopUnsubscribe,
    onSettingsChanged: (callback) =>
      bridge.onSettingsChanged ? bridge.onSettingsChanged(callback) : noopUnsubscribe,
    onApplicationLocaleChanged: (callback) =>
      bridge.onApplicationLocaleChanged
        ? bridge.onApplicationLocaleChanged(callback)
        : noopUnsubscribe,

    activateOrSetWorkspace: async () => ({ activated: false }),
    connectRemote: async (_options: RemoteTarget) => ({
      success: false,
      error: "connectRemote is owned by main window",
    }),
    startWebRemoteControl: async () => {
      throw new Error("Web Remote Control is owned by main window");
    },
    stopWebRemoteControl: async () => undefined,
    getWebRemoteControlStatus: async () => ({ status: "idle" }),
    disposeRemoteSession: async () => undefined,

    isDockerAvailable: async () => false,
    listWSLDistros: async () => [],
    listDockerContainers: async () => [],
    listSSHConfigAliases: async () => [],

    openExternal: (url) => {
      void bridge.openExternal?.(url);
    },
    openFeedback: async () => undefined,
    openCommunity: async () => undefined,
    canOpenCommunity: async () => false,
    openInFileManager: (path) =>
      bridge.openInFileManager?.(path) ?? Promise.resolve({ success: false }),

    registerOAuthState: (_payload: OAuthStateRegistration) => undefined,
    onOAuthCallback: () => noopUnsubscribe,
    onPaymentCallback: () => noopUnsubscribe,
    notifyRendererReady: () => undefined,
    showTaskNotification: (_payload: TaskNotificationPayload) => undefined,
    reportTelemetryEvent: async () => undefined,
    reportArmsCustomEvent: async () => undefined,

    syncWindowTabs: () => undefined,
    syncWindowUnreadCount: () => undefined,
    syncActiveTaskSession: () => undefined,
    onFocusTab: () => noopUnsubscribe,
    onNewTab: () => noopUnsubscribe,
    onNewTask: () => noopUnsubscribe,
    onOpenWorkspace: () => noopUnsubscribe,
    onTaskNotificationClick: () => noopUnsubscribe,

    exportLogs: async () => ({ success: false, error: "unsupported in mini window" }),
    onUpdateReady: () => noopUnsubscribe,
    onUpdateCheckResult: () => noopUnsubscribe,
    downloadUpdate: async () => undefined,
    cancelUpdateDownload: async () => undefined,
    skipUpdateVersion: async () => undefined,
    onPostUpdateReleaseNotes: () => noopUnsubscribe,
    acknowledgePostUpdateReleaseNotes: async () => undefined,
    quitAndInstallUpdate: async () => undefined,

    getInstalledEditors: (filePath) =>
      bridge.getInstalledEditors?.(filePath) ?? Promise.resolve([]),
    openInEditor: (editorId, path, options) =>
      bridge.openInEditor?.(editorId, path, options) ?? Promise.resolve({ success: false }),

    executeDesktopCommand: (command) =>
      bridge.executeDesktopCommand?.(command) ?? Promise.resolve(undefined),
    setApplicationLocale: (locale) =>
      bridge.setApplicationLocale?.(locale) ?? Promise.resolve(),
    setTitleBarTheme: (theme) =>
      bridge.setTitleBarTheme?.(theme) ?? Promise.resolve(),

    getDeviceId: () => deviceId,
    getSystemLocale: bridge.getSystemLocale ?? (async () => input.initialLocale ?? DEFAULT_LOCALE),
    getSystemLanguageTag: bridge.getSystemLanguageTag ?? (async () => input.initialLocale ?? DEFAULT_LOCALE),

    ...(bridge.ensureMicrophoneAccess && bridge.resetMicrophoneAccess && bridge.openMicrophoneSettings
      ? {
          microphone: {
            ensureAccess: bridge.ensureMicrophoneAccess,
            resetAccess: bridge.resetMicrophoneAccess,
            openSettings: bridge.openMicrophoneSettings,
          },
        }
      : {}),

    ...(bridge.genUiSandbox ? { genUiSandbox: bridge.genUiSandbox } : {}),
    createLocalMediaPreviewUrl: (path: string) => `zcode-media://local/${encodeURIComponent(path)}`,
  };
}

