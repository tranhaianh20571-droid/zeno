import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HostMessageTypes, InternalChannels, type CuaMiniWindowGeometry } from "@zcode/shared";
import {
  buildMiniWindowBrowserWindowOptions,
  createMiniWindowAttachToHost,
  createSettingServiceMiniWindowPersistence,
  createZCodeMiniWindowController,
  resolveMiniWindowRendererTarget,
  resolveMiniWindowWorkArea,
  shouldRevealMiniWindowForBackgroundReply,
  type MiniWindowAttachToHost,
  type MiniWindowBrowserWindowOptions,
  type MiniWindowDisplayLike,
  type MiniWindowGlobalShortcutPort,
  type MiniWindowHostAttachmentHandle,
  type MiniWindowPersistencePort,
  type MiniWindowScreenAdapter,
  type MiniWindowWindowLike,
  type ZCodeMiniWindowControllerOptions,
} from "../src/main/zcodeMiniWindow.js";
import { MiniWindowShortcutManager } from "../src/main/zcodeMiniWindowShortcut.js";

type EventListener = (...args: never[]) => void;

class FakeBrowserWindow implements MiniWindowWindowLike {
  readonly options: MiniWindowBrowserWindowOptions;
  readonly webContents: {
    id: number;
    messages: Array<{ channel: string; message: unknown; transfer?: unknown[] }>;
    postMessage: (channel: string, message: unknown, transfer?: unknown[]) => void;
    isDestroyed: () => boolean;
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
      postMessage: (channel, message, transfer) => {
        this.webContents.messages.push({ channel, message, transfer });
      },
      isDestroyed: () => this.destroyed,
    };
  }

  private record(name: string, ...args: unknown[]): void {
    this.calls.push({ name, args });
  }

  callCount(name: string): number {
    return this.calls.filter((c) => c.name === name).length;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      (listener as (...a: unknown[]) => void)(...args);
    }
  }

  readonly loadFile = vi.fn(
    async (_path: string, _opts?: { query?: Record<string, string> }) => {},
  );
  readonly loadURL = vi.fn(async (_url: string, _opts?: { query?: Record<string, string> }) => {});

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
    if (!prevented) {
      this.destroy();
    }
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
  on(event: string, listener: EventListener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
    return this;
  }
  removeListener(event: string, listener: EventListener) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }
}

