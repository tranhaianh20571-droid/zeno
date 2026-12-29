import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  HostMessageTypes,
  InternalChannels,
  PlatformChannels,
  type CuaMiniWindowGeometry,
} from "@zcode/shared";
import {
  createMiniWindowAttachToHost,
  createZCodeMiniWindowController,
  type MiniWindowBrowserWindowOptions,
  type MiniWindowDisplayLike,
  type MiniWindowGlobalShortcutPort,
  type MiniWindowHostAttachmentHandle,
  type MiniWindowPersistencePort,
  type MiniWindowScreenAdapter,
  type MiniWindowWindowLike,
  type ZCodeMiniWindowControllerOptions,
} from "../src/main/zcodeMiniWindow.js";
import {
  createMiniWindowExpandToMainHandler,
  createMiniWindowRevealHandler,
  parseExpandMiniWindowToMainOptions,
  registerMiniWindowIpc,
  shouldCloseMiniWindowOnMainWindowClosed,
  type MiniWindowIpcEventLike,
  type MiniWindowIpcMainLike,
} from "../src/main/zcodeMiniWindowIpc.js";

type EventListener = (...args: never[]) => void;

class FakeMiniBrowserWindow implements MiniWindowWindowLike {
  readonly options: MiniWindowBrowserWindowOptions;
  readonly webContents: {
    id: number;
    messages: Array<{ channel: string; message: unknown; transfer?: unknown[] }>;
    sent: Array<{ channel: string; payload: unknown }>;
    postMessage: (channel: string, message: unknown, transfer?: unknown[]) => void;
    send: (channel: string, payload: unknown) => void;
    isLoading: () => boolean;
    isDestroyed: () => boolean;
    on: (event: string, listener: EventListener) => void;
  };
  readonly calls: Array<{ name: string; args: unknown[] }> = [];
  destroyed = false;
  visible = false;
  minimized = false;
  focused = false;
  alwaysOnTop: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  minSize: { width: number; height: number } | null = null;
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly webContentsListeners = new Map<string, Set<EventListener>>();

  constructor(options: MiniWindowBrowserWindowOptions, id: number) {
    this.options = options;
    this.bounds = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width,
      height: options.height,
    };
    this.alwaysOnTop = options.alwaysOnTop;
    this.webContents = {
      id,
      messages: [],
      sent: [],
      postMessage: (channel, message, transfer) => {
        this.webContents.messages.push({ channel, message, transfer });
      },
      send: (channel, payload) => {
        this.webContents.sent.push({ channel, payload });
      },
      isLoading: () => false,
      isDestroyed: () => this.destroyed,
      on: (event, listener) => {
        if (!this.webContentsListeners.has(event)) {
          this.webContentsListeners.set(event, new Set());
        }
        this.webContentsListeners.get(event)!.add(listener);
      },
    };
  }

  private record(name: string, ...args: unknown[]): void {
    this.calls.push({ name, args });
  }

  callCount(name: string): number {
    return this.calls.filter((call) => call.name === name).length;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      (listener as (...a: unknown[]) => void)(...args);
    }
  }

  readonly loadFile = vi.fn(async () => {});
  readonly loadURL = vi.fn(async () => {});

  show(): void {
    this.record("show");
    this.visible = true;
  }
  showInactive(): void {
    this.record("showInactive");
    this.visible = true;
  }
  hide(): void {
    this.record("hide");
    this.visible = false;
  }
  focus(): void {
    this.record("focus");
    this.focused = true;
  }
  close(): void {
    this.record("close");
    let prevented = false;
    this.emit("close", {
      preventDefault: () => {
        prevented = true;
      },
    });
    if (!prevented) this.destroy();
  }
  destroy(): void {
    this.record("destroy");
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  isVisible(): boolean {
    return this.visible;
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  restore(): void {
    this.record("restore");
    this.minimized = false;
  }
  getBounds() {
    return { ...this.bounds };
  }
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.record("setBounds", bounds);
    this.bounds = { ...bounds };
  }
  setAlwaysOnTop(flag: boolean): void {
    this.record("setAlwaysOnTop", flag);
    this.alwaysOnTop = flag;
  }
  setMinimumSize(width: number, height: number): void {
    this.minSize = { width, height };
  }
  getNativeWindowHandle(): Buffer {
    return Buffer.from([0x4d, 0x49, 0x4e, 0x49]);
  }
  on(event: string, listener: EventListener): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  }
  removeListener(event: string, listener: EventListener): void {
    this.listeners.get(event)?.delete(listener);
  }
}

