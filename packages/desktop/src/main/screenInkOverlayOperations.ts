/**
 * 单屏画笔抓图与合图投递操作（独立单屏画笔：纯发送至当前 ZCode 会话，0 依赖旧 CUA 驱动/大脑/steer）。
 */
import { randomUUID } from "node:crypto";
import type { IpcMain } from "electron";
import {
  HostMessageTypes,
  InternalChannels,
  PlatformChannels,
  buildStagedScreenInkText,
  type ScreenInkOperationResult,
  type ScreenInkOverlayEvent,
  type ScreenInkSendResultRequest,
  type ScreenInkSendStagedDraftEvent,
  type ScreenInkSendStagedRequest,
  type ScreenInkStagedDraftEntry,
  type ScreenInkStagedDraftSnapshot,
  type ScreenInkTargetSession,
} from "@zcode/shared";
import {
  createDefaultBroadcastClient,
  type ScreenInkHostTarget,
  type ScreenInkLiveFrameRequest,
  type ScreenInkLiveFrameResult,
  type ScreenInkOverlayControllerOptions,
  type ScreenInkOverlayWindowLike,
} from "./screenInkOverlayTypes.js";

/** 校验画笔合图投递 IPC 载荷（纯函数，与 screenInkOverlay.ts 共享）。 */
export function isValidScreenInkSubmitCompositeRequest(
  raw: unknown,
): raw is ScreenInkSendResultRequest {
  const req = raw as ScreenInkSendResultRequest | null;
  return Boolean(
    req &&
      typeof req.sessionId === "string" &&
      typeof req.dataBase64 === "string" &&
      (req.target === "current-chat" || req.target === "correct-cua-task"),
  );
}

