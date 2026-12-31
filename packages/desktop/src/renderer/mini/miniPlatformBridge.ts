/**
 * 小浮窗 preload 桥适配器（唯一读取 `window.zcode` 的文件，地位等同主窗口 `desktopPlatform.ts`）。
 *
 * 所有小浮窗页面内组件、hook 与 `IPlatformService` 实现都只消费这里导出的 `MiniWindowBridges`，
 * 不在组件或 hook 内直触 `window.zcode`。
 */
import type { Locale } from "@zcode/shared";
import type {
  MicrophoneAccessResetResult,
  MicrophoneAccessResult,
  MicrophoneSettingsTarget,
} from "@zcode/shared";
import type {
  GenUiIframeBounds,
  GenUiSandboxCaptureRequest,
  GenUiSandboxPlatformPort,
} from "@zcode/shared/gen-ui";
import type {
  ExpandMiniWindowToMainOptions,
  MiniWindowSelectSessionPayload,
  OpenScreenInkOverlayOptions,
  OpenScreenInkOverlayResult,
  RevealMiniWindowForBackgroundReplyOptions,
  RevealMiniWindowForBackgroundReplyResult,
  ScreenInkOverlayEvent,
  ScreenInkSendStagedDraftEvent,
  ScreenInkStagedDraftSnapshot,
  ScreenInkTargetSession,
} from "@zcode/shared";
import type {
  MiniWindowIpcBridge,
} from "../../../../ui/src/mini-window/miniPlatformTypes.js";
import type {
  MiniWindowBasePlatformBridge,
} from "./miniBasePlatform.js";

export interface MiniWindowBridgeSource {
  readonly dragMiniWindow?: (payload: {
    phase: "start" | "move" | "end";
    dx?: number;
    dy?: number;
  }) => Promise<void> | void;
  readonly setMiniWindowPinned?: (pinned: boolean) => Promise<void> | void;
  readonly expandMiniWindowToMain?: (input?: ExpandMiniWindowToMainOptions) => Promise<void> | void;
  readonly toggleMiniWindow?: () => Promise<void> | void;
  readonly openScreenInkOverlay?: (
    options?: OpenScreenInkOverlayOptions,
  ) => Promise<OpenScreenInkOverlayResult>;
  readonly getScreenInkStagedDraft?: () => Promise<ScreenInkStagedDraftSnapshot>;
  readonly removeScreenInkStagedItem?: (
    stageId: string,
  ) => Promise<ScreenInkStagedDraftSnapshot>;
  readonly clearScreenInkStagedDraft?: (
    stageIds?: string[],
  ) => Promise<ScreenInkStagedDraftSnapshot>;
  readonly onScreenInkStagedDraftChanged?: (
    handler: (snapshot: ScreenInkStagedDraftSnapshot) => void,
  ) => () => void;
  readonly onScreenInkResult?: (
    handler: (event: ScreenInkOverlayEvent) => void,
  ) => () => void;
  readonly onScreenInkSendStagedDraft?: (
    handler: (event: ScreenInkSendStagedDraftEvent) => void,
  ) => () => void;
  readonly reportDisplayedSession?: (input: {
    surface: "main" | "mini";
    target: ScreenInkTargetSession | null;
    mainChatOccludedByFullView?: boolean;
  }) => void;
  readonly onMiniWindowTargetSync?: MiniWindowIpcBridge["onMiniWindowTargetSync"];
  readonly getMiniWindowInitialTarget?: () => Promise<ScreenInkTargetSession | null>;
  readonly revealMiniWindowForBackgroundReply?: (
    options?: RevealMiniWindowForBackgroundReplyOptions,
  ) => Promise<RevealMiniWindowForBackgroundReplyResult>;
  readonly onMiniWindowSelectSession?: (
    handler: (payload: MiniWindowSelectSessionPayload) => void,
  ) => () => void;
  readonly openExternal?: (url: string) => Promise<void> | void;
  readonly selectDirectory?: () => Promise<string | null>;
  readonly selectFile?: () => Promise<string | null>;
  readonly getSystemLocale?: () => Promise<Locale>;
  readonly ensureMicrophoneAccess?: () => Promise<MicrophoneAccessResult>;
  readonly resetMicrophoneAccess?: () => Promise<MicrophoneAccessResetResult>;
  readonly openMicrophoneSettings?: (target: MicrophoneSettingsTarget) => Promise<boolean>;
  readonly notifyRendererReady?: () => void;
}