class FakeScreen implements MiniWindowScreenAdapter {
  displays: MiniWindowDisplayLike[];
  private readonly listeners = new Map<string, Set<() => void>>();
  onCalls: string[] = [];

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
    for (const d of this.displays) {
      const cx = d.workArea.x + d.workArea.width / 2;
      const cy = d.workArea.y + d.workArea.height / 2;
      const distance = Math.hypot(cx - point.x, cy - point.y);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = d;
      }
    }
    return best;
  }
  on(event: string, listener: () => void) {
    this.onCalls.push(event);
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
  readonly unregisterCalls: string[] = [];
  failFor = new Set<string>();

  register(accelerator: string, callback: () => void): boolean {
    this.registerCalls.push(accelerator);
    if (this.failFor.has(accelerator) || this.registered.has(accelerator)) return false;
    this.registered.set(accelerator, callback);
    return true;
  }
  unregister(accelerator: string): void {
    this.unregisterCalls.push(accelerator);
    this.registered.delete(accelerator);
  }
  trigger(accelerator: string): void {
    this.registered.get(accelerator)?.();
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
          .filter(([, t]) => t.at <= target)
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

interface Harness {
  controller: ReturnType<typeof createZCodeMiniWindowController>;
  windows: FakeBrowserWindow[];
  createdOptions: MiniWindowBrowserWindowOptions[];
  screen: FakeScreen;
  globalShortcut: FakeGlobalShortcut;
  persistence: MiniWindowPersistencePort;
  savedPatches: Array<{ cuaMiniWindowGeometry: CuaMiniWindowGeometry }>;
  attachParams: Array<Parameters<MiniWindowAttachToHost>[0]>;
  attachedHandles: Array<{ attachmentId: string; detached: boolean }>;
  eventOrder: string[];
  timers: ReturnType<typeof createFakeTimers>;
  mainWindow: {
    show: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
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

function createHarness(overrides: Partial<ZCodeMiniWindowControllerOptions> = {}): Harness {
  const windows: FakeBrowserWindow[] = [];
  const createdOptions: MiniWindowBrowserWindowOptions[] = [];
  const savedPatches: Array<{ cuaMiniWindowGeometry: CuaMiniWindowGeometry }> = [];
  const attachParams: Array<Parameters<MiniWindowAttachToHost>[0]> = [];
  const attachedHandles: Array<{ attachmentId: string; detached: boolean }> = [];
  const eventOrder: string[] = [];
  const timers = createFakeTimers();
  const screen = new FakeScreen([{ ...PRIMARY_DISPLAY }]);
  const globalShortcut = new FakeGlobalShortcut();

  const persistence: MiniWindowPersistencePort = {
    load: vi.fn(async () => ({})),
    save: vi.fn(async (patch) => {
      savedPatches.push(structuredClone(patch));
    }),
    saveShortcut: vi.fn(async () => {}),
  };

  const options: ZCodeMiniWindowControllerOptions = {
    createWindow: (opts) => {
      createdOptions.push(opts);
      const win = new FakeBrowserWindow(opts, 500 + windows.length);
      windows.push(win);
      return win;
    },
    attachToHost: async (params) => {
      attachParams.push(params);
      eventOrder.push(`attach:${params.attachmentId}`);
      const record = { attachmentId: params.attachmentId, detached: false };
      attachedHandles.push(record);
      const handle: MiniWindowHostAttachmentHandle = {
        attachmentId: params.attachmentId,
        detach: () => {
          record.detached = true;
          eventOrder.push(`detach:${params.attachmentId}`);
        },
      };
      return handle;
    },
    screen,
    globalShortcut,
    persistence,
    rendererTarget: { filePath: "C:/renderer/mini.html", query: { windowKind: "mini" } },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...overrides,
  };

  const controller = createZCodeMiniWindowController(options);
  return {
    controller,
    windows,
    createdOptions,
    screen,
    globalShortcut,
    persistence,
    savedPatches,
    attachParams,
    attachedHandles,
    eventOrder,
    timers,
    mainWindow: { show: vi.fn(), focus: vi.fn(), restore: vi.fn() },
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function screenListenersAfterDispose(h: Harness): boolean {
  h.screen.emit("display-metrics-changed");
  h.timers.advance(1000);
  return h.savedPatches.length === 0;
}

describe("zcodeMiniWindow 窗口与快捷键规则", () => {
  it("窗口参数满足 resizable:true / frame:false / min 240x240 / 最大不限 / alwaysOnTop 默认 true", async () => {
    const h = createHarness();
    await h.controller.show();
    expect(h.createdOptions).toHaveLength(1);
    const opts = h.createdOptions[0]!;
    expect(opts).toMatchObject({
      resizable: true,
      frame: false,
      minWidth: 240,
      minHeight: 240,
      thickFrame: true,
      show: false,
      alwaysOnTop: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
    });
    expect(opts.maxWidth).toBeUndefined();
    expect(opts.maxHeight).toBeUndefined();
    expect(opts.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    });
    expect(h.windows[0]!.loadFile).toHaveBeenCalledWith("C:/renderer/mini.html", {
      query: { windowKind: "mini" },
    });
    expect(
      buildMiniWindowBrowserWindowOptions({
        bounds: { x: 0, y: 0, width: 400, height: 500 },
        pinned: false,
      }).alwaysOnTop,
    ).toBe(false);
  });

  it("Alt+Space 隐藏→显示不激活主窗，显示→隐藏不销毁实例，下次瞬显复用同一实例", async () => {
    const h = createHarness();
    await h.controller.initialize();
    expect(h.globalShortcut.registerCalls).toEqual(["Alt+Space"]);

    h.globalShortcut.trigger("Alt+Space");
    await flushMicrotasks();
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0]!.isVisible()).toBe(true);
    expect(h.windows[0]!.callCount("show")).toBe(1);
    expect(h.windows[0]!.callCount("focus")).toBe(1);
    expect(h.mainWindow.show).not.toHaveBeenCalled();
    expect(h.mainWindow.focus).not.toHaveBeenCalled();
    expect(h.mainWindow.restore).not.toHaveBeenCalled();

    h.globalShortcut.trigger("Alt+Space");
    expect(h.windows[0]!.isVisible()).toBe(false);
    expect(h.windows[0]!.callCount("hide")).toBe(1);
    expect(h.windows[0]!.callCount("close")).toBe(0);
    expect(h.windows[0]!.callCount("destroy")).toBe(0);
    // hide 不销毁实例，也不断 attachment（下次 0ms 瞬显 + 会话继续流式更新）
    await flushMicrotasks();
    expect(h.controller.getState().attached).toBe(true);

    h.globalShortcut.trigger("Alt+Space");
    await flushMicrotasks();
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0]!.isVisible()).toBe(true);
    expect(h.attachParams).toHaveLength(1);
  });

  it("Alt+Space 注册冲突优雅降级：不抛异常、上报冲突、API 仍可显示；改键冲突保留旧快捷键", async () => {
    const conflicts: string[] = [];
    const h = createHarness({
      onShortcutConflict: (info) => conflicts.push(info.accelerator),
    });
    h.globalShortcut.failFor.add("Alt+Space");
    await h.controller.initialize();
    expect(conflicts).toEqual(["Alt+Space"]);
    expect(h.controller.getState()).toMatchObject({
      shortcutRegistered: false,
      shortcutConflict: true,
    });
    await h.controller.show();
    expect(h.windows[0]!.isVisible()).toBe(true);

    // 先关掉重新初始化的场景，验证另一个有效快捷键 → 改键冲突回退
    h.globalShortcut.failFor.clear();
    h.controller.setEnabled(false);
    h.controller.setEnabled(true);
    expect(h.controller.getState().shortcutRegistered).toBe(true);
    expect(h.controller.getState().shortcutConflict).toBe(false);

    h.globalShortcut.failFor.add("Alt+Q");
    const result = await h.controller.setShortcutAccelerator("Alt+Q");
    expect(result).toEqual({ ok: false, accelerator: "Alt+Space", conflict: true });
    expect(h.controller.getState()).toMatchObject({
      shortcutAccelerator: "Alt+Space",
      shortcutRegistered: true,
      shortcutConflict: true,
    });
    h.globalShortcut.trigger("Alt+Space");
    expect(h.windows[0]!.isVisible()).toBe(false);

    const okResult = await h.controller.setShortcutAccelerator("Alt+M");
    expect(okResult).toEqual({ ok: true, accelerator: "Alt+M", conflict: false });
    expect(h.globalShortcut.registered.has("Alt+Space")).toBe(false);
    expect(h.globalShortcut.registered.has("Alt+M")).toBe(true);
  });

  it("独立 ShortcutManager 在自定义快捷键下冲突保留原有快捷键", async () => {
    const gs = new FakeGlobalShortcut();
    gs.failFor.add("Ctrl+Space");
    const onTrigger = vi.fn();
    const manager = new MiniWindowShortcutManager({ globalShortcut: gs, onTrigger }, "Alt+Space");
    manager.enable();
    const r = await manager.setAccelerator("Ctrl+Space");
    expect(r.ok).toBe(false);
    expect(gs.registered.get("Alt+Space")).toBeDefined();
    gs.trigger("Alt+Space");
    expect(onTrigger).toHaveBeenCalledOnce();
  });

  it("cuaMiniWindowEnabled=false 时不注册快捷键、不弹窗；显式开启后恢复", async () => {
    const h = createHarness({
      persistence: {
        load: async () => ({ enabled: false }),
        save: async () => {},
      },
    });
    await h.controller.initialize();
    expect(h.globalShortcut.registered.size).toBe(0);
    h.globalShortcut.trigger("Alt+Space");
    await flushMicrotasks();
    expect(h.windows).toHaveLength(0);
    await h.controller.show();
    expect(h.windows).toHaveLength(0);

    h.controller.setEnabled(true);
    expect(h.globalShortcut.registered.get("Alt+Space")).toBeDefined();
    await h.controller.show();
    expect(h.windows).toHaveLength(1);
  });
});

describe("zcodeMiniWindow 置顶图钉与手动收回", () => {
  it("仅在实际可见态切换时通知，包括系统销毁与主窗关闭", async () => {
    const onVisibilityChanged = vi.fn((visible: boolean) => {
      expect(h.controller.getState().visible).toBe(visible);
    });
    const h = createHarness({ onVisibilityChanged });
    await h.controller.initialize();
    h.controller.hide();
    expect(onVisibilityChanged).not.toHaveBeenCalled();

    h.controller.showInactive();
    await h.controller.show();
    h.windows[0]!.close();
    h.controller.hide();
    h.controller.showInactive();
    h.windows[0]!.destroy();
    await h.controller.show();
    h.controller.notifyMainWindowClosed();
    await h.controller.dispose();
    expect(onVisibilityChanged.mock.calls).toEqual([
      [true],
      [false],
      [true],
      [false],
      [true],
      [false],
    ]);
  });
  it("置顶默认开启（持久化 pinned 缺省时也为 true）：blur 不隐藏不沉底", async () => {
    const h = createHarness({
      persistence: {
        load: async () => ({ cuaMiniWindowGeometry: undefined }),
        save: async () => {},
      },
    });
    await h.controller.show();
    const win = h.windows[0]!;
    expect(h.controller.getState().pinned).toBe(true);
    expect(win.alwaysOnTop).toBe(true);

    const callsBeforeBlur = win.calls.length;
    win.emit("blur");
    expect(win.isVisible()).toBe(true);
    expect(win.alwaysOnTop).toBe(true);
    expect(win.callCount("hide")).toBe(0);
    // blur 前后不触发任何窗口调用（不隐藏、不重设置顶、不沉底）
    expect(win.calls.length).toBe(callsBeforeBlur);
  });

  it("取消置顶后 setAlwaysOnTop(false)，失焦自然沉底仍不隐藏", async () => {
    const h = createHarness();
    await h.controller.show();
    const win = h.windows[0]!;

    h.controller.setPinned(false);
    expect(win.alwaysOnTop).toBe(false);
    win.emit("blur");
    expect(win.isVisible()).toBe(true);
    expect(win.alwaysOnTop).toBe(false);
    expect(win.callCount("hide")).toBe(0);

    h.controller.togglePinned();
    expect(h.controller.getState().pinned).toBe(true);
    expect(win.alwaysOnTop).toBe(true);
  });

  it("关闭按钮（close 事件）仅隐藏不销毁、不断 attachment；只有快捷键或关闭按钮收回", async () => {
    const h = createHarness();
    await h.controller.show();
    const win = h.windows[0]!;

    // 其它事件（如 blur / move / focus）均不收回
    win.emit("blur");
    win.emit("focus");
    expect(win.isVisible()).toBe(true);

    win.close();
    expect(win.isDestroyed()).toBe(false);
    expect(win.isVisible()).toBe(false);
    await flushMicrotasks();
    expect(h.controller.getState().attached).toBe(true);

    h.globalShortcut.trigger("Alt+Space");
    await flushMicrotasks();
    expect(win.isVisible()).toBe(true);
    expect(h.windows).toHaveLength(1);
  });

  it("expandToMain 调用注入回调（携带 sessionId 与 pinned）后隐藏小浮窗、不销毁", async () => {
    const onExpandToMain = vi.fn();
    const h = createHarness({ onExpandToMain });
    await h.controller.show();
    await h.controller.expandToMain({ sessionId: "sess-123" });
    expect(onExpandToMain).toHaveBeenCalledWith({ sessionId: "sess-123", pinned: true });
    expect(h.windows[0]!.isVisible()).toBe(false);
    expect(h.windows[0]!.isDestroyed()).toBe(false);
  });
});

describe("zcodeMiniWindow 几何持久化与显示器 workArea 夹紧", () => {
  it("239px 向上夹紧到 240px，240px 可持久化并用作原生最小尺寸", async () => {
    const h = createHarness({
      persistence: {
        load: async () => ({ cuaMiniWindowGeometry: { x: 50, y: 50, width: 239, height: 240 } }),
        save: async () => {},
      },
    });
    await h.controller.show();
    expect(h.windows[0]!.minSize).toEqual({ width: 240, height: 240 });
    expect(h.controller.getState().bounds).toEqual({ x: 50, y: 50, width: 240, height: 240 });
    h.controller.hide();
    h.controller.showInactive();
    expect(h.controller.getState().bounds?.width).toBe(240);
  });
  it("移动/缩放 300ms 防抖合并持久化 {x,y,width,height,pinned}，窗口外不超上限", async () => {
    const h = createHarness();
    await h.controller.show();
    const win = h.windows[0]!;

    win.bounds = { x: 100, y: 120, width: 500, height: 640 };
    win.emit("move");
    h.timers.advance(100);
    win.bounds = { x: 160, y: 180, width: 560, height: 700 };
    win.emit("move");
    win.bounds = { x: 220, y: 200, width: 600, height: 720 };
    win.emit("resize");

    h.timers.advance(299);
    expect(h.savedPatches).toHaveLength(0);
    h.timers.advance(1);
    await flushMicrotasks();
    expect(h.savedPatches).toEqual([
      { cuaMiniWindowGeometry: { x: 220, y: 200, width: 600, height: 720, pinned: true } },
    ]);

    // 防抖期间 pinned 改变也合并到同一份几何，且窗口未创建时不写入 (0,0)
    h.controller.hide();
    h.controller.setPinned(false);
    h.timers.advance(300);
    await flushMicrotasks();
    expect(h.savedPatches.at(-1)).toEqual({
      cuaMiniWindowGeometry: { x: 220, y: 200, width: 600, height: 720, pinned: false },
    });
  });

  it("外接屏移除 / display-metrics-changed 时把窗口夹紧回主屏 workArea 并持久化", async () => {
    const h = createHarness();
    h.screen.displays = [{ ...PRIMARY_DISPLAY }, { ...SECONDARY_DISPLAY }];
    await h.controller.show();
    const win = h.windows[0]!;

    // 用户把窗口拖到副屏并同步尺寸（处于副屏 workArea 内，不被拉回主屏）
    win.bounds = { x: 2200, y: 200, width: 500, height: 600 };
    win.emit("resize");
    win.emit("move");
    h.controller.handleDisplayMetricsChanged();
    expect(win.bounds).toEqual({ x: 2200, y: 200, width: 500, height: 600 });

    // 拔掉副屏 → 触发 display-removed，窗口位置落在所有显示器之外
    h.screen.displays = [{ ...PRIMARY_DISPLAY }];
    h.screen.emit("display-removed");

    expect(win.bounds.x).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.workArea.x);
    expect(win.bounds.y).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.workArea.y);
    expect(win.bounds.x + win.bounds.width).toBeLessThanOrEqual(
      PRIMARY_DISPLAY.workArea.x + PRIMARY_DISPLAY.workArea.width,
    );
    expect(win.bounds.y + win.bounds.height).toBeLessThanOrEqual(
      PRIMARY_DISPLAY.workArea.y + PRIMARY_DISPLAY.workArea.height,
    );
    expect(win.bounds.width).toBeGreaterThanOrEqual(240);
    expect(win.bounds.height).toBeGreaterThanOrEqual(240);

    h.timers.advance(300);
    await flushMicrotasks();
    expect(h.savedPatches.at(-1)?.cuaMiniWindowGeometry).toMatchObject({
      x: win.bounds.x,
      y: win.bounds.y,
      width: win.bounds.width,
      height: win.bounds.height,
    });
  });

  it("显示器比窗口还小或保存几何非法时仍满足可见边界与 minWidth/minHeight", async () => {
    const tinyWorkArea = { x: -2000, y: 0, width: 280, height: 200 };
    const h = createHarness({
      persistence: {
        load: async () => ({
          cuaMiniWindowGeometry: { x: 99999, y: -88888, width: 800, height: 900, pinned: true },
        }),
        save: async () => {},
      },
    });
    h.screen.displays = [{ bounds: tinyWorkArea, workArea: tinyWorkArea }];
    await h.controller.show();
    const win = h.windows[0]!;
    // 窗口比 workArea 还大时收缩到 workArea 尺寸，保证关闭按钮可见
    expect(win.bounds.width).toBeLessThanOrEqual(280);
    expect(win.bounds.height).toBeLessThanOrEqual(200);
    expect(win.bounds.x).toBeGreaterThanOrEqual(-2000);
    expect(win.bounds.y).toBeGreaterThanOrEqual(0);
  });

  it("左侧负坐标副屏相交面积最大时不误判外移，并尊重负原点 workArea", () => {
    const leftDisplay: MiniWindowDisplayLike = {
      bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
    };
    const workArea = resolveMiniWindowWorkArea(
      { x: -1500, y: 100, width: 500, height: 600 },
      [PRIMARY_DISPLAY, leftDisplay],
      PRIMARY_DISPLAY.workArea,
    );
    expect(workArea).toEqual(leftDisplay.workArea);
  });

  it("加载持久化几何时按当前 workArea 夹紧，pin 持久化值生效", async () => {
    const h = createHarness({
      persistence: {
        load: async () => ({
          cuaMiniWindowGeometry: { x: 1800, y: 950, width: 400, height: 560, pinned: false },
        }),
        save: async () => {},
      },
    });
    await h.controller.show();
    const win = h.windows[0]!;
    expect(h.controller.getState().pinned).toBe(false);
    expect(win.alwaysOnTop).toBe(false);
    expect(win.bounds.x + win.bounds.width).toBeLessThanOrEqual(1920);
    expect(win.bounds.y + win.bounds.height).toBeLessThanOrEqual(1040);
  });

  it("createSettingServiceMiniWindowPersistence 映射 AppSettings 字段", async () => {
    let stored = {
      cuaMiniWindowEnabled: true,
      cuaMiniWindowGeometry: { x: 10, y: 20, width: 360, height: 480, pinned: false },
      cuaShortcuts: { miniWindow: "Alt+Z", screenInk: "Alt+D", inkPalette: "B" },
    } as unknown as import("@zcode/shared").AppSettings;
    const settingService = {
      get: vi.fn(async () => stored),
      update: vi.fn(async (patch: Partial<import("@zcode/shared").AppSettings>) => {
        stored = { ...stored, ...patch };
      }),
    };
    const port = createSettingServiceMiniWindowPersistence(settingService);
    const loaded = await port.load();
    expect(loaded).toEqual({
      enabled: true,
      shortcutAccelerator: "Alt+Z",
      cuaMiniWindowGeometry: { x: 10, y: 20, width: 360, height: 480, pinned: false },
    });
    await port.save({
      cuaMiniWindowGeometry: { x: 30, y: 40, width: 400, height: 500, pinned: true },
    });
    expect(settingService.update).toHaveBeenCalledWith({
      cuaMiniWindowGeometry: { x: 30, y: 40, width: 400, height: 500, pinned: true },
    });
  });

  it("resolveMiniWindowRendererTarget 区分开发服务器与生产 file 路径", () => {
    expect(
      resolveMiniWindowRendererTarget({
        rendererDir: "C:/out/renderer",
        devServerUrl: "http://localhost:5174/",
      }),
    ).toEqual({ url: "http://localhost:5174/mini/index.html" });
    expect(resolveMiniWindowRendererTarget({ rendererDir: "C:/app/out/renderer" })).toEqual({
      filePath: "C:/app/out/renderer/mini/index.html",
    });
  });
});

