import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  globalShortcut: { register: vi.fn(), unregister: vi.fn(), isRegistered: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  screen: { getPrimaryDisplay: vi.fn() },
  desktopCapturer: { getSources: vi.fn() },
}));

import {
  HostMessageTypes,
  InternalChannels,
  PlatformChannels,
  type ScreenInkSendResultRequest,
} from "@zcode/shared";
import {
  createScreenInkOverlayController,
  setRevealMiniWindowForBackgroundReplyHandler,
} from "../src/main/screenInkOverlay.js";
import { isRectFullyCoveredByRects } from "../src/main/windows-occlusion/index.js";
import type {
  ScreenInkOverlayControllerOptions,
  ScreenInkOverlayWindowLike,
} from "../src/main/screenInkOverlayTypes.js";

interface FakeWindow extends ScreenInkOverlayWindowLike {
  calls: string[];
  boundsCalls: Array<{ x: number; y: number; width: number; height: number }>;
  sent: Array<{ channel: string; args: unknown[] }>;
  posted: Array<{ channel: string; message: unknown; transfer?: unknown[] }>;
}

function createFakeWindow(id: number, focused = false): FakeWindow {
  const closedListeners: Array<() => void> = [];
  let destroyed = false;
  let visible = false;
  let isFocusedNow = focused;
  const calls: string[] = [];
  const boundsCalls: Array<{ x: number; y: number; width: number; height: number }> = [];
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const posted: Array<{ channel: string; message: unknown; transfer?: unknown[] }> = [];
  const webContents = {
    id,
    isDestroyed: () => destroyed,
    send: (channel: string, ...args: unknown[]) => {
      sent.push({ channel, args });
    },
    postMessage: (channel: string, message: unknown, transfer?: unknown[]) => {
      posted.push({ channel, message, transfer });
    },
  };
  return {
    calls,
    boundsCalls,
    sent,
    posted,
    get webContents() {
      // 模拟 Electron BrowserWindow 销毁后访问 webContents 抛 TypeError。
      if (destroyed) {
        throw new TypeError("Object has been destroyed");
      }
      return webContents;
    },
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isFocused: () => isFocusedNow,
    setBounds: (bounds) => {
      boundsCalls.push(bounds);
      calls.push("setBounds");
    },
    getNativeWindowHandle: () => Buffer.alloc(8),
    setContentProtection: (enabled) => {
      calls.push(enabled ? "setContentProtection:true" : "setContentProtection:false");
    },
    setOpacity: () => calls.push("setOpacity"),
    setAlwaysOnTop: () => calls.push("setAlwaysOnTop"),
    show: () => {
      visible = true;
      calls.push("show");
    },
    showInactive: () => {
      visible = true;
      calls.push("showInactive");
    },
    focus: () => {
      isFocusedNow = true;
      calls.push("focus");
    },
    moveTop: () => calls.push("moveTop"),
    hide: () => {
      visible = false;
      calls.push("hide");
    },
    destroy: () => {
      destroyed = true;
      visible = false;
      calls.push("destroy");
      for (const fn of closedListeners) fn();
    },
    loadURL: async () => {
      calls.push("loadURL");
    },
    loadFile: async () => {
      calls.push("loadFile");
    },
    on: (_event, listener) => {
      closedListeners.push(listener);
      return undefined;
    },
  };
}

interface FakeIpcMain {
  handle(channel: string, fn: (event: unknown, ...args: unknown[]) => unknown): void;
  on(channel: string, fn: (event: unknown, ...args: unknown[]) => void): void;
}