class FakeScreen implements MiniWindowScreenAdapter {
  displays: MiniWindowDisplayLike[];
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(displays: MiniWindowDisplayLike[]) {
    this.displays = displays;
  }
  getAllDisplays() {
    return this.displays;
  }
  getPrimaryDisplay() {
    return this.displays[0]!;
  }
  getDisplayNearestPoint(point: { x: number; y: number }) {
    let best = this.displays[0]!;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const display of this.displays) {
      const cx = display.workArea.x + display.workArea.width / 2;
      const cy = display.workArea.y + display.workArea.height / 2;
      const distance = Math.hypot(cx - point.x, cy - point.y);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = display;
      }
    }
    return best;
  }
  on(event: string, listener: () => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  }
  removeListener(event: string, listener: () => void) {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string) {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
}

class FakeGlobalShortcut implements MiniWindowGlobalShortcutPort {
  readonly registered = new Map<string, () => void>();
  readonly registerCalls: string[] = [];
  failFor = new Set<string>();

  register(accelerator: string, callback: () => void): boolean {
    this.registerCalls.push(accelerator);
    if (this.failFor.has(accelerator) || this.registered.has(accelerator)) return false;
    this.registered.set(accelerator, callback);
    return true;
  }
  unregister(accelerator: string): void {
    this.registered.delete(accelerator);
  }
  trigger(accelerator: string): void {
    this.registered.get(accelerator)?.();
  }
}

class FakeIpcMain implements MiniWindowIpcMainLike {
  readonly handlers = new Map<
    string,
    (event: MiniWindowIpcEventLike, payload?: unknown) => unknown
  >();

  handle(
    channel: string,
    listener: (event: MiniWindowIpcEventLike, payload?: unknown) => unknown,
  ): void {
    this.handlers.set(channel, listener);
  }

  invoke(channel: string, senderId: number, payload?: unknown): unknown {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`no IPC handler registered for ${channel}`);
    return handler({ sender: { id: senderId } }, payload);
  }
}

function createFakeTimers() {
  let now = 0;
  let seq = 1;
  const timers = new Map<number, { at: number; cb: () => void }>();
  return {
    setTimer: (cb: () => void, ms: number) => {
      const id = seq++;
      timers.set(id, { at: now + ms, cb });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    },
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].cb();
      }
      now = target;
    },
    get pendingCount() {
      return timers.size;
    },
  };
}

