/**
 * Windows Win32 Z-order 全遮挡检测（经 koffi 按需懒加载 user32 / dwmapi）。
 * - 仅在主窗 visible && !minimized && !focused 时调用，耗时通常 < 1ms；
 * - 部分遮挡仍判定为未完全遮挡（返回 false），避免在 Zeno 旁边开画笔误弹小浮窗；
 * - 非 Windows 或 koffi 加载失败时返回 undefined，调用方优雅回退到 focused === false。
 */
import { createRequire } from "node:module";

export interface WinRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * 精确判断 target 矩形是否被 covers 矩形并集 100% 覆盖（X 轴离散切片 + Y 轴区间合并）。
 * 无采样误差，内存 O(N)，适合 Z-order 窗口列表检测。
 */
export function isRectFullyCoveredByRects(
  target: WinRect,
  covers: readonly WinRect[],
): boolean {
  if (target.right <= target.left || target.bottom <= target.top) return false;
  const clipped: WinRect[] = [];
  for (const cover of covers) {
    const left = Math.max(target.left, cover.left);
    const top = Math.max(target.top, cover.top);
    const right = Math.min(target.right, cover.right);
    const bottom = Math.min(target.bottom, cover.bottom);
    if (right > left && bottom > top) {
      clipped.push({ left, top, right, bottom });
    }
  }
  if (clipped.length === 0) return false;

  const xsSet = new Set<number>([target.left, target.right]);
  for (const rect of clipped) {
    xsSet.add(rect.left);
    xsSet.add(rect.right);
  }
  const xs = [...xsSet].sort((a, b) => a - b);

  for (let i = 0; i < xs.length - 1; i += 1) {
    const xStart = xs[i]!;
    const xEnd = xs[i + 1]!;
    if (xEnd <= xStart) continue;
    const intervals: Array<[number, number]> = [];
    for (const rect of clipped) {
      if (rect.left <= xStart && rect.right >= xEnd) {
        intervals.push([rect.top, rect.bottom]);
      }
    }
    if (intervals.length === 0) return false;
    intervals.sort((a, b) => a[0] - b[0]);
    let coveredUntil = target.top;
    for (const [start, end] of intervals) {
      if (start > coveredUntil) return false;
      if (end > coveredUntil) coveredUntil = end;
      if (coveredUntil >= target.bottom) break;
    }
    if (coveredUntil < target.bottom) return false;
  }
  return true;
}

const GWL_EXSTYLE = -20;
const WS_EX_TRANSPARENT = 0x20;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const DWMWA_CLOAKED = 14;
const MONITOR_DEFAULTTONEAREST = 2;

interface Win32OcclusionBindings {
  enumWindows: (cb: unknown, lParam: number) => number;
  isWindowVisible: (hwnd: number | bigint) => number;
  isIconic: (hwnd: number | bigint) => number;
  getWindowRect: (hwnd: number | bigint, rectOut: WinRect) => number;
  getWindowLongW: (hwnd: number | bigint, nIndex: number) => number;
  dwmGetWindowAttribute: (
    hwnd: number | bigint,
    dwAttribute: number,
    pvAttribute: Buffer,
    cbAttribute: number,
  ) => number;
  monitorFromWindow: (hwnd: number | bigint, dwFlags: number) => number | bigint;
  getMonitorInfoW: (hMonitor: number | bigint, lpmi: { cbSize: number; rcMonitor: WinRect; rcWork: WinRect; dwFlags: number }) => number;
  koffiRegister: (cb: (hwnd: number | bigint, lParam: number) => number, proto: unknown) => unknown;
  koffiUnregister: (cb: unknown) => void;
  wndEnumProcProto: unknown;
}

let cachedBindings: Win32OcclusionBindings | null | undefined;
let loggedLoadFailure = false;

function readHwndBuffer(handle: Buffer | undefined): bigint | null {
  if (!handle || handle.byteLength < 4) return null;
  if (handle.byteLength >= 8) return handle.readBigUInt64LE(0);
  return BigInt(handle.readUInt32LE(0));
}

// koffi 原生 .node 插件只能在运行期按需加载；两个读取路径共享 user32 句柄。
const loadKoffi = () => createRequire(import.meta.url)("koffi") as {
      load: (name: string) => { func: (...args: unknown[]) => unknown };
      struct: (name: string, fields: Record<string, unknown>) => unknown;
      proto: (def: string) => unknown;
      pointer: (type: unknown) => unknown;
      out: (type: unknown) => unknown;
      register: (cb: (hwnd: number | bigint, lParam: number) => number, proto: unknown) => unknown;
      unregister: (cb: unknown) => void;
    };
let user32: ReturnType<ReturnType<typeof loadKoffi>["load"]> | undefined;
const loadUser32 = () => (user32 ??= loadKoffi().load("user32.dll"));

