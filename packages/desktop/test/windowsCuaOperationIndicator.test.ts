import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  screen: {
    getPrimaryDisplay: vi.fn(() => ({
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
    })),
    screenToDipPoint: vi.fn((point: { x: number; y: number }) => point),
    dipToScreenPoint: vi.fn((point: { x: number; y: number }) => point),
    getCursorScreenPoint: vi.fn(() => ({ x: 100, y: 100 })),
    getDisplayNearestPoint: vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    })),
  },
}));

import type { BrowserWindowConstructorOptions, Rectangle } from "electron";
import type { HostCuaOperationStateResponse } from "@zcode/shared";
import {
  createWindowsCuaOperationIndicator,
  type WindowsCuaOperationIndicatorWindow,
} from "../src/main/windowsCuaOperationIndicator.js";

class FakeIndicatorWindow implements WindowsCuaOperationIndicatorWindow {
  readonly options: BrowserWindowConstructorOptions;
  readonly executedScripts: string[] = [];
  readonly callLog: Array<{ name: string; args: unknown[] }> = [];
  destroyed = false;
  private closedListener: (() => void) | null = null;
  readonly webContents = {
    executeJavaScript: vi.fn(async (script: string) => {
      this.executedScripts.push(script);
      return undefined;
    }),
  };

  constructor(options: BrowserWindowConstructorOptions) {
    this.options = options;
  }

  private record(name: string, ...args: unknown[]): void {
    this.callLog.push({ name, args });
  }
  calls(name: string): unknown[][] {
    return this.callLog.filter((entry) => entry.name === name).map((entry) => entry.args);
  }
  destroy(): void {
    this.destroyed = true;
    this.record("destroy");
  }
  hide(): void {
    this.record("hide");
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  loadURL(url: string): Promise<void> {
    this.record("loadURL", url);
    return Promise.resolve();
  }
  moveTop(): void {
    this.record("moveTop");
  }
  on(event: "closed", listener: () => void): this {
    if (event === "closed") this.closedListener = listener;
    return this;
  }
  setAlwaysOnTop(
    flag: boolean,
    level?: Parameters<WindowsCuaOperationIndicatorWindow["setAlwaysOnTop"]>[1],
  ): void {
    this.record("setAlwaysOnTop", flag, level);
  }
  setBounds(bounds: Rectangle): void {
    this.record("setBounds", bounds);
  }
  setContentProtection(enable: boolean): void {
    this.record("setContentProtection", enable);
  }
  setIgnoreMouseEvents(ignore: boolean): void {
    this.record("setIgnoreMouseEvents", ignore);
  }
  setOpacity(opacity: number): void {
    this.record("setOpacity", opacity);
  }
  showInactive(): void {
    this.record("showInactive");
  }
}

async function flushMicrotasks(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

function state(active: boolean): HostCuaOperationStateResponse {
  return {
    type: "cua-operation-state",
    active,
    sessionId: "session-1",
    turnId: "turn-1",
    workspacePath: "C:/workspace",
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("windowsCuaOperationIndicator upgrade", () => {
  it("reuses the transparent click-through window flags and 0ms Main-synchronous hide", async () => {
    const windows: FakeIndicatorWindow[] = [];
    const indicator = createWindowsCuaOperationIndicator({
      platform: "win32",
      getLocale: () => "zh-CN",
      logger: { debug: vi.fn(), warn: vi.fn() },
      createWindow: (options) => {
        const window = new FakeIndicatorWindow(options);
        windows.push(window);
        return window;
      },
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    });
    const source = {};

    indicator.handleState(source, state(true));
    expect(windows).toHaveLength(1);
    const win = windows[0]!;
    expect(win.options).toMatchObject({
      transparent: true,
      frame: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      resizable: false,
      show: false,
      backgroundColor: "#00000000",
    });
    expect(win.calls("setIgnoreMouseEvents")).toEqual([[true]]);
    expect(win.calls("setContentProtection")).toEqual([[true]]);
    await flushMicrotasks();
    expect(win.calls("setOpacity")).toEqual([[1]]);
    expect(win.calls("showInactive")).toHaveLength(1);
    expect(win.calls("setAlwaysOnTop")).toEqual([[true, "screen-saver"]]);
    expect(win.calls("moveTop")).toHaveLength(1);

    // 0ms 隐藏：同步 setOpacity(0) + hide()，不等待动画计时器，也不依赖 renderer executeJavaScript。
    const scriptsBeforeHide = win.executedScripts.length;
    indicator.handleState(source, state(false));
    expect(win.calls("hide")).toHaveLength(1);
    expect(win.calls("setOpacity").at(-1)).toEqual([0]);
    expect(win.executedScripts.length).toBe(scriptsBeforeHide);

    // 再次显示：每次重新显示都恢复不透明度并重钉顶层 + moveTop（修复置顶丢失）。
    indicator.handleState(source, state(true));
    await flushMicrotasks();
    expect(win.calls("showInactive")).toHaveLength(2);
    expect(win.calls("setAlwaysOnTop")).toEqual([
      [true, "screen-saver"],
      [true, "screen-saver"],
    ]);
    expect(win.calls("moveTop")).toHaveLength(2);
    expect(win.calls("setOpacity")).toEqual([[1], [0], [1]]);

    indicator.dispose();
    expect(win.calls("destroy")).toHaveLength(1);
  });
});
