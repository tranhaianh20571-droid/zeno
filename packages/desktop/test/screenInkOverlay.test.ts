import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { ChannelServer, MessagePortProtocol, ProxyChannel } from "@zcode/rpc";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  globalShortcut: { register: vi.fn(), unregister: vi.fn(), isRegistered: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  screen: { getPrimaryDisplay: vi.fn() },
  desktopCapturer: { getSources: vi.fn() },
}));

import {
  appSettingsSchema,
  HostMessageTypes,
  InternalChannels,
  PlatformChannels,
  ServiceChannels,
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
      if (channel === InternalChannels.ScreenInkFreezeChanged)
        calls.push(`freeze:${(args[0] as { kind: string }).kind}`);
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
    getBounds: () => boundsCalls.at(-1) ?? { x: 0, y: 0, width: 1920, height: 1080 },
    setBounds: (bounds) => {
      boundsCalls.push(bounds);
      calls.push("setBounds");
    },
    getNativeWindowHandle: () => Buffer.alloc(8),
    setIgnoreMouseEvents: (ignore) => calls.push(`ignore:${ignore}`),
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
    blur: () => {
      isFocusedNow = false;
      calls.push("blur");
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
    background: boolean;
    middleClickToggle: boolean;
    miniSkydiveEnabled: boolean;
    readMiddleButtonDown: () => boolean;
    getCursorScreenPoint: () => { x: number; y: number };
    getTaskMeta: (target: {
      taskId: string;
      workspacePath: string;
      workspaceIdentity?: string;
    }) => Promise<unknown>;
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
  const hostChannels = new Map<string, { server: ChannelServer; protocol: MessagePortProtocol }>();
  const rendererPorts: MessagePort[] = [];
  const hostTarget = {
    postMessage: vi.fn((raw: unknown, ports?: unknown[]) => {
      const message = raw as { type: string; attachmentId: string };
      if (overrides.getTaskMeta && message.type === HostMessageTypes.AttachServicePort) {
        const port = ports?.[0] as MessagePort;
        const protocol = new MessagePortProtocol(
          port as unknown as ConstructorParameters<typeof MessagePortProtocol>[0],
        );
        const server = new ChannelServer(protocol, "screen-ink-test");
        server.registerChannel(
          ServiceChannels.ZCodeTask,
          ProxyChannel.fromService({ getTaskMeta: overrides.getTaskMeta }),
        );
        server.registerChannel(
          ServiceChannels.Broadcast,
          ProxyChannel.fromService({ onMessage: () => ({ dispose() {} }) }),
        );
        hostChannels.set(message.attachmentId, { server, protocol });
      }
      if (message.type === HostMessageTypes.DetachServicePort) {
        const host = hostChannels.get(message.attachmentId);
        host?.server.dispose();
        host?.protocol.disconnect();
        hostChannels.delete(message.attachmentId);
      }
      return true;
    }),
  };

  const options: ScreenInkOverlayControllerOptions = {
    platform: overrides.platform ?? "win32",
    idleDestroyMs: overrides.idleDestroyMs,
    readMiddleButtonDown: overrides.readMiddleButtonDown,
    logger: {},
    screen: {
      getCursorScreenPoint: overrides.getCursorScreenPoint,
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
    createMessageChannel: () => {
      if (!overrides.getTaskMeta) return { port1: {}, port2: {} };
      const channel = new MessageChannel();
      rendererPorts.push(channel.port1);
      const { port1, port2 } = channel;
      return {
        port1: {
          on: port1.addEventListener.bind(port1),
          off: port1.removeEventListener.bind(port1),
          postMessage: port1.postMessage.bind(port1),
          start: port1.start.bind(port1),
          close: port1.close.bind(port1),
        },
        port2,
      };
    },
    getSettings: async () => ({
      cuaEnabled: true,
      cuaInkBrushColor: "#ff3b30",
      cuaInkBrushWidth: 4,
      cuaInkLegend: "红线圈重点",
      cuaShortcuts: overrides.cuaShortcuts,
      cuaInkMiddleClickToggle: overrides.middleClickToggle,
      ...(overrides.miniSkydiveEnabled !== undefined
        ? { miniSkydiveEnabled: overrides.miniSkydiveEnabled }
        : {}),
    }),
    getLocale: () => "zh-CN",
    getPreloadPath: () => "/fake/preload.cjs",
    getRendererDevUrl: () => undefined,
    getRendererHtmlPath: () => "/fake/index.html",
    getMainApplicationWindows: () => [mainWin],
    getMainWindowBackgroundState: () => ({
      visible: true,
      minimized: false,
      focused: !overrides.background,
    }),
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
      for (const port of rendererPorts) port.close();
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

  it("打开局部悬浮窗：局部 bounds、关闭防截屏、置顶、单实例复用", async () => {
    const h = createHarness();
    const result = await h.controller.open({ source: "alt-d" });
    expect(result.opened).toBe(true);
    const pen = h.createdWindows[0]!;
    expect(pen.boundsCalls[0]).toEqual({ x: 670, y: 952, width: 580, height: 112 });
    // MiniSkydive 未启用时画笔窗口创建即常驻内容保护，抓屏不再反复切换。
    expect(pen.calls).toContain("setContentProtection:true");
    expect(pen.calls).not.toContain("setContentProtection:false");
    expect(pen.calls).toContain("setAlwaysOnTop");
    const second = await h.controller.open({ source: "alt-d" });
    expect(second.sessionId).toBe(result.sessionId);
    expect(h.createdWindows.length).toBe(1);
  });

  it("Alt+Space 使用一个窗口；悬浮层伸缩、画笔退焦与输入焦点互不干扰", async () => {
    const h = createHarness();
    const read = vi.fn(() => 42n);
    const restore = vi.fn(() => expect(h.createdWindows[0]!.isFocused()).toBe(false));
    h.options.readForegroundWindow = read;
    h.options.restoreForegroundWindow = restore;
    await h.controller.refreshShortcut();
    const toggle = h.shortcutHandlers.get("Alt+Space")!;
    toggle();
    await vi.waitFor(() => expect(h.createdWindows).toHaveLength(1));
    const pen = h.createdWindows[0]!;
    const sender = { sender: { id: pen.webContents.id } };
    const ctx = h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(
      sender,
    ) as import("@zcode/shared").ScreenInkSessionContext;
    expect(ctx.surface).toMatchObject({ expanded: true, drawing: false });
    expect(
      pen.posted.filter((item) => item.channel === InternalChannels.ScreenInkServicePort),
    ).toHaveLength(1);
    const latestSurface = () =>
      pen.sent.filter((item) => item.channel === InternalChannels.ScreenInkSurfaceChanged).at(-1)
        ?.args[0];
    toggle();
    expect(latestSurface()).toMatchObject({ expanded: false });
    const command = (command: import("@zcode/shared").ScreenInkSurfaceCommand) =>
      h.ipcListeners.get(InternalChannels.ScreenInkSurfaceCommand)!(sender, {
        openSequence: ctx.openSequence,
        command,
      });
    command({ kind: "envelope", capsuleHeight: 112, popup: true, lightbox: false });
    expect(pen.getBounds?.()).toMatchObject({ width: 640, height: 560 });
    command({ kind: "envelope", capsuleHeight: 112, lightbox: true });
    expect(pen.getBounds?.()).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
    command({ kind: "envelope", capsuleHeight: 112, lightbox: false });
    expect(pen.getBounds?.()).toMatchObject({ width: 580, height: 112 });
    toggle();
    const mouseMode = h.ipcHandlers.get(PlatformChannels.SetScreenInkMousePassThrough)!;
    await mouseMode(sender, false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(pen.isFocused()).toBe(true);
    expect(latestSurface()).toMatchObject({ expanded: true, drawing: true });
    command({ kind: "drag-start", resize: false });
    command({ kind: "drag", dx: 12, dy: 0 });
    command({ kind: "drag-end" });
    expect(latestSurface()).toMatchObject({ drawing: true });
    await mouseMode(sender, true);
    expect(latestSurface()).toMatchObject({ expanded: true, drawing: false });
    expect(pen.getBounds?.()).toMatchObject({ x: 682, width: 580 });
    expect(restore).toHaveBeenCalledExactlyOnceWith(42n);
    expect(pen.calls.filter((call) => call === "blur")).toHaveLength(1);
    pen.focus();
    await mouseMode(sender, true);
    expect(pen.isFocused()).toBe(true);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(pen.calls.filter((call) => call === "blur")).toHaveLength(1);
  });

  it("current-chat 纯发送转发目标主窗口并保留画笔窗口；旧 correct-cua-task 目标被明确拒绝", async () => {
    const h = createHarness();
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
    const h = createHarness();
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

  it("抓图方案 1A：MiniSkydive 未启用时常驻 setContentProtection(true) 零切换；启用时短暂切换；不支持时兜底 hide", async () => {
    const pinned = track(createHarness());
    const openPinned = await pinned.controller.open({ source: "alt-d" });
    const capturePinned = pinned.ipcHandlers.get(InternalChannels.ScreenInkCapturePrimaryScreen)!;
    const winPinned = pinned.createdWindows[0]!;
    expect(winPinned.calls).toContain("setContentProtection:true");
    expect(winPinned.calls).not.toContain("setContentProtection:false");
    winPinned.calls.length = 0;
    const shotPinned = (await capturePinned(
      { sender: { id: winPinned.webContents.id } },
      openPinned.sessionId,
    )) as { ok: boolean };
    expect(shotPinned.ok).toBe(true);
    // 常驻内容保护下抓原屏不再 true↔false 切换，也不触发 hide/opacity。
    expect(winPinned.calls).toEqual([]);

    const wda = track(createHarness({ miniSkydiveEnabled: true }));
    const openWda = await wda.controller.open({ source: "alt-d" });
    const captureHandler = wda.ipcHandlers.get(InternalChannels.ScreenInkCapturePrimaryScreen)!;
    const winWda = wda.createdWindows[0]!;
    expect(winWda.calls).toContain("setContentProtection:false");
    winWda.calls.length = 0;
    const shotWda = (await captureHandler(
      { sender: { id: winWda.webContents.id } },
      openWda.sessionId,
    )) as { ok: boolean };
    expect(shotWda.ok).toBe(true);
    expect(winWda.calls).toEqual(["setContentProtection:true", "setContentProtection:false"]);
    expect(winWda.calls).not.toContain("hide");
    expect(winWda.calls).not.toContain("setOpacity");

    const noWda = track(createHarness({ miniSkydiveEnabled: true }));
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
    expect(pen.isVisible()).toBe(false);
    const sender = { sender: { id: pen.webContents.id } };
    const freeze = h.ipcHandlers.get(InternalChannels.ScreenInkFreezeCommand)!;
    freeze(sender, { kind: "ready" });
    const frame = pen.sent.find(
      (event) => event.channel === InternalChannels.ScreenInkFreezeChanged,
    );
    expect(frame?.args[0]).toMatchObject({ kind: "frame", dataBase64: expect.any(String) });
    expect(pen.calls).not.toContain("focus");
    freeze(sender, { kind: "painted", id: (frame!.args[0] as { id: number }).id, ok: true });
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
    const h = createHarness();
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
    const { createScreenInkMousePassThroughManager } =
      await import("../src/main/screenInkOverlayTypes.js");
    const win = createFakeWindow(77, true);
    win.showInactive();
    const boundCalls: boolean[] = [];
    (win as unknown as { setIgnoreMouseEvents: (v: boolean) => void }).setIgnoreMouseEvents = (v) =>
      boundCalls.push(v);
    (
      win as unknown as { getBounds: () => { x: number; y: number; width: number; height: number } }
    ).getBounds = () => ({
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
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
        getPrimaryDisplay: () => ({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
          id: 1,
        }),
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
    manager.setHitTestPassThrough(true);
    manager.setEnabled(true);
    expect(manager.isEnabled()).toBe(true);
    expect(typeof escapeInterceptor).toBe("function");
    expect(win.sent.some((s) => s.channel === InternalChannels.ScreenInkMouseModeChanged)).toBe(
      true,
    );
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

  it("前后台打开都进入局部鼠标态，不再唤起独立小浮窗，保留画笔快捷键和暂存兼容投递", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "zcode-screen-ink-bg-"));
    const mainWin = createFakeWindow(1, false);
    mainWin.show(); // visible=true, focused=false -> occluded background
    const created: FakeWindow[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const shortcuts = new Map<string, () => void>();
    const onVisibilityChanged = vi.fn();
    let mainState = { visible: true, minimized: false, focused: false };

    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: {},
      screen: {
        getPrimaryDisplay: () => ({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
          id: 1,
        }),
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
      onVisibilityChanged,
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
      const penSender = { sender: { id: created[0]!.webContents.id } };
      const initialCtx = handlers.get(InternalChannels.ScreenInkRendererReady)!(penSender) as {
        sessionId: string;
      };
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
          (s) =>
            s.channel === InternalChannels.ScreenInkStepTool &&
            (s.args[0] as { direction?: string })?.direction === "next",
        ),
      ).toBe(true);

      // Stage two screenshots and broadcast to mainWin and the overlay
      const submitHandler = handlers.get(InternalChannels.ScreenInkSubmitComposite)!;
      const stagePayload = (
        commandId: string,
        instruction: string,
      ): ScreenInkSendResultRequest => ({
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
      expect(
        mainWin.sent.some((s) => s.channel === PlatformChannels.ScreenInkStagedDraftChanged),
      ).toBe(true);

      // Send-staged routes to the main window
      await handlers.get(InternalChannels.ScreenInkSendStagedRequest)!(penSender, {});
      expect(
        mainWin.sent.some((s) => s.channel === PlatformChannels.ScreenInkSendStagedDraft),
      ).toBe(true);

      // Targeted clear only removes specified stageId
      const afterClear = (await handlers.get(PlatformChannels.ClearScreenInkStagedDraft)!(
        penSender,
        [snap.entries[0]!.stageId],
      )) as {
        entries: Array<{ stageId: string; index: number }>;
      };
      expect(afterClear.entries).toHaveLength(1);
      expect(afterClear.entries[0]!.index).toBe(1);

      await controller.close("test");
      expect(shortcuts.has("Control+Right")).toBe(false);
      expect(shortcuts.has("Escape")).toBe(false);
      expect(onVisibilityChanged).toHaveBeenLastCalledWith(false);

      // 前台重开同样保持局部鼠标态，不抢占焦点；投递目标仍为主窗。
      mainState = { visible: true, minimized: false, focused: true };
      await controller.open({ source: "alt-d" });
      expect(shortcuts.has("Control+Right")).toBe(true);
      const lastCtx = created[0]!.sent
        .filter((s) => s.channel === InternalChannels.ScreenInkContextUpdated)
        .at(-1)!.args[0] as { initialMousePassThrough?: boolean };
      expect(lastCtx.initialMousePassThrough).toBe(true);

      const prevMainSendCount = mainWin.sent.filter(
        (s) => s.channel === PlatformChannels.ScreenInkSendStagedDraft,
      ).length;
      await handlers.get(InternalChannels.ScreenInkSendStagedRequest)!(penSender, {});
      expect(
        mainWin.sent.filter((s) => s.channel === PlatformChannels.ScreenInkSendStagedDraft).length,
      ).toBe(prevMainSendCount + 1);
    } finally {
      controller.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("初次回退主窗辅助会话，暂存触发主窗 invalidate", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "zcode-screen-ink-targets-"));
    const mainWin = createFakeWindow(1, true);
    mainWin.show();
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
        getPrimaryDisplay: () => ({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
          id: 1,
        }),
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

      // 主窗上报辅助会话
      const mainSideTarget = {
        sessionId: "side-1",
        workspacePath: "/repo",
        title: "辅助对话 1",
        isSideChat: true,
        parentSessionId: "main-1",
      };
      report(
        { sender: { id: mainWin.webContents.id } },
        { surface: "main", target: mainSideTarget },
      );

      // 前台打开画笔：默认目标是主窗辅助会话，且在渲染层就绪后关闭主窗节流
      const fgOpen = await controller.open({ source: "alt-d" });
      expect(throttlingCalls).toEqual([]);
      const fgCtx = handlers.get(InternalChannels.ScreenInkRendererReady)!({
        sender: { id: created[0]!.webContents.id },
      }) as { defaultTargetSession?: unknown };
      expect(throttlingCalls).toEqual([]);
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
      expect(throttlingCalls).toEqual([]);

      // 后台打开画笔：默认目标保持主窗辅助会话
      mainState = { visible: true, minimized: true, focused: false };
      await controller.open({ source: "alt-d" });
      const bgCtx = created[0]!.sent
        .filter((s) => s.channel === InternalChannels.ScreenInkContextUpdated)
        .at(-1)!.args[0] as { defaultTargetSession?: unknown };
      expect(bgCtx.defaultTargetSession).toEqual(mainSideTarget);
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
    const host1 = {
      postMessage: vi.fn((msg: unknown) => {
        host1Messages.push(msg as Record<string, unknown>);
        return true;
      }),
    };
    const host2 = {
      postMessage: vi.fn((msg: unknown) => {
        host2Messages.push(msg as Record<string, unknown>);
        return true;
      }),
    };
    let activeHost: { process: typeof host1; webContentsId: number } = {
      process: host1,
      webContentsId: 1,
    };
    const created: FakeWindow[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();

    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: {},
      screen: {
        getPrimaryDisplay: () => ({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
          id: 1,
        }),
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
        handle: (channel, fn) => {
          handlers.set(channel, fn as (...args: unknown[]) => unknown);
        },
        on: vi.fn(),
      } as unknown as import("electron").IpcMain);

      await controller.open({ source: "alt-d" });
      await new Promise((r) => setTimeout(r, 0));
      const pen = created[0]!;
      const rendererAttachesBeforeReady = host1Messages.filter(
        (m) =>
          m.type === HostMessageTypes.AttachServicePort &&
          String(m.attachmentId).startsWith("screen-ink-renderer-"),
      );
      expect(rendererAttachesBeforeReady).toHaveLength(0);

      handlers.get(InternalChannels.ScreenInkRendererReady)!({
        sender: { id: pen.webContents.id },
      });
      const firstRendererAttaches = host1Messages.filter(
        (m) =>
          m.type === HostMessageTypes.AttachServicePort &&
          String(m.attachmentId).startsWith("screen-ink-renderer-"),
      );
      expect(firstRendererAttaches).toHaveLength(1);
      const firstRendererId = String(firstRendererAttaches[0]!.attachmentId);

      // 连续热重开 5 次不得再创建新 renderer attachment
      for (let i = 0; i < 5; i += 1) {
        await controller.close("test");
        await controller.open({ source: "alt-d" });
      }
      const rendererAttachesAfterReopen = host1Messages.filter(
        (m) =>
          m.type === HostMessageTypes.AttachServicePort &&
          String(m.attachmentId).startsWith("screen-ink-renderer-"),
      );
      expect(rendererAttachesAfterReopen).toHaveLength(1);

      // 主窗切换不改热窗口的 Host；旧宿主关闭先 detach，再由下次唤出绑定新宿主。
      activeHost = { process: host2, webContentsId: 2 };
      await controller.open({ source: "alt-d" });
      await new Promise((r) => setTimeout(r, 0));
      expect(host2Messages).toHaveLength(0);
      controller.closeForHost(1);
      expect(pen.isDestroyed()).toBe(true);
      await controller.open();
      handlers.get(InternalChannels.ScreenInkRendererReady)!({
        sender: { id: created[1]!.webContents.id },
      });
      const host1Detaches = host1Messages
        .filter((m) => m.type === HostMessageTypes.DetachServicePort)
        .map((m) => String(m.attachmentId));
      expect(host1Detaches).toContain(firstRendererId);
      expect(host1Detaches).toEqual([firstRendererId]);

      const host2RendererAttach = host2Messages.find(
        (m) =>
          m.type === HostMessageTypes.AttachServicePort &&
          String(m.attachmentId).startsWith("screen-ink-renderer-"),
      );
      expect(host2RendererAttach).toBeDefined();
      // 唯一辅助悬浮窗只建立 1 条 Host AttachServicePort，不再附加第二个 main attachment。
      expect(
        host2Messages.filter((m) => m.type === HostMessageTypes.AttachServicePort),
      ).toHaveLength(1);

      controller.dispose();
      const host2Detaches = host2Messages
        .filter((m) => m.type === HostMessageTypes.DetachServicePort)
        .map((m) => String(m.attachmentId));
      expect(host2Detaches).toEqual([String(host2RendererAttach!.attachmentId)]);
      expect(host2Messages.some((m) => String(m.attachmentId).startsWith("screen-ink-main-"))).toBe(
        false,
      );
    } finally {
      controller.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("纯文字暂存不抓图不占图片编号，按 --- 隔断拼接且与标注图共存", async () => {
    const h = createHarness();
    try {
      await h.controller.open({ source: "alt-d" });
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      const openRes = await h.controller.open({ source: "alt-d" });
      const submit = h.ipcHandlers.get(InternalChannels.ScreenInkSubmitComposite)!;
      const getDraft = h.ipcHandlers.get(PlatformChannels.GetScreenInkStagedDraft)!;

      const firstText = await submit(sender, {
        sessionId: openRes.sessionId!,
        kind: "text",
        target: "current-chat",
        cuaTaskId: null,
        payloadText: "第一段纯文字",
        annotationBlock: "",
        instruction: "第一段纯文字",
        source: "alt-d",
        entrySource: "alt-d",
        deliveryAction: "stage",
        commandId: "text-1",
      });
      expect(firstText).toMatchObject({ ok: true, status: "staged" });
      const snapshot1 = (await getDraft(
        sender,
      )) as import("@zcode/shared").ScreenInkStagedDraftSnapshot;
      expect(snapshot1.entries).toHaveLength(1);
      expect(snapshot1.entries[0]).toMatchObject({
        kind: "text",
        index: 0,
        instruction: "第一段纯文字",
      });
      expect(snapshot1.entries[0]!.composite).toBeUndefined();
      expect(snapshot1.entries[0]!.annotationBlock).toBeUndefined();
      expect(snapshot1.formattedText).toBe("第一段纯文字");
      expect(snapshot1.formattedText).not.toContain("[Image:");
      expect(snapshot1.formattedText).not.toContain("<screen_annotation>");

      await submit(sender, {
        sessionId: openRes.sessionId!,
        kind: "text",
        target: "current-chat",
        cuaTaskId: null,
        payloadText: "第二段纯文字",
        instruction: "第二段纯文字",
        source: "alt-d",
        entrySource: "alt-d",
        deliveryAction: "stage",
        commandId: "text-2",
      });
      const snapshot2 = (await getDraft(
        sender,
      )) as import("@zcode/shared").ScreenInkStagedDraftSnapshot;
      expect(snapshot2.formattedText).toBe("第一段纯文字\n\n---\n\n第二段纯文字");
      expect(snapshot2.formattedText).not.toContain("[Image:");

      await submit(sender, {
        ...baseSendRequest(openRes.sessionId!),
        deliveryAction: "stage",
        commandId: "annotation-1",
      });
      const snapshot3 = (await getDraft(
        sender,
      )) as import("@zcode/shared").ScreenInkStagedDraftSnapshot;
      expect(snapshot3.entries.map((entry) => entry.kind ?? "annotation")).toEqual([
        "text",
        "text",
        "annotation",
      ]);
      expect(snapshot3.entries[2]!.index).toBe(1);
      expect(snapshot3.formattedText).toContain("1 张全屏合成标注图");
      expect(snapshot3.formattedText).not.toContain("2 张全屏合成标注图");
      expect(snapshot3.formattedText.indexOf("第一段纯文字")).toBeLessThan(
        snapshot3.formattedText.indexOf("--- 截图标注 #1 ---"),
      );
      expect(h.options.desktopCapturer.getSources).not.toHaveBeenCalled();
    } finally {
      h.cleanup();
    }
  });

  it("未主动选择目标时重新唤出跟随主窗；仅显式选择才跨隐藏与空闲销毁记忆", async () => {
    const h = createHarness({ background: true, idleDestroyMs: 20 });
    try {
      const firstTarget = { sessionId: "main-first", workspacePath: "/main" };
      const nextTarget = { sessionId: "main-next", workspacePath: "/other" };
      const report = h.ipcListeners.get(PlatformChannels.ReportDisplayedSession)!;
      await h.controller.refreshShortcut();
      report(
        { sender: { id: h.mainWin.webContents.id } },
        { surface: "main", target: firstTarget },
      );
      await h.controller.open();
      const pen = h.createdWindows[0]!;
      const ready = h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!;
      const sender = { sender: { id: pen.webContents.id } };
      const firstCtx = ready(sender) as import("@zcode/shared").ScreenInkSessionContext;
      expect(firstCtx.defaultTargetSession).toEqual(firstTarget);
      await h.controller.close("hidden");
      report({ sender: { id: h.mainWin.webContents.id } }, { surface: "main", target: nextTarget });
      await h.controller.open();
      const updatedCtx = pen.sent
        .filter((item) => item.channel === InternalChannels.ScreenInkContextUpdated)
        .at(-1)!.args[0] as import("@zcode/shared").ScreenInkSessionContext;
      expect(updatedCtx.defaultTargetSession).toEqual(nextTarget);
      // 显式选择后即使 Zeno 主窗切会话、隐藏并超时销毁，再次唤出仍回到显式目标。
      const selected = {
        sessionId: "explicit",
        workspacePath: "/main",
        workspaceIdentity: "remote:explicit",
      };
      report(sender, {
        surface: "ink",
        target: selected,
        openSequence: updatedCtx.openSequence,
      });
      await h.controller.close("hidden");
      await vi.waitFor(() => expect(pen.isDestroyed()).toBe(true));
      report(
        { sender: { id: h.mainWin.webContents.id } },
        { surface: "main", target: firstTarget },
      );
      await h.controller.open();
      const freshPen = h.createdWindows[1]!;
      const freshCtx = ready({
        sender: { id: freshPen.webContents.id },
      }) as import("@zcode/shared").ScreenInkSessionContext;
      expect(freshCtx.defaultTargetSession).toEqual(selected);
    } finally {
      h.cleanup();
    }
  });

  it("截当前屏复用静默内容保护，且不伪造定格帧或切换模式", async () => {
    const h = createHarness({ background: true });
    try {
      const opened = await h.controller.open();
      const pen = h.createdWindows[0]!;
      const capture = h.ipcHandlers.get(InternalChannels.ScreenInkCapturePrimaryScreen)!;
      const sender = { sender: { id: pen.webContents.id } };
      h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(sender);
      pen.calls.length = 0;
      await expect(capture({ sender: { id: 999 } }, opened.sessionId, true)).resolves.toMatchObject(
        { ok: false },
      );
      expect(h.options.desktopCapturer.getSources).not.toHaveBeenCalled();
      await expect(capture(sender, opened.sessionId, true)).resolves.toMatchObject({ ok: true });
      // 常驻 setContentProtection(true)：截当前屏不再做 false↔true 切换。
      expect(pen.calls).toEqual([]);
      expect(h.options.desktopCapturer.getSources).toHaveBeenCalledTimes(1);
      await expect(capture(sender, "stale-session", true)).resolves.toMatchObject({ ok: false });
      expect(h.options.desktopCapturer.getSources).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it("后台穿透态底条画笔先保护并抓屏，再等画布回执后关闭穿透及聚焦；解冻/暂存/关闭清帧", async () => {
    const h = createHarness({ background: true });
    const capture = vi.mocked(h.options.desktopCapturer.getSources);
    try {
      await h.controller.refreshShortcut();
      const opened = await h.controller.open();
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(sender);
      const command = h.ipcHandlers.get(InternalChannels.ScreenInkFreezeCommand)!;
      command(sender, { kind: "ready" });
      const frame = () =>
        pen.sent
          .filter(
            ({ channel, args }) =>
              channel === InternalChannels.ScreenInkFreezeChanged &&
              (args[0] as { kind: string }).kind === "frame",
          )
          .at(-1)?.args[0] as { id: number } | undefined;
      pen.calls.length = 0;
      const sources = await capture({
        types: ["screen"],
        thumbnailSize: { width: 1920, height: 1080 },
      });
      let finishCapture!: (value: typeof sources) => void;
      capture.mockImplementationOnce(() => {
        pen.calls.push("capture");
        return new Promise((resolve) => {
          finishCapture = resolve;
        });
      });
      command(sender, { kind: "freeze" });
      await vi.waitFor(() => expect(pen.calls).toContain("capture"));
      // 常驻内容保护：抓屏不切换 setContentProtection；抓拍期间临时穿透免误点。
      expect(pen.calls).toEqual(["ignore:true", "capture"]);
      expect(h.shortcutHandlers.has("Control+Right")).toBe(true);
      finishCapture(sources);
      await vi.waitFor(() => expect(frame()).toBeDefined());
      expect(pen.calls).toEqual(["ignore:true", "capture", "setBounds", "freeze:frame"]);
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
      command({ sender: { id: 999 } }, { kind: "painted", id: frame()!.id, ok: true });
      expect(pen.calls).not.toContain("focus");
      command(sender, { kind: "painted", id: frame()!.id, ok: true });
      expect(pen.calls.indexOf("ignore:false")).toBeLessThan(pen.calls.indexOf("focus"));
      expect(h.shortcutHandlers.has("Control+Right")).toBe(false);

      command(sender, { kind: "live" });
      expect(pen.calls.at(-1)).toBe("freeze:clear");
      expect(pen.isVisible()).toBe(true);
      const previousFrame = frame()!.id;
      command(sender, { kind: "freeze" });
      await vi.waitFor(() => expect(frame()!.id).not.toBe(previousFrame));
      command(sender, { kind: "painted", id: frame()!.id, ok: true });
      await h.ipcHandlers.get(InternalChannels.ScreenInkSubmitComposite)!(sender, {
        ...baseSendRequest(opened.sessionId!),
        deliveryAction: "stage",
      });
      expect(pen.calls.at(-1)).toBe("freeze:clear");
      command(sender, { kind: "freeze" });
      await vi.waitFor(() => expect(pen.calls.at(-1)).toBe("freeze:frame"));
      h.shortcutHandlers.get("Alt+X")!();
      command(sender, { kind: "painted", id: frame()!.id, ok: true });
      expect(pen.calls.slice(-2)).toEqual(["freeze:clear", "hide"]);
      expect(pen.isVisible()).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("可见鼠标态或画笔态按 Alt+X 都热隐藏，重新唤出保留明确选定的目标", async () => {
    const getTaskMeta = vi.fn(async () => ({}) as object | null);
    const h = createHarness({ background: true, idleDestroyMs: 150, getTaskMeta });
    const firstTarget = { sessionId: "main-old", workspacePath: "/main" };
    const nextTarget = { sessionId: "main-new", workspacePath: "/other" };
    const remembered = {
      sessionId: "chosen",
      workspacePath: "/main",
      workspaceIdentity: "remote:test",
    };
    const report = h.ipcListeners.get(PlatformChannels.ReportDisplayedSession)!;
    try {
      await h.controller.refreshShortcut();
      report(
        { sender: { id: h.mainWin.webContents.id } },
        { surface: "main", target: firstTarget },
      );
      await h.controller.open();
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      const ready = h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!;
      const command = h.ipcHandlers.get(InternalChannels.ScreenInkFreezeCommand)!;
      const beforeHide = ready(sender) as import("@zcode/shared").ScreenInkSessionContext;
      expect(beforeHide.defaultTargetSession).toEqual(firstTarget);
      command(sender, { kind: "ready" });
      report(sender, { surface: "ink", target: remembered, openSequence: beforeHide.openSequence });
      const toggle = h.shortcutHandlers.get("Alt+X")!;
      toggle();
      expect(pen.isVisible()).toBe(false);
      expect(pen.isDestroyed()).toBe(false);
      expect(h.options.desktopCapturer.getSources).not.toHaveBeenCalled();
      report({ sender: { id: h.mainWin.webContents.id } }, { surface: "main", target: nextTarget });
      report(sender, { surface: "ink", target: nextTarget, openSequence: beforeHide.openSequence });
      toggle();
      await vi.waitFor(() =>
        expect(
          pen.sent.some(({ channel }) => channel === InternalChannels.ScreenInkFreezeChanged),
        ).toBe(true),
      );
      const warmContext = pen.sent
        .filter(({ channel }) => channel === InternalChannels.ScreenInkContextUpdated)
        .at(-1)?.args[0];
      expect(warmContext).toMatchObject({ defaultTargetSession: remembered });
      const frame = pen.sent.find(
        ({ channel }) => channel === InternalChannels.ScreenInkFreezeChanged,
      )!.args[0] as { id: number };
      command(sender, { kind: "painted", id: frame.id, ok: true });
      expect(pen.isVisible()).toBe(true);
      toggle();
      expect(pen.isVisible()).toBe(false);
      expect(pen.calls.slice(-2)).toEqual(["freeze:clear", "hide"]);
      expect(h.options.desktopCapturer.getSources).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(pen.isDestroyed()).toBe(true));
      toggle();
      await vi.waitFor(() => expect(h.createdWindows).toHaveLength(2));
      const fresh = ready({ sender: { id: h.createdWindows[1]!.webContents.id } });
      expect(fresh).toMatchObject({ defaultTargetSession: remembered });
      expect(getTaskMeta).not.toHaveBeenCalled(); // 查询经唯一 renderer 端口，而非 Main 第二条连接。
      const coldPen = h.createdWindows[1]!;
      const coldSender = { sender: { id: coldPen.webContents.id } };
      command(coldSender, { kind: "ready" });
      const coldFrame = coldPen.sent.find(
        ({ channel }) => channel === InternalChannels.ScreenInkFreezeChanged,
      )!.args[0] as { id: number };
      command(coldSender, { kind: "painted", id: coldFrame.id, ok: true });
      toggle();
      toggle();
      await vi.waitFor(() =>
        expect(
          coldPen.sent.filter(
            ({ channel }) => channel === InternalChannels.ScreenInkContextUpdated,
          ),
        ).toHaveLength(1),
      );
      const reopened = coldPen.sent.find(
        ({ channel }) => channel === InternalChannels.ScreenInkContextUpdated,
      )!.args[0] as import("@zcode/shared").ScreenInkSessionContext;
      h.ipcListeners.get(InternalChannels.ScreenInkSurfaceCommand)!(coldSender, {
        openSequence: reopened.openSequence,
        command: { kind: "target-missing", target: remembered },
      });
      await vi.waitFor(() =>
        expect(
          coldPen.sent.some(
            ({ channel, args }) =>
              channel === InternalChannels.ScreenInkContextUpdated &&
              (args[0] as import("@zcode/shared").ScreenInkSessionContext).defaultTargetSession
                ?.sessionId === nextTarget.sessionId,
          ),
        ).toBe(true),
      );
    } finally {
      h.cleanup();
    }
  });

  it("旧设置缺省启用穿透态中键，并保留显式关闭", () => {
    expect(appSettingsSchema.parse({}).cuaInkMiddleClickToggle).toBe(true);
    expect(
      appSettingsSchema.parse({ cuaInkMiddleClickToggle: false }).cuaInkMiddleClickToggle,
    ).toBe(false);
  });

  it.each([
    { platform: "win32", enabled: true },
    { platform: "win32", enabled: false },
    { platform: "darwin", enabled: true },
  ] as const)(
    "仅 Windows 可见穿透态且开关开启时读取中键：$platform / $enabled",
    async ({ platform, enabled }) => {
      vi.useFakeTimers();
      let down = true;
      const readMiddleButtonDown = vi.fn(() => down);
      const h = createHarness({
        platform,
        background: true,
        middleClickToggle: enabled,
        readMiddleButtonDown,
        getCursorScreenPoint: () => ({ x: 240, y: 160 }),
      });
      try {
        await h.controller.refreshShortcut();
        await h.controller.open();
        const pen = h.createdWindows[0]!;
        const sender = { sender: { id: pen.webContents.id } };
        const command = h.ipcHandlers.get(InternalChannels.ScreenInkFreezeCommand)!;
        await vi.advanceTimersByTimeAsync(100);
        expect(readMiddleButtonDown).not.toHaveBeenCalled();
        h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(sender);
        command(sender, { kind: "ready" });
        // 已经按住中键进入鼠标态不算上升沿；普通右键也不改变唯一的中键采样。
        await vi.advanceTimersByTimeAsync(100);
        expect(pen.calls).not.toContain("freeze:frame");
        expect(h.shortcutRegister.mock.calls.some(([key]) => /mouse|button|click/i.test(key))).toBe(
          false,
        );
        down = false;
        await vi.advanceTimersByTimeAsync(25);
        down = true;
        await vi.advanceTimersByTimeAsync(100);
        if (platform !== "win32" || !enabled) {
          expect(readMiddleButtonDown).not.toHaveBeenCalled();
          expect(h.options.desktopCapturer.getSources).not.toHaveBeenCalled();
          return;
        }
        expect(h.options.desktopCapturer.getSources).toHaveBeenCalledTimes(1);
        const frame = pen.sent.find(
          ({ channel }) => channel === InternalChannels.ScreenInkFreezeChanged,
        )!.args[0] as { id: number };
        expect(pen.calls).not.toContain("focus");
        expect(pen.calls).not.toContain("freeze:menu");
        command(sender, { kind: "painted", id: frame.id, ok: true });
        expect(pen.calls.indexOf("focus")).toBeLessThan(pen.calls.indexOf("freeze:menu"));
        expect(pen.sent.at(-1)?.args[0]).toEqual({ kind: "menu", x: 240, y: 160 });
        readMiddleButtonDown.mockClear();
        await vi.advanceTimersByTimeAsync(100);
        expect(readMiddleButtonDown).not.toHaveBeenCalled();
        await h.ipcHandlers.get(PlatformChannels.SetScreenInkMousePassThrough)!(sender, true);
        await h.controller.close();
        await vi.advanceTimersByTimeAsync(100);
        expect(readMiddleButtonDown).not.toHaveBeenCalled();
      } finally {
        h.cleanup();
        vi.useRealTimers();
      }
    },
  );

  it("清空暂存同步重置 stagedTargetSession", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "zcode-screen-ink-fsm-"));
    const mainWin = createFakeWindow(1, false);
    mainWin.show();
    const created: FakeWindow[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const shortcuts = new Map<string, () => void>();
    let autoClearSetting = true;

    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: {},
      screen: {
        getPrimaryDisplay: () => ({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
          id: 1,
        }),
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

      // 直接发送在后台打开时路由到主窗且透传 targetSession
      const oldSession = { sessionId: "old-s1", workspacePath: "/old", title: "旧会话" };
      const submitHandler = handlers.get(InternalChannels.ScreenInkSubmitComposite)!;
      await submitHandler(penSender, {
        ...baseSendRequest(openRes.sessionId!),
        deliveryAction: "send",
        targetSession: oldSession,
      });
      const mainResult = mainWin.sent.find(
        (s) => s.channel === PlatformChannels.ScreenInkOverlayResult,
      );
      expect(mainResult).toBeDefined();
      expect((mainResult!.args[0] as { targetSession?: unknown }).targetSession).toEqual(
        oldSession,
      );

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
      const snapAfterFullClear = (await handlers.get(PlatformChannels.GetScreenInkStagedDraft)!(
        penSender,
      )) as {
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
      const allIds = (
        (await handlers.get(PlatformChannels.GetScreenInkStagedDraft)!(penSender)) as {
          entries: Array<{ stageId: string }>;
        }
      ).entries.map((e) => e.stageId);
      await handlers.get(PlatformChannels.ClearScreenInkStagedDraft)!(penSender, allIds);
      await submitHandler(penSender, {
        ...baseSendRequest(openRes.sessionId!),
        deliveryAction: "stage",
        commandId: "stage-new-2",
      });
      const snapAfterTargetedClear = (await handlers.get(PlatformChannels.GetScreenInkStagedDraft)!(
        penSender,
      )) as {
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

  it("准确判定窗口遮挡，全视图下不创建第二个辅助窗口", async () => {
    const target = { left: 100, top: 100, right: 500, bottom: 400 };
    expect(isRectFullyCoveredByRects(target, [])).toBe(false);
    expect(
      isRectFullyCoveredByRects(target, [{ left: 100, top: 100, right: 499, bottom: 400 }]),
    ).toBe(false);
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
    const created: FakeWindow[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const controller = createScreenInkOverlayController({
      platform: "win32",
      logger: {},
      screen: {
        getPrimaryDisplay: () => ({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1,
          id: 1,
        }),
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
      getMainWindowBackgroundState: () => ({
        visible: true,
        minimized: false,
        focused: true,
        fullyOccluded: false,
      }),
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
      report(
        { sender: { id: mainWin.webContents.id } },
        {
          surface: "main",
          target: { sessionId: "m-1", workspacePath: "/repo", title: "主会话" },
          mainChatOccludedByFullView: true,
        },
      );
      await controller.open({ source: "alt-d" });
      handlers.get(InternalChannels.ScreenInkRendererReady)!({
        sender: { id: created[0]!.webContents.id },
      });
      // 全视图遮挡只驱动后台语义与默认目标，不再创建第二个辅助窗口。
      expect(created).toHaveLength(1);
    } finally {
      controller.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("普通局部窗锁定 setIgnoreMouseEvents(false)：轮询与窗外光标不切穿透，窗外中键与双击 Esc 保留", async () => {
    vi.useFakeTimers();
    let cursor = { x: 100, y: 100 };
    const down = vi.fn(() => false);
    const h = createHarness({
      background: true,
      middleClickToggle: true,
      getCursorScreenPoint: () => cursor,
      readMiddleButtonDown: down,
    });
    try {
      await h.controller.refreshShortcut();
      await h.controller.open();
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      const freeze = h.ipcHandlers.get(InternalChannels.ScreenInkFreezeCommand)!;
      h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(sender);
      freeze(sender, { kind: "ready" });
      await vi.advanceTimersByTimeAsync(120);
      // 光标在窗口外也不会把局部窗切成穿透。
      expect(pen.calls.filter((call) => call === "ignore:true")).toHaveLength(0);
      expect(pen.calls.filter((call) => call === "ignore:false").at(-1)).toBe("ignore:false");
      // 窗外中键上升沿仍可静默定格并持续采样前窗 HWND。
      down.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(50);
      await vi.waitFor(() => expect(h.options.desktopCapturer.getSources).toHaveBeenCalledTimes(1));
      // 双击 Esc 仍可隐藏热保活窗口。
      const escape = h.shortcutHandlers.get("Escape")!;
      escape();
      escape();
      expect(pen.isVisible()).toBe(false);
    } finally {
      h.cleanup();
      vi.useRealTimers();
    }
  });

  it("局部弹层安全区按 chromeRects 穿透：setBounds 不清 chromeRects，lastAppliedBounds 抵消极小 DPI 舍入抖动", async () => {
    vi.useFakeTimers();
    let cursor = { x: 700, y: 530 };
    const h = createHarness({ getCursorScreenPoint: () => cursor });
    try {
      await h.controller.open({ source: "alt-d" });
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      const ready = h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(
        sender,
      ) as import("@zcode/shared").ScreenInkSessionContext;
      const sequence = ready.openSequence!;
      const surfaceCommand = (command: import("@zcode/shared").ScreenInkSurfaceCommand) =>
        h.ipcListeners.get(InternalChannels.ScreenInkSurfaceCommand)!(sender, {
          openSequence: sequence,
          command,
        });
      const reportRegions = h.ipcHandlers.get(PlatformChannels.SetScreenInkMouseChromeRegions)!;
      const lastIgnore = () =>
        pen.calls.filter((call) => call === "ignore:true" || call === "ignore:false").at(-1);

      surfaceCommand({ kind: "envelope", capsuleHeight: 112, popup: true, lightbox: false });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 504, width: 640, height: 560 });
      expect(lastIgnore()).toBe("ignore:true"); // 透明安全区默认穿透
      reportRegions(sender, { rects: [{ x: 10, y: 10, width: 100, height: 40 }] });
      expect(lastIgnore()).toBe("ignore:false"); // 光标位于 chromeRects 内恢复可点

      surfaceCommand({ kind: "drag-start", resize: false });
      surfaceCommand({ kind: "drag", dx: 20, dy: 0 });
      surfaceCommand({ kind: "drag-end" });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 690, y: 504, width: 640, height: 560 });
      // setBounds 移动窗口后不得清空 chromeRects：光标仍在新窗口 chrome 命中区内。
      cursor = { x: 700, y: 530 };
      expect(lastIgnore()).toBe("ignore:false");

      // 模拟 Windows 分数 DPI 下 getBounds 返回 ±1px 舍入值，Main 仍不应重复 setBounds。
      const boundsCount = pen.boundsCalls.length;
      pen.getBounds = () => ({ x: 691, y: 505, width: 641, height: 561 });
      surfaceCommand({ kind: "envelope", capsuleHeight: 112, popup: true, lightbox: false });
      expect(pen.boundsCalls.length).toBe(boundsCount);

      // 退出弹层回到普通局部窗：hitTestPassThrough 关闭，窗口保持可点。
      surfaceCommand({ kind: "envelope", capsuleHeight: 112, popup: false, lightbox: false });
      cursor = { x: 200, y: 200 };
      await vi.advanceTimersByTimeAsync(60);
      expect(lastIgnore()).toBe("ignore:false");
    } finally {
      h.cleanup();
      vi.useRealTimers();
    }
  });

  it("展开抽屉且宽度足够时 popup 不无谓横向扩宽；收起态与窄窗仍保留 640 安全区", async () => {
    const h = createHarness();
    try {
      await h.controller.open({ source: "alt-d" });
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      const ready = h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(
        sender,
      ) as import("@zcode/shared").ScreenInkSessionContext;
      const sequence = ready.openSequence!;
      const surfaceCommand = (command: import("@zcode/shared").ScreenInkSurfaceCommand) =>
        h.ipcListeners.get(InternalChannels.ScreenInkSurfaceCommand)!(sender, {
          openSequence: sequence,
          command,
        });

      // 收起态胶囊默认宽 580：popup 打开仍按 640×560 扩出安全区防裁剪。
      surfaceCommand({ kind: "envelope", capsuleHeight: 112, popup: true, lightbox: false });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 504, width: 640, height: 560 });
      surfaceCommand({ kind: "envelope", capsuleHeight: 112, popup: false, lightbox: false });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 952, width: 580, height: 112 });

      // 展开抽屉（默认宽 580 >= 560）：popup 只把高度抬到 560，不再把宽度从 580 拉到 640。
      surfaceCommand({ kind: "toggle-drawer" });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 526, width: 580, height: 538 });
      surfaceCommand({ kind: "envelope", capsuleHeight: 112, popup: true, lightbox: false });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 504, width: 580, height: 560 });
      surfaceCommand({ kind: "envelope", capsuleHeight: 112, popup: false, lightbox: false });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 526, width: 580, height: 538 });

      // 展开态但窗口被拖窄到 420（< 560）：popup 仍按 640 扩宽防裁剪，关闭后还原窄窗宽度。
      surfaceCommand({ kind: "drag-start", resize: true });
      surfaceCommand({ kind: "drag", dx: -160, dy: 0 });
      surfaceCommand({ kind: "drag-end" });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 526, width: 420, height: 538 });
      surfaceCommand({ kind: "envelope", capsuleHeight: 112, popup: true, lightbox: false });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 504, width: 640, height: 560 });
      surfaceCommand({ kind: "envelope", capsuleHeight: 112, popup: false, lightbox: false });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 526, width: 420, height: 538 });
    } finally {
      h.cleanup();
    }
  });

  it("Main 独立维护 capsuleHeight：展开/收起与画笔→鼠标回到展开态均一步单次 setBounds，不重复 showInactive/setAlwaysOnTop", async () => {
    const h = createHarness();
    try {
      await h.controller.open({ source: "alt-d" });
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      const ready = h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(
        sender,
      ) as import("@zcode/shared").ScreenInkSessionContext;
      const sequence = ready.openSequence!;
      const surfaceCommand = (command: import("@zcode/shared").ScreenInkSurfaceCommand) =>
        h.ipcListeners.get(InternalChannels.ScreenInkSurfaceCommand)!(sender, {
          openSequence: sequence,
          command,
        });
      const mouseMode = h.ipcHandlers.get(PlatformChannels.SetScreenInkMousePassThrough)!;

      // 收起态胶囊高度独立上报（不含抽屉高度）：收起窗口直接按胶囊高度布局。
      surfaceCommand({ kind: "envelope", capsuleHeight: 90, popup: false, lightbox: false });
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 974, width: 580, height: 90 });
      // 展开一步到位 capsuleHeight + drawerHeight(420) + 6，且只调用一次 setBounds。
      const boundsBeforeExpand = pen.boundsCalls.length;
      surfaceCommand({ kind: "toggle-drawer" });
      expect(pen.boundsCalls.length).toBe(boundsBeforeExpand + 1);
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 548, width: 580, height: 516 });

      // 进入画笔全屏；切回鼠标时若仍展开，一步回到最终展开局部窗。
      await mouseMode(sender, false);
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
      const boundsBeforeExit = pen.boundsCalls.length;
      const showInactiveBefore = pen.calls.filter((call) => call === "showInactive").length;
      const alwaysOnTopBefore = pen.calls.filter((call) => call === "setAlwaysOnTop").length;
      await mouseMode(sender, true);
      expect(pen.boundsCalls.length).toBe(boundsBeforeExit + 1);
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 548, width: 580, height: 516 });
      // 已可见窗口不重复 showInactive；置顶状态未变不重复 setAlwaysOnTop。
      expect(pen.calls.filter((call) => call === "showInactive").length).toBe(showInactiveBefore);
      expect(pen.calls.filter((call) => call === "setAlwaysOnTop").length).toBe(alwaysOnTopBefore);

      // 画笔态点击 ^ 自动解冻并一步展开抽屉，不重复 syncSurface。
      await mouseMode(sender, false);
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
      const boundsBeforeToggle = pen.boundsCalls.length;
      surfaceCommand({ kind: "toggle-drawer" });
      expect(pen.boundsCalls.length).toBe(boundsBeforeToggle + 1);
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 670, y: 548, width: 580, height: 516 });
      expect(pen.isFocused()).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("隐藏态 Alt+X：抓完先设全屏 bounds 与 drawing surface 并保持隐藏，painted 后单次 show+focus", async () => {
    const h = createHarness({
      cuaShortcuts: { miniWindow: "Alt+Space", screenInk: "Alt+X", inkPalette: "B" },
    });
    try {
      await h.controller.refreshShortcut();
      h.shortcutHandlers.get("Alt+X")!();
      await vi.waitFor(() => expect(h.createdWindows).toHaveLength(1));
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      await vi.waitFor(() =>
        expect(pen.boundsCalls.at(-1)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 }),
      );
      const ready = h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(
        sender,
      ) as import("@zcode/shared").ScreenInkSessionContext;
      expect(ready.surface).toMatchObject({ drawing: true, expanded: false });
      expect(pen.isVisible()).toBe(false);
      const freeze = h.ipcHandlers.get(InternalChannels.ScreenInkFreezeCommand)!;
      freeze(sender, { kind: "ready" });
      const frame = pen.sent.find(
        (sent) =>
          sent.channel === InternalChannels.ScreenInkFreezeChanged &&
          (sent.args[0] as { kind: string }).kind === "frame",
      );
      expect(frame).toBeDefined();
      expect(pen.isVisible()).toBe(false);
      expect(pen.calls).not.toContain("show");
      expect(pen.calls).not.toContain("focus");
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
      freeze(sender, {
        kind: "painted",
        id: (frame!.args[0] as { id: number }).id,
        ok: true,
      });
      expect(pen.isVisible()).toBe(true);
      expect(pen.calls.filter((call) => call === "show")).toHaveLength(1);
      expect(pen.calls.filter((call) => call === "focus")).toHaveLength(1);
      expect(pen.calls.filter((call) => call === "setAlwaysOnTop")).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it("可见鼠标态进入画笔先同步扩全屏并下发 surface+frame，painted 后单次 focus 且不重复置顶/展示", async () => {
    const h = createHarness();
    try {
      await h.controller.open({ source: "alt-d" });
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(sender);
      const freeze = h.ipcHandlers.get(InternalChannels.ScreenInkFreezeCommand)!;
      freeze(sender, { kind: "ready" });
      const showInactiveBefore = pen.calls.filter((call) => call === "showInactive").length;
      const alwaysOnTopBefore = pen.calls.filter((call) => call === "setAlwaysOnTop").length;
      const callsBeforeFreeze = pen.calls.length;
      freeze(sender, { kind: "freeze" });
      await vi.waitFor(() =>
        expect(
          pen.sent.some(
            (sent) =>
              sent.channel === InternalChannels.ScreenInkFreezeChanged &&
              (sent.args[0] as { kind: string }).kind === "frame",
          ),
        ).toBe(true),
      );
      expect(pen.boundsCalls.at(-1)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
      const surfaceIndex = pen.sent.findIndex(
        (sent) =>
          sent.channel === InternalChannels.ScreenInkSurfaceChanged &&
          (sent.args[0] as { drawing?: boolean }).drawing === true,
      );
      const frameIndex = pen.sent.findIndex(
        (sent) =>
          sent.channel === InternalChannels.ScreenInkFreezeChanged &&
          (sent.args[0] as { kind: string }).kind === "frame",
      );
      expect(surfaceIndex).toBeGreaterThanOrEqual(0);
      expect(surfaceIndex).toBeLessThan(frameIndex);
      // painted 前不聚焦、不重复 showInactive/setAlwaysOnTop。
      expect(pen.calls.slice(callsBeforeFreeze)).not.toContain("focus");
      expect(pen.calls.filter((call) => call === "showInactive").length).toBe(showInactiveBefore);
      expect(pen.calls.filter((call) => call === "setAlwaysOnTop").length).toBe(alwaysOnTopBefore);
      const frame = pen.sent[frameIndex]!.args[0] as { id: number };
      freeze(sender, { kind: "painted", id: frame.id, ok: true });
      expect(pen.isFocused()).toBe(true);
      expect(pen.calls.filter((call) => call === "focus")).toHaveLength(1);
      expect(pen.calls.filter((call) => call === "showInactive").length).toBe(showInactiveBefore);
      expect(pen.calls.filter((call) => call === "setAlwaysOnTop").length).toBe(alwaysOnTopBefore);
    } finally {
      h.cleanup();
    }
  });

  it("SetScreenInkMousePassThrough 被拒时回发权威 ScreenInkMouseModeChanged 纠偏", async () => {
    const h = createHarness();
    try {
      await h.controller.open({ source: "alt-d" });
      const pen = h.createdWindows[0]!;
      const sender = { sender: { id: pen.webContents.id } };
      const ready = h.ipcHandlers.get(InternalChannels.ScreenInkRendererReady)!(
        sender,
      ) as import("@zcode/shared").ScreenInkSessionContext;
      h.ipcListeners.get(InternalChannels.ScreenInkSurfaceCommand)!(sender, {
        openSequence: ready.openSequence,
        command: { kind: "envelope", capsuleHeight: 112, lightbox: true, popup: false },
      });
      pen.sent.length = 0;
      await h.ipcHandlers.get(PlatformChannels.SetScreenInkMousePassThrough)!(sender, false);
      const modeEvents = pen.sent.filter(
        (sent) => sent.channel === InternalChannels.ScreenInkMouseModeChanged,
      );
      expect(modeEvents.at(-1)?.args[0]).toEqual({ active: true });
    } finally {
      h.cleanup();
    }
  });
});