let getAsyncKeyState: ((key: number) => number) | null | undefined;
export function readWindowsMiddleButtonDown(): boolean | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    if (getAsyncKeyState === undefined) {
      getAsyncKeyState = loadUser32().func("short __stdcall GetAsyncKeyState(int vKey)") as (key: number) => number;
    }
    // 只读 VK_MBUTTON 当前状态；不采信共享的低位，也不安装鼠标钩子。
    return getAsyncKeyState ? Boolean(getAsyncKeyState(0x04) & 0x8000) : undefined;
  } catch {
    getAsyncKeyState = null;
    return undefined;
  }
}

let foregroundBindings: {
  getForegroundWindow(): number | bigint;
  isWindow(hwnd: bigint): number;
  isVisible(hwnd: bigint): number;
  isIconic(hwnd: bigint): number;
  setForegroundWindow(hwnd: bigint): number;
} | null | undefined;

function getForegroundBindings() {
  if (process.platform !== "win32") return null;
  if (foregroundBindings !== undefined) return foregroundBindings;
  try {
    const user32 = loadUser32();
    foregroundBindings = {
      getForegroundWindow: user32.func("uintptr_t GetForegroundWindow()") as NonNullable<typeof foregroundBindings>["getForegroundWindow"],
      isWindow: user32.func("int IsWindow(uintptr_t hwnd)") as NonNullable<typeof foregroundBindings>["isWindow"],
      isVisible: user32.func("int IsWindowVisible(uintptr_t hwnd)") as NonNullable<typeof foregroundBindings>["isVisible"],
      isIconic: user32.func("int IsIconic(uintptr_t hwnd)") as NonNullable<typeof foregroundBindings>["isIconic"],
      setForegroundWindow: user32.func("int SetForegroundWindow(uintptr_t hwnd)") as NonNullable<typeof foregroundBindings>["setForegroundWindow"],
    };
  } catch {
    foregroundBindings = null;
  }
  return foregroundBindings;
}

export function readWindowsForegroundWindow(exclude: Buffer | undefined): bigint | null {
  const hwnd = BigInt(getForegroundBindings()?.getForegroundWindow() ?? 0);
  return hwnd && hwnd !== readHwndBuffer(exclude) ? hwnd : null;
}

export function restoreWindowsForegroundWindow(hwnd: bigint): void {
  const native = getForegroundBindings();
  if (native?.isWindow(hwnd) && native.isVisible(hwnd) && !native.isIconic(hwnd)) {
    native.setForegroundWindow(hwnd);
  }
}

function loadBindings(): Win32OcclusionBindings | null {
  if (cachedBindings !== undefined) return cachedBindings;
  if (process.platform !== "win32") {
    cachedBindings = null;
    return null;
  }
  try {
    const koffi = loadKoffi();
    const RECT = koffi.struct("ZENO_OCCLUSION_RECT", {
      left: "long",
      top: "long",
      right: "long",
      bottom: "long",
    });
    koffi.struct("ZENO_OCCLUSION_MONITORINFO", {
      cbSize: "uint32",
      rcMonitor: RECT,
      rcWork: RECT,
      dwFlags: "uint32",
    });
    const wndEnumProcProto = koffi.proto("int __stdcall ZenoEnumWindowsProc(uintptr_t hwnd, intptr_t lParam)");
    const user32 = loadUser32();
    const dwmapi = koffi.load("dwmapi.dll");
    cachedBindings = {
      enumWindows: user32.func("int EnumWindows(ZenoEnumWindowsProc *lpEnumFunc, intptr_t lParam)") as Win32OcclusionBindings["enumWindows"],
      isWindowVisible: user32.func("int IsWindowVisible(uintptr_t hwnd)") as Win32OcclusionBindings["isWindowVisible"],
      isIconic: user32.func("int IsIconic(uintptr_t hwnd)") as Win32OcclusionBindings["isIconic"],
      getWindowRect: user32.func("int GetWindowRect(uintptr_t hwnd, _Out_ ZENO_OCCLUSION_RECT *lpRect)") as Win32OcclusionBindings["getWindowRect"],
      getWindowLongW: user32.func("long GetWindowLongW(uintptr_t hwnd, int nIndex)") as Win32OcclusionBindings["getWindowLongW"],
      dwmGetWindowAttribute: dwmapi.func("long DwmGetWindowAttribute(uintptr_t hwnd, uint32 dwAttribute, void *pvAttribute, uint32 cbAttribute)") as Win32OcclusionBindings["dwmGetWindowAttribute"],
      monitorFromWindow: user32.func("uintptr_t MonitorFromWindow(uintptr_t hwnd, uint32 dwFlags)") as Win32OcclusionBindings["monitorFromWindow"],
      getMonitorInfoW: user32.func("int GetMonitorInfoW(uintptr_t hMonitor, _Inout_ ZENO_OCCLUSION_MONITORINFO *lpmi)") as Win32OcclusionBindings["getMonitorInfoW"],
      koffiRegister: koffi.register,
      koffiUnregister: koffi.unregister,
      wndEnumProcProto: koffi.pointer(wndEnumProcProto),
    };
    return cachedBindings;
  } catch (error) {
    cachedBindings = null;
    if (!loggedLoadFailure) {
      loggedLoadFailure = true;
      void error;
    }
    return null;
  }
}