export interface MiniWindowGenUiSandboxSource {
  readonly copyImage?: (input: GenUiSandboxCaptureRequest) => Promise<void>;
  readonly getOwnerWebContentsId: () => Promise<number>;
  readonly disposeSandbox: (sandboxId: string, initId?: number) => Promise<void>;
  readonly consumeUserGesture: (sandboxId: string) => Promise<boolean>;
  readonly reportBounds?: (input: {
    sandboxId: string;
    initId: number;
    bounds: GenUiIframeBounds | null;
    focused?: boolean;
  }) => Promise<void>;
}

export interface MiniWindowBridges {
  readonly ipc: MiniWindowIpcBridge;
  readonly basePlatform: MiniWindowBasePlatformBridge;
  readonly notifyRendererReady: () => void;
}

export function createMiniWindowIpcBridge(source: MiniWindowBridgeSource): MiniWindowIpcBridge {
  return {
    dragMiniWindow: async (payload) => {
      await source.dragMiniWindow?.(payload);
    },
    setMiniWindowPinned: async (pinned) => {
      await source.setMiniWindowPinned?.(pinned);
    },
    expandMiniWindowToMain: async (input) => {
      await source.expandMiniWindowToMain?.(input);
    },
    toggleMiniWindow: async () => {
      await source.toggleMiniWindow?.();
    },
    openScreenInkOverlay: async (options) =>
      source.openScreenInkOverlay
        ? source.openScreenInkOverlay(options)
        : { opened: false, entrySource: options?.source ?? "alt-d", reason: "unsupported" },
    revealMiniWindowForBackgroundReply: async (options) =>
      source.revealMiniWindowForBackgroundReply
        ? source.revealMiniWindowForBackgroundReply(options)
        : { revealed: false, reason: "unsupported" },
    ...(source.onMiniWindowTargetSync
      ? { onMiniWindowTargetSync: source.onMiniWindowTargetSync }
      : {}),
    ...(source.onMiniWindowSelectSession
      ? { onMiniWindowSelectSession: source.onMiniWindowSelectSession }
      : {}),
    ...(source.getScreenInkStagedDraft
      ? { getScreenInkStagedDraft: source.getScreenInkStagedDraft }
      : {}),
    ...(source.removeScreenInkStagedItem
      ? { removeScreenInkStagedItem: source.removeScreenInkStagedItem }
      : {}),
    ...(source.clearScreenInkStagedDraft
      ? { clearScreenInkStagedDraft: source.clearScreenInkStagedDraft }
      : {}),
    ...(source.onScreenInkStagedDraftChanged
      ? { onScreenInkStagedDraftChanged: source.onScreenInkStagedDraftChanged }
      : {}),
    ...(source.onScreenInkResult ? { onScreenInkResult: source.onScreenInkResult } : {}),
    ...(source.onScreenInkSendStagedDraft
      ? { onScreenInkSendStagedDraft: source.onScreenInkSendStagedDraft }
      : {}),
    ...(source.reportDisplayedSession
      ? { reportDisplayedSession: source.reportDisplayedSession }
      : {}),
    ...(source.getMiniWindowInitialTarget
      ? { getMiniWindowInitialTarget: source.getMiniWindowInitialTarget }
      : {}),
    openExternal: (url) => {
      void source.openExternal?.(url);
    },
    notifyRendererReady: () => source.notifyRendererReady?.(),
  };
}

