/* eslint-disable max-lines -- 暂存草稿、目标记忆、冻结过渡与 Host attachment 管理器集中维护单屏画笔主进程状态所有权。 */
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
  type FocusTaskRequest,
  type ScreenInkOperationResult,
  type ScreenInkCancelRequest,
  type ScreenInkOverlayEvent,
  type ScreenInkSendResultRequest,
  type ScreenInkSendStagedDraftEvent,
  type ScreenInkSendStagedRequest,
  type ScreenInkStagedDraftEntry,
  type ScreenInkStagedDraftSnapshot,
  type ScreenInkTargetSession,
  type ScreenInkSurfaceState,
} from "@zcode/shared";
import {
  isValidScreenInkLiveFrameRequest,
  isValidScreenInkSubmitCompositeRequest,
  type ScreenInkHostTarget,
  type ScreenInkGeometry,
  type ScreenInkLiveFrameRequest,
  type ScreenInkLiveFrameResult,
  type ScreenInkOverlayControllerOptions,
  type ScreenInkOverlayLogger,
  type ScreenInkOverlayWindowLike,
} from "./screenInkOverlayTypes.js";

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
  /** MiniSkydive 未启用时画笔窗常驻内容保护，抓屏无需再 false↔true 切换（零 DWM 重建闪屏）。 */
  isContentProtectionPinned?: () => boolean;
  stageComposite?: (
    request: ScreenInkSendResultRequest,
  ) => Promise<ScreenInkOperationResult> | ScreenInkOperationResult;
}

/** 统一解析画笔结果投递目标窗口：后台呼出优先当前聚焦主窗，前台呼出优先来源主窗。 */
export function resolveScreenInkDeliveryWindow(input: {
  getMainApplicationWindows: () => ScreenInkOverlayWindowLike[];
  isWindowAlive: (
    win: ScreenInkOverlayWindowLike | null | undefined,
  ) => win is ScreenInkOverlayWindowLike;
  originWebContentsId?: number;
  openedInBackground: boolean;
}): ScreenInkOverlayWindowLike | null {
  const candidates = input.getMainApplicationWindows().filter(input.isWindowAlive);
  const originMainWin =
    input.originWebContentsId !== undefined
      ? candidates.find((w) => w.webContents.id === input.originWebContentsId)
      : undefined;
  const focusedMainWin =
    candidates.find((w) => w.isFocused()) ?? originMainWin ?? candidates[0] ?? null;
  return input.openedInBackground ? focusedMainWin : (originMainWin ?? focusedMainWin);
}

export interface ScreenInkMainWindowHandle {
  isMinimized(): boolean;
  restore(): void;
  isVisible(): boolean;
  show(): void;
  focus(): void;
  sendFocusTask(payload: FocusTaskRequest): void;
}

/** 「在主窗口打开」：恢复/显示/聚焦主窗，并把同一会话定位请求发给主窗 renderer。 */
export function createOpenScreenInkTargetInMainHandler(options: {
  getMainWindow: () => ScreenInkMainWindowHandle | null;
  logger?: ScreenInkOverlayLogger;
}): (context: {
  sessionId?: string | null;
  workspacePath?: string;
  workspaceIdentity?: string;
}) => void {
  return (context) => {
    const win = options.getMainWindow();
    if (!win) {
      options.logger?.warn?.("[screen-ink] no main window available to open target");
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
          ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
        });
      }
    } catch (error) {
      options.logger?.warn?.("[screen-ink] open target in main failed", error);
    }
  };
}