function readWindowFrameRect(bindings: Win32OcclusionBindings, hwnd: bigint): WinRect | null {
  const buf = Buffer.alloc(16);
  const hr = bindings.dwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, buf, 16);
  if (hr === 0) {
    const left = buf.readInt32LE(0);
    const top = buf.readInt32LE(4);
    const right = buf.readInt32LE(8);
    const bottom = buf.readInt32LE(12);
    if (right > left && bottom > top) return { left, top, right, bottom };
  }
  const rect: WinRect = { left: 0, top: 0, right: 0, bottom: 0 };
  if (!bindings.getWindowRect(hwnd, rect)) return null;
  if (rect.right <= rect.left || rect.bottom <= rect.top) return null;
  return rect;
}

function isWindowCloaked(bindings: Win32OcclusionBindings, hwnd: bigint): boolean {
  const buf = Buffer.alloc(4);
  const hr = bindings.dwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, buf, 4);
  return hr === 0 && buf.readUInt32LE(0) !== 0;
}

/**
 * 判定目标窗口是否被其 Z-order 上方其他可见非透明窗口完全遮挡。
 * 返回 undefined 表示当前平台/环境无法检测（调用方回退 focused === false）。
 */
export function isWindowsWindowFullyOccluded(
  win: { getNativeWindowHandle?(): Buffer; isDestroyed?(): boolean },
  options?: { ignoreHandles?: readonly (Buffer | undefined)[] },
): boolean | undefined {
  if (process.platform !== "win32" || win.isDestroyed?.()) return undefined;
  const bindings = loadBindings();
  if (!bindings) return undefined;
  const targetHwnd = readHwndBuffer(win.getNativeWindowHandle?.());
  if (targetHwnd === null || targetHwnd === 0n) return undefined;
  const rawTargetRect = readWindowFrameRect(bindings, targetHwnd);
  if (!rawTargetRect) return undefined;

  let targetRect = rawTargetRect;
  const hMonitor = bindings.monitorFromWindow(targetHwnd, MONITOR_DEFAULTTONEAREST);
  if (hMonitor && BigInt(hMonitor) !== 0n) {
    const mi = {
      cbSize: 40,
      rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 },
      rcWork: { left: 0, top: 0, right: 0, bottom: 0 },
      dwFlags: 0,
    };
    if (bindings.getMonitorInfoW(hMonitor, mi)) {
      // 仅对所在屏幕可见区域判定遮挡，避免拖出屏幕外的一条边导致永久误判「未完全遮挡」。
      const clipped: WinRect = {
        left: Math.max(targetRect.left, mi.rcMonitor.left),
        top: Math.max(targetRect.top, mi.rcMonitor.top),
        right: Math.min(targetRect.right, mi.rcMonitor.right),
        bottom: Math.min(targetRect.bottom, mi.rcMonitor.bottom),
      };
      if (clipped.right > clipped.left && clipped.bottom > clipped.top) {
        targetRect = clipped;
      }
    }
  }

  const ignored = new Set<bigint>();
  for (const handle of options?.ignoreHandles ?? []) {
    const parsed = readHwndBuffer(handle);
    if (parsed !== null && parsed !== 0n) ignored.add(parsed);
  }

  const coversAbove: WinRect[] = [];
  let reachedTarget = false;
  const cb = bindings.koffiRegister((rawHwnd) => {
    const hwnd = BigInt(rawHwnd);
    if (hwnd === targetHwnd) {
      reachedTarget = true;
      return 0;
    }
    if (ignored.has(hwnd)) return 1;
    if (!bindings.isWindowVisible(hwnd) || bindings.isIconic(hwnd)) return 1;
    const exStyle = bindings.getWindowLongW(hwnd, GWL_EXSTYLE);
    if ((exStyle & WS_EX_TRANSPARENT) !== 0) return 1;
    if (isWindowCloaked(bindings, hwnd)) return 1;
    const rect = readWindowFrameRect(bindings, hwnd);
    if (rect) coversAbove.push(rect);
    return 1;
  }, bindings.wndEnumProcProto);

  try {
    bindings.enumWindows(cb, 0);
  } finally {
    bindings.koffiUnregister(cb);
  }

  if (!reachedTarget) return undefined;
  return isRectFullyCoveredByRects(targetRect, coversAbove);
}