const PRIMARY_DISPLAY: MiniWindowDisplayLike = {
  bounds: { x: 0, y: 0, width: 1920, height: 1040 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
};
const SECONDARY_DISPLAY: MiniWindowDisplayLike = {
  bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
  workArea: { x: 1920, y: 40, width: 2560, height: 1400 },
};

interface IntegrationHarness {
  controller: ReturnType<typeof createZCodeMiniWindowController>;
  windows: FakeMiniBrowserWindow[];
  screen: FakeScreen;
  globalShortcut: FakeGlobalShortcut;
  hostProcess: { postMessage: ReturnType<typeof vi.fn> };
  hostMessages: Array<{ msg: Record<string, unknown>; transfer?: unknown[] }>;
  ports: Array<{ port1: { close: ReturnType<typeof vi.fn> }; port2: { close: ReturnType<typeof vi.fn> } }>;
  savedPatches: Array<{ cuaMiniWindowGeometry: CuaMiniWindowGeometry }>;
  timers: ReturnType<typeof createFakeTimers>;
  ipcMain: FakeIpcMain;
  mainWindowId: number;
}

function createIntegrationHarness(
  overrides: {
    controller?: Partial<ZCodeMiniWindowControllerOptions>;
    persistence?: Partial<MiniWindowPersistencePort>;
    displays?: MiniWindowDisplayLike[];
    onShortcutConflict?: (info: { accelerator: string; reason: "register-failed" }) => void;
    onExpandToMain?: ZCodeMiniWindowControllerOptions["onExpandToMain"];
  } = {},
): IntegrationHarness {
  const windows: FakeMiniBrowserWindow[] = [];
  const hostMessages: Array<{ msg: Record<string, unknown>; transfer?: unknown[] }> = [];
  const hostProcess = {
    postMessage: vi.fn((msg: Record<string, unknown>, transfer?: unknown[]) => {
      hostMessages.push({ msg, ...(transfer ? { transfer } : {}) });
      return true;
    }),
  };
  const ports: Array<{
    port1: { close: ReturnType<typeof vi.fn> };
    port2: { close: ReturnType<typeof vi.fn> };
  }> = [];
  const attachToHost = createMiniWindowAttachToHost({
    createMessageChannel: () => {
      const port1 = { close: vi.fn(), postMessage: vi.fn() };
      const port2 = { close: vi.fn(), postMessage: vi.fn() };
      ports.push({ port1, port2 });
      return { port1, port2 };
    },
    getMainHost: () => ({ process: hostProcess, databaseStartupId: "db-startup-1" }),
  });
  const savedPatches: Array<{ cuaMiniWindowGeometry: CuaMiniWindowGeometry }> = [];
  const timers = createFakeTimers();
  const screen = new FakeScreen(overrides.displays ?? [{ ...PRIMARY_DISPLAY }]);
  const globalShortcut = new FakeGlobalShortcut();
  const ipcMain = new FakeIpcMain();
  const mainWindowId = 100;

  const persistence: MiniWindowPersistencePort = {
    load: vi.fn(async () => ({})),
    save: vi.fn(async (patch) => {
      savedPatches.push(structuredClone(patch));
    }),
    saveShortcut: vi.fn(async () => {}),
    ...overrides.persistence,
  };

  const controller = createZCodeMiniWindowController({
    createWindow: (options) => {
      const win = new FakeMiniBrowserWindow(options, 500 + windows.length);
      windows.push(win);
      return win;
    },
    attachToHost,
    screen,
    globalShortcut,
    persistence,
    rendererTarget: { filePath: "C:/out/renderer/mini/index.html", query: { windowKind: "mini" } },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...(overrides.onShortcutConflict ? { onShortcutConflict: overrides.onShortcutConflict } : {}),
    ...(overrides.onExpandToMain ? { onExpandToMain: overrides.onExpandToMain } : {}),
    ...overrides.controller,
  });

  registerMiniWindowIpc({
    ipcMain,
    controller,
    isMainWindowWebContents: (webContentsId) => webContentsId === mainWindowId,
    logger: {},
  });

  return {
    controller,
    windows,
    screen,
    globalShortcut,
    hostProcess,
    hostMessages,
    ports,
    savedPatches,
    timers,
    ipcMain,
    mainWindowId,
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

describe("zcodeMiniWindow Track H 集成（IPC / Host attachment / 联动）", () => {
  it("只通过 AttachServicePort 挂载主窗 Host（不 spawn 第二 Host/CLI），toggle 显隐复用同一实例且不触碰主窗", async () => {
    const h = createIntegrationHarness();
    await h.controller.initialize();

    // 主窗口 renderer 调 toggleMiniWindow → 首次显示懒创建小浮窗并挂载主窗 Host 第二 attachment
    h.ipcMain.invoke(PlatformChannels.ToggleMiniWindow, h.mainWindowId);
    await flushMicrotasks();

    expect(h.windows).toHaveLength(1);
    const miniWindow = h.windows[0]!;
    expect(miniWindow.isVisible()).toBe(true);
    expect(h.hostMessages).toHaveLength(1);
    const attachMessage = h.hostMessages[0]!;
    expect(attachMessage.msg).toMatchObject({
      type: HostMessageTypes.AttachServicePort,
      clientMode: "desktop-continuous",
      scope: { kind: "local" },
      attachmentId: expect.stringMatching(/^mini-window-/),
      requestId: expect.any(String),
    });
    expect(attachMessage.msg["type"]).not.toBe(HostMessageTypes.InitLocal);
    expect(attachMessage.transfer).toEqual([h.ports[0]!.port2]);
    expect(miniWindow.webContents.messages).toEqual([
      {
        channel: InternalChannels.ServicePort,
        message: { databaseStartupId: "db-startup-1" },
        transfer: [h.ports[0]!.port1],
      },
    ]);
    // 主 Host 只收到 AttachServicePort：没有任何第二 Host / CLI 启动消息
    expect(h.hostMessages.map((entry) => entry.msg["type"])).toEqual([
      HostMessageTypes.AttachServicePort,
    ]);

    // 小浮窗 renderer 关闭按钮走 toggleMiniWindow：只 hide 不销毁，不重新 attach
    h.ipcMain.invoke(PlatformChannels.ToggleMiniWindow, miniWindow.webContents.id);
    await flushMicrotasks();
    expect(miniWindow.isVisible()).toBe(false);
    expect(miniWindow.isDestroyed()).toBe(false);
    expect(h.windows).toHaveLength(1);
    expect(h.hostMessages).toHaveLength(1);

    // 再次 toggle：0ms 复用同一实例显示，不重复 attach
    h.ipcMain.invoke(PlatformChannels.ToggleMiniWindow, miniWindow.webContents.id);
    await flushMicrotasks();
    expect(miniWindow.isVisible()).toBe(true);
    expect(h.windows).toHaveLength(1);
    expect(h.hostMessages).toHaveLength(1);

    // 非法 sender 被拒绝，不影响当前可见状态
    h.ipcMain.invoke(PlatformChannels.ToggleMiniWindow, 999);
    await flushMicrotasks();
    expect(miniWindow.isVisible()).toBe(true);

    // 全局快捷键 Alt+Space：显示→隐藏不销毁、隐藏→显示复用实例（不激活主窗：控制器不接触主窗）
    h.globalShortcut.trigger("Alt+Space");
    await flushMicrotasks();
    expect(miniWindow.isVisible()).toBe(false);
    expect(miniWindow.isDestroyed()).toBe(false);
    h.globalShortcut.trigger("Alt+Space");
    await flushMicrotasks();
    expect(miniWindow.isVisible()).toBe(true);
    expect(h.windows).toHaveLength(1);
  });

  it("主窗关闭：关闭小浮窗并 detach attachment；主窗最小化/隐藏/reload 时 attachment 保留", async () => {
    const h = createIntegrationHarness();
    await h.controller.initialize();
    await h.controller.show();
    const miniWindow = h.windows[0]!;
    const attachmentId = h.controller.getState().attachmentId;
    expect(attachmentId).toBeTruthy();

    h.controller.notifyMainWindowBackgroundState();
    expect(miniWindow.isVisible()).toBe(true);
    expect(h.controller.getState().attached).toBe(true);
    expect(h.hostMessages).toHaveLength(1);

    h.controller.notifyMainWindowClosed();
    await flushMicrotasks();
    expect(h.hostMessages.map((entry) => entry.msg["type"])).toEqual([
      HostMessageTypes.AttachServicePort,
      HostMessageTypes.DetachServicePort,
    ]);
    expect(h.hostMessages[1]!.msg).toEqual({
      type: HostMessageTypes.DetachServicePort,
      attachmentId,
    });
    expect(miniWindow.isDestroyed()).toBe(true);
    expect(h.controller.getState()).toMatchObject({
      created: false,
      attached: false,
      mainWindowClosed: true,
    });

    // 主窗关闭后 IPC toggle 不可再唤出小浮窗
    h.ipcMain.invoke(PlatformChannels.ToggleMiniWindow, h.mainWindowId);
    await flushMicrotasks();
    expect(h.windows).toHaveLength(1);

    expect(
      shouldCloseMiniWindowOnMainWindowClosed({
        closedMainWindowId: 5,
        boundMainWindowId: 5,
        remainingMainWindowIds: [6],
      }),
    ).toBe(true);
    expect(
      shouldCloseMiniWindowOnMainWindowClosed({
        closedMainWindowId: 6,
        boundMainWindowId: 5,
        remainingMainWindowIds: [5],
      }),
    ).toBe(false);
    expect(
      shouldCloseMiniWindowOnMainWindowClosed({
        closedMainWindowId: 5,
        boundMainWindowId: null,
        remainingMainWindowIds: [],
      }),
    ).toBe(true);
    expect(
      shouldCloseMiniWindowOnMainWindowClosed({
        closedMainWindowId: 5,
        boundMainWindowId: null,
        remainingMainWindowIds: [6],
      }),
    ).toBe(false);
  });

  it("Alt+Space 可配置、注册冲突优雅降级不抛错且仍可通过 IPC 显示", async () => {
    const onConflict = vi.fn();
    const h = createIntegrationHarness({ onShortcutConflict: onConflict });
    h.globalShortcut.failFor.add("Alt+Space");
    await h.controller.initialize();
    expect(onConflict).toHaveBeenCalledWith({ accelerator: "Alt+Space", reason: "register-failed" });
    expect(h.controller.getState()).toMatchObject({
      shortcutAccelerator: "Alt+Space",
      shortcutRegistered: false,
      shortcutConflict: true,
    });
    expect(h.globalShortcut.registered.size).toBe(0);

    // 冲突时仍可通过 IPC toggle 显示（优雅降级，不抛异常）
    h.ipcMain.invoke(PlatformChannels.ToggleMiniWindow, h.mainWindowId);
    await flushMicrotasks();
    expect(h.windows[0]?.isVisible()).toBe(true);

    // 改键成功
    const ok = await h.controller.setShortcutAccelerator("Ctrl+Alt+Space");
    expect(ok).toEqual({ ok: true, accelerator: "Ctrl+Alt+Space", conflict: false });
    expect(h.globalShortcut.registered.has("Ctrl+Alt+Space")).toBe(true);

    // 改键冲突保留旧快捷键
    h.globalShortcut.failFor.add("Ctrl+Alt+X");
    const conflict = await h.controller.setShortcutAccelerator("Ctrl+Alt+X");
    expect(conflict).toEqual({ ok: false, accelerator: "Ctrl+Alt+Space", conflict: true });
    expect(h.globalShortcut.registered.has("Ctrl+Alt+Space")).toBe(true);
    h.globalShortcut.trigger("Ctrl+Alt+Space");
    await flushMicrotasks();
    expect(h.windows[0]?.isVisible()).toBe(false);
  });

  it("几何 300ms 防抖持久化 + 外接屏移除后夹紧回主屏 workArea", async () => {
    const h = createIntegrationHarness({
      persistence: {
        load: async () => ({
          cuaMiniWindowGeometry: { x: 2500, y: 100, width: 400, height: 500, pinned: true },
        }),
      },
    });
    await h.controller.initialize();
    await h.controller.show();
    const win = h.windows[0]!;
    // 保存的几何原本落在已拔出的外接屏（x=2500）：显示前夹紧回主屏 workArea
    expect(win.getBounds()).toEqual({ x: 1520, y: 100, width: 400, height: 500 });

    win.bounds = { x: 300, y: 200, width: 500, height: 600 };
    win.emit("move");
    win.emit("move");
    win.emit("resize");
    h.timers.advance(299);
    expect(h.savedPatches).toHaveLength(0);
    h.timers.advance(1);
    await flushMicrotasks();
    expect(h.savedPatches).toEqual([
      {
        cuaMiniWindowGeometry: { x: 300, y: 200, width: 500, height: 600, pinned: true },
      },
    ]);

    // 外接屏拔出：窗口落在可见屏外 → display-removed 夹紧回主屏 workArea 并持久化
    h.screen.displays = [{ ...PRIMARY_DISPLAY }];
    win.bounds = { x: 2200, y: 900, width: 500, height: 600 };
    h.screen.emit("display-removed");
    await flushMicrotasks();
    expect(win.getBounds()).toEqual({ x: 1420, y: 440, width: 500, height: 600 });
    h.timers.advance(300);
    await flushMicrotasks();
    expect(h.savedPatches.at(-1)).toEqual({
      cuaMiniWindowGeometry: { x: 1420, y: 440, width: 500, height: 600, pinned: true },
    });

    // 有外接屏且窗口与之相交时不被误夹紧回主屏
    const h2 = createIntegrationHarness({ displays: [{ ...PRIMARY_DISPLAY }, { ...SECONDARY_DISPLAY }] });
    await h2.controller.initialize();
    await h2.controller.show();
    const win2 = h2.windows[0]!;
    win2.bounds = { x: 2000, y: 100, width: 400, height: 500 };
    h2.screen.emit("display-metrics-changed");
    expect(win2.getBounds()).toEqual({ x: 2000, y: 100, width: 400, height: 500 });
  });

  it("置顶图钉默认开、blur 不隐藏不沉底；取消置顶后仍不隐藏；IPC 校验 sender 与 payload", async () => {
    const h = createIntegrationHarness();
    await h.controller.initialize();
    h.ipcMain.invoke(PlatformChannels.ToggleMiniWindow, h.mainWindowId);
    await flushMicrotasks();
    const win = h.windows[0]!;
    expect(win.alwaysOnTop).toBe(true);

    win.emit("blur");
    expect(win.isVisible()).toBe(true);
    expect(win.alwaysOnTop).toBe(true);
    expect(win.callCount("hide")).toBe(0);

    // 小浮窗 renderer 切图钉：关闭置顶后失焦仍不隐藏不销毁
    h.ipcMain.invoke(PlatformChannels.SetMiniWindowPinned, win.webContents.id, false);
    await flushMicrotasks();
    expect(win.alwaysOnTop).toBe(false);
    win.emit("blur");
    expect(win.isVisible()).toBe(true);
    h.timers.advance(300);
    await flushMicrotasks();
    expect(h.savedPatches.at(-1)?.cuaMiniWindowGeometry.pinned).toBe(false);

    // 非法 payload / 非法 sender 被忽略
    h.ipcMain.invoke(PlatformChannels.SetMiniWindowPinned, win.webContents.id, "yes");
    h.ipcMain.invoke(PlatformChannels.SetMiniWindowPinned, 999, true);
    await flushMicrotasks();
    expect(win.alwaysOnTop).toBe(false);

    // 主窗口 renderer 也可设置置顶
    h.ipcMain.invoke(PlatformChannels.SetMiniWindowPinned, h.mainWindowId, true);
    await flushMicrotasks();
    expect(win.alwaysOnTop).toBe(true);

    // 空白区拖动：合法 sender 按 start→move→end 移动窗口且不漂移宽高，非法 sender 被拒绝；
    // 模拟 Windows 非整数缩放下 setBounds 引发 ±1px 虚胖 resize，多轮拖动仍锁定原始逻辑尺寸。
    const beforeDrag = { ...win.getBounds() };
    for (let cycle = 0; cycle < 3; cycle += 1) {
      h.ipcMain.invoke(PlatformChannels.DragMiniWindow, win.webContents.id, { phase: "start" });
      h.ipcMain.invoke(PlatformChannels.DragMiniWindow, win.webContents.id, { phase: "move", dx: 10, dy: -5 });
      if (cycle === 0) {
        h.ipcMain.invoke(PlatformChannels.DragMiniWindow, 999, { phase: "move", dx: 500, dy: 500 });
      }
      // 模拟 Electron Windows 缩放虚胖触发的 resize 事件
      win.bounds = { ...win.bounds, width: win.bounds.width + 2, height: win.bounds.height + 2 };
      win.emit("resize");
      h.ipcMain.invoke(PlatformChannels.DragMiniWindow, win.webContents.id, { phase: "end" });
    }
    await flushMicrotasks();
    expect(win.getBounds()).toEqual({
      x: beforeDrag.x + 30,
      y: beforeDrag.y - 15,
      width: beforeDrag.width,
      height: beforeDrag.height,
    });
  });

  it("后台画笔回复 reveal：主窗隐藏/最小化 showInactive 记忆位置；主窗可见不重复弹；禁用安全降级", async () => {
    let mainState: { visible: boolean; minimized: boolean } | null = {
      visible: false,
      minimized: false,
    };
    const onSessionSelected = vi.fn();
    const h = createIntegrationHarness({
      persistence: {
        load: async () => ({
          cuaMiniWindowGeometry: { x: 1200, y: 480, width: 420, height: 500, pinned: true },
        }),
      },
    });
    const reveal = createMiniWindowRevealHandler({
      controller: h.controller,
      getMainWindowState: () => mainState,
      onSessionSelected,
    });
    await h.controller.initialize();

    expect(
      reveal({ sessionId: "s1", workspacePath: "C:/proj", reason: "screen-ink-current-chat" }),
    ).toEqual({ revealed: true, reason: "background_reply" });
    const win = h.windows[0]!;
    expect(win.callCount("showInactive")).toBe(1);
    expect(win.callCount("show")).toBe(0);
    expect(win.callCount("focus")).toBe(0);
    expect(win.getBounds()).toEqual({ x: 1200, y: 480, width: 420, height: 500 });
    expect(onSessionSelected).toHaveBeenCalledWith({
      sessionId: "s1",
      workspacePath: "C:/proj",
    });

    // 主窗可见（未最小化）：不重复弹小浮窗，不切换会话
    win.hide();
    mainState = { visible: true, minimized: false };
    expect(reveal({ sessionId: "s1" })).toEqual({
      revealed: false,
      reason: "main_window_foreground",
    });
    expect(win.callCount("showInactive")).toBe(1);
    expect(win.isVisible()).toBe(false);
    expect(onSessionSelected).toHaveBeenCalledTimes(1);

    // 主窗最小化：按记忆位置 showInactive
    mainState = { visible: true, minimized: true };
    expect(reveal({ sessionId: "s2" })).toEqual({
      revealed: true,
      reason: "background_reply",
    });
    expect(win.callCount("showInactive")).toBe(2);
    expect(win.isVisible()).toBe(true);
    expect(onSessionSelected).toHaveBeenLastCalledWith({ sessionId: "s2" });

    // 主窗不存在：安全降级
    mainState = null;
    expect(reveal({ sessionId: "s3" })).toEqual({
      revealed: false,
      reason: "main_window_unavailable",
    });

    // 小浮窗被禁用：不创建窗口、不唤出
    const disabled = createIntegrationHarness({
      persistence: { load: async () => ({ enabled: false }) },
    });
    const revealDisabled = createMiniWindowRevealHandler({
      controller: disabled.controller,
      getMainWindowState: () => ({ visible: false }),
    });
    await disabled.controller.initialize();
    expect(revealDisabled({ sessionId: "s1" })).toEqual({
      revealed: false,
      reason: "mini_window_disabled",
    });
    expect(disabled.windows).toHaveLength(0);
  });

  it("expandMiniWindowToMain：恢复/显示/聚焦主窗、定位同一会话并隐藏小浮窗；非法 sender 拒绝", async () => {
    const mainWindowCalls: string[] = [];
    const focusTasks: Array<{ taskId: string; workspacePath?: string; workspaceIdentity?: string }> = [];
    const expandHandler = createMiniWindowExpandToMainHandler({
      getMainWindow: () => ({
        isMinimized: () => {
          mainWindowCalls.push("isMinimized");
          return true;
        },
        restore: () => mainWindowCalls.push("restore"),
        isVisible: () => {
          mainWindowCalls.push("isVisible");
          return false;
        },
        show: () => mainWindowCalls.push("show"),
        focus: () => mainWindowCalls.push("focus"),
        sendFocusTask: (payload) => focusTasks.push(payload),
      }),
    });
    const h = createIntegrationHarness({ onExpandToMain: (context) => expandHandler(context) });
    await h.controller.initialize();
    await h.controller.show();
    const miniWindow = h.windows[0]!;

    await h.ipcMain.invoke(PlatformChannels.ExpandMiniWindowToMain, miniWindow.webContents.id, {
      sessionId: "  s-1  ",
      workspacePath: "C:/proj",
      workspaceIdentity: "identity-1",
    });
    await flushMicrotasks();
    expect(mainWindowCalls).toEqual([
      "isMinimized",
      "restore",
      "isVisible",
      "show",
      "focus",
    ]);
    expect(focusTasks).toEqual([
      { taskId: "s-1", workspacePath: "C:/proj", workspaceIdentity: "identity-1" },
    ]);
    expect(miniWindow.isVisible()).toBe(false);
    expect(miniWindow.isDestroyed()).toBe(false);

    // 非法 sender：不触碰主窗、不发送定位请求
    mainWindowCalls.length = 0;
    await h.ipcMain.invoke(PlatformChannels.ExpandMiniWindowToMain, 999, { sessionId: "evil" });
    await flushMicrotasks();
    expect(mainWindowCalls).toEqual([]);
    expect(focusTasks).toHaveLength(1);

    expect(parseExpandMiniWindowToMainOptions(undefined)).toBeUndefined();
    expect(parseExpandMiniWindowToMainOptions("bad")).toBeUndefined();
    expect(parseExpandMiniWindowToMainOptions(["x"])).toBeUndefined();
    expect(
      parseExpandMiniWindowToMainOptions({ sessionId: " s ", workspacePath: "  ", workspaceIdentity: " id " }),
    ).toEqual({ sessionId: "s", workspaceIdentity: " id " });
  });

  it("渲染层与主进程接线回归护栏：小浮窗连接开启本机服务并保留会话切换与主进程挂载", () => {
    const root = resolve(import.meta.dirname, "../../..");
    const miniEntry = readFileSync(
      join(root, "packages/desktop/src/renderer/mini/mini.tsx"),
      "utf8",
    );
    expect(miniEntry).toContain("deviceSyncStateService: true");

    const sessionHost = readFileSync(
      join(root, "packages/desktop/src/renderer/mini/MiniWindowSessionHost.tsx"),
      "utf8",
    );
    expect(sessionHost).not.toContain("services.cuaSteerService");
    expect(sessionHost).not.toContain("createMiniWindowCuaActionHandlers");
    expect(sessionHost).not.toContain("createTargetCapsuleState");
    expect(sessionHost).toContain("onMiniWindowSelectSession");

    const mainIndex = readFileSync(join(root, "packages/desktop/src/main/index.ts"), "utf8");
    expect(mainIndex).toContain("createZCodeMiniWindowController");
    expect(mainIndex).toContain("createMiniWindowAttachToHost");
    expect(mainIndex).toContain("setRevealMiniWindowForBackgroundReplyHandler");
    expect(mainIndex).toContain("registerMiniWindowIpc");
    expect(mainIndex).toContain("notifyMainWindowClosed");
  });

  it("attachToHost 收到空 handle 时不会残留第二个 attachment", async () => {
    const detached: string[] = [];
    let release!: (handle: MiniWindowHostAttachmentHandle) => void;
    const attachToHost = vi.fn(
      (params: Parameters<ZCodeMiniWindowControllerOptions["attachToHost"]>[0]) =>
        new Promise<MiniWindowHostAttachmentHandle>((resolvePromise) => {
          release = resolvePromise;
          void params;
        }),
    );
    const h = createIntegrationHarness({
      controller: { attachToHost },
    });
    await h.controller.initialize();
    const showPromise = h.controller.show();
    await flushMicrotasks();
    const disposePromise = h.controller.dispose();
    release({
      attachmentId: "late-attachment",
      detach: () => {
        detached.push("late-attachment");
      },
    });
    await Promise.all([showPromise, disposePromise]);
    await flushMicrotasks();
    expect(detached).toEqual(["late-attachment"]);
  });

  it("miniProjection：跨窗口第 2 条 user 消息合并 + parts 乐观去重 + 仅生图工具保留 imageGen + zcode-artifact:// 引用投影", async () => {
    const {
      mergeMiniWindowSnapshotWithLiveTail,
      projectTaskSnapshotToMessages,
    } = await import("../src/renderer/mini/miniProjection.js");
    const { createDesktopMiniWindowBridges } = await import(
      "../src/renderer/mini/miniPlatformBridge.js"
    );

    const projected = projectTaskSnapshotToMessages({
      messages: [
        {
          id: "u1",
          role: "user",
          content: "第一条",
          timestamp: 1,
          attachments: [
            {
              kind: "image",
              filename: "ink.png",
              mimeType: "image/png",
              ref: "zcode-artifact://s1/art-1",
            } as never,
          ],
        },
        {
          id: "a1",
          role: "assistant",
          content: "收到",
          timestamp: 2,
          tools: [
            {
              toolName: "GenerateImage",
              status: "completed",
              input: { requests: [{ prompt: "cat" }] },
              output: { kind: "image_gallery", tool: "generate", ok: true, total: 1, images: [] },
            },
            {
              toolName: "Bash",
              status: "completed",
              input: { command: "echo secret" },
              output: "secret",
            },
          ],
        },
      ],
    });
    expect(projected[0]?.parts?.[0]).toMatchObject({
      type: "image",
      image: { src: "", artifactRef: "zcode-artifact://s1/art-1" },
    });
    const tools = (projected[1]?.parts ?? []).filter((part) => part.type === "tool");
    expect(tools[0]?.type === "tool" && tools[0].tool.imageGen?.tool).toBe("generate");
    expect(tools[1]?.type === "tool" && tools[1].tool.imageGen).toBeUndefined();

    const pendingLocalUsers = [{ id: "opt-1", content: "第一条" }];
    const merged = mergeMiniWindowSnapshotWithLiveTail({
      prev: [
        ...projected,
        { id: "u2", role: "user", parts: [{ type: "text", text: "第二条画笔" }] },
        { id: "stream-2", role: "assistant", parts: [{ type: "text", text: "处理中" }], streaming: true },
      ],
      snapshotMessages: [
        ...projected,
        { id: "u2", role: "user", parts: [{ type: "text", text: "第二条画笔" }] },
      ],
      pendingLocalUsers,
      keepStreamingTail: true,
    });
    // parts-based 用户消息匹配成功并移除乐观重复项；在途流式 assistant 保留在末尾。
    expect(pendingLocalUsers).toHaveLength(0);
    expect(merged.map((m) => m.id)).toEqual(["u1", "a1", "u2", "stream-2"]);

    const getOwnerWebContentsId = vi.fn(async () => 42);
    const bridges = createDesktopMiniWindowBridges({
      zcode: {},
      zcodeGenUiSandbox: {
        getOwnerWebContentsId,
        disposeSandbox: vi.fn(async () => undefined),
        consumeUserGesture: vi.fn(async () => true),
      },
    });
    expect(bridges.basePlatform.genUiSandbox).toBeDefined();
    expect(await bridges.basePlatform.genUiSandbox!.getOwnerWebContentsId()).toBe(42);
  });
});