function createHarness(
  overrides: Partial<{
    platform: NodeJS.Platform;
    cuaShortcuts: { miniWindow: string; screenInk: string; inkPalette: string };
    shortcutRecording: boolean;
    idleDestroyMs: number;
  }> = {},
) {
  const tempDir = mkdtempSync(join(tmpdir(), "zcode-screen-ink-test-"));
  const createdWindows: FakeWindow[] = [];
  let penCounter = 100;
  const mainWin = createFakeWindow(1, true);
  mainWin.show();
  const shortcutHandlers = new Map<string, () => void>();
  const shortcutRegister = vi.fn((acc: string, cb: () => void) => {
    shortcutHandlers.set(acc, cb);
    return true;
  });
  const shortcutUnregister = vi.fn((acc: string) => {
    shortcutHandlers.delete(acc);
  });
  const shortcutIsRegistered = vi.fn((acc: string) => shortcutHandlers.has(acc));
  const hostTarget = { postMessage: vi.fn(() => true) };

  const options: ScreenInkOverlayControllerOptions = {
    platform: overrides.platform ?? "win32",
    idleDestroyMs: overrides.idleDestroyMs,
    logger: {},
    screen: {
      getPrimaryDisplay: () => ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1,
        id: 1,
      }),
    },
    globalShortcut: {
      register: shortcutRegister,
      unregister: shortcutUnregister,
      isRegistered: shortcutIsRegistered,
    },
    desktopCapturer: {
      getSources: vi.fn(async () => [
        {
          id: "screen:1:0",
          display_id: "1",
          thumbnail: {
            getSize: () => ({ width: 1920, height: 1080 }),
            toPNG: () => Buffer.from("fake-clean-desktop-png"),
          },
        },
      ]),
    },
    createWindow: () => {
      const w = createFakeWindow(penCounter++, false);
      createdWindows.push(w);
      return w;
    },
    createMessageChannel: () => ({ port1: {}, port2: {} }),
    getSettings: async () => ({
      cuaEnabled: true,
      cuaInkBrushColor: "#ff3b30",
      cuaInkBrushWidth: 4,
      cuaInkLegend: "红线圈重点",
      cuaShortcuts: overrides.cuaShortcuts,
    }),
    getLocale: () => "zh-CN",
    getPreloadPath: () => "/fake/preload.cjs",
    getRendererDevUrl: () => undefined,
    getRendererHtmlPath: () => "/fake/index.html",
    getMainApplicationWindows: () => [mainWin],
    getWindowHost: (wcId) =>
      wcId === 1 || wcId === undefined ? { process: hostTarget, webContentsId: 1 } : null,
    getTempDir: () => tempDir,
    delay: async () => undefined,
    isShortcutRecordingActive: () => overrides.shortcutRecording ?? false,
  };

  const controller = createScreenInkOverlayController(options);
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcListeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
  const fakeIpcMain: FakeIpcMain = {
    handle: (channel, fn) => ipcHandlers.set(channel, fn),
    on: (channel, fn) => ipcListeners.set(channel, fn),
  };
  controller.registerIpc(fakeIpcMain as never);

  return {
    controller,
    options,
    mainWin,
    createdWindows,
    shortcutRegister,
    shortcutUnregister,
    shortcutHandlers,
    ipcHandlers,
    ipcListeners,
    cleanup: () => {
      controller.dispose();
      setRevealMiniWindowForBackgroundReplyHandler(null);
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

const baseSendRequest = (sessionId: string): ScreenInkSendResultRequest => ({
  sessionId,
  dataBase64: Buffer.from("composite-png").toString("base64"),
  mime: "image/png",
  width: 1920,
  height: 1080,
  screenDip: { width: 1920, height: 1080 },
  target: "current-chat",
  cuaTaskId: null,
  payloadText: "<screen_annotation>\n测试\n</screen_annotation>",
  annotationBlock: "<screen_annotation>\n测试\n</screen_annotation>",
  instruction: "改成深色",
  source: "alt-d",
  entrySource: "alt-d",
});

describe("screenInkOverlay 独立单屏画笔控制器", () => {
  const cleanupFns: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanupFns) fn();
    cleanupFns.length = 0;
  });
  const track = <T extends { cleanup(): void }>(h: T): T => {
    cleanupFns.push(h.cleanup);
    return h;
  };

  it("打开单主屏透明画布：主屏 bounds、关闭防截屏以供 MiniSkydive 可见、置顶、单实例复用", async () => {
    const h = track(createHarness());
    const result = await h.controller.open({ source: "alt-d" });
    expect(result.opened).toBe(true);
    const pen = h.createdWindows[0]!;
    expect(pen.boundsCalls[0]).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
    expect(pen.calls).toContain("setContentProtection:false");
    expect(pen.calls).toContain("setAlwaysOnTop");
    const second = await h.controller.open({ source: "alt-d" });
    expect(second.sessionId).toBe(result.sessionId);
    expect(h.createdWindows.length).toBe(1);
  });

  it("current-chat 纯发送转发目标主窗口并保留画笔窗口；旧 correct-cua-task 目标被明确拒绝", async () => {
    const h = track(createHarness());
    const openRes = await h.controller.open({ source: "alt-d" });
    const pen = h.createdWindows[0]!;
    const submit = h.ipcHandlers.get(InternalChannels.ScreenInkSubmitComposite)!;

    const sent = (await submit(
      { sender: { id: pen.webContents.id } },
      baseSendRequest(openRes.sessionId!),
    )) as { ok: boolean; status: string };
    expect(sent).toEqual({ ok: true, status: "sent", sessionId: openRes.sessionId });
    expect(h.mainWin.sent.some((s) => s.channel === PlatformChannels.ScreenInkOverlayResult)).toBe(
      true,
    );
    expect(pen.isDestroyed()).toBe(false);

    const retired = (await submit(
      { sender: { id: pen.webContents.id } },
      { ...baseSendRequest(openRes.sessionId!), target: "correct-cua-task" },
    )) as { ok: boolean; error?: string };
    expect(retired.ok).toBe(false);
    expect(retired.error).toBe("cua_steer_retired");
  });

  it("非画笔窗口的 sender 调内部抓图/提交 IPC 被拒绝", async () => {
    const h = track(createHarness());
    const openRes = await h.controller.open({ source: "alt-d" });
    const capture = h.ipcHandlers.get(InternalChannels.ScreenInkCapturePrimaryScreen)!;
    const submit = h.ipcHandlers.get(InternalChannels.ScreenInkSubmitComposite)!;
    expect(await capture({ sender: { id: 999 } }, openRes.sessionId)).toEqual({
      ok: false,
      error: "forbidden",
    });
    expect(await submit({ sender: { id: 999 } }, baseSendRequest(openRes.sessionId!))).toEqual({
      ok: false,
      status: "failed",
      error: "forbidden",
    });
  });

  it("抓图方案 1A：支持 setContentProtection 时短暂切换 true→抓图→false 且不 hide/opacity；不支持时兜底 hide", async () => {
    const wda = track(createHarness());
    const openWda = await wda.controller.open({ source: "alt-d" });
    const captureHandler = wda.ipcHandlers.get(InternalChannels.ScreenInkCapturePrimaryScreen)!;
    const winWda = wda.createdWindows[0]!;
    winWda.calls.length = 0;
    const shotWda = (await captureHandler(
      { sender: { id: winWda.webContents.id } },
      openWda.sessionId,
    )) as { ok: boolean };
    expect(shotWda.ok).toBe(true);
    expect(winWda.calls).toEqual(["setContentProtection:true", "setContentProtection:false"]);
    expect(winWda.calls).not.toContain("hide");
    expect(winWda.calls).not.toContain("setOpacity");

    const noWda = track(createHarness());
    const openNoWda = await noWda.controller.open({ source: "alt-d" });
    const capNoWda = noWda.ipcHandlers.get(InternalChannels.ScreenInkCapturePrimaryScreen)!;
    const winNoWda = noWda.createdWindows[0]!;
    delete (winNoWda as { setContentProtection?: (enable: boolean) => void }).setContentProtection;
    winNoWda.calls.length = 0;
    await capNoWda({ sender: { id: winNoWda.webContents.id } }, openNoWda.sessionId);
    expect(winNoWda.calls).toContain("hide");
    expect(winNoWda.calls[winNoWda.calls.length - 1]).toBe("focus");
  });

  it("全局快捷键 Alt+D 可配置、录制快捷键时不误开、关闭后空闲超时自动 destroy", async () => {
    const h = track(
      createHarness({
        cuaShortcuts: { miniWindow: "Alt+Space", screenInk: "Alt+X", inkPalette: "B" },
        idleDestroyMs: 25,
      }),
    );
    await h.controller.refreshShortcut();
    expect(h.shortcutRegister).toHaveBeenCalledWith("Alt+X", expect.any(Function));
    h.shortcutHandlers.get("Alt+X")!();
    await vi.waitFor(() => expect(h.createdWindows.length).toBe(1));
    const pen = h.createdWindows[0]!;
    expect(pen.isVisible()).toBe(false);
    const readyCtx = h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!({
      sender: { id: pen.webContents.id },
    }) as { sessionId: string } | null;
    expect(readyCtx).toBeTruthy();
    expect(pen.isVisible()).toBe(true);
    const sessionId = readyCtx!.sessionId;

    await h.controller.close("test");
    expect(pen.isVisible()).toBe(false);
    expect(pen.isDestroyed()).toBe(false);
    await vi.waitFor(() => expect(pen.isDestroyed()).toBe(true));
    expect(
      h.mainWin.sent.some(
        (s) =>
          s.channel === PlatformChannels.ScreenInkOverlayResult &&
          (s.args[0] as { kind?: string }).kind === "closed" &&
          (s.args[0] as { sessionId?: string }).sessionId === sessionId &&
          (s.args[0] as { reason?: string }).reason === "destroyed:idle_timeout",
      ),
    ).toBe(true);

    const recordingHarness = track(createHarness({ shortcutRecording: true }));
    await recordingHarness.controller.refreshShortcut();
    recordingHarness.shortcutHandlers.get("Alt+X")!();
    await new Promise((r) => setTimeout(r, 10));
    expect(recordingHarness.createdWindows.length).toBe(0);
  });

  it("ownsWindow 被排除在普通主窗口列表外；后台回复 reveal 在主窗前台时不弹、未接线时安全降级", async () => {
    const h = track(createHarness());
    await h.controller.open({ source: "alt-d" });
    const pen = h.createdWindows[0]!;
    expect(h.controller.ownsWindow(pen)).toBe(true);
    expect(h.controller.ownsWindow(h.mainWin)).toBe(false);

    const fg = await h.controller.handleRevealMiniWindow(1, {});
    expect(fg).toEqual({ revealed: false, reason: "main_window_foreground" });

    Object.defineProperty(h.mainWin, "isVisible", { value: () => false });
    Object.defineProperty(h.mainWin, "isFocused", { value: () => false });
    const bg = await h.controller.handleRevealMiniWindow(1, { sessionId: "s1" });
    expect(bg).toEqual({ revealed: false, reason: "mini_window_not_ready" });

    const handler = vi.fn(async () => ({ revealed: true }));
    setRevealMiniWindowForBackgroundReplyHandler(handler);
    const afterTrackH = await h.controller.handleRevealMiniWindow(1, { sessionId: "s1" });
    expect(afterTrackH).toEqual({ revealed: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("desktop voice command shortcut decoupling", () => {
  it("toggleVoiceCommand returns false after decoupling from MiniSkydive", async () => {
    const harness = createHarness();
    try {
      expect(await harness.controller.toggleVoiceCommand()).toBe(false);
      expect(harness.controller.isOpen()).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it("falls back to default screen-ink global shortcut when configured value is malformed", async () => {
    const harness = createHarness({
      cuaShortcuts: { miniWindow: "Alt+Space", screenInk: "B", inkPalette: "ctrl z x" },
    });
    try {
      await harness.controller.refreshShortcut();
      expect(harness.shortcutRegister).toHaveBeenCalledWith("Alt+X", expect.any(Function));
    } finally {
      harness.cleanup();
    }
  });
});

describe("mouse pass-through native cursor-poll manager", () => {
  it("toggles native ignore based on cursor position over reported chrome rects and Escape global shortcut", async () => {
    const { createScreenInkMousePassThroughManager } = await import(
      "../src/main/screenInkOverlayTypes.js"
    );
    const win = createFakeWindow(77, true);
    const boundCalls: boolean[] = [];
    (win as unknown as { setIgnoreMouseEvents: (v: boolean) => void }).setIgnoreMouseEvents = (v) =>
      boundCalls.push(v);
    (win as unknown as { getBounds: () => { x: number; y: number; width: number; height: number } }).getBounds = () => ({
      x: 0, y: 0, width: 1920, height: 1080,
    });
    let escapeInterceptor: (() => boolean) | null = null;
    const onDoubleEscape = vi.fn();
    let cursor = { x: 500, y: 500 };
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    const manager = createScreenInkMousePassThroughManager({
      getPenWindow: () => win,
      getMainApplicationWindows: () => [],
      registerEscapeInterceptor: (handler) => {
        escapeInterceptor = handler;
      },
      onDoubleEscape,
      screen: {
        getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, id: 1 }),
        getCursorScreenPoint: () => cursor,
      },
      logger: {},
      setIntervalFn: (fn) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearIntervalFn: (h) => {
        timers.delete(h as number);
      },
    });

    manager.setChromeRects([{ x: 10, y: 10, width: 200, height: 44 }]);
    manager.setEnabled(true);
    expect(manager.isEnabled()).toBe(true);
    expect(typeof escapeInterceptor).toBe("function");
    expect(win.sent.some((s) => s.channel === InternalChannels.ScreenInkMouseModeChanged)).toBe(true);
    expect(boundCalls.at(-1)).toBe(true);
    cursor = { x: 50, y: 20 };
    timers.forEach((fn) => fn());
    expect(boundCalls.at(-1)).toBe(false);
    expect(manager.isEnabled()).toBe(true);
    cursor = { x: 500, y: 500 };
    timers.forEach((fn) => fn());
    expect(boundCalls.at(-1)).toBe(true);
    // 单击 Esc 只记录时间戳，保持穿透态且不触发退出；双击 Esc 才触发退出回调。
    expect((escapeInterceptor as unknown as () => boolean)()).toBe(true);
    expect(manager.isEnabled()).toBe(true);
    expect(onDoubleEscape).not.toHaveBeenCalled();
    expect((escapeInterceptor as unknown as () => boolean)()).toBe(true);
    expect(onDoubleEscape).toHaveBeenCalledTimes(1);
    manager.setEnabled(false);
    expect(manager.isEnabled()).toBe(false);
    expect(boundCalls.at(-1)).toBe(false);
    expect((escapeInterceptor as unknown as () => boolean)()).toBe(false);
    expect(win.sent.at(-1)).toMatchObject({
      channel: InternalChannels.ScreenInkMouseModeChanged,
      args: [{ active: false }],
    });
  });

  it("background/occluded open launches mini-window, defaults to mouse mode, registers temp Ctrl+Arrow, and resets cleanly on foreground reopen", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "zcode-screen-ink-bg-"));
    const mainWin = createFakeWindow(1, false);
    mainWin.show(); // visible=true, focused=false -> occluded background
    const miniWin = createFakeWindow(2, false);
    miniWin.show();
    const created: FakeWindow[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const shortcuts = new Map<string, () => void>();
    const onOpenInBackground = vi.fn();
    const onVisibilityChanged = vi.fn();
    let mainState = { visible: true, minimized: false, focused: false };

    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: {},
      screen: {
        getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, id: 1 }),
      },
      globalShortcut: {
        register: (acc, cb) => {
          shortcuts.set(acc, cb);
          return true;
        },
        unregister: (acc) => {
          shortcuts.delete(acc);
        },
        isRegistered: (acc) => shortcuts.has(acc),
      },
      desktopCapturer: {
        getSources: vi.fn(async () => []),
      },
      createWindow: () => {
        const w = createFakeWindow(50 + created.length, false);
        created.push(w);
        return w;
      },
      createMessageChannel: () => ({ port1: {}, port2: {} }),
      getSettings: async () => ({}),
      getLocale: () => "zh-CN",
      getPreloadPath: () => "/fake/preload.cjs",
      getRendererDevUrl: () => undefined,
      getRendererHtmlPath: () => "/fake/index.html",
      getMainApplicationWindows: () => [mainWin],
      getMainWindowBackgroundState: () => mainState,
      onOpenInBackground,
      onVisibilityChanged,
      getMiniWindow: () => miniWin,
      getExtraCaptureProtectionWindows: () => [miniWin],
      getWindowHost: () => null,
      getTempDir: () => tempDir,
      delay: async () => undefined,
    });

    try {
      controller.registerIpc({
        handle: (channel, fn) => {
          handlers.set(channel, fn as (...args: unknown[]) => unknown);
        },
        on: vi.fn(),
      } as unknown as import("electron").IpcMain);

      await controller.open({ source: "alt-d" });
      // 冷启动渲染层未就绪前不得提前 show/showInactive，避免启动期鼠标与画笔闪烁
      expect(created[0]!.isVisible()).toBe(false);
      expect(onOpenInBackground).toHaveBeenCalledTimes(0);
      const penSender = { sender: { id: created[0]!.webContents.id } };
      const initialCtx = handlers.get(InternalChannels.ScreenInkRendererReady)!(penSender) as {
        sessionId: string;
      };
      expect(onOpenInBackground).toHaveBeenCalledTimes(1);
      expect(created[0]!.calls).toContain("showInactive");
      expect(created[0]!.calls).not.toContain("focus");
      expect(shortcuts.has("Control+Right")).toBe(true);
      expect(shortcuts.has("Control+Left")).toBe(true);
      expect(shortcuts.has("Control+Up")).toBe(true);
      expect(shortcuts.has("Control+Down")).toBe(true);
      expect(shortcuts.has("Escape")).toBe(true);

      // Simulate global Ctrl+Right stepping out of mouse mode
      shortcuts.get("Control+Right")!();
      expect(
        created[0]!.sent.some(
          (s) => s.channel === InternalChannels.ScreenInkStepTool && (s.args[0] as { direction?: string })?.direction === "next",
        ),
      ).toBe(true);

      // Stage two screenshots and broadcast to both mainWin and miniWin
      const submitHandler = handlers.get(InternalChannels.ScreenInkSubmitComposite)!;
      const stagePayload = (commandId: string, instruction: string): ScreenInkSendResultRequest => ({
        sessionId: initialCtx.sessionId,
        target: "current-chat",
        cuaTaskId: null,
        payloadText: instruction,
        annotationBlock: `<screen_annotation>${instruction}</screen_annotation>`,
        instruction,
        dataBase64: "aGVsbG8=",
        mime: "image/png",
        width: 1920,
        height: 1080,
        screenDip: { width: 1920, height: 1080 },
        source: "alt-d",
        entrySource: "alt-d",
        deliveryAction: "stage",
        commandId,
      });
      await submitHandler(penSender, stagePayload("cmd-1", "第一段"));
      await submitHandler(penSender, stagePayload("cmd-1", "第一段重复"));
      await submitHandler(penSender, stagePayload("cmd-2", "第二段"));

      const snap = (await handlers.get(PlatformChannels.GetScreenInkStagedDraft)!(penSender)) as {
        entries: Array<{ stageId: string; index: number }>;
        formattedText: string;
      };
      expect(snap.entries).toHaveLength(2);
      expect(snap.formattedText).toContain("2 张全屏合成标注图");
      expect(mainWin.sent.some((s) => s.channel === PlatformChannels.ScreenInkStagedDraftChanged)).toBe(true);
      expect(miniWin.sent.some((s) => s.channel === PlatformChannels.ScreenInkStagedDraftChanged)).toBe(true);

      // Send-staged routes to visible miniWin
      await handlers.get(InternalChannels.ScreenInkSendStagedRequest)!(penSender, {});
      expect(miniWin.sent.some((s) => s.channel === PlatformChannels.ScreenInkSendStagedDraft)).toBe(true);

      // Targeted clear only removes specified stageId
      const afterClear = (await handlers.get(PlatformChannels.ClearScreenInkStagedDraft)!(penSender, [snap.entries[0]!.stageId])) as {
        entries: Array<{ stageId: string; index: number }>;
      };
      expect(afterClear.entries).toHaveLength(1);
      expect(afterClear.entries[0]!.index).toBe(1);

      await controller.close("test");
      expect(shortcuts.has("Control+Right")).toBe(false);
      expect(shortcuts.has("Escape")).toBe(false);
      expect(onVisibilityChanged).toHaveBeenLastCalledWith(false);

      // Foreground warm reopen resets to pen mode without invoking onOpenInBackground
      mainState = { visible: true, minimized: false, focused: true };
      await controller.open({ source: "alt-d" });
      expect(onOpenInBackground).toHaveBeenCalledTimes(1);
      expect(shortcuts.has("Control+Right")).toBe(false);
      const lastCtx = created[0]!.sent
        .filter((s) => s.channel === InternalChannels.ScreenInkContextUpdated)
        .at(-1)!.args[0] as { initialMousePassThrough?: boolean };
      expect(lastCtx.initialMousePassThrough).toBe(false);

      // Even if miniWin is still visible, foreground open routes send-staged back to mainWin
      const prevMainSendCount = mainWin.sent.filter(
        (s) => s.channel === PlatformChannels.ScreenInkSendStagedDraft,
      ).length;
      const prevMiniSendCount = miniWin.sent.filter(
        (s) => s.channel === PlatformChannels.ScreenInkSendStagedDraft,
      ).length;
      await handlers.get(InternalChannels.ScreenInkSendStagedRequest)!(penSender, {});
      expect(
        mainWin.sent.filter((s) => s.channel === PlatformChannels.ScreenInkSendStagedDraft).length,
      ).toBe(prevMainSendCount + 1);
      expect(
        miniWin.sent.filter((s) => s.channel === PlatformChannels.ScreenInkSendStagedDraft).length,
      ).toBe(prevMiniSendCount);
    } finally {
      controller.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("所见目标独立上报（主窗与小浮屏分开、支持辅助会话）、初始化返回主窗最后会话、前台打开取消主窗节流并触发 invalidate", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "zcode-screen-ink-targets-"));
    const mainWin = createFakeWindow(1, true);
    mainWin.show();
    const miniWin = createFakeWindow(2, false);
    miniWin.show();
    const throttlingCalls: boolean[] = [];
    let invalidateCount = 0;
    mainWin.webContents.setBackgroundThrottling = (allowed) => {
      throttlingCalls.push(allowed);
    };
    mainWin.webContents.invalidate = () => {
      invalidateCount += 1;
    };
    const created: FakeWindow[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const listeners = new Map<string, (...args: unknown[]) => void>();
    let mainState = { visible: true, minimized: false, focused: true };

    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: {},
      screen: {
        getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, id: 1 }),
      },
      globalShortcut: {
        register: () => true,
        unregister: () => {},
        isRegistered: () => false,
      },
      desktopCapturer: { getSources: vi.fn(async () => []) },
      createWindow: () => {
        const w = createFakeWindow(80 + created.length, false);
        created.push(w);
        return w;
      },
      createMessageChannel: () => ({ port1: {}, port2: {} }),
      getSettings: async () => ({}),
      getLocale: () => "zh-CN",
      getPreloadPath: () => "/fake/preload.cjs",
      getRendererDevUrl: () => undefined,
      getRendererHtmlPath: () => "/fake/index.html",
      getMainApplicationWindows: () => [mainWin],
      getMainWindowBackgroundState: () => mainState,
      getMiniWindow: () => miniWin,
      getWindowHost: () => null,
      getTempDir: () => tempDir,
      delay: async () => undefined,
    });

    try {
      controller.registerIpc({
        handle: (channel, fn) => {
          handlers.set(channel, fn as (...args: unknown[]) => unknown);
        },
        on: (channel, fn) => {
          listeners.set(channel, fn as (...args: unknown[]) => void);
        },
      } as unknown as import("electron").IpcMain);

      const report = listeners.get(PlatformChannels.ReportDisplayedSession)!;
      const getMiniInitial = handlers.get(PlatformChannels.GetMiniWindowInitialTarget)!;

      // 主窗上报辅助会话
      const mainSideTarget = {
        sessionId: "side-1",
        workspacePath: "/repo",
        title: "辅助对话 1",
        isSideChat: true,
        parentSessionId: "main-1",
      };
      report({ sender: { id: mainWin.webContents.id } }, { surface: "main", target: mainSideTarget });
      // 小浮屏上报另一会话，不能覆盖主窗目标
      const miniTarget = {
        sessionId: "mini-2",
        workspacePath: "/repo",
        title: "小浮屏会话",
      };
      report({ sender: { id: miniWin.webContents.id } }, { surface: "mini", target: miniTarget });

      expect(getMiniInitial({ sender: { id: miniWin.webContents.id } })).toEqual(mainSideTarget);

      // 前台打开画笔：默认目标是主窗辅助会话，且在渲染层就绪后关闭主窗节流
      const fgOpen = await controller.open({ source: "alt-d" });
      expect(throttlingCalls).toEqual([]);
      const fgCtx = handlers.get(InternalChannels.ScreenInkRendererReady)!({
        sender: { id: created[0]!.webContents.id },
      }) as { defaultTargetSession?: unknown };
      expect(throttlingCalls).toEqual([false]);
      expect(fgCtx.defaultTargetSession).toEqual(mainSideTarget);

      // 暂存一次截图：主窗触发 invalidate，立即重绘
      const submitHandler = handlers.get(InternalChannels.ScreenInkSubmitComposite)!;
      await submitHandler(
        { sender: { id: created[0]!.webContents.id } },
        {
          sessionId: fgOpen.sessionId!,
          target: "current-chat",
          cuaTaskId: null,
          payloadText: "补充说明",
          annotationBlock: "<screen_annotation>补充说明</screen_annotation>",
          instruction: "补充说明",
          dataBase64: "aGVsbG8=",
          mime: "image/png",
          width: 1920,
          height: 1080,
          screenDip: { width: 1920, height: 1080 },
          source: "alt-d",
          entrySource: "alt-d",
          deliveryAction: "stage",
          commandId: "cmd-invalidate-1",
          targetSession: mainSideTarget,
        },
      );
      expect(invalidateCount).toBe(1);

      // 关闭画笔后恢复主窗节流
      await controller.close("test");
      expect(throttlingCalls).toEqual([false, true]);

      // 后台打开画笔：默认目标是小浮屏独立会话
      mainState = { visible: true, minimized: true, focused: false };
      await controller.open({ source: "alt-d" });
      const bgCtx = created[0]!.sent
        .filter((s) => s.channel === InternalChannels.ScreenInkContextUpdated)
        .at(-1)!.args[0] as { defaultTargetSession?: unknown };
      expect(bgCtx.defaultTargetSession).toEqual(miniTarget);
    } finally {
      controller.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("热重开复用唯一 screen-ink-renderer-* attachment，关闭/销毁与切换 Host 均成对 detach", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "zcode-screen-ink-attach-"));
    const mainWin1 = createFakeWindow(1, true);
    mainWin1.show();
    const mainWin2 = createFakeWindow(2, true);
    mainWin2.show();
    const host1Messages: Array<Record<string, unknown>> = [];
    const host2Messages: Array<Record<string, unknown>> = [];
    const host1 = { postMessage: vi.fn((msg: unknown) => { host1Messages.push(msg as Record<string, unknown>); return true; }) };
    const host2 = { postMessage: vi.fn((msg: unknown) => { host2Messages.push(msg as Record<string, unknown>); return true; }) };
    let activeHost: { process: typeof host1; webContentsId: number } = { process: host1, webContentsId: 1 };
    const created: FakeWindow[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();

    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: {},
      screen: {
        getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, id: 1 }),
      },
      globalShortcut: { register: () => true, unregister: () => {}, isRegistered: () => false },
      desktopCapturer: { getSources: vi.fn(async () => []) },
      createWindow: () => {
        const w = createFakeWindow(90 + created.length, false);
        created.push(w);
        return w;
      },
      createMessageChannel: () => {
        const makePort = () => ({
          on: vi.fn(),
          off: vi.fn(),
          postMessage: vi.fn(),
          start: vi.fn(),
          close: vi.fn(),
        });
        return { port1: makePort(), port2: makePort() };
      },
      getSettings: async () => ({}),
      getLocale: () => "zh-CN",
      getPreloadPath: () => "/fake/preload.cjs",
      getRendererDevUrl: () => undefined,
      getRendererHtmlPath: () => "/fake/index.html",
      getMainApplicationWindows: () => [mainWin1, mainWin2],
      getWindowHost: () => activeHost,
      getTempDir: () => tempDir,
      delay: async () => undefined,
    });

    try {
      controller.registerIpc({
        handle: (channel, fn) => { handlers.set(channel, fn as (...args: unknown[]) => unknown); },
        on: vi.fn(),
      } as unknown as import("electron").IpcMain);

      await controller.open({ source: "alt-d" });
      await new Promise((r) => setTimeout(r, 0));
      const pen = created[0]!;
      const rendererAttachesBeforeReady = host1Messages.filter(
        (m) => m.type === HostMessageTypes.AttachServicePort && String(m.attachmentId).startsWith("screen-ink-renderer-"),
      );
      expect(rendererAttachesBeforeReady).toHaveLength(0);

      handlers.get(InternalChannels.ScreenInkRendererReady)!({ sender: { id: pen.webContents.id } });
      const firstRendererAttaches = host1Messages.filter(
        (m) => m.type === HostMessageTypes.AttachServicePort && String(m.attachmentId).startsWith("screen-ink-renderer-"),
      );
      expect(firstRendererAttaches).toHaveLength(1);
      const firstRendererId = String(firstRendererAttaches[0]!.attachmentId);

      // 连续热重开 5 次不得再创建新 renderer attachment
      for (let i = 0; i < 5; i += 1) {
        await controller.close("test");
        await controller.open({ source: "alt-d" });
      }
      const rendererAttachesAfterReopen = host1Messages.filter(
        (m) => m.type === HostMessageTypes.AttachServicePort && String(m.attachmentId).startsWith("screen-ink-renderer-"),
      );
      expect(rendererAttachesAfterReopen).toHaveLength(1);

      // 切换 Host：旧 main 与旧 renderer 均须 detach
      activeHost = { process: host2, webContentsId: 2 };
      await controller.open({ source: "alt-d" });
      await new Promise((r) => setTimeout(r, 0));
      const host1Detaches = host1Messages
        .filter((m) => m.type === HostMessageTypes.DetachServicePort)
        .map((m) => String(m.attachmentId));
      expect(host1Detaches).toContain(firstRendererId);
      expect(host1Detaches.some((id) => id.startsWith("screen-ink-main-"))).toBe(true);

      const host2RendererAttach = host2Messages.find(
        (m) => m.type === HostMessageTypes.AttachServicePort && String(m.attachmentId).startsWith("screen-ink-renderer-"),
      );
      expect(host2RendererAttach).toBeDefined();

      controller.dispose();
      const host2Detaches = host2Messages
        .filter((m) => m.type === HostMessageTypes.DetachServicePort)
        .map((m) => String(m.attachmentId));
      expect(host2Detaches).toContain(String(host2RendererAttach!.attachmentId));
      expect(host2Detaches.some((id) => id.startsWith("screen-ink-main-"))).toBe(true);
    } finally {
      controller.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("后台穿透态再按快捷键唤回时退出穿透并注销临时全局键；清空暂存同步重置 stagedTargetSession", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "zcode-screen-ink-fsm-"));
    const mainWin = createFakeWindow(1, false);
    mainWin.show();
    const miniWin = createFakeWindow(2, false);
    miniWin.show();
    const created: FakeWindow[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const shortcuts = new Map<string, () => void>();
    let autoClearSetting = true;

    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: {},
      screen: {
        getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, id: 1 }),
      },
      globalShortcut: {
        register: (acc, cb) => { shortcuts.set(acc, cb); return true; },
        unregister: (acc) => { shortcuts.delete(acc); },
        isRegistered: (acc) => shortcuts.has(acc),
      },
      desktopCapturer: { getSources: vi.fn(async () => []) },
      createWindow: () => {
        const w = createFakeWindow(120 + created.length, false);
        created.push(w);
        return w;
      },
      createMessageChannel: () => ({ port1: {}, port2: {} }),
      getSettings: async () => ({
        cuaShortcuts: { miniWindow: "Alt+Space", screenInk: "Alt+X", inkPalette: "B" },
        cuaInkAutoClearAfterSend: autoClearSetting,
      }),
      getLocale: () => "zh-CN",
      getPreloadPath: () => "/fake/preload.cjs",
      getRendererDevUrl: () => undefined,
      getRendererHtmlPath: () => "/fake/index.html",
      getMainApplicationWindows: () => [mainWin],
      getMainWindowBackgroundState: () => ({ visible: true, minimized: false, focused: false }),
      getMiniWindow: () => miniWin,
      getWindowHost: () => null,
      getTempDir: () => tempDir,
      delay: async () => undefined,
    });

    try {
      controller.registerIpc({
        handle: (channel, fn) => { handlers.set(channel, fn as (...args: unknown[]) => unknown); },
        on: vi.fn(),
      } as unknown as import("electron").IpcMain);
      await controller.refreshShortcut();

      // 冷启动期间重复 open 不得提前 show
      const openRes = await controller.open({ source: "alt-d" });
      const pen = created[0]!;
      expect(pen.isVisible()).toBe(false);
      await controller.open({ source: "alt-d" });
      expect(pen.isVisible()).toBe(false);

      // 渲染层就绪后才以穿透态显示，并注册全局 Escape / Ctrl+Arrow
      const penSender = { sender: { id: pen.webContents.id } };
      handlers.get(InternalChannels.ScreenInkRendererReady)!(penSender);
      expect(pen.isVisible()).toBe(true);
      expect(shortcuts.has("Escape")).toBe(true);
      expect(shortcuts.has("Control+Right")).toBe(true);

      // 后台穿透态再按 Alt+X：直接关闭画笔并注销临时全局键（进入/退出语义统一）。
      shortcuts.get("Alt+X")!();
      await vi.waitFor(() => expect(pen.isVisible()).toBe(false));
      expect(shortcuts.has("Escape")).toBe(false);
      expect(shortcuts.has("Control+Right")).toBe(false);
      // 再次按 Alt+X 重新打开以继续验证发送与暂存清空逻辑。
      await controller.open({ source: "alt-d" });
      expect(pen.isVisible()).toBe(true);

      // 直接发送在后台打开时路由到可见小浮屏且透传 targetSession
      const oldSession = { sessionId: "old-s1", workspacePath: "/old", title: "旧会话" };
      const submitHandler = handlers.get(InternalChannels.ScreenInkSubmitComposite)!;
      await submitHandler(penSender, {
        ...baseSendRequest(openRes.sessionId!),
        deliveryAction: "send",
        targetSession: oldSession,
      });
      const miniResult = miniWin.sent.find((s) => s.channel === PlatformChannels.ScreenInkOverlayResult);
      expect(miniResult).toBeDefined();
      expect((miniResult!.args[0] as { targetSession?: unknown }).targetSession).toEqual(oldSession);

      // 暂存清空（全清 & 逐条删空）均须重置 stagedTargetSession，避免新截图误投旧会话
      await submitHandler(penSender, {
        ...baseSendRequest(openRes.sessionId!),
        deliveryAction: "stage",
        commandId: "stage-old-1",
        targetSession: oldSession,
      });
      await handlers.get(PlatformChannels.ClearScreenInkStagedDraft)!(penSender);
      await submitHandler(penSender, {
        ...baseSendRequest(openRes.sessionId!),
        deliveryAction: "stage",
        commandId: "stage-new-1",
      });
      const snapAfterFullClear = (await handlers.get(PlatformChannels.GetScreenInkStagedDraft)!(penSender)) as {
        entries: Array<{ stageId: string }>;
        targetSession?: unknown;
      };
      expect(snapAfterFullClear.targetSession).toBeUndefined();

      // 逐条删空同样重置 stagedTargetSession
      await submitHandler(penSender, {
        ...baseSendRequest(openRes.sessionId!),
        deliveryAction: "stage",
        commandId: "stage-old-2",
        targetSession: oldSession,
      });
      const allIds = ((await handlers.get(PlatformChannels.GetScreenInkStagedDraft)!(penSender)) as {
        entries: Array<{ stageId: string }>;
      }).entries.map((e) => e.stageId);
      await handlers.get(PlatformChannels.ClearScreenInkStagedDraft)!(penSender, allIds);
      await submitHandler(penSender, {
        ...baseSendRequest(openRes.sessionId!),
        deliveryAction: "stage",
        commandId: "stage-new-2",
      });
      const snapAfterTargetedClear = (await handlers.get(PlatformChannels.GetScreenInkStagedDraft)!(penSender)) as {
        targetSession?: unknown;
      };
      expect(snapAfterTargetedClear.targetSession).toBeUndefined();

      // 热重开刷新 cuaInkAutoClearAfterSend 设置
      autoClearSetting = false;
      await controller.open({ source: "alt-d" });
      const refreshedCtx = pen.sent
        .filter((s) => s.channel === InternalChannels.ScreenInkContextUpdated)
        .at(-1)!.args[0] as { settings: { cuaInkAutoClearAfterSend?: boolean } };
      expect(refreshedCtx.settings.cuaInkAutoClearAfterSend).toBe(false);
    } finally {
      controller.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("isRectFullyCoveredByRects accurately distinguishes partial vs full occlusion, and full-view non-chat triggers mini-window", async () => {
    const target = { left: 100, top: 100, right: 500, bottom: 400 };
    expect(isRectFullyCoveredByRects(target, [])).toBe(false);
    expect(isRectFullyCoveredByRects(target, [{ left: 100, top: 100, right: 499, bottom: 400 }])).toBe(false);
    expect(
      isRectFullyCoveredByRects(target, [
        { left: 0, top: 0, right: 300, bottom: 500 },
        { left: 300, top: 0, right: 600, bottom: 500 },
      ]),
    ).toBe(true);
    expect(
      isRectFullyCoveredByRects(target, [
        { left: 100, top: 100, right: 300, bottom: 400 },
        { left: 300, top: 100, right: 500, bottom: 399 },
      ]),
    ).toBe(false);

    const tempDir = mkdtempSync(join(tmpdir(), "zcode-screen-ink-fullview-"));
    const mainWin = createFakeWindow(1, true);
    mainWin.show();
    const miniWin = createFakeWindow(2, false);
    const created: FakeWindow[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const onOpenInBackground = vi.fn();
    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: {},
      screen: {
        getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, id: 1 }),
      },
      globalShortcut: { register: () => true, unregister: () => {}, isRegistered: () => false },
      desktopCapturer: { getSources: vi.fn(async () => []) },
      createWindow: () => {
        const w = createFakeWindow(160 + created.length, false);
        created.push(w);
        return w;
      },
      createMessageChannel: () => ({ port1: {}, port2: {} }),
      getSettings: async () => ({}),
      getLocale: () => "zh-CN",
      getPreloadPath: () => "/fake/preload.cjs",
      getRendererDevUrl: () => undefined,
      getRendererHtmlPath: () => "/fake/index.html",
      getMainApplicationWindows: () => [mainWin],
      getMainWindowBackgroundState: () => ({ visible: true, minimized: false, focused: true, fullyOccluded: false }),
      onOpenInBackground,
      getMiniWindow: () => miniWin,
      getWindowHost: () => null,
      getTempDir: () => tempDir,
      delay: async () => undefined,
    });
    try {
      controller.registerIpc({
        handle: (channel, fn) => { handlers.set(channel, fn as (...args: unknown[]) => unknown); },
        on: (channel, fn) => { listeners.set(channel, fn as (...args: unknown[]) => void); },
      } as unknown as import("electron").IpcMain);
      const report = listeners.get(PlatformChannels.ReportDisplayedSession)!;
      report(
        { sender: { id: mainWin.webContents.id } },
        {
          surface: "main",
          target: { sessionId: "m-1", workspacePath: "/repo", title: "主会话" },
          mainChatOccludedByFullView: true,
        },
      );
      await controller.open({ source: "alt-d" });
      handlers.get(InternalChannels.ScreenInkRendererReady)!({ sender: { id: created[0]!.webContents.id } });
      expect(onOpenInBackground).toHaveBeenCalledTimes(1);
    } finally {
      controller.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
