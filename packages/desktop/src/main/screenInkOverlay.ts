/**
 * 单主屏用户画笔透明画布窗口与主屏合图协调（独立单屏画笔：纯发送至当前 ZCode 会话）。
 *
 * 状态唯一所有者：本控制器持有画笔窗口生命周期、当前 sessionId 与快捷键。
 * - 彻底独立于旧 cua-brain / cuaTransparentOverlay / cuaSteerService，
 *   只把一次性合图 base64 发给目标主窗口的 `ScreenInkResultBridge` 上传为 `zcode-artifact://` 后发送；
 * - 画笔窗口通过 `HostMessageTypes.AttachServicePort` 挂载到当前主窗口 Local Host（不新建 Host）。
 */
import { randomUUID } from "node:crypto";
import type { IpcMain } from "electron";
import {
  DESKTOP_VOICE_INPUT_SIGNAL_CHANNEL,
  HostResponseTypes,
  InternalChannels,
  PlatformChannels,
  isMainWindowInBackgroundState,
  type OpenScreenInkOverlayOptions,
  type OpenScreenInkOverlayResult,
  type RevealMiniWindowForBackgroundReplyOptions,
  type ScreenInkCancelRequest,
  type ScreenInkSessionContext,
  type ScreenInkTargetSession,
} from "@zcode/shared";
import {
  createMainWindowsThrottlingGuard,
  createScreenInkDisplayedTargetTracker,
  createScreenInkHostAttachmentManager,
  createScreenInkOperationHandlers,
  createScreenInkStagedDraftManager,
  isValidScreenInkLiveFrameRequest,
  isValidScreenInkSubmitCompositeRequest,
  registerScreenInkDraftAndTargetIpc,
} from "./screenInkOverlayOperations.js";
import {
  buildScreenInkSessionContext,
  createHandleRevealMiniWindow,
  createScreenInkMousePassThroughManager,
  notifyScreenInkMainWindowsClosed,
  registerGlobalShortcutSlot,
  registerScreenInkPassThroughIpc,
  resolveScreenInkShortcuts,
  unregisterGlobalShortcuts,
  type ScreenInkOverlayController,
  type ScreenInkOverlayControllerOptions,
  type ScreenInkOverlayWindowLike,
  type ScreenInkSettingsSnapshot,
  type TrackedScreenInkSession,
} from "./screenInkOverlayTypes.js";

export {
  setRevealMiniWindowForBackgroundReplyHandler,
  type RevealMiniWindowForBackgroundReplyHandler,
  type ScreenInkLiveFrameRequest,
  type ScreenInkLiveFrameResult,
  type ScreenInkOverlayController,
  type ScreenInkOverlayControllerOptions,
  type ScreenInkOverlayWindowLike,
} from "./screenInkOverlayTypes.js";

/** 独立画笔关闭后隐藏保留时长：3 分钟内重开 0 重建秒出，超时销毁窗口与 Host attachment 释放显存。 */
export const SCREEN_INK_IDLE_DESTROY_MS = 180_000;

