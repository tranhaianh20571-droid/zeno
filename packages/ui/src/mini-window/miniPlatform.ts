/**
 * 小浮窗平台适配器工厂（装饰器模式，纯函数工厂，不 import electron、不直触 window.zcode）。
 *
 * Track H 用法（在 packages/desktop/src/renderer/mini/mini.tsx 中）：
 * 通过注入 `MiniWindowIpcBridge`（委托给 `IPlatformService` 的 `setMiniWindowPinned` /
 * `expandMiniWindowToMain` / `toggleMiniWindow` / `openScreenInkOverlay`）得到完整的平台对象。
 * 所有窗口动作都走 `IPlatformService`，绝不唤起后台主窗口；组件层只经 `usePlatform()` 消费。
 */
import type {
  ExpandMiniWindowToMainOptions,
  IPlatformService,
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
  MiniWindowPlatformExtension,
} from "./miniPlatformTypes.js";

type BoundMiniWindowMethods = Required<
  Pick<
    MiniWindowPlatformExtension,
    | "dragMiniWindow"
    | "setMiniWindowPinned"
    | "expandMiniWindowToMain"
    | "toggleMiniWindow"
    | "openScreenInkOverlay"
    | "revealMiniWindowForBackgroundReply"
    | "onMiniWindowSelectSession"
    | "getScreenInkStagedDraft"
    | "removeScreenInkStagedItem"
    | "clearScreenInkStagedDraft"
    | "onScreenInkStagedDraftChanged"
    | "onScreenInkResult"
    | "onScreenInkSendStagedDraft"
    | "reportDisplayedSession"
    | "getMiniWindowInitialTarget"
    | "onMiniWindowTargetSync"
  >
>;

export type MiniWindowPlatformService = IPlatformService & BoundMiniWindowMethods;

export function createMiniWindowPlatform(options: {
  readonly base: IPlatformService;
  readonly bridge: MiniWindowIpcBridge;
}): MiniWindowPlatformService {
  const { base, bridge } = options;

  const dragMiniWindow = async (payload: {
    phase: "start" | "move" | "end";
    dx?: number;
    dy?: number;
  }): Promise<void> => {
    await bridge.dragMiniWindow?.(payload);
  };

  const setMiniWindowPinned = async (pinned: boolean): Promise<void> => {
    await bridge.setMiniWindowPinned?.(pinned);
  };

  const expandMiniWindowToMain = async (
    input?: ExpandMiniWindowToMainOptions,
  ): Promise<void> => {
    await bridge.expandMiniWindowToMain?.(input);
  };

  const toggleMiniWindow = async (): Promise<void> => {
    await bridge.toggleMiniWindow?.();
  };

  const openScreenInkOverlay = async (
    options?: OpenScreenInkOverlayOptions,
  ): Promise<OpenScreenInkOverlayResult> => {
    if (bridge.openScreenInkOverlay) return bridge.openScreenInkOverlay(options);
    return base.openScreenInkOverlay
      ? base.openScreenInkOverlay(options)
      : { opened: false, entrySource: options?.source ?? "alt-d", reason: "unsupported" };
  };

  const revealMiniWindowForBackgroundReply = async (
    options?: RevealMiniWindowForBackgroundReplyOptions,
  ): Promise<RevealMiniWindowForBackgroundReplyResult> => {
    if (bridge.revealMiniWindowForBackgroundReply) {
      return bridge.revealMiniWindowForBackgroundReply(options);
    }
    return base.revealMiniWindowForBackgroundReply
      ? base.revealMiniWindowForBackgroundReply(options)
      : { revealed: false, reason: "unsupported" };
  };

  const onMiniWindowSelectSession = (
    handler: (payload: MiniWindowSelectSessionPayload) => void,
  ): (() => void) => {
    if (bridge.onMiniWindowSelectSession) return bridge.onMiniWindowSelectSession(handler);
    return () => {};
  };

  const getScreenInkStagedDraft = async (): Promise<ScreenInkStagedDraftSnapshot> =>
    bridge.getScreenInkStagedDraft
      ? bridge.getScreenInkStagedDraft()
      : { revision: 0, entries: [], formattedText: "" };

  const removeScreenInkStagedItem = async (
    stageId: string,
  ): Promise<ScreenInkStagedDraftSnapshot> =>
    bridge.removeScreenInkStagedItem
      ? bridge.removeScreenInkStagedItem(stageId)
      : { revision: 0, entries: [], formattedText: "" };

  const clearScreenInkStagedDraft = async (
    stageIds?: string[],
  ): Promise<ScreenInkStagedDraftSnapshot> =>
    bridge.clearScreenInkStagedDraft
      ? bridge.clearScreenInkStagedDraft(stageIds)
      : { revision: 0, entries: [], formattedText: "" };

  const onScreenInkStagedDraftChanged = (
    handler: (snapshot: ScreenInkStagedDraftSnapshot) => void,
  ): (() => void) =>
    bridge.onScreenInkStagedDraftChanged ? bridge.onScreenInkStagedDraftChanged(handler) : () => {};

  const onScreenInkResult = (
    handler: (event: ScreenInkOverlayEvent) => void,
  ): (() => void) =>
    bridge.onScreenInkResult ? bridge.onScreenInkResult(handler) : () => {};

  const onScreenInkSendStagedDraft = (
    handler: (event: ScreenInkSendStagedDraftEvent) => void,
  ): (() => void) =>
    bridge.onScreenInkSendStagedDraft ? bridge.onScreenInkSendStagedDraft(handler) : () => {};

  const reportDisplayedSession = (input: {
    surface: "main" | "mini";
    target: ScreenInkTargetSession | null;
    mainChatOccludedByFullView?: boolean;
  }): void => {
    bridge.reportDisplayedSession?.(input);
  };

  const getMiniWindowInitialTarget = (): Promise<ScreenInkTargetSession | null> =>
    bridge.getMiniWindowInitialTarget ? bridge.getMiniWindowInitialTarget() : Promise.resolve(null);

  const openExternal = (url: string): void => {
    if (bridge.openExternal) {
      bridge.openExternal(url);
      return;
    }
    base.openExternal(url);
  };

  const overrides: Partial<MiniWindowPlatformService> = {
    dragMiniWindow,
    setMiniWindowPinned,
    expandMiniWindowToMain,
    toggleMiniWindow,
    openScreenInkOverlay,
    revealMiniWindowForBackgroundReply,
    onMiniWindowSelectSession,
    getScreenInkStagedDraft,
    removeScreenInkStagedItem,
    clearScreenInkStagedDraft,
    onScreenInkStagedDraftChanged,
    onScreenInkResult,
    onScreenInkSendStagedDraft,
    reportDisplayedSession,
    getMiniWindowInitialTarget,
    onMiniWindowTargetSync: (handler) => bridge.onMiniWindowTargetSync?.(handler) ?? (() => {}),
    openExternal,
    notifyRendererReady: () => {
      bridge.notifyRendererReady?.();
    },
  };

  return new Proxy(Object.create(base) as MiniWindowPlatformService, {
    get(target, prop, receiver) {
      if (prop in overrides) {
        const value = overrides[prop as keyof MiniWindowPlatformService];
        if (value !== undefined) return value;
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value === "function") {
        return (value as (...args: unknown[]) => unknown).bind(base);
      }
      return value;
    },
  });
}