/** 校验画笔实时帧 IPC 载荷（纯函数，与 screenInkOverlay.ts 共享）。 */
export function isValidScreenInkLiveFrameRequest(
  raw: unknown,
): raw is ScreenInkLiveFrameRequest {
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

export interface ScreenInkOperationHandlersContext {
  options: ScreenInkOverlayControllerOptions;
  getPenWindow(): ScreenInkOverlayWindowLike | null;
  getSession(): {
    sessionId: string;
    entrySource: "correction-bar" | "alt-d";
    originWebContentsId?: number;
  } | null;
  getOpenedInBackground?: () => boolean;
  isWindowAlive(
    win: ScreenInkOverlayWindowLike | null | undefined,
  ): win is ScreenInkOverlayWindowLike;
  stageComposite?: (
    request: ScreenInkSendResultRequest,
  ) => Promise<ScreenInkOperationResult> | ScreenInkOperationResult;
  close(reason?: string): Promise<void>;
}

/** 统一解析画笔结果投递目标窗口：后台呼出优先可见小浮屏，前台呼出优先来源主窗。 */
export function resolveScreenInkDeliveryWindow(input: {
  getMainApplicationWindows: () => ScreenInkOverlayWindowLike[];
  getMiniWindow?: () => ScreenInkOverlayWindowLike | null;
  isWindowAlive: (
    win: ScreenInkOverlayWindowLike | null | undefined,
  ) => win is ScreenInkOverlayWindowLike;
  originWebContentsId?: number;
  openedInBackground: boolean;
}): ScreenInkOverlayWindowLike | null {
  const miniWin = input.getMiniWindow?.();
  const candidates = input.getMainApplicationWindows().filter(input.isWindowAlive);
  const originMainWin =
    input.originWebContentsId !== undefined
      ? candidates.find((w) => w.webContents.id === input.originWebContentsId)
      : undefined;
  const focusedMainWin =
    candidates.find((w) => w.isFocused()) ?? originMainWin ?? candidates[0] ?? null;
  const visibleMiniWin = input.isWindowAlive(miniWin) && miniWin.isVisible() ? miniWin : null;
  return input.openedInBackground
    ? (visibleMiniWin ?? focusedMainWin)
    : (originMainWin ?? focusedMainWin ?? visibleMiniWin);
}

export function createScreenInkOperationHandlers(ctx: ScreenInkOperationHandlersContext) {
  const isSenderPenWindow = (event: unknown): boolean => {
    const senderId = (event as { sender?: { id?: number } } | null)?.sender?.id;
    const pen = ctx.getPenWindow();
    return Boolean(
      ctx.isWindowAlive(pen) && ctx.getSession() && senderId === pen.webContents.id,
    );
  };

  const capturePrimaryScreen = async (
    sessionId: string,
  ): Promise<{
    ok: boolean;
    dataBase64?: string;
    width?: number;
    height?: number;
    error?: string;
  }> => {
    const { options } = ctx;
    const { logger, screen } = options;
    const pen = ctx.getPenWindow();
    if (!ctx.getSession() || ctx.getSession()!.sessionId !== sessionId || !ctx.isWindowAlive(pen)) {
      return { ok: false, error: "invalid_session" };
    }
    const win = pen;
    const display = screen.getPrimaryDisplay();
    const scaleFactor = display.scaleFactor || 1;
    const pixelWidth = Math.max(1, Math.round(display.bounds.width * scaleFactor));
    const pixelHeight = Math.max(1, Math.round(display.bounds.height * scaleFactor));

    // 2026-12-28 方案 1A（零闪烁抓底图）：平时保持 setContentProtection(false) 以便 MiniSkydive
    // GDI BitBlt 直接看到屏幕画笔；仅在抓取 current-chat 干净底图的瞬间短暂开启 setContentProtection(true)
    // 让 DWM 排除本窗（~35ms），抓完立即恢复 false，不再调用 win.setOpacity(0) / win.hide() 造成整窗闪烁。
    // 若窗口对象不支持 setContentProtection，才兜底退回 hide() 路径。
    const canToggleContentProtection = typeof win.setContentProtection === "function";
    const hideSelfForCapture = !canToggleContentProtection;
    const extraProtectedWindows = (options.getExtraCaptureProtectionWindows?.() ?? []).filter(
      (extra) =>
        extra !== win &&
        ctx.isWindowAlive(extra) &&
        extra.isVisible() &&
        typeof extra.setContentProtection === "function",
    );

    const restoreSelf = (): void => {
      for (const extra of extraProtectedWindows) {
        if (!ctx.isWindowAlive(extra)) continue;
        try {
          extra.setContentProtection(false);
        } catch {
          // ignore
        }
      }
      if (!ctx.isWindowAlive(win)) return;
      try {
        if (canToggleContentProtection) {
          win.setContentProtection(false);
          return;
        }
        win.setOpacity(1);
        if (ctx.getSession()) {
          win.show();
          win.setAlwaysOnTop(true, "screen-saver");
          win.moveTop();
          win.focus();
        }
      } catch {
        // ignore
      }
    };

    try {
      for (const extra of extraProtectedWindows) {
        try {
          extra.setContentProtection(true);
        } catch {
          // ignore
        }
      }
      if (canToggleContentProtection) {
        win.setContentProtection(true);
        await options.delay(35);
      } else if (hideSelfForCapture) {
        win.setOpacity(0);
        win.hide();
        await options.delay(90);
      } else {
        await options.delay(20);
      }
      const sources = await options.desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: pixelWidth, height: pixelHeight },
      });
      const displayId = display.id !== undefined ? String(display.id) : null;
      const chosen =
        sources.find((s) => displayId !== null && s.display_id === displayId) ??
        sources.find((s) => {
          const size = s.thumbnail.getSize();
          return size.width === pixelWidth || size.height === pixelHeight;
        }) ??
        sources[0];
      if (!chosen) return { ok: false, error: "no_screen_source" };
      const png = chosen.thumbnail.toPNG();
      if (!png || png.length === 0) return { ok: false, error: "empty_screenshot" };
      return {
        ok: true,
        dataBase64: png.toString("base64"),
        width: pixelWidth,
        height: pixelHeight,
      };
    } catch (error) {
      logger.warn?.("[screen-ink] capture primary screen failed", error);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      restoreSelf();
    }
  };

  const submitLiveFrame = async (
    request: ScreenInkLiveFrameRequest,
  ): Promise<ScreenInkLiveFrameResult> => {
    const session = ctx.getSession();
    const pen = ctx.getPenWindow();
    if (!session || !ctx.isWindowAlive(pen) || session.sessionId !== request.sessionId) {
      return { ok: false, status: "failed", error: "invalid_session" };
    }
    // 独立画笔与旧 cua-brain 彻底解耦后不再喂帧。
    return { ok: false, status: "ignored", error: "not_live_ink_mode" };
  };

  const submitComposite = async (
    request: ScreenInkSendResultRequest,
  ): Promise<ScreenInkOperationResult> => {
    const { options } = ctx;
    const session = ctx.getSession();
    const pen = ctx.getPenWindow();
    if (!session || !ctx.isWindowAlive(pen) || session.sessionId !== request.sessionId) {
      return { ok: false, status: "failed", error: "invalid_session" };
    }
    if (request.target === "correct-cua-task") {
      return {
        ok: false,
        status: "failed",
        error: "cua_steer_retired",
        sessionId: session.sessionId,
      };
    }

    if (request.deliveryAction === "stage" && ctx.stageComposite) {
      return await ctx.stageComposite(request);
    }

    const targetWin = resolveScreenInkDeliveryWindow({
      getMainApplicationWindows: options.getMainApplicationWindows,
      getMiniWindow: options.getMiniWindow,
      isWindowAlive: ctx.isWindowAlive,
      originWebContentsId: session.originWebContentsId,
      openedInBackground: ctx.getOpenedInBackground?.() === true,
    });
    if (!targetWin) {
      return {
        ok: false,
        status: "failed",
        error: "no_main_window",
        sessionId: session.sessionId,
      };
    }
    const payload: ScreenInkOverlayEvent = {
      kind: "send",
      sessionId: session.sessionId,
      target: "current-chat",
      cuaTaskId: null,
      entrySource: session.entrySource,
      payloadText: request.payloadText,
      annotationBlock: request.annotationBlock,
      instruction: request.instruction,
      composite: {
        dataBase64: request.dataBase64,
        mime: request.mime,
        width: request.width,
        height: request.height,
        screenDip: request.screenDip,
      },
      commandId: randomUUID(),
      ...(request.targetSession !== undefined ? { targetSession: request.targetSession } : {}),
    };
    try {
      targetWin.webContents.send(PlatformChannels.ScreenInkOverlayResult, payload);
    } catch (error) {
      options.logger.warn?.("[screen-ink] deliver current-chat result failed", error);
      return {
        ok: false,
        status: "failed",
        error: "main_window_unavailable",
        sessionId: session.sessionId,
      };
    }
    return { ok: true, status: "sent", sessionId: session.sessionId };
  };

  return {
    isSenderPenWindow,
    capturePrimaryScreen,
    submitComposite,
    submitLiveFrame,
    onSessionClosed: (_sessionId?: string) => {},
  };
}

