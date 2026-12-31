/**
 * 后台小浮窗 Main 侧 IPC 与联动纯适配器（工单 05 Track H）。
 *
 * 不 import electron 运行时、不 import main/index.ts、绝不 spawn 第二个 Host / CLI：
 * Main 在 index.ts 注入真实 ipcMain / BrowserWindow 适配器，本模块只负责：
 * - 注册 toggleMiniWindow / setMiniWindowPinned / expandMiniWindowToMain 并校验 sender；
 * - 生成 revealMiniWindowForBackgroundReply 处理器（主窗可见/最小化判定 + 通知小浮窗切换会话）；
 * - 生成 expandMiniWindowToMain 处理器（恢复/聚焦主窗并定位到同一会话）。
 */
import {
  PlatformChannels,
  type ExpandMiniWindowToMainOptions,
  type FocusTaskRequest,
  type MiniWindowSelectSessionPayload,
  type RevealMiniWindowForBackgroundReplyOptions,
  type RevealMiniWindowForBackgroundReplyResult,
} from "@zcode/shared";
import { shouldRevealMiniWindowForBackgroundReply } from "./zcodeMiniWindowGeometry.js";
import type {
  MiniWindowLogger,
  ZCodeMiniWindowController,
} from "./zcodeMiniWindowTypes.js";

export interface MiniWindowMainWindowState {
  readonly visible: boolean;
  readonly minimized?: boolean;
  readonly mainChatOccludedByFullView?: boolean;
}

export interface CreateMiniWindowRevealHandlerOptions {
  readonly controller: Pick<ZCodeMiniWindowController, "getState" | "revealForBackgroundReply">;
  readonly getMainWindowState: () => MiniWindowMainWindowState | null;
  readonly onSessionSelected?: (payload: MiniWindowSelectSessionPayload) => void;
  readonly logger?: MiniWindowLogger;
}

/**
 * 后台画笔提问回复联动：
 * - 小浮窗未启用/已关闭/主窗不存在时安全降级；
 * - 主窗可见且未最小化时不重复弹小浮窗（返回 main_window_foreground）；
 * - 主窗隐藏/最小化时用 showInactive() 在记忆位置唤出，并把目标会话推给小浮窗。
 */
export function createMiniWindowRevealHandler(
  options: CreateMiniWindowRevealHandlerOptions,
): (payload?: RevealMiniWindowForBackgroundReplyOptions) => RevealMiniWindowForBackgroundReplyResult {
  return (payload) => {
    const state = options.controller.getState();
    if (state.disposed || state.mainWindowClosed) {
      return { revealed: false, reason: "mini_window_closed" };
    }
    if (!state.enabled) {
      return { revealed: false, reason: "mini_window_disabled" };
    }
    const mainState = options.getMainWindowState();
    if (!mainState) {
      return { revealed: false, reason: "main_window_unavailable" };
    }
    const mainWindowVisible = mainState.visible;
    const mainWindowMinimized = mainState.minimized === true;
    const background = {
      mainWindowVisible,
      mainWindowMinimized,
      ...(mainState.mainChatOccludedByFullView === undefined ? {} : {
        mainChatOccludedByFullView: mainState.mainChatOccludedByFullView,
      }),
    };
    if (!shouldRevealMiniWindowForBackgroundReply(background)) {
      return { revealed: false, reason: "main_window_foreground" };
    }
    options.controller.revealForBackgroundReply(background);
    if (payload?.sessionId) {
      options.onSessionSelected?.({
        sessionId: payload.sessionId,
        ...(payload.workspacePath ? { workspacePath: payload.workspacePath } : {}),
      });
    }
    return { revealed: true, reason: "background_reply" };
  };
}

export interface MiniWindowMainWindowHandle {
  isMinimized(): boolean;
  restore(): void;
  isVisible(): boolean;
  show(): void;
  focus(): void;
  sendFocusTask(payload: FocusTaskRequest): void;
}

/**
 * 主窗口关闭时是否关闭小浮窗：
 * - 小浮窗 attachment 绑定到该主窗口 Host（关闭后 Host 随之释放）→ 必须关闭；
 * - 已无其他主窗口（最后一个主窗关闭）→ 必须关闭；
 * - 仍有其他主窗口且小浮窗绑定的是别的窗口 → 保留。
 */
export function shouldCloseMiniWindowOnMainWindowClosed(input: {
  readonly closedMainWindowId: number;
  readonly boundMainWindowId: number | null;
  readonly remainingMainWindowIds: readonly number[];
}): boolean {
  return (
    input.boundMainWindowId === input.closedMainWindowId ||
    input.remainingMainWindowIds.length === 0
  );
}

export interface CreateMiniWindowExpandToMainHandlerOptions {
  readonly getMainWindow: () => MiniWindowMainWindowHandle | null;
  readonly logger?: MiniWindowLogger;
}

export interface MiniWindowExpandToMainContext {
  readonly sessionId?: string;
  readonly workspacePath?: string;
  readonly workspaceIdentity?: string;
  readonly pinned?: boolean;
}

