/* eslint-disable max-lines -- 统一辅助悬浮窗控制器集中持有窗口生命周期、双形态几何、冻结切换、目标记忆与 Host attachment 所有权，拆分会让状态所有权分散。 */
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
  type ScreenInkSessionContext,
  type ScreenInkSurfaceState,
  type ScreenInkSurfaceCommand,
  type ScreenInkTargetSession,
} from "@zcode/shared";
import {
  createMainWindowsThrottlingGuard,
  createScreenInkDisplayedTargetTracker,
  createScreenInkHostAttachmentManager,
  createScreenInkOperationHandlers,
  createScreenInkStagedDraftManager,
  registerScreenInkDraftAndTargetIpc,
  normalizeScreenInkTargetSession,
  createScreenInkPlacement,
} from "./screenInkOverlayOperations.js";
import {
  buildScreenInkSessionContext,
  createHandleRevealMiniWindow,
  createScreenInkFreezeTransition,
  createScreenInkMousePassThroughManager,
  notifyScreenInkMainWindowsClosed,
  registerGlobalShortcutSlot,
  registerScreenInkPassThroughIpc,
  resolveScreenInkShortcuts,
  unregisterGlobalShortcuts,
  type ScreenInkGeometry,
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
  let idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
  const idleDestroyDelayMs: number = options.idleDestroyMs ?? SCREEN_INK_IDLE_DESTROY_MS;
  let openSequence = 0;
  let drawerShortcut: string | null = null;
  let expanded = false;
  let pinned = true;
  let drawing = false;
  let priorForeground: bigint | null = null;
  let geometry: ScreenInkGeometry | undefined;
  let surface: ScreenInkSurfaceState | undefined;
  let envelopeHeight = 112;
  let lightbox = false;
  let popup = false;
  let lastExternalForeground: bigint | null = null;
  let drag: { start: ScreenInkGeometry; resize: boolean } | null = null;
  const placement = createScreenInkPlacement(screen);
  const layout = () =>
    placement.layout({ geometry, envelopeHeight, lightbox, expanded, drawing, pinned, popup });
  const syncSurface = () => {
    if (!isWindowAlive(penWindow)) return;
    const { bounds, state } = layout();
    const current = penWindow.getBounds?.();
    if (
      !current ||
      current.x !== bounds.x ||
      current.y !== bounds.y ||
      current.width !== bounds.width ||
      current.height !== bounds.height
    ) {
      mousePassThroughManager.clearChromeRects();
      penWindow.setBounds(bounds);
    }
    if (JSON.stringify(surface) !== JSON.stringify(state)) {
      surface = state;
      penWindow.webContents.send(InternalChannels.ScreenInkSurfaceChanged, state);
    }
  };
  const restoreDrawingFocus = () => {
    if (!drawing) return;
    drawing = false;
    const previous = priorForeground;
    priorForeground = null;
    if (!isWindowAlive(penWindow)) return;
    const ownedFocus = penWindow.isFocused();
    // 根因：全屏透明窗在 Windows 下即使开启 setIgnoreMouseEvents(true, { forward: true }) 仍可能占用 OS 前景焦点，
    // 导致鼠标滚轮落到透明窗而被吞掉/无法路由到底层网页与应用，必须先点击一次屏幕才恢复滚动。
    // 修复依据：仅在从画笔态退出（drawing=true）时显式 blur()，并在 Windows 通过既有 user32.dll 封装
    // 将焦点归还给进入画笔前记录且仍有效可见的原前台 HWND；鼠标态（drawing=false）用户主动点击悬浮条输入框时不 blur，避免打断打字焦点。
    penWindow.blur();
    if (ownedFocus && previous !== null) options.restoreForegroundWindow?.(previous);
  };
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
  let pendingColdOpenShow: string | null = null;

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
  });

  const detachHostAttachment = (): void => hostAttachments.detachAll();

  const stagedDraft = createScreenInkStagedDraftManager({
    options,
    isWindowAlive,
    getOverlayWindow: () => penWindow,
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
      try {
        penWindow.webContents.send(InternalChannels.ScreenInkStepTool, { direction });
      } catch (error) {
        logger.debug?.("[screen-ink] send step tool failed", error);
      }
    },
    readMiddleButtonDown: options.readMiddleButtonDown,
    onCursorSample: () => {
      if (isWindowAlive(penWindow))
        lastExternalForeground =
          options.readForegroundWindow?.(penWindow.getNativeWindowHandle?.()) ??
          lastExternalForeground;
    },
    onMiddleClick: (point) => void freeze.start(true, point),
    onDoubleEscape: () => {
      void close("double_escape");
    },
    screen: options.screen,
    logger,
  });

  const freeze = createScreenInkFreezeTransition({
    logger,
    capture: () => operations.capturePrimaryScreen(),
    holdMouse: (hold) => mousePassThroughManager.holdForCapture(hold),
    prepareSurface: async (id) => isOpen() || (await open({ source: "alt-d" }, id)).opened,
    getWindow: () => (isWindowAlive(penWindow) ? penWindow : null),
    onSettled: (ok, enter, cursor) => {
      if (!ok && !isOpen()) scheduleIdleDestroy();
      if (!ok || !enter || !isWindowAlive(penWindow)) return;
      setMainWindowsThrottling(false);
      enterDrawing(penWindow);
      syncVisibility();
      if (cursor) {
        const { x, y } = penWindow.getBounds?.() ?? screen.getPrimaryDisplay().bounds;
        penWindow.webContents.send(InternalChannels.ScreenInkFreezeChanged, {
          kind: "menu",
          x: cursor.x - x,
          y: cursor.y - y,
        });
      }
    },
  });
  const destroyHiddenPenWindow = (reason: string): void => {
    clearIdleDestroyTimer();
    pendingColdOpenShow = null;
    hostAttachments.markRendererReady(null);
    const win = penWindow;
    const closedSessionId = activeSession?.sessionId ?? null;
    freeze.resetRenderer();
    mousePassThroughManager.dispose();
    detachHostAttachment();
    surface = undefined;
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
      hasHostAttachment: hostAttachments.hasTarget(),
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
    win.setAlwaysOnTop(pinned, "screen-saver");
    win.setBounds(bounds);
    win.on("closed", () => {
      if (penWindow === win) {
        pendingColdOpenShow = null;
        hostAttachments.markRendererReady(null);
        freeze.resetRenderer();
        mousePassThroughManager.dispose();
        detachHostAttachment();
        surface = undefined;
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

  const enterDrawing = (win: ScreenInkOverlayWindowLike) => {
    if (!drawing)
      priorForeground =
        options.readForegroundWindow?.(win.getNativeWindowHandle?.()) ?? lastExternalForeground;
    drawing = true;
    syncSurface();
    mousePassThroughManager.setEnabled(false);
    win.setAlwaysOnTop(true, "screen-saver");
    win.show();
    win.moveTop();
    win.focus();
  };

  const showMouseSurface = (win: ScreenInkOverlayWindowLike) => {
    restoreDrawingFocus();
    win.setAlwaysOnTop(pinned, "screen-saver");
    syncSurface();
    win.showInactive();
    setMainWindowsThrottling(true);
    mousePassThroughManager.setEnabled(!lightbox);
  };

  const revealPendingColdOpen = (): void => {
    const pending = pendingColdOpenShow;
    if (
      !pending ||
      freeze.isPending() ||
      !activeSession ||
      pending !== activeSession.sessionId ||
      !isWindowAlive(penWindow)
    ) {
      return;
    }
    pendingColdOpenShow = null;
    showMouseSurface(penWindow);
    syncVisibility();
  };

  const open = async (
    opts: OpenScreenInkOverlayOptions = {},
    frameId?: number,
  ): Promise<OpenScreenInkOverlayResult> => {
    if (disposed) {
      return { opened: false, entrySource: opts.source ?? "alt-d", reason: "disposed" };
    }
    if (frameId === undefined) freeze.clear();
    const entrySource = opts.source ?? "alt-d";
    // 必须在 penWindow.show()/focus() 之前采样主窗状态，否则主窗会因画笔聚焦被误判为后台。
    // 侧边栏全视图展示非会话标签遮住主聊天时，同样视为后台以确定初始穿透态与投递目标。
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
    if (frameId !== undefined) clearIdleDestroyTimer();
    const defaultTargetSession = displayedTargets.resolveRemembered();
    if (frameId !== undefined && freeze.getId() !== frameId) return { opened: false, entrySource };

    if (isWindowAlive(penWindow) && activeSession) {
      clearIdleDestroyTimer();
      let latestSettings: ScreenInkSettingsSnapshot | null = null;
      try {
        latestSettings = await options.getSettings();
      } catch {
        // 设置读取失败保留上次快照
      }
      if (
        disposed ||
        currentOpenSequence !== openSequence ||
        (frameId !== undefined && freeze.getId() !== frameId) ||
        !isWindowAlive(penWindow) ||
        !activeSession
      ) {
        return { opened: false, entrySource, reason: "disposed" };
      }
      if (latestSettings)
        mousePassThroughManager.setMiddleClickEnabled(
          latestSettings.cuaInkMiddleClickToggle !== false,
        );
      void hostAttachments.ensure(resolvedOriginWebContentsId);
      const nextContext = buildContext(
        activeSession.sessionId,
        entrySource,
        latestSettings ?? activeSession.context.settings,
        screen.getPrimaryDisplay().bounds,
        screen.getPrimaryDisplay().scaleFactor || 1,
        {
          ...opts,
          originWebContentsId: resolvedOriginWebContentsId ?? activeSession.originWebContentsId,
        },
        { initialMousePassThrough: true, openSequence: currentOpenSequence, defaultTargetSession },
      );
      activeSession = {
        ...activeSession,
        entrySource,
        context: nextContext,
        ...(resolvedOriginWebContentsId !== undefined
          ? { originWebContentsId: resolvedOriginWebContentsId }
          : {}),
      };
      if (frameId !== undefined) pendingColdOpenShow = null;
      else if (!pendingColdOpenShow) {
        showMouseSurface(penWindow);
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

    hostAttachments.ensure(resolvedOriginWebContentsId);

    const display = screen.getPrimaryDisplay();
    const scaleFactor = display.scaleFactor || 1;
    let settings: ScreenInkSettingsSnapshot = {};
    try {
      settings = await options.getSettings();
    } catch {
      // 设置读取失败使用默认画笔参数
    }
    if (
      disposed ||
      currentOpenSequence !== openSequence ||
      (frameId !== undefined && freeze.getId() !== frameId)
    )
      return { opened: false, entrySource, reason: "disposed" };

    mousePassThroughManager.setMiddleClickEnabled(settings.cuaInkMiddleClickToggle !== false);
    const sessionId = randomUUID();
    const context = buildContext(
      sessionId,
      entrySource,
      settings,
      display.bounds,
      scaleFactor,
      { ...opts, originWebContentsId: resolvedOriginWebContentsId },
      {
        initialMousePassThrough: true,
        openSequence: currentOpenSequence,
        defaultTargetSession,
      },
    );

    geometry ??= settings.cuaInkSurfaceGeometry ?? placement.defaultGeometry();
    const win = createPenWindow(layout().bounds);
    penWindow = win;
    surface = layout().state;
    hostAttachments.markRendererReady(null);
    // 原因：冷启动渲染层尚未加载完就 show()/focus() 会在 Windows 上导致鼠标在箭头与画笔十字之间闪烁；
    // 延后到 ScreenInkRendererReady 后一次性显示，彻底消除启动期闪烁。
    pendingColdOpenShow = frameId !== undefined ? null : sessionId;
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
      if (penWindow === win && !win.isVisible()) {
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
      ++openSequence;
      // 仅在悬浮条显式选择目标时写入 lastSelectedTargetSession；未选择过时每次唤出跟随主窗当前会话。
      restoreDrawingFocus();
      drag = null;
      lightbox = false;
      popup = false;
      lastExternalForeground = null;
      if (geometry) options.saveGeometry?.(geometry);
      setMainWindowsThrottling(true);
      freeze.clear();
      if (win && !win.isDestroyed()) {
        try {
          win.hide();
        } catch (error) {
          logger.debug?.("[screen-ink] hide failed", error);
        }
      }
      mousePassThroughManager.dispose();
      mousePassThroughManager.clearChromeRects();
      if (session) {
        notifyMainWindowsClosed(session.sessionId, reason);
        logger.info?.(`[screen-ink] closed reason=${reason}`);
        scheduleIdleDestroy();
      } else if (isWindowAlive(win) && !win.isVisible()) {
        scheduleIdleDestroy();
      }
      // 先隐藏唯一辅助悬浮窗再通知宿主同步更新悬浮层可见性广播。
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
  });

  const handleShortcutTrigger = (): void => {
    if (disposed || options.isShortcutRecordingActive?.()) return;
    if (isOpen()) void close("shortcut_toggle");
    else if (!freeze.isPending()) void freeze.start(true);
  };

  const revealConversation = () => {
    if (isOpen() && activeSession)
      return Promise.resolve({
        opened: true,
        entrySource: activeSession.entrySource,
        sessionId: activeSession.sessionId,
      });
    if (freeze.isPending())
      return Promise.resolve({ opened: false, entrySource: "alt-d" as const });
    expanded = true;
    return open();
  };

  const toggleDrawer = () => {
    if (disposed || options.isShortcutRecordingActive?.()) return;
    if (!isOpen()) {
      void revealConversation();
      return;
    }
    if (drawing && isWindowAlive(penWindow)) {
      freeze.clear();
      expanded = true;
      showMouseSurface(penWindow);
    } else {
      expanded = !expanded;
      syncSurface();
    }
  };

  const refreshShortcut = async (): Promise<void> => {
    if (disposed) return;
    const { screenInk, drawer, middleClick } = await resolveScreenInkShortcuts(options.getSettings);
    if (disposed) return;
    if (middleClick !== undefined) mousePassThroughManager.setMiddleClickEnabled(middleClick);
    registeredShortcut = registerGlobalShortcutSlot({
      globalShortcut,
      logger,
      label: "screenInk",
      accelerator: screenInk,
      current: registeredShortcut,
      handler: handleShortcutTrigger,
    });
    drawerShortcut = registerGlobalShortcutSlot({
      globalShortcut,
      logger,
      label: "drawer",
      accelerator: drawer,
      current: drawerShortcut,
      handler: toggleDrawer,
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
      logger,
      manager: mousePassThroughManager,
      willSetMouseMode: (ignore) => {
        if (!isOpen() || lightbox) return false;
        if (ignore) freeze.clear();
        return !freeze.isPending();
      },
      onMouseModeSet: (ignore) => {
        if (!isWindowAlive(penWindow) || !penWindow.isVisible() || lightbox) return;
        if (ignore && drawing) showMouseSurface(penWindow);
        if (!ignore && !drawing) enterDrawing(penWindow);
      },
    });

    registerScreenInkDraftAndTargetIpc(ipcMain, {
      isAuthorizedDraftSender,
      isSenderPenWindow: operations.isSenderPenWindow,
      stagedDraft,
      displayedTargets,
      onStagedSent: freeze.clear,
      getInkOpenSequence: () => (isOpen() ? activeSession?.context.openSequence : undefined),
      getMainSenderId: (event) => {
        const senderId = (event as { sender?: { id?: number } }).sender?.id;
        return options.getMainApplicationWindows().some((win) => win.webContents.id === senderId)
          ? senderId
          : undefined;
      },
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
      hostAttachments.ensure(activeSession.originWebContentsId);
      hostAttachments.markRendererReady(penWindow.webContents.id);
      if (desktopVoiceActive) {
        penWindow.webContents.send(InternalChannels.ScreenInkDesktopVoiceCommand, {
          active: true,
        });
      }
      revealPendingColdOpen();
      return { ...activeSession.context, surface: layout().state };
    });

    freeze.registerIpc(ipcMain, operations.isSenderPenWindow, () => {
      if (isOpen()) void freeze.start(mousePassThroughManager.isEnabled());
    });

    ipcMain.on(InternalChannels.ScreenInkSurfaceCommand, (event, raw: unknown) => {
      if (
        !operations.isSenderPenWindow(event) ||
        !isWindowAlive(penWindow) ||
        !activeSession ||
        !raw ||
        typeof raw !== "object"
      )
        return;
      const { openSequence: sequence, command } = raw as {
        openSequence: number;
        command?: ScreenInkSurfaceCommand;
      };
      if (sequence !== openSequence || sequence !== activeSession.context.openSequence || !command)
        return;
      switch (command.kind) {
        case "toggle-drawer":
          if (isOpen() && !drawing) toggleDrawer();
          break;
        case "toggle-pin":
          pinned = !pinned;
          if (!drawing) penWindow.setAlwaysOnTop(pinned, "screen-saver");
          break;
        case "envelope": {
          if (!Number.isFinite(command.height) || typeof command.lightbox !== "boolean") return;
          const changed = lightbox !== command.lightbox;
          envelopeHeight = command.height;
          popup = command.popup === true;
          lightbox = command.lightbox;
          if (changed && !drawing && isOpen()) mousePassThroughManager.setEnabled(!lightbox, false);
          break;
        }
        case "drag-start":
          drag = {
            start: geometry ?? placement.defaultGeometry(),
            resize: command.resize === true,
          };
          mousePassThroughManager.setDraggingChrome(true);
          break;
        case "drag": {
          if (!drag || !Number.isFinite(command.dx) || !Number.isFinite(command.dy)) return;
          geometry = placement.drag(drag, command.dx, command.dy, envelopeHeight);
          break;
        }
        case "drag-end":
          drag = null;
          mousePassThroughManager.setDraggingChrome(false);
          break;
        case "open-main": {
          const target = displayedTargets.resolveRemembered();
          if (target) {
            void close("open_main");
            options.openInMain?.(target);
          }
          break;
        }
        case "target-missing": {
          const target = normalizeScreenInkTargetSession(command.target);
          if (!target || !displayedTargets.discardMissing(target)) return;
          const nextTarget = displayedTargets.resolveRemembered();
          activeSession.context = { ...activeSession.context, defaultTargetSession: nextTarget };
          penWindow.webContents.send(
            InternalChannels.ScreenInkContextUpdated,
            activeSession.context,
          );
          break;
        }
      }
      syncSurface();
    });

    operations.registerIpc(ipcMain, {
      isOpen,
      getOpenSequence: () => activeSession?.context.openSequence,
      getFrameId: freeze.getId,
      clearFreeze: freeze.clear,
      close,
    });

    ipcMain.on(InternalChannels.ScreenInkNotifyStroke, () => {});
    ipcMain.on(InternalChannels.ScreenInkNotifyVoiceSpeaking, () => {});
    ipcMain.on(InternalChannels.ScreenInkRequestCorrection, () => {});
  };

  return {
    open,
    revealConversation,
    closeForHost(id) {
      if (!hostAttachments.ownsHost(id)) return;
      void close("main_window_closed");
      destroyHiddenPenWindow("main_window_closed");
    },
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
      restoreDrawingFocus();
      if (geometry) options.saveGeometry?.(geometry);
      setMainWindowsThrottling(true);
      stagedDraft.reset();
      freeze.resetRenderer();
      mousePassThroughManager.dispose();
      unregisterGlobalShortcuts(globalShortcut, [registeredShortcut, drawerShortcut]);
      registeredShortcut = null;
      desktopVoiceActive = false;
      const win = penWindow;
      penWindow = null;
      activeSession = null;
      detachHostAttachment();
      if (win && !win.isDestroyed()) {
        try {
          win.destroy();
        } catch {
          // ignore
        }
      }
      syncVisibility();
    },
  };
}