/**
 * 共享画笔多图多段暂存草稿管理器（唯一状态所有者，纯内存不落盘）：
 * - 按 commandId 幂等追加并从 #1 自动重编号；
 * - 按 stageIds 精确清理（上传期间新追加的条目不会被误删）；
 * - 每次变更广播给全部存活主窗口与小浮屏。
 */
export function createScreenInkStagedDraftManager(input: {
  options: Pick<ScreenInkOverlayControllerOptions, "getMainApplicationWindows" | "getMiniWindow" | "logger">;
  isWindowAlive: (
    win: ScreenInkOverlayWindowLike | null | undefined,
  ) => win is ScreenInkOverlayWindowLike;
  getActiveSession: () => {
    sessionId: string;
    entrySource: "correction-bar" | "alt-d";
    originWebContentsId?: number;
    openedInBackground?: boolean;
  } | null;
}) {
  let stagedEntries: ScreenInkStagedDraftEntry[] = [];
  let stagedRevision = 0;
  let stagedTargetSession: ScreenInkTargetSession | null = null;

  const getSnapshot = (): ScreenInkStagedDraftSnapshot => {
    const entries = stagedEntries.map((entry, idx) => ({ ...entry, index: idx + 1 }));
    return {
      revision: stagedRevision,
      entries,
      formattedText: buildStagedScreenInkText(entries),
      ...(stagedTargetSession ? { targetSession: stagedTargetSession } : {}),
    };
  };

  const broadcast = (): ScreenInkStagedDraftSnapshot => {
    const snapshot = getSnapshot();
    const targets: ScreenInkOverlayWindowLike[] = [...input.options.getMainApplicationWindows()];
    const miniWin = input.options.getMiniWindow?.();
    if (miniWin) targets.push(miniWin);
    for (const target of targets) {
      if (!input.isWindowAlive(target)) continue;
      try {
        target.webContents.send(PlatformChannels.ScreenInkStagedDraftChanged, snapshot);
        // 遮挡期间主窗可能处于节流未提交帧态，主动 invalidate 触发立即重绘，避免按 Enter 看似卡住。
        target.webContents.invalidate?.();
      } catch (error) {
        input.options.logger.debug?.("[screen-ink] broadcast staged draft failed", error);
      }
    }
    return snapshot;
  };

  const stage = (request: ScreenInkSendResultRequest): ScreenInkOperationResult => {
    const session = input.getActiveSession();
    if (!session) return { ok: false, status: "failed", error: "invalid_session" };
    const commandId = request.commandId?.trim() || randomUUID();
    if (stagedEntries.some((entry) => entry.commandId === commandId)) {
      return { ok: true, status: "staged", sessionId: session.sessionId };
    }
    if (request.targetSession !== undefined) {
      stagedTargetSession = request.targetSession ?? null;
    }
    stagedEntries = [
      ...stagedEntries,
      {
        stageId: randomUUID(),
        commandId,
        index: stagedEntries.length + 1,
        createdAt: Date.now(),
        entrySource: session.entrySource,
        annotationBlock: request.annotationBlock,
        instruction: request.instruction,
        composite: {
          dataBase64: request.dataBase64,
          mime: request.mime,
          width: request.width,
          height: request.height,
          screenDip: request.screenDip,
        },
        ...(request.targetSession ? { targetSession: request.targetSession } : {}),
      },
    ];
    stagedRevision += 1;
    broadcast();
    return { ok: true, status: "staged", sessionId: session.sessionId };
  };

  const removeItem = (stageId: string): ScreenInkStagedDraftSnapshot => {
    const next = stagedEntries.filter((entry) => entry.stageId !== stageId);
    if (next.length !== stagedEntries.length) {
      stagedEntries = next;
      // 原因：删空暂存后同步清空 stagedTargetSession，避免下一轮省略 targetSession 时串投旧会话。
      if (stagedEntries.length === 0) stagedTargetSession = null;
      stagedRevision += 1;
      return broadcast();
    }
    return getSnapshot();
  };

  const clear = (stageIds?: readonly string[]): ScreenInkStagedDraftSnapshot => {
    if (stageIds && stageIds.length > 0) {
      const idSet = new Set(stageIds);
      const next = stagedEntries.filter((entry) => !idSet.has(entry.stageId));
      if (next.length !== stagedEntries.length) {
        stagedEntries = next;
        // 原因：按 stageIds 删空暂存后同步重置 stagedTargetSession，防止后续省略 targetSession 时误投旧会话。
        if (stagedEntries.length === 0) stagedTargetSession = null;
        stagedRevision += 1;
        return broadcast();
      }
      return getSnapshot();
    }
    if (stagedEntries.length > 0 || stagedTargetSession !== null) {
      stagedEntries = [];
      // 原因：清空 stagedEntries 时必须重置 stagedTargetSession，否则下一轮新截图会串投给上一轮旧会话。
      stagedTargetSession = null;
      stagedRevision += 1;
      return broadcast();
    }
    return getSnapshot();
  };

  const dispatchSend = (req?: ScreenInkSendStagedRequest): ScreenInkOperationResult => {
    const snapshot = getSnapshot();
    if (snapshot.entries.length === 0) {
      return { ok: false, status: "failed", error: "no_staged_items" };
    }
    const session = input.getActiveSession();
    const targetWin = resolveScreenInkDeliveryWindow({
      getMainApplicationWindows: input.options.getMainApplicationWindows,
      getMiniWindow: input.options.getMiniWindow,
      isWindowAlive: input.isWindowAlive,
      originWebContentsId: session?.originWebContentsId,
      openedInBackground: session?.openedInBackground === true,
    });
    if (!targetWin) {
      return { ok: false, status: "failed", error: "no_target_window" };
    }
    const event: ScreenInkSendStagedDraftEvent = {
      requestId: req?.requestId?.trim() || randomUUID(),
      snapshot,
      entrySource: session?.entrySource ?? "alt-d",
      ...(req?.targetSession !== undefined
        ? { targetSession: req.targetSession }
        : snapshot.targetSession !== undefined
          ? { targetSession: snapshot.targetSession }
          : {}),
    };
    try {
      targetWin.webContents.send(PlatformChannels.ScreenInkSendStagedDraft, event);
    } catch (error) {
      input.options.logger.warn?.("[screen-ink] dispatch send-staged draft failed", error);
      return { ok: false, status: "failed", error: "target_window_unavailable" };
    }
    return {
      ok: true,
      status: "sent",
      ...(session ? { sessionId: session.sessionId } : {}),
    };
  };

  return {
    getSnapshot,
    stage,
    removeItem,
    clear,
    dispatchSend,
    reset: () => {
      stagedEntries = [];
      stagedTargetSession = null;
    },
  };
}