/** 「在主窗口展开」：恢复/显示/聚焦主窗，并把同一会话定位请求发给主窗 renderer。 */
export function createMiniWindowExpandToMainHandler(
  options: CreateMiniWindowExpandToMainHandlerOptions,
): (context: MiniWindowExpandToMainContext) => void {
  return (context) => {
    const win = options.getMainWindow();
    if (!win) {
      options.logger?.warn?.("[mini-window] no main window available to expand into");
      return;
    }
    try {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
      if (context.sessionId) {
        win.sendFocusTask({
          taskId: context.sessionId,
          ...(context.workspacePath ? { workspacePath: context.workspacePath } : {}),
          ...(context.workspaceIdentity
            ? { workspaceIdentity: context.workspaceIdentity }
            : {}),
        });
      }
    } catch (error) {
      options.logger?.warn?.("[mini-window] expand to main failed", error);
    }
  };
}

export interface MiniWindowIpcSenderLike {
  readonly id: number;
}

export interface MiniWindowIpcEventLike {
  readonly sender: MiniWindowIpcSenderLike;
}

export interface MiniWindowIpcMainLike {
  handle(
    channel: string,
    listener: (event: MiniWindowIpcEventLike, payload?: unknown) => unknown,
  ): void;
}

export interface RegisterMiniWindowIpcOptions {
  readonly ipcMain: MiniWindowIpcMainLike;
  readonly controller: Pick<
    ZCodeMiniWindowController,
    "toggle" | "setPinned" | "expandToMain" | "ownsWebContents" | "drag"
  >;
  /** 校验主窗口 renderer sender（小浮窗自身经 controller.ownsWebContents 校验）。 */
  readonly isMainWindowWebContents: (webContentsId: number) => boolean;
  readonly logger?: MiniWindowLogger;
}

export function parseExpandMiniWindowToMainOptions(
  raw: unknown,
): ExpandMiniWindowToMainOptions | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const parsed: ExpandMiniWindowToMainOptions = {};
  if (typeof record.sessionId === "string" && record.sessionId.trim()) {
    parsed.sessionId = record.sessionId.trim();
  }
  if (typeof record.workspacePath === "string" && record.workspacePath.trim()) {
    parsed.workspacePath = record.workspacePath;
  }
  if (typeof record.workspaceIdentity === "string" && record.workspaceIdentity.trim()) {
    parsed.workspaceIdentity = record.workspaceIdentity;
  }
  return parsed;
}

/** 注册小浮窗 IPC：只接受小浮窗自身或主窗口 renderer 的 sender，非法 sender 忽略并告警。 */
export function registerMiniWindowIpc(options: RegisterMiniWindowIpcOptions): void {
  const { ipcMain, controller } = options;
  const isAuthorized = (senderId: number): boolean =>
    controller.ownsWebContents(senderId) || options.isMainWindowWebContents(senderId);
  const warnUnauthorized = (channel: string, senderId: number): void => {
    options.logger?.warn?.(
      `[mini-window] rejected ${channel} from unauthorized webContents=${senderId}`,
    );
  };

  ipcMain.handle(PlatformChannels.ToggleMiniWindow, (event) => {
    if (!isAuthorized(event.sender.id)) {
      warnUnauthorized("toggleMiniWindow", event.sender.id);
      return;
    }
    controller.toggle();
  });

  ipcMain.handle(PlatformChannels.DragMiniWindow, (event, payload) => {
    if (!isAuthorized(event.sender.id)) {
      warnUnauthorized("dragMiniWindow", event.sender.id);
      return;
    }
    if (!payload || typeof payload !== "object") return;
    const raw = payload as { phase?: unknown; dx?: unknown; dy?: unknown };
    if (raw.phase !== "start" && raw.phase !== "move" && raw.phase !== "end") return;
    controller.drag?.({
      phase: raw.phase,
      ...(typeof raw.dx === "number" && Number.isFinite(raw.dx) ? { dx: raw.dx } : {}),
      ...(typeof raw.dy === "number" && Number.isFinite(raw.dy) ? { dy: raw.dy } : {}),
    });
  });

  ipcMain.handle(PlatformChannels.SetMiniWindowPinned, (event, payload) => {
    if (!isAuthorized(event.sender.id)) {
      warnUnauthorized("setMiniWindowPinned", event.sender.id);
      return;
    }
    if (typeof payload !== "boolean") {
      options.logger?.warn?.("[mini-window] invalid setMiniWindowPinned payload");
      return;
    }
    controller.setPinned(payload);
  });

  ipcMain.handle(PlatformChannels.ExpandMiniWindowToMain, async (event, payload) => {
    if (!isAuthorized(event.sender.id)) {
      warnUnauthorized("expandMiniWindowToMain", event.sender.id);
      return;
    }
    await controller.expandToMain(parseExpandMiniWindowToMainOptions(payload));
  });
}