export function createMiniWindowBridges(
  source: MiniWindowBridgeSource,
  genUiSandboxSource?: MiniWindowGenUiSandboxSource,
): MiniWindowBridges {
  const genUiSandbox: GenUiSandboxPlatformPort | undefined = genUiSandboxSource
    ? {
        ...(genUiSandboxSource.copyImage
          ? { copyImage: (input) => genUiSandboxSource.copyImage!(input) }
          : {}),
        getOwnerWebContentsId: () => genUiSandboxSource.getOwnerWebContentsId(),
        disposeSandbox: (sandboxId, initId) =>
          genUiSandboxSource.disposeSandbox(sandboxId, initId),
        consumeUserGesture: (sandboxId) => genUiSandboxSource.consumeUserGesture(sandboxId),
        ...(genUiSandboxSource.reportBounds
          ? { reportBounds: (input) => genUiSandboxSource.reportBounds!(input) }
          : {}),
      }
    : undefined;
  return {
    ipc: createMiniWindowIpcBridge(source),
    basePlatform: {
      openScreenInkOverlay: source.openScreenInkOverlay
        ? (options) => source.openScreenInkOverlay!(options)
        : undefined,
      getScreenInkStagedDraft: source.getScreenInkStagedDraft
        ? () => source.getScreenInkStagedDraft!()
        : undefined,
      removeScreenInkStagedItem: source.removeScreenInkStagedItem
        ? (stageId) => source.removeScreenInkStagedItem!(stageId)
        : undefined,
      clearScreenInkStagedDraft: source.clearScreenInkStagedDraft
        ? (stageIds) => source.clearScreenInkStagedDraft!(stageIds)
        : undefined,
      onScreenInkStagedDraftChanged: source.onScreenInkStagedDraftChanged
        ? (cb) => source.onScreenInkStagedDraftChanged!(cb)
        : undefined,
      onScreenInkResult: source.onScreenInkResult
        ? (cb) => source.onScreenInkResult!(cb)
        : undefined,
      onScreenInkSendStagedDraft: source.onScreenInkSendStagedDraft
        ? (cb) => source.onScreenInkSendStagedDraft!(cb)
        : undefined,
      reportDisplayedSession: source.reportDisplayedSession
        ? (input) => source.reportDisplayedSession!(input)
        : undefined,
      getMiniWindowInitialTarget: source.getMiniWindowInitialTarget
        ? () => source.getMiniWindowInitialTarget!()
        : undefined,
      revealMiniWindowForBackgroundReply: source.revealMiniWindowForBackgroundReply
        ? (options) => source.revealMiniWindowForBackgroundReply!(options)
        : undefined,
      selectDirectory: source.selectDirectory ? () => source.selectDirectory!() : undefined,
      selectFile: source.selectFile ? () => source.selectFile!() : undefined,
      openExternal: source.openExternal ? (url) => source.openExternal!(url) : undefined,
      getSystemLocale: source.getSystemLocale ? () => source.getSystemLocale!() : undefined,
      ensureMicrophoneAccess: source.ensureMicrophoneAccess
        ? () => source.ensureMicrophoneAccess!()
        : undefined,
      resetMicrophoneAccess: source.resetMicrophoneAccess
        ? () => source.resetMicrophoneAccess!()
        : undefined,
      openMicrophoneSettings: source.openMicrophoneSettings
        ? (target) => source.openMicrophoneSettings!(target)
        : undefined,
      ...(genUiSandbox ? { genUiSandbox } : {}),
    },
    notifyRendererReady: () => source.notifyRendererReady?.(),
  };
}

/** 仅入口 mini.tsx 调用：从全局 window 绑定 preload 桥（Node/测试环境无 window 时返回空桥）。 */
export function createDesktopMiniWindowBridges(
  globalObject: unknown = typeof window !== "undefined" ? window : undefined,
): MiniWindowBridges {
  const host = globalObject as
    | { zcode?: MiniWindowBridgeSource; zcodeGenUiSandbox?: MiniWindowGenUiSandboxSource }
    | undefined;
  return createMiniWindowBridges(host?.zcode ?? {}, host?.zcodeGenUiSandbox);
}