/** 校验并归一化渲染进程上报的目标会话引用。 */
export function normalizeScreenInkTargetSession(raw: unknown): ScreenInkTargetSession | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<ScreenInkTargetSession>;
  if (typeof candidate.workspacePath !== "string" || !candidate.workspacePath) return null;
  return {
    sessionId:
      typeof candidate.sessionId === "string" && candidate.sessionId.trim()
        ? candidate.sessionId.trim()
        : null,
    workspacePath: candidate.workspacePath,
    ...(typeof candidate.workspaceIdentity === "string" && candidate.workspaceIdentity.trim()
      ? { workspaceIdentity: candidate.workspaceIdentity.trim() }
      : {}),
    ...(typeof candidate.title === "string" && candidate.title.trim()
      ? { title: candidate.title.trim() }
      : {}),
    ...(typeof candidate.projectId === "string" && candidate.projectId.trim()
      ? { projectId: candidate.projectId.trim() }
      : {}),
    ...(candidate.isSideChat === true ? { isSideChat: true } : {}),
    ...(typeof candidate.parentSessionId === "string" && candidate.parentSessionId.trim()
      ? { parentSessionId: candidate.parentSessionId.trim() }
      : {}),
  };
}

/** 主窗与小浮屏当前显示会话独立追踪器（唯一所有者，互不覆盖）。 */
export function createScreenInkDisplayedTargetTracker(resolveMainWindowId?: () => number | undefined) {
  // 多主窗各有自己的 Host，后台 renderer 不能覆盖实际将与小浮窗共享 Host 的主窗目标。
  const mainReports = new Map<number, { target: ScreenInkTargetSession | null; occluded: boolean }>();
  const readMain = () => mainReports.get(resolveMainWindowId?.() ?? 0);
  let lastDisplayedMiniTarget: ScreenInkTargetSession | null = null;
  return {
    report: (
      surface: "main" | "mini",
      rawTarget: unknown,
      options?: { mainChatOccludedByFullView?: boolean; mainWindowId?: number },
    ) => {
      const next = normalizeScreenInkTargetSession(rawTarget);
      if (surface === "main") {
        const id = options?.mainWindowId ?? 0;
        mainReports.set(id, {
          target: next,
          occluded: options?.mainChatOccludedByFullView ?? mainReports.get(id)?.occluded ?? false,
        });
      } else {
        lastDisplayedMiniTarget = next;
      }
    },
    isMainChatOccludedByFullView: () => readMain()?.occluded ?? false,
    getMainTarget: () => readMain()?.target ?? null,
    forgetMainWindow: (id: number) => mainReports.delete(id),
    resolveDefault: (useMini: boolean): ScreenInkTargetSession | null =>
      (useMini ? lastDisplayedMiniTarget : null) ?? readMain()?.target ?? null,
  };
}

