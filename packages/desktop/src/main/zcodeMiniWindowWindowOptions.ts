/**
 * 小浮窗 BrowserWindow 构造参数纯函数（Spec §2.7 / 工单 05 §1）。
 * 固定 resizable:true、frame:false、minWidth:320、minHeight:240、最大不限、thickFrame:true（Windows 8 方向原生缩放）。
 */
import {
  CUA_MINI_WINDOW_MIN_HEIGHT,
  CUA_MINI_WINDOW_MIN_WIDTH,
} from "@zcode/shared";
import type { MiniWindowRectangle } from "./zcodeMiniWindowGeometry.js";
import type { MiniWindowBrowserWindowOptions } from "./zcodeMiniWindowTypes.js";

export function buildMiniWindowBrowserWindowOptions(input: {
  bounds: MiniWindowRectangle;
  pinned: boolean;
  preloadPath?: string;
  backgroundColor?: string;
  title?: string;
}): MiniWindowBrowserWindowOptions {
  return {
    width: input.bounds.width,
    height: input.bounds.height,
    x: input.bounds.x,
    y: input.bounds.y,
    minWidth: CUA_MINI_WINDOW_MIN_WIDTH,
    minHeight: CUA_MINI_WINDOW_MIN_HEIGHT,
    resizable: true,
    frame: false,
    show: false,
    alwaysOnTop: input.pinned,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    thickFrame: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    title: input.title ?? "ZCode Mini",
    backgroundColor: input.backgroundColor ?? "#18181b",
    webPreferences: {
      ...(input.preloadPath ? { preload: input.preloadPath } : {}),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      // 后台 CUA/画笔回复流式输出时，即使小浮窗未聚焦也持续渲染更新。
      backgroundThrottling: false,
    },
  };
}