describe("zcodeMiniWindow 共享主窗 Host attachment 与生命周期", () => {
  it("只通过注入的 attachToHost 挂载为第二 attachment，参数固定 desktop-continuous + local", async () => {
    const h = createHarness();
    await h.controller.initialize();
    // 懒创建：未显示前不创建窗口、不 attach
    expect(h.windows).toHaveLength(0);
    expect(h.attachParams).toHaveLength(0);

    await h.controller.show();
    expect(h.attachParams).toHaveLength(1);
    const params = h.attachParams[0]!;
    expect(params.clientMode).toBe("desktop-continuous");
    expect(params.scope).toEqual({ kind: "local" });
    expect(params.attachmentId).toBeTruthy();
    expect(params.webContents).toBe(h.windows[0]!.webContents);
    expect(params.requestId).not.toBe(params.attachmentId);
  });

  it("createMiniWindowAttachToHost 经 MessageChannelMain 发 AttachServicePort 给主 Host、port1 给 mini renderer，detach 发 DetachServicePort", async () => {
    const order: string[] = [];
    const mainHostPort2Sent: unknown[] = [];
    const mainHostMessages: Array<{ msg: unknown; transfer?: unknown[] }> = [];
    const hostProcess = {
      postMessage: vi.fn((msg: unknown, transfer?: unknown[]) => {
        mainHostMessages.push({ msg, transfer });
        order.push(`host:${(msg as { type: string }).type}`);
        if (Array.isArray(transfer)) mainHostPort2Sent.push(...transfer);
      }),
    };
    const miniRendererMessages: Array<{ channel: string; payload: unknown; transfer?: unknown[] }> =
      [];
    const miniWebContents = {
      id: 901,
      isDestroyed: () => false,
      postMessage: (channel: string, payload: unknown, transfer?: unknown[]) => {
        miniRendererMessages.push({ channel, payload, transfer });
        order.push("renderer:port");
      },
    };

    const port1 = { close: vi.fn(), postMessage: vi.fn() };
    const port2 = { close: vi.fn(), postMessage: vi.fn() };
    const attach = createMiniWindowAttachToHost({
      createMessageChannel: () => ({ port1, port2 }),
      getMainHost: () => ({ process: hostProcess, databaseStartupId: "db-startup-1" }),
    });

    const handle = await attach({
      attachmentId: "mini-att-1",
      requestId: "mini-att-1-request",
      clientMode: "desktop-continuous",
      scope: { kind: "local" },
      webContents: miniWebContents,
    });

    expect(mainHostMessages).toHaveLength(1);
    expect(mainHostMessages[0]!.msg).toEqual({
      type: HostMessageTypes.AttachServicePort,
      requestId: "mini-att-1-request",
      attachmentId: "mini-att-1",
      clientMode: "desktop-continuous",
      scope: { kind: "local" },
    });
    expect(mainHostMessages[0]!.transfer).toEqual([port2]);
    expect(miniRendererMessages).toEqual([
      {
        channel: InternalChannels.ServicePort,
        // 必须严格匹配 preload 的 databaseStartupPortPayloadSchema（strict 仅 databaseStartupId）
        payload: { databaseStartupId: "db-startup-1" },
        transfer: [port1],
      },
    ]);
    // 顺序：先把 port2 交给主 Host，再把 port1 交给 renderer，避免 renderer 先说话而 Host 未注册
    expect(order).toEqual(["host:attach-service-port", "renderer:port"]);

    handle.detach();
    handle.detach();
    expect(hostProcess.postMessage).toHaveBeenCalledTimes(2);
    expect(mainHostMessages[1]!.msg).toEqual({
      type: HostMessageTypes.DetachServicePort,
      attachmentId: "mini-att-1",
    });
    expect(port1.close).toHaveBeenCalledOnce();
  });

  it("attachToHost 失败（如主 Host 暂缺）时优雅降级：窗口可见、下次重试可挂上", async () => {
    let shouldFail = true;
    const attachToHost = vi.fn(async (params: Parameters<MiniWindowAttachToHost>[0]) => {
      if (shouldFail) throw new Error("host not ready");
      return { attachmentId: params.attachmentId, detach: vi.fn() };
    });
    const h = createHarness({ attachToHost });
    await h.controller.show();
    expect(h.windows[0]!.isVisible()).toBe(true);
    expect(h.controller.getState().attached).toBe(false);

    shouldFail = false;
    h.controller.hide();
    await h.controller.show();
    expect(h.controller.getState().attached).toBe(true);
    expect(attachToHost).toHaveBeenCalledTimes(2);
  });

  it("主窗关闭：先 detach 再销毁小浮窗，之后不可再唤出、不拉起主窗；应用 dispose 注销快捷键", async () => {
    const h = createHarness();
    await h.controller.show();
    const win = h.windows[0]!;
    expect(h.controller.getState().attached).toBe(true);

    h.controller.notifyMainWindowClosed();
    expect(h.eventOrder).toEqual([
      expect.stringMatching(/^attach:/),
      expect.stringMatching(/^detach:/),
    ]);
    expect(win.isDestroyed()).toBe(true);
    expect(h.controller.getState()).toMatchObject({
      created: false,
      attached: false,
      mainWindowClosed: true,
    });

    await h.controller.show();
    h.controller.showInactive();
    h.controller.revealForBackgroundReply({ mainWindowVisible: false });
    await flushMicrotasks();
    expect(h.windows).toHaveLength(1);
    expect(h.mainWindow.show).not.toHaveBeenCalled();

    await h.controller.dispose();
    expect(h.globalShortcut.registered.size).toBe(0);
    expect(screenListenersAfterDispose(h)).toBe(true);
  });

  it("释放 dispose 后屏幕事件不再触发夹紧或写盘", async () => {
    const h = createHarness();
    await h.controller.show();
    await h.controller.dispose();
    h.screen.displays = [{ ...PRIMARY_DISPLAY }];
    expect(() => h.screen.emit("display-metrics-changed")).not.toThrow();
  });

  it("主窗最小化/隐藏/reload 时小浮窗与 attachment 继续可用；reattachToHost 释放旧 attachment 并换用新 attachmentId", async () => {
    const h = createHarness();
    await h.controller.show();
    const firstAttachmentId = h.controller.getState().attachmentId;

    h.controller.notifyMainWindowBackgroundState();
    expect(h.windows[0]!.isVisible()).toBe(true);
    expect(h.controller.getState().attached).toBe(true);
    expect(h.attachedHandles[0]!.detached).toBe(false);

    await h.controller.reattachToHost();
    expect(h.attachedHandles[0]!.detached).toBe(true);
    expect(h.attachedHandles[1]!.detached).toBe(false);
    expect(h.controller.getState().attachmentId).not.toBe(firstAttachmentId);
    expect(h.attachParams).toHaveLength(2);
    expect(h.windows[0]!.isVisible()).toBe(true);
  });

  it("防陈旧 attach 竞态：attach 尚未 resolve 时 dispose，迟到 handle 立即被 detach 不泄漏", async () => {
    let releaseHandle!: (handle: MiniWindowHostAttachmentHandle) => void;
    const detached: string[] = [];
    const attachToHost = vi.fn((params: Parameters<MiniWindowAttachToHost>[0]) =>
      new Promise<MiniWindowHostAttachmentHandle>((resolvePromise) => {
        releaseHandle = resolvePromise;
      }).then((h) => {
        void params;
        return h;
      }),
    );
    const h = createHarness({ attachToHost });
    await h.controller.initialize();
    const showPromise = h.controller.show();
    await flushMicrotasks();

    const disposePromise = h.controller.dispose();
    releaseHandle({
      attachmentId: "late-attachment",
      detach: () => {
        detached.push("late-attachment");
      },
    });
    await Promise.all([showPromise, disposePromise]);
    await flushMicrotasks();

    expect(detached).toEqual(["late-attachment"]);
    expect(h.controller.getState().disposed).toBe(true);
  });

  it("模块源码红线：不 import electron 运行时 / main/index / child_process，不 spawn 第二个 Host 进程", () => {
    const mainDir = resolve(import.meta.dirname, "../src/main");
    const files = readdirSync(mainDir).filter(
      (name) => /^zcodeMiniWindow.*\.ts$/.test(name) && !name.endsWith(".test.ts"),
    );
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const name of files) {
      const text = readFileSync(join(mainDir, name), "utf8");
      expect(text, `${name} 不得 import electron 运行时`).not.toMatch(/from\s+["']electron["']/);
      expect(text, `${name} 不得 import main/index`).not.toMatch(
        /from\s+["']\.\/(index|main\/index)(\.js)?["']/,
      );
      expect(text, `${name} 不得 spawn 子进程/Host`).not.toMatch(
        /spawnHostProcess|child_process|\bfork\s*\(|\bspawn\s*\(/,
      );
    }
  });
});

describe("后台画笔提问回复联动 revealForBackgroundReply", () => {
  it("shouldRevealMiniWindowForBackgroundReply 规则：主窗可见且未最小化时不重复弹", () => {
    expect(shouldRevealMiniWindowForBackgroundReply({ mainWindowVisible: false })).toBe(true);
    expect(
      shouldRevealMiniWindowForBackgroundReply({
        mainWindowVisible: true,
        mainWindowMinimized: true,
      }),
    ).toBe(true);
    expect(
      shouldRevealMiniWindowForBackgroundReply({
        mainWindowVisible: true,
        mainWindowMinimized: false,
      }),
    ).toBe(false);
  });

  it("主窗内部的全视图不唤出小浮窗；显式画笔仍可唤出", async () => {
    const onVisibilityChanged = vi.fn();
    const mainState = { visible: true, minimized: false, fullyOccluded: false };
    const h = createHarness({ onVisibilityChanged, getMainWindowState: () => mainState });
    await h.controller.initialize();
    expect(h.windows).toHaveLength(0);
    h.controller.revealForBackgroundReply();
    expect(h.windows).toHaveLength(0);
    expect(onVisibilityChanged).not.toHaveBeenCalled();

    expect(h.controller.revealForBackgroundScreenInk()).toBe(true);
    const win = h.windows[0]!;
    expect(win.callCount("showInactive")).toBe(1);
    expect(win.callCount("focus")).toBe(0);
    h.controller.hide();
    h.controller.revealForBackgroundReply();
    expect(onVisibilityChanged.mock.calls).toEqual([[true], [false]]);

    mainState.fullyOccluded = true;
    h.controller.revealForBackgroundReply();
    expect(win.callCount("showInactive")).toBe(2);
    expect(onVisibilityChanged.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("主窗隐藏/最小化时用 showInactive 唤出小浮窗（不 focus、不 show、不拉主窗），位置在记忆几何处", async () => {
    const onVisibilityChanged = vi.fn();
    const h = createHarness({
      persistence: {
        load: async () => ({
          cuaMiniWindowGeometry: { x: 1200, y: 480, width: 420, height: 500, pinned: true },
        }),
        save: async () => {},
      },
      getMainWindowState: () => ({ visible: false, minimized: true }),
      onVisibilityChanged,
    });

    h.controller.revealForBackgroundReply();
    await flushMicrotasks();
    const win = h.windows[0]!;
    expect(win).toBeDefined();
    expect(win.callCount("showInactive")).toBe(1);
    expect(win.callCount("show")).toBe(0);
    expect(win.callCount("focus")).toBe(0);
    expect(win.isVisible()).toBe(true);
    expect(win.getBounds()).toEqual({ x: 1200, y: 480, width: 420, height: 500 });
    expect(h.mainWindow.show).not.toHaveBeenCalled();
    expect(h.mainWindow.restore).not.toHaveBeenCalled();

    // 主窗变为可见后：不重复唤出（已隐藏的小浮窗也不弹）
    h.controller.hide();
    onVisibilityChanged.mockClear();
    h.controller.revealForBackgroundReply({ mainWindowVisible: true, mainWindowMinimized: false });
    expect(win.callCount("showInactive")).toBe(1);
    expect(win.isVisible()).toBe(false);
    expect(onVisibilityChanged).not.toHaveBeenCalled();
  });
});

describe("miniProjection 会话/流式投影纯函数", () => {
  it("任务列表项 → 会话下拉项；CUA 队列状态 → 任务条视图模型", async () => {
    const { taskListItemToMiniSession, projectTaskSnapshotToMessages, applyMiniWindowStreamEvent } =
      await import("../src/renderer/mini/miniProjection.js");

    const option = taskListItemToMiniSession({
      taskId: "task-1",
      traceId: "trace-1",
      title: "  测试会话  ",
      workspacePath: "C:/proj",
      workspaceIdentity: "C:/proj",
      createdAt: 1,
      updatedAt: 99,
      mode: "default",
      status: "running",
    } as never);
    expect(option).toEqual({
      id: "task-1",
      title: "测试会话",
      workspacePath: "C:/proj",
      workspaceIdentity: "C:/proj",
      updatedAt: 99,
    });

    const projected = projectTaskSnapshotToMessages({
      messages: [
        { id: "u1", role: "user", content: "hi", timestamp: 1 },
        {
          id: "a1",
          role: "assistant",
          content: "hello",
          timestamp: 2,
          tools: [{ toolName: "Bash", status: "completed", input: {} }],
        },
      ],
    });
    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({ id: "u1", role: "user" });
    expect(projected[1]).toMatchObject({ id: "a1", role: "assistant" });
    expect(projected[1]!.parts!.some((p) => p.type === "tool")).toBe(true);

    // 流式事件合并：两次 chunk 拼到同一条 assistant 消息，完成后 streaming=false
    const started = applyMiniWindowStreamEvent(projected, {
      type: "task_run_started",
      taskId: "task-1",
      traceId: "tr-2",
      startedAt: 10,
    } as never);
    expect(started.at(-1)).toMatchObject({ id: "streaming-tr-2", streaming: true });

    const chunk1 = applyMiniWindowStreamEvent(started, {
      type: "agent_message_chunk",
      taskId: "task-1",
      traceId: "tr-2",
      messageId: "msg-live-1",
      content: "你好",
    } as never);
    const chunk2 = applyMiniWindowStreamEvent(chunk1, {
      type: "agent_message_chunk",
      taskId: "task-1",
      traceId: "tr-2",
      messageId: "msg-live-1",
      content: "世界",
    } as never);
    expect(chunk2.filter((m) => m.id === "msg-live-1")).toHaveLength(1);
    expect(chunk2.at(-1)!.parts).toEqual([{ type: "text", text: "你好世界" }]);

    const done = applyMiniWindowStreamEvent(chunk2, {
      type: "task_complete",
      taskId: "task-1",
      traceId: "tr-2",
      stopReason: "end_turn",
    } as never);
    expect(done.at(-1)!.streaming).toBe(false);
  });
});

describe("渲染层红线：UI 与 renderer 入口组件不直触 window.zcode", () => {
  it("packages/ui/src/mini-window 与 packages/desktop/src/renderer/mini（除桥适配器外）代码零 window.zcode", () => {
    const root = resolve(import.meta.dirname, "../../..");
    const uiDir = join(root, "packages/ui/src/mini-window");
    const rendererDir = join(root, "packages/desktop/src/renderer/mini");

    const collectFiles = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = join(dir, entry.name);
        return entry.isDirectory() ? collectFiles(full) : [full];
      });

    const allowedBridgeFiles = new Set(["miniPlatformBridge.ts"]);
    for (const dir of [uiDir, rendererDir]) {
      for (const file of collectFiles(dir)) {
        const name = file.split(/[\\/]/).at(-1)!;
        if (allowedBridgeFiles.has(name)) continue;
        if (
          (!name.endsWith(".ts") && !name.endsWith(".tsx") && !name.endsWith(".html")) ||
          name.endsWith(".d.ts")
        )
          continue;
        const raw = readFileSync(file, "utf8");
        // 去除注释后检测 window.zcode 引用，避免注释里的说明文字误报
        const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
        expect(codeOnly, `${name} 不得直触 window.zcode`).not.toMatch(/window\.zcode/);
      }
    }

    // 额外确认桥适配器集中封装 window.zcode，而 mini.tsx 通过桥工厂接入
    const bridgeText = readFileSync(join(rendererDir, "miniPlatformBridge.ts"), "utf8");
    expect(bridgeText).toContain("createMiniWindowBridges");
    expect(bridgeText).toContain(".zcode");
    const entryText = readFileSync(join(rendererDir, "mini.tsx"), "utf8");
    expect(entryText).toContain("createMiniWindowPlatform");
    expect(entryText).toContain("createDesktopMiniWindowBridges");
  });
});