/** 前台画笔覆盖主窗期间临时关闭主窗 backgroundThrottling，关闭/销毁时恢复。 */
export function createMainWindowsThrottlingGuard(
  getMainApplicationWindows: () => ScreenInkOverlayWindowLike[],
  isWindowAlive: (
    win: ScreenInkOverlayWindowLike | null | undefined,
  ) => win is ScreenInkOverlayWindowLike,
) {
  const unthrottledMainWindows = new Set<ScreenInkOverlayWindowLike>();
  return (allowThrottling: boolean): void => {
    if (!allowThrottling) {
      for (const win of getMainApplicationWindows()) {
        if (!isWindowAlive(win)) continue;
        try {
          win.webContents.setBackgroundThrottling?.(false);
          unthrottledMainWindows.add(win);
        } catch {
          // ignore
        }
      }
      return;
    }
    for (const win of unthrottledMainWindows) {
      if (!isWindowAlive(win)) continue;
      try {
        win.webContents.setBackgroundThrottling?.(true);
      } catch {
        // ignore
      }
    }
    unthrottledMainWindows.clear();
  };
}

/** 注册暂存草稿与所见目标会话相关 IPC。 */
export function registerScreenInkDraftAndTargetIpc(
  ipcMain: IpcMain,
  input: {
    isAuthorizedDraftSender: (event: unknown) => boolean;
    isSenderPenWindow: (event: unknown) => boolean;
    stagedDraft: ReturnType<typeof createScreenInkStagedDraftManager>;
    displayedTargets: ReturnType<typeof createScreenInkDisplayedTargetTracker>;
    getMainSenderId?: (event: unknown) => number | undefined;
    getMiniSenderId?: (event: unknown) => number | undefined;
    onMainDisplayReport?: () => void;
    getMiniWindowInitialTarget?: () => ScreenInkTargetSession | null;
  },
): void {
  ipcMain.handle(PlatformChannels.GetScreenInkStagedDraft, (event) => {
    if (!input.isAuthorizedDraftSender(event)) return { revision: 0, entries: [], formattedText: "" };
    return input.stagedDraft.getSnapshot();
  });

  ipcMain.handle(PlatformChannels.RemoveScreenInkStagedItem, (event, stageId: unknown) => {
    if (!input.isAuthorizedDraftSender(event) || typeof stageId !== "string") {
      return input.stagedDraft.getSnapshot();
    }
    return input.stagedDraft.removeItem(stageId);
  });

  ipcMain.handle(PlatformChannels.ClearScreenInkStagedDraft, (event, stageIds: unknown) => {
    if (!input.isAuthorizedDraftSender(event)) return input.stagedDraft.getSnapshot();
    const ids = Array.isArray(stageIds)
      ? stageIds.filter((item): item is string => typeof item === "string")
      : undefined;
    return input.stagedDraft.clear(ids);
  });

  ipcMain.on(PlatformChannels.ReportDisplayedSession, (event, raw: unknown) => {
    if (!input.isAuthorizedDraftSender(event) || !raw || typeof raw !== "object") return;
    const payload = raw as {
      surface?: unknown;
      target?: unknown;
      mainChatOccludedByFullView?: unknown;
    };
    if (payload.surface !== "main" && payload.surface !== "mini") return;
    const mainWindowId = input.getMainSenderId?.(event);
    if (payload.surface === "main" && input.getMainSenderId && mainWindowId === undefined) return;
    if (payload.surface === "mini" && input.getMiniSenderId && input.getMiniSenderId(event) === undefined) return;
    input.displayedTargets.report(payload.surface, payload.target, {
      mainWindowId,
      mainChatOccludedByFullView: typeof payload.mainChatOccludedByFullView === "boolean"
        ? payload.mainChatOccludedByFullView
        : undefined,
    });
    if (payload.surface === "main") input.onMainDisplayReport?.();
  });

  ipcMain.handle(PlatformChannels.GetMiniWindowInitialTarget, (event) => {
    if (!input.isAuthorizedDraftSender(event) || (input.getMiniSenderId && input.getMiniSenderId(event) === undefined)) return null;
    return input.getMiniWindowInitialTarget
      ? input.getMiniWindowInitialTarget()
      : input.displayedTargets.getMainTarget();
  });

  ipcMain.handle(InternalChannels.ScreenInkSendStagedRequest, (event, raw: unknown) => {
    if (!input.isSenderPenWindow(event)) {
      return { ok: false, status: "failed", error: "forbidden" };
    }
    const req = (raw && typeof raw === "object" ? raw : undefined) as
      | ScreenInkSendStagedRequest
      | undefined;
    return input.stagedDraft.dispatchSend(req);
  });
}