export function createScreenInkOperationHandlers(ctx: ScreenInkOperationHandlersContext) {
  const isSenderPenWindow = (event: unknown): boolean => {
    const senderId = (event as { sender?: { id?: number } } | null)?.sender?.id;
    const pen = ctx.getPenWindow();
    return Boolean(ctx.isWindowAlive(pen) && ctx.getSession() && senderId === pen.webContents.id);
  };

  let capturing = false;
  const capturePrimaryScreen = async (
    sessionId?: string,
    silent = sessionId === undefined,
  ): Promise<{
    ok: boolean;
    dataBase64?: string;
    width?: number;
    height?: number;
    error?: string;
  }> => {
    const {
      options,
      options: { logger, screen },
    } = ctx;
    const win = ctx.getPenWindow();
    if (
      sessionId !== undefined &&
      (ctx.getSession()?.sessionId !== sessionId || !ctx.isWindowAlive(win))
    ) {
      return { ok: false, error: "invalid_session" };
    }
    if (capturing) return { ok: false, error: "capture_in_progress" };
    const display = screen.getPrimaryDisplay();
    const scaleFactor = display.scaleFactor || 1;
    const pixelWidth = Math.max(1, Math.round(display.bounds.width * scaleFactor));
    const pixelHeight = Math.max(1, Math.round(display.bounds.height * scaleFactor));

    // 根因：MiniSkydive 未启用时窗口创建即常驻 setContentProtection(true)，
    // 若抓屏仍执行 true→抓图→false 会触发 Windows DWM 表面重建闪屏并白白等待 35ms。
    // 修复依据：已常驻内容保护时直接抓原屏，不再切换保护状态；仅 MiniSkydive 开启时按需切换。
    const contentProtectionPinned = ctx.isContentProtectionPinned?.() === true;
    const protectSelf =
      !contentProtectionPinned && ctx.isWindowAlive(win) && (!silent || win.isVisible());
    // 静默定格没有 hide/show 兜底：后者会改变焦点，使待标注的瞬时菜单消失。
    const hideSelf = protectSelf && typeof win.setContentProtection !== "function";
    if (silent && hideSelf) return { ok: false, error: "content_protection_unavailable" };
    const protect = (target: ScreenInkOverlayWindowLike) => {
      if (target.isContentProtected?.()) return;
      target.setContentProtection(true);
      protectedWindows.push(target);
    };
    const protectedWindows: ScreenInkOverlayWindowLike[] = [];
    const captureSources = async () => {
      capturing = true;
      try {
        if (protectSelf) {
          if (hideSelf) {
            win.setOpacity(0);
            win.hide();
          } else {
            protect(win);
          }
        }
        // 给 DWM 提交内容保护一个合成帧，隐藏且无需保护时立即抓取原屏。
        if (hideSelf || protectedWindows.length) await options.delay(hideSelf ? 90 : 35);
        return await options.desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: { width: pixelWidth, height: pixelHeight },
        });
      } finally {
        for (const target of protectedWindows) {
          if (!ctx.isWindowAlive(target)) continue;
          try {
            target.setContentProtection(false);
          } catch (error) {
            logger.debug?.("[screen-ink] restore content protection failed", error);
          }
        }
        try {
          if (hideSelf && ctx.isWindowAlive(win)) {
            win.setOpacity(1);
            if (ctx.getSession()) {
              win.show();
              win.setAlwaysOnTop(true, "screen-saver");
              win.moveTop();
              win.focus();
            }
          }
        } catch (error) {
          logger.debug?.("[screen-ink] restore window after capture failed", error);
        } finally {
          capturing = false;
        }
      }
    };
    try {
      const sources = await captureSources();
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
      if (!png.length) return { ok: false, error: "empty_screenshot" };
      return {
        ok: true,
        dataBase64: png.toString("base64"),
        width: pixelWidth,
        height: pixelHeight,
      };
    } catch (error) {
      logger.warn?.("[screen-ink] capture primary screen failed", error);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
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

    if (request.kind === "text" && request.deliveryAction !== "stage") {
      // 纯文字内容不携带合图，统一先进入共享暂存区，再由统一投递链路合并发送。
      return {
        ok: false,
        status: "failed",
        error: "text_requires_stage",
        sessionId: session.sessionId,
      };
    }

    if (request.deliveryAction === "stage" && ctx.stageComposite) {
      return await ctx.stageComposite(request);
    }

    const targetWin = resolveScreenInkDeliveryWindow({
      getMainApplicationWindows: options.getMainApplicationWindows,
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
      annotationBlock: request.annotationBlock ?? "",
      instruction: request.instruction,
      composite: {
        dataBase64: request.dataBase64 ?? "",
        mime: request.mime ?? "image/png",
        width: request.width ?? 0,
        height: request.height ?? 0,
        screenDip: request.screenDip ?? { width: 0, height: 0 },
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

  const registerIpc = (
    ipcMain: IpcMain,
    input: {
      isOpen(): boolean;
      getOpenSequence(): number | undefined;
      getFrameId(): number | undefined;
      clearFreeze(): void;
      close(reason: string): Promise<void>;
    },
  ): void => {
    ipcMain.handle(
      InternalChannels.ScreenInkCapturePrimaryScreen,
      async (event, sessionId, silent: unknown) => {
        if (
          !isSenderPenWindow(event) ||
          typeof sessionId !== "string" ||
          (silent === true && !input.isOpen())
        ) {
          return { ok: false, error: "forbidden" };
        }
        const sequence = input.getOpenSequence();
        const result = await capturePrimaryScreen(sessionId, silent === true);
        if (silent === true && (!input.isOpen() || input.getOpenSequence() !== sequence)) {
          return { ok: false, error: "invalid_session" };
        }
        return result;
      },
    );

    ipcMain.handle(InternalChannels.ScreenInkSubmitComposite, async (event, raw: unknown) => {
      if (!isSenderPenWindow(event)) {
        return { ok: false, status: "failed", error: "forbidden" };
      }
      if (!isValidScreenInkSubmitCompositeRequest(raw)) {
        return { ok: false, status: "failed", error: "invalid_payload" };
      }
      const frameId = input.getFrameId();
      const result = await submitComposite(raw);
      if (result.ok && frameId !== undefined && frameId === input.getFrameId()) input.clearFreeze();
      return result;
    });

    ipcMain.handle(InternalChannels.ScreenInkSubmitLiveFrame, async (event, raw: unknown) => {
      if (!isSenderPenWindow(event)) {
        return { ok: false, status: "failed", error: "forbidden" };
      }
      if (!isValidScreenInkLiveFrameRequest(raw)) {
        return { ok: false, status: "failed", error: "invalid_payload" };
      }
      return submitLiveFrame(raw);
    });

    ipcMain.handle(InternalChannels.ScreenInkRequestClose, async (event, raw: unknown) => {
      if (!isSenderPenWindow(event)) return;
      const req = (raw ?? {}) as ScreenInkCancelRequest;
      if (req.sessionId && req.sessionId !== ctx.getSession()?.sessionId) return;
      await input.close(req.reason ?? "renderer_request");
    });
  };

  return {
    registerIpc,
    isSenderPenWindow,
    capturePrimaryScreen,
    submitComposite,
    submitLiveFrame,
  };
}

/**
 * 共享画笔多图多段暂存草稿管理器（唯一状态所有者，纯内存不落盘）：
 * - 按 commandId 幂等追加并从 #1 自动重编号；
 * - 按 stageIds 精确清理（上传期间新追加的条目不会被误删）；
 * - 每次变更广播给全部存活主窗口与唯一辅助悬浮窗。
 */
export function createScreenInkStagedDraftManager(input: {
  options: Pick<ScreenInkOverlayControllerOptions, "getMainApplicationWindows" | "logger">;
  isWindowAlive: (
    win: ScreenInkOverlayWindowLike | null | undefined,
  ) => win is ScreenInkOverlayWindowLike;
  getOverlayWindow?: () => ScreenInkOverlayWindowLike | null;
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
    // 纯文字分段不占图片编号：带图条目按 #1..#N 连续编号，文字条目保持 index=0。
    let annotationIndex = 0;
    const entries = stagedEntries.map((entry) => {
      if (entry.kind === "text") return entry;
      annotationIndex += 1;
      return { ...entry, index: annotationIndex };
    });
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
    const overlay = input.getOverlayWindow?.();
    if (overlay) targets.push(overlay);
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
    const kind = request.kind === "text" ? "text" : "annotation";
    if (kind === "text") {
      const rawText = (request.instruction ?? request.payloadText ?? "").trim();
      if (!rawText) {
        return { ok: false, status: "failed", error: "empty_text", sessionId: session.sessionId };
      }
      if (request.targetSession !== undefined) {
        stagedTargetSession = request.targetSession ?? null;
      }
      stagedEntries = [
        ...stagedEntries,
        {
          kind: "text",
          stageId: randomUUID(),
          commandId,
          index: 0,
          createdAt: Date.now(),
          entrySource: session.entrySource,
          instruction: rawText,
          ...(request.targetSession ? { targetSession: request.targetSession } : {}),
        },
      ];
      stagedRevision += 1;
      broadcast();
      return { ok: true, status: "staged", sessionId: session.sessionId };
    }
    if (typeof request.dataBase64 !== "string" || !request.dataBase64) {
      return {
        ok: false,
        status: "failed",
        error: "invalid_payload",
        sessionId: session.sessionId,
      };
    }
    if (request.targetSession !== undefined) {
      stagedTargetSession = request.targetSession ?? null;
    }
    const annotationCount = stagedEntries.filter((entry) => entry.kind !== "text").length;
    stagedEntries = [
      ...stagedEntries,
      {
        stageId: randomUUID(),
        commandId,
        index: annotationCount + 1,
        createdAt: Date.now(),
        entrySource: session.entrySource,
        annotationBlock: request.annotationBlock ?? "",
        instruction: request.instruction,
        composite: {
          dataBase64: request.dataBase64,
          mime: request.mime ?? "image/png",
          width: request.width ?? 0,
          height: request.height ?? 0,
          screenDip: request.screenDip ?? { width: 0, height: 0 },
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

/** 主窗当前显示会话追踪器（主窗上报与会话内显式选择的唯一所有者）。 */
export function createScreenInkDisplayedTargetTracker(
  resolveMainWindowId?: () => number | undefined,
) {
  // 多主窗各有自己的 Host，按窗口分别记录其当前显示目标，避免互相覆盖。
  const mainReports = new Map<
    number,
    { target: ScreenInkTargetSession | null; occluded: boolean }
  >();
  const readMain = () => mainReports.get(resolveMainWindowId?.() ?? 0);
  let lastSelectedTargetSession: ScreenInkTargetSession | null = null;
  return {
    remember: (target: ScreenInkTargetSession) => {
      lastSelectedTargetSession = target;
    },
    resolveRemembered: () => lastSelectedTargetSession ?? readMain()?.target ?? null,
    discardMissing(target: ScreenInkTargetSession) {
      const remembered = lastSelectedTargetSession;
      if (
        !remembered ||
        remembered.sessionId !== target.sessionId ||
        (remembered.workspaceIdentity?.trim() || remembered.workspacePath) !==
          (target.workspaceIdentity?.trim() || target.workspacePath)
      )
        return false;
      lastSelectedTargetSession = null;
      return true;
    },
    report: (
      rawTarget: unknown,
      options?: { mainChatOccludedByFullView?: boolean; mainWindowId?: number },
    ) => {
      const next = normalizeScreenInkTargetSession(rawTarget);
      const id = options?.mainWindowId ?? 0;
      mainReports.set(id, {
        target: next,
        occluded: options?.mainChatOccludedByFullView ?? mainReports.get(id)?.occluded ?? false,
      });
    },
    isMainChatOccludedByFullView: () => readMain()?.occluded ?? false,
    getMainTarget: () => readMain()?.target ?? null,
    forgetMainWindow: (id: number) => mainReports.delete(id),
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
    onStagedSent?: () => void;
    getInkOpenSequence(): number | undefined;
  },
): void {
  ipcMain.handle(PlatformChannels.GetScreenInkStagedDraft, (event) => {
    if (!input.isAuthorizedDraftSender(event))
      return { revision: 0, entries: [], formattedText: "" };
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
    if (!raw || typeof raw !== "object") return;
    const payload = raw as {
      surface?: unknown;
      openSequence?: unknown;
      target?: unknown;
      mainChatOccludedByFullView?: unknown;
    };
    if (payload.surface === "ink") {
      if (
        !input.isSenderPenWindow(event) ||
        typeof payload.openSequence !== "number" ||
        payload.openSequence !== input.getInkOpenSequence()
      )
        return;
      const target = normalizeScreenInkTargetSession(payload.target);
      if (target) input.displayedTargets.remember(target);
      return;
    }
    if (!input.isAuthorizedDraftSender(event) || payload.surface !== "main") return;
    const mainWindowId = input.getMainSenderId?.(event);
    if (input.getMainSenderId && mainWindowId === undefined) return;
    input.displayedTargets.report(payload.target, {
      mainWindowId,
      mainChatOccludedByFullView:
        typeof payload.mainChatOccludedByFullView === "boolean"
          ? payload.mainChatOccludedByFullView
          : undefined,
    });
  });

  ipcMain.handle(InternalChannels.ScreenInkSendStagedRequest, (event, raw: unknown) => {
    if (!input.isSenderPenWindow(event)) {
      return { ok: false, status: "failed", error: "forbidden" };
    }
    const req = (raw && typeof raw === "object" ? raw : undefined) as
      | ScreenInkSendStagedRequest
      | undefined;
    const result = input.stagedDraft.dispatchSend(req);
    if (result.ok) input.onStagedSent?.();
    return result;
  });
}

/** 辅助 Renderer 独占一条 desktop-continuous Host attachment；Main 仅转发端口。 */
export function createScreenInkHostAttachmentManager(input: {
  options: Pick<
    ScreenInkOverlayControllerOptions,
    "createMessageChannel" | "getMainApplicationWindows" | "getWindowHost" | "logger"
  >;
  isWindowAlive(
    win: ScreenInkOverlayWindowLike | null | undefined,
  ): win is ScreenInkOverlayWindowLike;
  getPenWindow(): ScreenInkOverlayWindowLike | null;
  getActiveSessionId(): string | null;
}) {
  let attachment: { host: ScreenInkHostTarget; attachmentId: string; ownerId: number } | null =
    null;
  let target: ReturnType<ScreenInkOverlayControllerOptions["getWindowHost"]> = null;
  let readyId: number | null = null;
  const detach = () => {
    const current = attachment;
    attachment = null;
    if (current)
      current.host.postMessage({
        type: HostMessageTypes.DetachServicePort,
        attachmentId: current.attachmentId,
      });
  };
  const resolveTarget = (origin?: number) =>
    (origin !== undefined ? input.options.getWindowHost(origin) : null) ??
    input.options
      .getMainApplicationWindows()
      .filter(input.isWindowAlive)
      .map((win) => input.options.getWindowHost(win.webContents.id))
      .find(Boolean) ??
    input.options.getWindowHost(undefined);
  const attach = (replace = false) => {
    const win = input.getPenWindow();
    const sessionId = input.getActiveSessionId();
    if (!target || !sessionId || !input.isWindowAlive(win) || readyId !== win.webContents.id)
      return;
    if (!replace && attachment?.host === target.process) return;
    const { process: host, webContentsId: ownerId } = target;
    const attachmentId = `screen-ink-renderer-${sessionId}-${randomUUID().slice(0, 8)}`;
    const { port1, port2 } = input.options.createMessageChannel();
    try {
      detach();
      if (
        host.postMessage(
          {
            type: HostMessageTypes.AttachServicePort,
            requestId: randomUUID(),
            attachmentId,
            clientMode: "desktop-continuous",
            scope: { kind: "local" },
          },
          [port2],
        ) === false
      )
        throw new Error("Host rejected screen ink attachment");
      attachment = { host, attachmentId, ownerId };
      win.webContents.postMessage(
        InternalChannels.ScreenInkServicePort,
        { attachmentId: sessionId },
        [port1],
      );
    } catch (error) {
      try {
        detach();
      } catch {
        /* Host already exited */
      }
      for (const port of [port1, port2]) (port as { close?: () => void } | null)?.close?.();
      input.options.logger.warn?.("[screen-ink] deliver renderer Host port failed", error);
    }
  };
  return {
    ensure(origin?: number) {
      // 保活窗口继续使用原 Host，主窗切换项目或焦点不重新绑定会话。
      target = target ?? resolveTarget(origin);
      attach();
    },
    hasTarget: () => target !== null,
    ownsHost: (id: number) => attachment?.ownerId === id || target?.webContentsId === id,
    markRendererReady(id: number | null) {
      readyId = id;
      if (id !== null) attach(true);
    },
    detachAll() {
      target = null;
      try {
        detach();
      } catch {
        /* Host already exited */
      }
    },
  };
}

export function createScreenInkPlacement(screen: ScreenInkOverlayControllerOptions["screen"]) {
  const workArea = () => screen.getPrimaryDisplay().workArea ?? screen.getPrimaryDisplay().bounds;
  const clamp = (value: number, min: number, max: number) =>
    Math.round(Math.min(Math.max(value, min), Math.max(min, max)));
  const defaultGeometry = (): ScreenInkGeometry => {
    const area = workArea();
    const width = Math.min(580, area.width);
    return {
      x: area.x + Math.round((area.width - width) / 2),
      bottom: area.y + area.height - 16,
      width,
      drawerHeight: 420,
    };
  };
  return {
    defaultGeometry,
    layout({
      geometry,
      capsuleHeight,
      lightbox,
      expanded,
      drawing,
      pinned,
      popup,
    }: {
      geometry?: ScreenInkGeometry;
      capsuleHeight: number;
      lightbox: boolean;
      expanded: boolean;
      drawing: boolean;
      pinned: boolean;
      popup: boolean;
    }) {
      const area = workArea();
      const g = geometry ?? defaultGeometry();
      const width = clamp(g.width, Math.min(320, area.width), area.width);
      const x = clamp(g.x, area.x, area.x + area.width - width);
      const drawerHeight = clamp(g.drawerHeight, 180, area.height - 120);
      // 根因：旧布局用 Renderer 上报的总包络高度（展开时含抽屉高度）作为窗口高度，
      // 收起/展开与画笔→鼠标切换必须等多次测量回弹，且分数 DPI 下 getBounds±1px 触发缩窗循环。
      // 修复依据：Main 独立持有收起态胶囊高度 capsuleHeight 与展开抽屉高度，
      // 在 !drawing && !lightbox 时一步计算最终局部窗尺寸，popup 安全区按 560 抬底。
      const baseHeight = expanded ? capsuleHeight + drawerHeight + 6 : capsuleHeight;
      const height = clamp(popup ? Math.max(baseHeight, 560) : baseHeight, 88, area.height);
      const bottom = clamp(g.bottom, area.y + height, area.y + area.height);
      // 根因：抽屉已展开且当前宽度已足够容纳上下文/会话/模型弹层（>= 560）时，popup 仍把 safeWidth
      // 从 580 强制拉到 640，打开/关闭弹层会让局部窗左右来回抖动。
      // 修复依据：仅收起态（胶囊较窄）或窄窗（width < 560）才按 640 扩宽弹层安全区防裁剪；
      // 展开态宽度足够时保持原宽，不无谓横向扩窗。
      const popupSafeWidth =
        expanded && width >= 560 ? width : Math.min(area.width, Math.max(width, 640));
      const safeWidth = popup ? popupSafeWidth : width;
      const safeX = Math.min(x, area.x + area.width - safeWidth);
      const bounds =
        drawing || lightbox
          ? screen.getPrimaryDisplay().bounds
          : { x: safeX, y: bottom - height, width: safeWidth, height };
      const state: ScreenInkSurfaceState = {
        expanded,
        drawing,
        pinned,
        drawerHeight,
        capsule: { x: x - bounds.x, bottom: bounds.y + bounds.height - bottom, width },
      };
      return { bounds, state };
    },
    drag(
      { start, resize }: { start: ScreenInkGeometry; resize: boolean },
      dx: number,
      dy: number,
      height: number,
    ): ScreenInkGeometry {
      const area = workArea();
      return {
        x: clamp(start.x + (resize ? 0 : dx), area.x, area.x + area.width - start.width),
        bottom: clamp(
          start.bottom + (resize ? 0 : dy),
          area.y + Math.min(height, area.height),
          area.y + area.height,
        ),
        width: clamp(
          start.width + (resize ? dx : 0),
          Math.min(320, area.width),
          area.x + area.width - start.x,
        ),
        drawerHeight: clamp(start.drawerHeight - (resize ? dy : 0), 180, area.height - 120),
      };
    },
  };
}