export function createScreenInkOverlayController(
  options: ScreenInkOverlayControllerOptions,
): ScreenInkOverlayController {
  const { logger, screen, globalShortcut } = options;
  let penWindow: ScreenInkOverlayWindowLike | null = null;
  let activeSession: TrackedScreenInkSession | null = null;
  let desktopVoiceActive = false;
  let registeredShortcut: string | null = null;
  let disposed = false;
  let ipcRegistered = false;
  let globalShortcutTriggering = false;
  let idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
  const idleDestroyDelayMs: number = options.idleDestroyMs ?? SCREEN_INK_IDLE_DESTROY_MS;
  let openSequence = 0;
  let focusOnNextMouseExit = false;
  let isClosing = false;
  let lastNotifiedVisibility = false;
  let lastOpenedInBackground = false;
  let lastForegroundMainWebContentsId: number | undefined;
  const isWindowAlive = (
    win: ScreenInkOverlayWindowLike | null | undefined,
  ): win is ScreenInkOverlayWindowLike =>
    Boolean(win && !win.isDestroyed() && !win.webContents.isDestroyed());

  // 原因：未显式传入 getTargetMainWindowId 时，ReportDisplayedSession 按主窗 webContents.id 写入
  // mainReports，旧默认回退键 0 会导致始终读不到主窗目标与全视图遮挡态；
  // 依据：补默认解析器取当前聚焦或首个存活主窗的 webContents.id，显式传参时原行为不变。
  const displayedTargets = createScreenInkDisplayedTargetTracker(
    options.getTargetMainWindowId ??
      (() => {
        const alive = options.getMainApplicationWindows().filter((win) => isWindowAlive(win));
        return (alive.find((win) => win.isFocused()) ?? alive[0])?.webContents.id;
      }),
  );

  const isOpen = () => isWindowAlive(penWindow) && activeSession !== null && penWindow.isVisible();
  const syncVisibility = (): void => {
    const visible = isOpen();
    if (lastNotifiedVisibility === visible) return;
    // 以真正显示的窗口为准，冷启动等待首帧和隐藏后的回收不会产生虚假通知。
    lastNotifiedVisibility = visible;
    options.onVisibilityChanged?.(visible);
  };

  const setMainWindowsThrottling = createMainWindowsThrottlingGuard(
    options.getMainApplicationWindows,
    isWindowAlive,
  );
  const resolveDefaultTargetSession = (isBackground: boolean): ScreenInkTargetSession | null =>
    // 隐藏的小浮窗保留的是上次本地选择；重开会同步主窗，画笔也应使用同一个新目标。
    displayedTargets.resolveDefault(
      isBackground && (options.getMiniWindow?.()?.isVisible() ?? false),
    );

  let pendingColdOpenShow: { sessionId: string; isBackground: boolean } | null = null;

  const clearIdleDestroyTimer = (): void => {
    if (idleDestroyTimer !== null) {
      clearTimeout(idleDestroyTimer);
      idleDestroyTimer = null;
    }
  };

  const notifyMainWindowsClosed = (sessionId: string, reason: string): void => {
    notifyScreenInkMainWindowsClosed(options.getMainApplicationWindows, sessionId, reason);
  };

  const handleBroadcastChannel = (channel: string | undefined, payload: unknown): void => {
    if (channel === DESKTOP_VOICE_INPUT_SIGNAL_CHANNEL) {
      desktopVoiceActive = (payload as { active?: unknown } | null)?.active === true;
    }
  };

  const hostAttachments = createScreenInkHostAttachmentManager({
    options,
    isWindowAlive,
    getPenWindow: () => penWindow,
    getActiveSessionId: () => activeSession?.sessionId ?? null,
    isDisposed: () => disposed,
    onBroadcast: handleBroadcastChannel,
  });

  const detachHostAttachment = (): void => hostAttachments.detachAll();

  const stagedDraft = createScreenInkStagedDraftManager({
    options,
    isWindowAlive,
    getActiveSession: () =>
      activeSession
        ? {
            sessionId: activeSession.sessionId,
            entrySource: activeSession.entrySource,
            originWebContentsId:
              activeSession.originWebContentsId ?? lastForegroundMainWebContentsId,
            openedInBackground: lastOpenedInBackground,
          }
        : null,
  });

  const isAuthorizedDraftSender = (event: unknown): boolean => {
    const senderId = (event as { sender?: { id?: number } } | null)?.sender?.id;
    if (senderId === undefined) return false;
    if (isWindowAlive(penWindow) && senderId === penWindow.webContents.id) return true;
    const miniWin = options.getMiniWindow?.();
    if (isWindowAlive(miniWin) && senderId === miniWin.webContents.id) return true;
    return options
      .getMainApplicationWindows()
      .some((mainWin) => isWindowAlive(mainWin) && mainWin.webContents.id === senderId);
  };

  const mousePassThroughManager = createScreenInkMousePassThroughManager({
    getPenWindow: () => penWindow,
    getMainApplicationWindows: options.getMainApplicationWindows,
    globalShortcut,
    platform: options.platform,
    isShortcutRecordingActive: options.isShortcutRecordingActive,
    onStepTool: (direction) => {
      if (!isWindowAlive(penWindow)) return;
      focusOnNextMouseExit = true;
      try {
        penWindow.webContents.send(InternalChannels.ScreenInkStepTool, { direction });
      } catch (error) {
        logger.debug?.("[screen-ink] send step tool failed", error);
      }
    },
    onDoubleEscape: () => {
      void close("double_escape");
    },
    screen: options.screen,
    logger,
  });

  const destroyHiddenPenWindow = (reason: string): void => {
    clearIdleDestroyTimer();
    pendingColdOpenShow = null;
    hostAttachments.markRendererReady(null);
    const win = penWindow;
    const closedSessionId = activeSession ? activeSession.sessionId : null;
    mousePassThroughManager.dispose();
    if (closedSessionId !== null) {
      operations.onSessionClosed(closedSessionId);
    }
    penWindow = null;
    activeSession = null;
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch (error) {
        logger.debug?.("[screen-ink] idle destroy failed", error);
      }
    }
    if (closedSessionId !== null) {
      notifyMainWindowsClosed(closedSessionId, `destroyed:${reason}`);
    }
    // 释放 Main 侧 Host MessagePort 与广播订阅，下次 Alt+D 按需懒重建 attachment。
    detachHostAttachment();
    syncVisibility();
  };

  const scheduleIdleDestroy = (): void => {
    clearIdleDestroyTimer();
    if (disposed || !penWindow) return;
    idleDestroyTimer = setTimeout(() => {
      idleDestroyTimer = null;
      if (disposed) return;
      // 双保险：仅当窗口仍处于隐藏（未重新打开）状态时才销毁。
      if (isWindowAlive(penWindow) && !penWindow.isVisible()) {
        logger.info?.(`[screen-ink] idle ${idleDestroyDelayMs}ms reached, destroying pen window`);
        destroyHiddenPenWindow("idle_timeout");
      }
    }, idleDestroyDelayMs);
    (idleDestroyTimer as { unref?: () => void }).unref?.();
  };

  const handleHostPushMessage = (msg: unknown): void => {
    if (!msg || typeof msg !== "object") return;
    const type = (msg as { type?: unknown }).type;
    if (type === HostResponseTypes.Broadcast) {
      const message = (msg as { message?: { channel?: string; payload?: unknown } }).message;
      if (message) handleBroadcastChannel(message.channel, message.payload);
    }
  };

  const buildContext = (
    sessionId: string,
    entrySource: "correction-bar" | "alt-d",
    settings: ScreenInkSettingsSnapshot,
    bounds: { x: number; y: number; width: number; height: number },
    scaleFactor: number,
    opts?: OpenScreenInkOverlayOptions,
    extra?: {
      initialMousePassThrough?: boolean;
      openSequence?: number;
      defaultTargetSession?: ScreenInkTargetSession | null;
    },
  ): ScreenInkSessionContext =>
    buildScreenInkSessionContext({
      sessionId,
      entrySource,
      settings,
      bounds,
      scaleFactor,
      locale: options.getLocale(),
      hasHostAttachment: hostAttachments.hasMainAttachment(),
      cuaTaskId: opts?.cuaTaskId,
      originWebContentsId: opts?.originWebContentsId,
      desktopVoiceCommandActive: desktopVoiceActive,
      initialMousePassThrough: extra?.initialMousePassThrough,
      openSequence: extra?.openSequence,
      defaultTargetSession: extra?.defaultTargetSession,
    });

  const createPenWindow = (bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): ScreenInkOverlayWindowLike => {
    const win = options.createWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      transparent: true,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      focusable: true,
      alwaysOnTop: true,
      backgroundColor: "#00000000",
      show: false,
      title: "ZCode Screen Ink",
      webPreferences: {
        preload: options.getPreloadPath(),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
        zoomFactor: 1,
      },
    });
    const resetZoomFactor = () => {
      try {
        if (!win.isDestroyed() && win.webContents.setZoomFactor) {
          win.webContents.setZoomFactor(1);
        }
      } catch (error) {
        logger.debug?.("[screen-ink] resetZoomFactor failed", error);
      }
    };
    resetZoomFactor();
    win.webContents.on?.("did-finish-load", resetZoomFactor);
    win.webContents.on?.("dom-ready", resetZoomFactor);
    // 平时关闭防截屏（取消 WDA_EXCLUDEFROMCAPTURE），让 MiniSkydive GDI BitBlt 可见屏幕画笔；
    // 发送 current-chat 抓底图时由 capturePrimaryScreen 短暂切换 setContentProtection(true)。
    try {
      win.setContentProtection(false);
    } catch (error) {
      logger.warn?.("[screen-ink] setContentProtection(false) failed", error);
    }
    win.setAlwaysOnTop(true, "screen-saver");
    win.setBounds(bounds);
    win.on("closed", () => {
      if (penWindow === win) {
        pendingColdOpenShow = null;
        hostAttachments.markRendererReady(null);
        mousePassThroughManager.dispose();
        hostAttachments.detachRenderer();
        penWindow = null;
        activeSession = null;
        setMainWindowsThrottling(true);
        syncVisibility();
      }
    });
    return win;
  };

  const loadPenWindowContent = (win: ScreenInkOverlayWindowLike): Promise<unknown> => {
    const devUrl = options.getRendererDevUrl();
    if (devUrl) {
      const url = new URL(devUrl);
      url.searchParams.set("windowKind", "screen-ink");
      return win.loadURL(url.toString());
    }
    return win.loadFile(options.getRendererHtmlPath(), {
      query: { windowKind: "screen-ink" },
    });
  };

  const applyWindowPresentation = (
    win: ScreenInkOverlayWindowLike,
    isBackground: boolean,
  ): void => {
    if (!isWindowAlive(win)) return;
    win.setAlwaysOnTop(true, "screen-saver");
    if (isBackground) {
      win.showInactive();
    } else {
      win.moveTop();
      win.show();
      win.focus();
    }
    mousePassThroughManager.setEnabled(isBackground);
    if (isBackground) {
      const miniWin = options.getMiniWindow?.();
      if (isWindowAlive(miniWin) && miniWin.isVisible()) {
        miniWin.setAlwaysOnTop(true, "screen-saver", 1);
        miniWin.showInactive();
        miniWin.moveTop();
      }
    }
  };

  const revealPendingColdOpen = (): void => {
    const pending = pendingColdOpenShow;
    if (
      !pending ||
      !activeSession ||
      pending.sessionId !== activeSession.sessionId ||
      !isWindowAlive(penWindow)
    ) {
      return;
    }
    pendingColdOpenShow = null;
    if (pending.isBackground) {
      options.onOpenInBackground?.({ entrySource: activeSession.entrySource });
    } else {
      setMainWindowsThrottling(false);
    }
    applyWindowPresentation(penWindow, pending.isBackground);
    syncVisibility();
  };

  const open = async (
    opts: OpenScreenInkOverlayOptions = {},
  ): Promise<OpenScreenInkOverlayResult> => {
    if (disposed) {
      return { opened: false, entrySource: opts.source ?? "alt-d", reason: "disposed" };
    }
    const entrySource = opts.source ?? "alt-d";
    // 必须在 penWindow.show()/focus() 之前采样主窗状态，否则主窗会因画笔聚焦被误判为后台。
    // 侧边栏全视图展示非会话标签遮住主聊天时，同样视为后台（联动小浮窗并取小浮窗/主窗默认目标）。
    const mainBgState = options.getMainWindowBackgroundState
      ? options.getMainWindowBackgroundState()
      : null;
    const mainChatOccludedByFullView = displayedTargets.isMainChatOccludedByFullView();
    const isBackground =
      mainChatOccludedByFullView ||
      (options.getMainWindowBackgroundState ? isMainWindowInBackgroundState(mainBgState) : false);
    lastOpenedInBackground = isBackground;
    let resolvedOriginWebContentsId = opts.originWebContentsId;
    if (!isBackground && resolvedOriginWebContentsId === undefined) {
      const focusedMain = options
        .getMainApplicationWindows()
        .find((win) => isWindowAlive(win) && win.isFocused());
      if (focusedMain) resolvedOriginWebContentsId = focusedMain.webContents.id;
    }
    if (!isBackground && resolvedOriginWebContentsId !== undefined) {
      lastForegroundMainWebContentsId = resolvedOriginWebContentsId;
    }
    openSequence += 1;
    const currentOpenSequence = openSequence;
    const defaultTargetSession = resolveDefaultTargetSession(isBackground);

    if (isWindowAlive(penWindow) && activeSession) {
      clearIdleDestroyTimer();
      let latestSettings: ScreenInkSettingsSnapshot | null = null;
      try {
        latestSettings = await options.getSettings();
      } catch {
        // 设置读取失败保留上次快照
      }
      if (disposed || !isWindowAlive(penWindow) || !activeSession) {
        return { opened: false, entrySource, reason: "disposed" };
      }
      void hostAttachments.ensure(resolvedOriginWebContentsId);
      const nextContext: ScreenInkSessionContext = latestSettings
        ? buildContext(
            activeSession.sessionId,
            entrySource,
            latestSettings,
            activeSession.context.screenDip,
            activeSession.context.screenDip.scaleFactor || 1,
            {
              ...opts,
              originWebContentsId: resolvedOriginWebContentsId ?? activeSession.originWebContentsId,
            },
            {
              initialMousePassThrough: isBackground,
              openSequence: currentOpenSequence,
              defaultTargetSession,
            },
          )
        : {
            ...activeSession.context,
            entrySource,
            ...(resolvedOriginWebContentsId !== undefined
              ? { originWebContentsId: resolvedOriginWebContentsId }
              : {}),
            desktopVoiceCommandActive: desktopVoiceActive,
            initialMousePassThrough: isBackground,
            openSequence: currentOpenSequence,
            defaultTargetSession,
          };
      activeSession = {
        ...activeSession,
        entrySource,
        context: nextContext,
        ...(resolvedOriginWebContentsId !== undefined
          ? { originWebContentsId: resolvedOriginWebContentsId }
          : {}),
      };
      if (pendingColdOpenShow && pendingColdOpenShow.sessionId === activeSession.sessionId) {
        // 原因：冷启动渲染层尚未就绪时再次触发 open()，仅更新目标前后台态，避免提前 show() 引发光标闪烁。
        pendingColdOpenShow.isBackground = isBackground;
      } else {
        if (isBackground) {
          options.onOpenInBackground?.({ entrySource });
        } else {
          // 前台画笔覆盖主窗期间临时取消节流，让相关更新立即可见。
          setMainWindowsThrottling(false);
        }
        applyWindowPresentation(penWindow, isBackground);
        syncVisibility();
      }
      penWindow.webContents.send(InternalChannels.ScreenInkContextUpdated, nextContext);
      logger.info?.(
        `[screen-ink] reopened (warm) entrySource=${entrySource} background=${isBackground}`,
      );
      return {
        opened: true,
        entrySource: activeSession.entrySource,
        sessionId: activeSession.sessionId,
      };
    }
    clearIdleDestroyTimer();

    void hostAttachments.ensure(resolvedOriginWebContentsId, { attachRenderer: false });

    const display = screen.getPrimaryDisplay();
    const scaleFactor = display.scaleFactor || 1;
    let settings: ScreenInkSettingsSnapshot = {};
    try {
      settings = await options.getSettings();
    } catch {
      // 设置读取失败使用默认画笔参数
    }
    if (disposed) return { opened: false, entrySource, reason: "disposed" };

    const sessionId = randomUUID();
    const context = buildContext(
      sessionId,
      entrySource,
      settings,
      display.bounds,
      scaleFactor,
      { ...opts, originWebContentsId: resolvedOriginWebContentsId },
      {
        initialMousePassThrough: isBackground,
        openSequence: currentOpenSequence,
        defaultTargetSession,
      },
    );

    const win = createPenWindow(display.bounds);
    penWindow = win;
    hostAttachments.markRendererReady(null);
    // 原因：冷启动渲染层尚未加载完就 show()/focus() 会在 Windows 上导致鼠标在箭头与画笔十字之间闪烁；
    // 延后到 ScreenInkRendererReady 后一次性显示，彻底消除启动期闪烁。
    pendingColdOpenShow = { sessionId, isBackground };
    activeSession = {
      sessionId,
      context,
      win,
      entrySource,
      ...(resolvedOriginWebContentsId !== undefined
        ? { originWebContentsId: resolvedOriginWebContentsId }
        : {}),
    };

    void loadPenWindowContent(win).catch((error) => {
      logger.warn?.("[screen-ink] failed to load pen renderer", error);
      if (penWindow === win && pendingColdOpenShow?.sessionId === sessionId) {
        destroyHiddenPenWindow("load_failed");
      }
    });

    logger.info?.(`[screen-ink] opened entrySource=${entrySource} background=${isBackground}`);
    return { opened: true, entrySource, sessionId };
  };

  const close = async (reason = "user_close"): Promise<void> => {
    if (isClosing) return;
    isClosing = true;
    try {
      const session = activeSession;
      const win = penWindow;
      pendingColdOpenShow = null;
      focusOnNextMouseExit = false;
      setMainWindowsThrottling(true);
      mousePassThroughManager.dispose();
      if (win && !win.isDestroyed()) {
        try {
          win.setIgnoreMouseEvents?.(false);
          win.hide();
        } catch (error) {
          logger.debug?.("[screen-ink] hide failed", error);
        }
      }
      if (session) {
        operations.onSessionClosed(session.sessionId);
        notifyMainWindowsClosed(session.sessionId, reason);
        logger.info?.(`[screen-ink] closed reason=${reason}`);
        scheduleIdleDestroy();
      } else if (isWindowAlive(win) && !win.isVisible()) {
        scheduleIdleDestroy();
      }
      // 先隐藏画笔再通知宿主同步隐藏小浮窗，避免 miniWindow onVisibilityChanged 反向重入 close()。
      syncVisibility();
    } finally {
      isClosing = false;
    }
  };

  const operations = createScreenInkOperationHandlers({
    options,
    getPenWindow: () => penWindow,
    getSession: () =>
      activeSession
        ? {
            sessionId: activeSession.sessionId,
            entrySource: activeSession.entrySource,
            ...(activeSession.originWebContentsId !== undefined
              ? { originWebContentsId: activeSession.originWebContentsId }
              : {}),
          }
        : null,
    getOpenedInBackground: () => lastOpenedInBackground,
    isWindowAlive,
    stageComposite: (req) => stagedDraft.stage(req),
    close,
  });

  const handleShortcutTrigger = (): void => {
    if (disposed || options.isShortcutRecordingActive?.()) return;
    if (globalShortcutTriggering) return;
    globalShortcutTriggering = true;
    void (async () => {
      try {
        // Alt+X 语义统一为：按一次同时进入画笔与小浮窗，再按一次（无论焦点或穿透态）同时退出。
        if (isWindowAlive(penWindow) && activeSession && penWindow.isVisible()) {
          await close("shortcut_toggle");
          return;
        }
        await open({ source: "alt-d" });
      } finally {
        globalShortcutTriggering = false;
      }
    })();
  };

  const refreshShortcut = async (): Promise<void> => {
    if (disposed) return;
    const { screenInk } = await resolveScreenInkShortcuts(options.getSettings);
    if (disposed) return;
    registeredShortcut = registerGlobalShortcutSlot({
      globalShortcut,
      logger,
      label: "screenInk",
      accelerator: screenInk,
      current: registeredShortcut,
      handler: handleShortcutTrigger,
    });
  };

  const handleRevealMiniWindow = createHandleRevealMiniWindow(options, logger);

  const registerIpc = (ipcMain: IpcMain): void => {
    if (ipcRegistered) return;
    ipcRegistered = true;

    ipcMain.handle(PlatformChannels.OpenScreenInkOverlay, async (event, rawOpts: unknown) => {
      const opts = (
        rawOpts && typeof rawOpts === "object" ? rawOpts : {}
      ) as OpenScreenInkOverlayOptions;
      return open({ ...opts, originWebContentsId: opts.originWebContentsId ?? event.sender.id });
    });

    ipcMain.handle(PlatformChannels.CancelScreenInkOverlay, async (_event, reason: unknown) => {
      await close(typeof reason === "string" && reason ? reason : "platform_cancel");
    });

    registerScreenInkPassThroughIpc(ipcMain, {
      getPenWindow: () => penWindow,
      getMainApplicationWindows: options.getMainApplicationWindows,
      getMiniWindow: options.getMiniWindow,
      logger,
      manager: mousePassThroughManager,
      onMouseModeSet: (ignore) => {
        if (!ignore && focusOnNextMouseExit) {
          focusOnNextMouseExit = false;
          if (isWindowAlive(penWindow) && penWindow.isVisible()) {
            penWindow.focus();
          }
        }
      },
    });

    registerScreenInkDraftAndTargetIpc(ipcMain, {
      isAuthorizedDraftSender,
      isSenderPenWindow: operations.isSenderPenWindow,
      stagedDraft,
      displayedTargets,
      getMainSenderId: (event) => {
        const senderId = (event as { sender?: { id?: number } }).sender?.id;
        return options.getMainApplicationWindows().some((win) => win.webContents.id === senderId)
          ? senderId
          : undefined;
      },
      getMiniSenderId: (event) => {
        const senderId = (event as { sender?: { id?: number } }).sender?.id;
        return options.getMiniWindow?.()?.webContents.id === senderId ? senderId : undefined;
      },
      getMiniWindowInitialTarget: options.getMiniWindowInitialTarget,
    });

    ipcMain.handle(PlatformChannels.RevealMiniWindowForBackgroundReply, async (event, payload) => {
      return handleRevealMiniWindow(
        event.sender?.id,
        payload as RevealMiniWindowForBackgroundReplyOptions | undefined,
      );
    });

    ipcMain.handle(InternalChannels.ScreenInkRendererReady, (event) => {
      if (!operations.isSenderPenWindow(event) || !activeSession || !isWindowAlive(penWindow)) {
        return null;
      }
      hostAttachments.markRendererReady(penWindow.webContents.id);
      if (hostAttachments.hasMainAttachment()) {
        hostAttachments.attachRendererPort(true);
      } else {
        void hostAttachments.ensure(activeSession.originWebContentsId, {
          attachRenderer: true,
          replaceRenderer: true,
        });
      }
      if (desktopVoiceActive) {
        penWindow.webContents.send(InternalChannels.ScreenInkDesktopVoiceCommand, {
          active: true,
        });
      }
      const contextToReturn = activeSession.context;
      revealPendingColdOpen();
      penWindow.webContents.send(InternalChannels.ScreenInkMouseModeChanged, {
        active: mousePassThroughManager.isEnabled(),
      });
      return contextToReturn;
    });

    ipcMain.handle(InternalChannels.ScreenInkCapturePrimaryScreen, async (event, sessionId) => {
      if (!operations.isSenderPenWindow(event) || typeof sessionId !== "string") {
        return { ok: false, error: "forbidden" };
      }
      return operations.capturePrimaryScreen(sessionId);
    });

    ipcMain.handle(InternalChannels.ScreenInkSubmitComposite, async (event, raw: unknown) => {
      if (!operations.isSenderPenWindow(event)) {
        return { ok: false, status: "failed", error: "forbidden" };
      }
      if (!isValidScreenInkSubmitCompositeRequest(raw)) {
        return { ok: false, status: "failed", error: "invalid_payload" };
      }
      return operations.submitComposite(raw);
    });

    ipcMain.handle(InternalChannels.ScreenInkSubmitLiveFrame, async (event, raw: unknown) => {
      if (!operations.isSenderPenWindow(event)) {
        return { ok: false, status: "failed", error: "forbidden" };
      }
      if (!isValidScreenInkLiveFrameRequest(raw)) {
        return { ok: false, status: "failed", error: "invalid_payload" };
      }
      return operations.submitLiveFrame(raw);
    });

    ipcMain.handle(InternalChannels.ScreenInkRequestClose, async (event, raw: unknown) => {
      if (!operations.isSenderPenWindow(event)) return;
      const req = (raw ?? {}) as ScreenInkCancelRequest;
      if (req.sessionId && activeSession && req.sessionId !== activeSession.sessionId) return;
      await close(req.reason ?? "renderer_request");
    });

    ipcMain.on(InternalChannels.ScreenInkNotifyStroke, () => {});
    ipcMain.on(InternalChannels.ScreenInkNotifyVoiceSpeaking, () => {});
    ipcMain.on(InternalChannels.ScreenInkRequestCorrection, () => {});
  };

  return {
    open,
    close,
    cancelFromPlatform: (reason?: string) => close(reason ?? "platform_cancel"),
    ownsWindow: (candidate: object) => Boolean(penWindow && candidate === penWindow),
    isOpen,
    isMainChatOccludedByFullView: displayedTargets.isMainChatOccludedByFullView,
    getMainTarget: displayedTargets.getMainTarget,
    forgetMainWindow: displayedTargets.forgetMainWindow,
    refreshShortcut,
    registerIpc,
    refreshActiveTask: async () => {},
    handleHostPushMessage,
    softPauseActiveTask: () => {},
    setDesktopVoiceActive: (active: boolean) => {
      desktopVoiceActive = active === true;
      if (isWindowAlive(penWindow)) {
        try {
          penWindow.webContents.send(InternalChannels.ScreenInkDesktopVoiceCommand, {
            active: desktopVoiceActive,
          });
        } catch (error) {
          logger.debug?.("[screen-ink] send desktop voice command failed", error);
        }
      }
    },
    isDesktopVoiceActive: () => desktopVoiceActive,
    toggleVoiceCommand: async () => false,
    handleRevealMiniWindow,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearIdleDestroyTimer();
      pendingColdOpenShow = null;
      hostAttachments.markRendererReady(null);
      focusOnNextMouseExit = false;
      setMainWindowsThrottling(true);
      stagedDraft.reset();
      mousePassThroughManager.dispose();
      unregisterGlobalShortcuts(globalShortcut, [registeredShortcut]);
      registeredShortcut = null;
      desktopVoiceActive = false;
      if (activeSession) operations.onSessionClosed(activeSession.sessionId);
      const win = penWindow;
      penWindow = null;
      activeSession = null;
      if (win && !win.isDestroyed()) {
        try {
          win.destroy();
        } catch {
          // ignore
        }
      }
      detachHostAttachment();
      syncVisibility();
    },
  };
}