/** 单槽 Host attachment（main + renderer）管理器：杜绝热重开孤儿端口并在销毁/切换时成对 detach。 */
export function createScreenInkHostAttachmentManager(input: {
  options: Pick<
    ScreenInkOverlayControllerOptions,
    "createMessageChannel" | "getMainApplicationWindows" | "getWindowHost" | "logger"
  >;
  isWindowAlive: (
    win: ScreenInkOverlayWindowLike | null | undefined,
  ) => win is ScreenInkOverlayWindowLike;
  getPenWindow: () => ScreenInkOverlayWindowLike | null;
  getActiveSessionId: () => string | null;
  isDisposed: () => boolean;
  onBroadcast: (channel: string | undefined, payload: unknown) => void;
}) {
  let hostAttachment: {
    host: ScreenInkHostTarget;
    attachmentId: string;
    port: unknown;
    dispose: () => void;
    broadcastSub?: { dispose(): void };
  } | null = null;
  let rendererHostAttachment: {
    host: ScreenInkHostTarget;
    attachmentId: string;
    webContentsId: number;
  } | null = null;
  let rendererPortReadyForWcId: number | null = null;
  let connecting = false;

  const closePorts = (ports: readonly unknown[]): void => {
    for (const port of ports) {
      try {
        (port as { close?: () => void } | null)?.close?.();
      } catch {
        // ignore
      }
    }
  };

  const detachRenderer = (): void => {
    const current = rendererHostAttachment;
    if (!current) return;
    rendererHostAttachment = null;
    try {
      current.host.postMessage({
        type: HostMessageTypes.DetachServicePort,
        attachmentId: current.attachmentId,
      });
    } catch {
      // ignore
    }
  };

  const detachAll = (): void => {
    // 原因：关闭/销毁或切换 Host 时必须同步释放 screen-ink-renderer-*，避免在 Host registry 堆积孤儿端口。
    detachRenderer();
    const current = hostAttachment;
    if (!current) return;
    hostAttachment = null;
    try {
      current.broadcastSub?.dispose();
    } catch {
      // ignore
    }
    try {
      current.dispose();
    } catch {
      // ignore
    }
    try {
      current.host.postMessage({
        type: HostMessageTypes.DetachServicePort,
        attachmentId: current.attachmentId,
      });
    } catch {
      // ignore
    }
    closePorts([current.port]);
  };

  const resolveHostTarget = (
    originWebContentsId?: number,
  ): { process: ScreenInkHostTarget; webContentsId: number } | null => {
    const direct =
      originWebContentsId !== undefined ? input.options.getWindowHost(originWebContentsId) : null;
    if (direct) return direct;
    for (const win of input.options.getMainApplicationWindows()) {
      if (!input.isWindowAlive(win)) continue;
      const found = input.options.getWindowHost(win.webContents.id);
      if (found) return found;
    }
    return input.options.getWindowHost(undefined);
  };

  const attachRendererPort = (forceReplace = false): void => {
    const entry = hostAttachment;
    const penWindow = input.getPenWindow();
    const sessionId = input.getActiveSessionId();
    if (!entry || !input.isWindowAlive(penWindow) || !sessionId) return;
    const wcId = penWindow.webContents.id;
    // 原因：渲染层仅在页面首次加载时接收端口；热重开重复创建 MessageChannel 会让后续 port1 被丢弃并在 Host 泄漏。
    if (
      !forceReplace &&
      rendererHostAttachment &&
      rendererHostAttachment.host === entry.host &&
      rendererHostAttachment.webContentsId === wcId
    ) {
      return;
    }
    detachRenderer();
    const { port1, port2 } = input.options.createMessageChannel();
    const attachmentId = `screen-ink-renderer-${sessionId}-${randomUUID().slice(0, 8)}`;
    let hostAttached = false;
    try {
      entry.host.postMessage(
        {
          type: HostMessageTypes.AttachServicePort,
          requestId: `screen-ink-renderer-req-${randomUUID()}`,
          attachmentId,
          clientMode: "desktop-continuous",
          scope: { kind: "local" },
        },
        [port2],
      );
      hostAttached = true;
      penWindow.webContents.postMessage(
        InternalChannels.ScreenInkServicePort,
        { attachmentId: sessionId },
        [port1],
      );
      rendererHostAttachment = { host: entry.host, attachmentId, webContentsId: wcId };
    } catch (error) {
      input.options.logger.warn?.("[screen-ink] deliver renderer host port failed", error);
      if (hostAttached) {
        try {
          entry.host.postMessage({ type: HostMessageTypes.DetachServicePort, attachmentId });
        } catch {
          // ignore
        }
      }
      closePorts([port1, port2]);
    }
  };

  const ensure = async (
    originWebContentsId?: number,
    attachOpts?: { attachRenderer?: boolean; replaceRenderer?: boolean },
  ): Promise<void> => {
    if (input.isDisposed()) return;
    const target = resolveHostTarget(originWebContentsId);
    if (!target) return;
    const penWindow = input.getPenWindow();
    const shouldAttachRenderer = attachOpts?.attachRenderer !== false;
    const rendererReady =
      input.isWindowAlive(penWindow) && rendererPortReadyForWcId === penWindow.webContents.id;
    if (hostAttachment && hostAttachment.host === target.process) {
      if (shouldAttachRenderer && (attachOpts?.replaceRenderer || rendererReady)) {
        attachRendererPort(Boolean(attachOpts?.replaceRenderer));
      }
      return;
    }
    if (connecting) return;
    connecting = true;
    try {
      detachAll();
      const { port1, port2 } = input.options.createMessageChannel();
      const attachmentId = `screen-ink-main-${randomUUID()}`;
      let mainHostAttached = false;
      try {
        target.process.postMessage(
          {
            type: HostMessageTypes.AttachServicePort,
            requestId: `screen-ink-main-req-${randomUUID()}`,
            attachmentId,
            clientMode: "desktop-continuous",
            scope: { kind: "local" },
          },
          [port2],
        );
        mainHostAttached = true;
        const bundle = createDefaultBroadcastClient(port1);
        hostAttachment = {
          host: target.process,
          attachmentId,
          port: port1,
          dispose: bundle.dispose,
          broadcastSub: bundle.broadcast.onMessage((msg) => {
            input.onBroadcast(msg.channel, msg.payload);
          }),
        };
      } catch (error) {
        if (mainHostAttached) {
          try {
            target.process.postMessage({ type: HostMessageTypes.DetachServicePort, attachmentId });
          } catch {
            // ignore
          }
        }
        closePorts([port1, port2]);
        throw error;
      }
      if (shouldAttachRenderer && (attachOpts?.replaceRenderer || rendererReady)) {
        attachRendererPort(Boolean(attachOpts?.replaceRenderer));
      }
    } catch (error) {
      input.options.logger.warn?.("[screen-ink] attach main Host failed", error);
    } finally {
      connecting = false;
    }
  };

  return {
    hasMainAttachment: () => hostAttachment !== null,
    markRendererReady: (wcId: number | null) => {
      rendererPortReadyForWcId = wcId;
    },
    attachRendererPort,
    ensure,
    detachRenderer,
    detachAll,
  };
}
