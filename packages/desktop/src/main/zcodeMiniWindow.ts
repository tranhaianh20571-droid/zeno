/**
 * 后台小浮窗公开入口（Track G，未接线；Track H 在 main/index.ts 组合真实 Electron 适配器）。
 *
 * 本文件不 import electron、不 import ./index.js、不持有任何单例副作用：
 * Track H 用 new BrowserWindow / globalShortcut / screen / MessageChannelMain / settingService 构造依赖后调用
 * `createZCodeMiniWindowController(...)`。
 */
export {
  MINI_WINDOW_DEFAULT_HEIGHT,
  MINI_WINDOW_DEFAULT_INSET_PX,
  MINI_WINDOW_DEFAULT_WIDTH,
  MINI_WINDOW_GEOMETRY_DEBOUNCE_MS,
  clampMiniWindowBounds,
  intersectionArea,
  isUsableWorkArea,
  resolveInitialMiniWindowBounds,
  resolveMiniWindowWorkArea,
  shouldRevealMiniWindowForBackgroundReply,
  type MiniWindowDisplayLike,
  type MiniWindowPoint,
  type MiniWindowRectangle,
} from "./zcodeMiniWindowGeometry.js";

export { createZCodeMiniWindowController } from "./zcodeMiniWindowController.js";
export type {
  MiniWindowAttachToHost,
  MiniWindowAttachToHostParams,
  MiniWindowBrowserWindowOptions,
  MiniWindowCloseEventLike,
  MiniWindowGlobalShortcutPort,
  MiniWindowHostAttachmentHandle,
  MiniWindowLogger,
  MiniWindowPersistencePort,
  MiniWindowPersistedSettings,
  MiniWindowRendererTarget,
  MiniWindowScreenAdapter,
  MiniWindowWebContentsLike,
  MiniWindowWindowLike,
  ZCodeMiniWindowController,
  ZCodeMiniWindowControllerOptions,
  ZCodeMiniWindowShortcutUpdateResult,
  ZCodeMiniWindowStateSnapshot,
} from "./zcodeMiniWindowTypes.js";
export { MiniWindowShortcutManager } from "./zcodeMiniWindowShortcut.js";
export { buildMiniWindowBrowserWindowOptions } from "./zcodeMiniWindowWindowOptions.js";

export {
  createMiniWindowAttachToHost,
  type CreateMiniWindowAttachToHostOptions,
  type MiniWindowHostProcessLike,
  type MiniWindowMessageChannelLike,
  type MiniWindowMessagePortMainLike,
  type MiniWindowRendererTargetRef,
} from "./zcodeMiniWindowHostAttachment.js";

import type { AppSettings } from "@zcode/shared";
import type {
  MiniWindowPersistencePort,
  MiniWindowPersistedSettings,
} from "./zcodeMiniWindowTypes.js";

/**
 * 把 Host/Main 的 ISettingService（或任何 { get, update } 对象）适配为 MiniWindowPersistencePort。
 * 字段沿用 Track A 写入的 AppSettings.cuaMiniWindowGeometry / cuaMiniWindowEnabled / cuaShortcuts.miniWindow。
 */
export function createSettingServiceMiniWindowPersistence(settingService: {
  get(): Promise<AppSettings>;
  update(patch: Partial<AppSettings>): Promise<void>;
}): MiniWindowPersistencePort {
  return {
    async load(): Promise<MiniWindowPersistedSettings> {
      const settings = await settingService.get();
      const result: MiniWindowPersistedSettings = {
        ...(settings.cuaMiniWindowGeometry
          ? { cuaMiniWindowGeometry: settings.cuaMiniWindowGeometry }
          : {}),
        ...(settings.cuaShortcuts?.miniWindow
          ? { shortcutAccelerator: settings.cuaShortcuts.miniWindow }
          : {}),
        enabled: settings.cuaMiniWindowEnabled ?? true,
      };
      return result;
    },
    save(patch) {
      return settingService.update({ cuaMiniWindowGeometry: patch.cuaMiniWindowGeometry });
    },
    saveShortcut(accelerator: string) {
      return settingService.get().then((settings) =>
        settingService.update({
          cuaShortcuts: {
            miniWindow: accelerator,
            screenInk: settings.cuaShortcuts?.screenInk ?? "Alt+D",
            inkPalette: settings.cuaShortcuts?.inkPalette ?? "B",
          },
        }),
      );
    },
  };
}

/**
 * 计算生产/开发模式小浮窗页面位置（不依赖 electron）：
 * - 页面位于 `src/renderer/mini/index.html`，Vite multi-page input 加 `mini: resolve(__dirname, "src/renderer/mini/index.html")`
 *   后 Rollup 产出 `out/renderer/mini/index.html`；
 * - devServerUrl 非空（Track H 仅在 !app.isPackaged 时传 process.env.ELECTRON_RENDERER_URL）：
 *   `${devServerUrl}/mini/index.html`；
 * - 否则使用 rendererDir（`join(import.meta.dirname, "../renderer")`）下的 `mini/index.html`。
 */
export function resolveMiniWindowRendererTarget(input: {
  rendererDir: string;
  devServerUrl?: string | undefined;
  /** 页面文件名/相对子路径（相对 vite root `src/renderer`）；默认 `mini/index.html`。 */
  pagePath?: string;
  query?: Record<string, string>;
}):
  | { url: string }
  | { filePath: string; query?: Record<string, string> } {
  const pagePath = (input.pagePath?.trim() || "mini/index.html").replace(/^\/+/, "");
  const devServerUrl = input.devServerUrl?.trim();
  if (devServerUrl) {
    const base = devServerUrl.endsWith("/") ? devServerUrl.slice(0, -1) : devServerUrl;
    const url = new URL(`${base}/${pagePath}`);
    if (input.query) {
      for (const [key, value] of Object.entries(input.query)) {
        url.searchParams.set(key, value);
      }
    }
    return { url: url.toString() };
  }
  const dir = input.rendererDir.replace(/[\\/]+$/, "");
  return {
    filePath: `${dir}/${pagePath}`,
    ...(input.query ? { query: input.query } : {}),
  };
}
