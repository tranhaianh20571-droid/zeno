/**
 * 小浮窗 IPC 桥窄接口（Track H 在 renderer 入口实现并注入给 `createMiniWindowPlatform`）。
 *
 * 命名严格对齐工单 05 与 `IPlatformService` 官方契约：
 * - `toggleMiniWindow` / `setMiniWindowPinned` / `expandMiniWindowToMain`：工单 05 §1 指定的 IPC 名；
 * - `openScreenInkOverlay` / `revealMiniWindowForBackgroundReply`：`IPlatformService` 已定义的正式方法。
 * UI 层只消费窄接口，绝不直触 `window.zcode`。
 */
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

export interface MiniWindowIpcBridge {
  /** 小浮窗空白区拖动（Main controller.drag）。 */
  dragMiniWindow?(payload: { phase: "start" | "move" | "end"; dx?: number; dy?: number }): Promise<void>;
  /** 置顶图钉：Main controller.setPinned(pinned)（`setMiniWindowPinned` IPC）。 */
  dragMiniWindow?(payload: { phase: "start" | "move" | "end"; dx?: number; dy?: number }): Promise<void>;
  setMiniWindowPinned?(pinned: boolean): Promise<void>;
  /** 在主窗口展开：Main controller.expandToMain + 激活主窗并定位到 sessionId（`expandMiniWindowToMain` IPC）。 */
  expandMiniWindowToMain?(input?: ExpandMiniWindowToMainOptions): Promise<void>;
  /** 收回小浮窗：`toggleMiniWindow` IPC（Main controller.hide/toggle）。 */
  toggleMiniWindow?(): Promise<void>;
  /** 呼出单屏画笔：`IPlatformService.openScreenInkOverlay`（`source: "alt-d"` 或 `"correction-bar"`）。 */
  openScreenInkOverlay?(options?: OpenScreenInkOverlayOptions): Promise<OpenScreenInkOverlayResult>;
  /** 后台画笔回复联动：`IPlatformService.revealMiniWindowForBackgroundReply`。 */
  revealMiniWindowForBackgroundReply?(
    options?: RevealMiniWindowForBackgroundReplyOptions,
  ): Promise<RevealMiniWindowForBackgroundReplyResult>;
  /** Main → 小浮窗：后台画笔回复/定位时切换到指定会话。 */
  onMiniWindowSelectSession?(
    handler: (payload: MiniWindowSelectSessionPayload) => void,
  ): () => void;
  getScreenInkStagedDraft?(): Promise<ScreenInkStagedDraftSnapshot>;
  removeScreenInkStagedItem?(stageId: string): Promise<ScreenInkStagedDraftSnapshot>;
  clearScreenInkStagedDraft?(stageIds?: string[]): Promise<ScreenInkStagedDraftSnapshot>;
  onScreenInkStagedDraftChanged?(
    handler: (snapshot: ScreenInkStagedDraftSnapshot) => void,
  ): () => void;
  onScreenInkResult?(handler: (event: ScreenInkOverlayEvent) => void): () => void;
  onScreenInkSendStagedDraft?(
    handler: (event: ScreenInkSendStagedDraftEvent) => void,
  ): () => void;
  reportDisplayedSession?(input: {
    surface: "main" | "mini";
    target: ScreenInkTargetSession | null;
    mainChatOccludedByFullView?: boolean;
  }): void;
  getMiniWindowInitialTarget?(): Promise<ScreenInkTargetSession | null>;
  onMiniWindowTargetSync?(handler: (target: ScreenInkTargetSession | null) => void): () => void;
  /** 打开外链（系统浏览器）。 */
  openExternal?(url: string): void;
  /** 可选通知 mini 窗口 renderer 已就绪（Track H 可据此触发 reveal）。 */
  notifyRendererReady?(): void;
}

/**
 * IPlatformService 在小浮窗上的扩展方法（窄接口）：
 * 由 `createMiniWindowPlatform` 注入到返回的平台对象上，供 hooks / 组件经 usePlatform() 调用。
 */
export interface MiniWindowPlatformExtension {
  dragMiniWindow?(payload: { phase: "start" | "move" | "end"; dx?: number; dy?: number }): Promise<void>;
  setMiniWindowPinned?(pinned: boolean): Promise<void>;
  expandMiniWindowToMain?(input?: ExpandMiniWindowToMainOptions): Promise<void>;
  toggleMiniWindow?(): Promise<void>;
  openScreenInkOverlay?(options?: OpenScreenInkOverlayOptions): Promise<OpenScreenInkOverlayResult>;
  revealMiniWindowForBackgroundReply?(
    options?: RevealMiniWindowForBackgroundReplyOptions,
  ): Promise<RevealMiniWindowForBackgroundReplyResult>;
  onMiniWindowSelectSession?(
    handler: (payload: MiniWindowSelectSessionPayload) => void,
  ): () => void;
  getScreenInkStagedDraft?(): Promise<ScreenInkStagedDraftSnapshot>;
  removeScreenInkStagedItem?(stageId: string): Promise<ScreenInkStagedDraftSnapshot>;
  clearScreenInkStagedDraft?(stageIds?: string[]): Promise<ScreenInkStagedDraftSnapshot>;
  onScreenInkStagedDraftChanged?(
    handler: (snapshot: ScreenInkStagedDraftSnapshot) => void,
  ): () => void;
  onScreenInkResult?(handler: (event: ScreenInkOverlayEvent) => void): () => void;
  onScreenInkSendStagedDraft?(
    handler: (event: ScreenInkSendStagedDraftEvent) => void,
  ): () => void;
  reportDisplayedSession?(input: {
    surface: "main" | "mini";
    target: ScreenInkTargetSession | null;
    mainChatOccludedByFullView?: boolean;
  }): void;
  getMiniWindowInitialTarget?(): Promise<ScreenInkTargetSession | null>;
  onMiniWindowTargetSync?(handler: (target: ScreenInkTargetSession | null) => void): () => void;
}
