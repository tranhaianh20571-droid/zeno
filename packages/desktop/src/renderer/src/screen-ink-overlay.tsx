/**
 * 单屏画笔窗口启动入口（由 main.tsx 在 `windowKind=screen-ink` 时调用）。
 * 跳过数据库启动壳与主窗口 ServicePort 启动协议，改用画笔专用 `InternalChannels.ScreenInkServicePort`
 * 附加到主窗口 Local Host（共享会话事实源，不另起 Local Host）。
 */
import { createRoot } from "react-dom/client";
import { registerBaseWorkspaceServices } from "@zcode/ui/remote-workspace-session-store";
import {
  createMessagePortServiceConnection,
  type MessagePortServiceConnection,
} from "@zcode/client";
import type { IServiceAccessor } from "@zcode/services";
import type { ScreenInkSessionContext } from "@zcode/shared";
// 按子路径精准导入（不走 @zcode/ui 根 barrel，避免把主窗口 App 整棵依赖树拖进独立画笔窗口）
import { ServiceProvider } from "../../../../ui/src/hooks/useServices.js";
import { PlatformProvider } from "../../../../ui/src/hooks/usePlatform.js";
import { ZCodeIntlProvider } from "../../../../ui/src/i18n/IntlProvider.js";
import { createDesktopPlatform } from "./desktopPlatform.js";
import { getPenOverlayBridge, onPenHostPort } from "./screenInkOverlayBridge.js";
import { StoreProvider } from "../../../../ui/src/store/StoreProvider.js";
import { TabStoreProvider } from "../../../../ui/src/store/TabStoreProvider.js";
import { TooltipProvider } from "../../../../ui/src/components/ui/tooltip.js";
import { ConfirmDialogHost } from "../../../../ui/src/ConfirmDialog.js";
import { PluginUiFollowUpDialogHost } from "../../../../ui/src/plugin-ui/index.js";
import { applyTheme } from "../../../../ui/src/useTheme.js";
import { ScreenInkOverlayWindowApp } from "./ScreenInkOverlayWindowApp.js";

export async function bootstrapScreenInkOverlay(): Promise<void> {
  document.getElementById("loading")?.remove();
  document.documentElement.style.background = "transparent";
  document.body.classList.add("zcode-startup-ready");
  window.dispatchEvent(new Event("zcode-react-startup-ready"));

  const bridge = getPenOverlayBridge();
  // 先挂好持续 ScreenInkServicePort 监听，再发 getContext()（ScreenInkRendererReady）握手；
  // 防止 Main 同步投递 port1 早于监听注册，同时在切换 Host 时释放旧连接与旧端口避免泄漏。
  const pendingPorts: MessagePort[] = [];
  let activeConnection: MessagePortServiceConnection | null = null;
  let attachPortHandler: ((port: MessagePort) => void) | null = null;
  const disposePortListener = onPenHostPort((port) => {
    if (attachPortHandler) {
      attachPortHandler(port);
      return;
    }
    while (pendingPorts.length > 0) {
      try {
        pendingPorts.shift()?.close();
      } catch {
        // ignore
      }
    }
    pendingPorts.push(port);
  });
  window.addEventListener(
    "beforeunload",
    () => {
      disposePortListener();
      activeConnection?.dispose();
      activeConnection = null;
    },
    { once: true },
  );
  const platform = createDesktopPlatform({
    isLocalDevelopmentRuntime: import.meta.env.DEV === true,
  });
  const rootEl = document.getElementById("root");
  if (!rootEl) return;
  const root = createRoot(rootEl);

  const ctx: ScreenInkSessionContext | null = (await bridge?.getContext().catch(() => null)) ?? null;
  if (!ctx) {
    disposePortListener();
    while (pendingPorts.length > 0) {
      try {
        pendingPorts.shift()?.close();
      } catch {
        // ignore
      }
    }
    root.render(<div style={{ background: "transparent" }} />);
    return;
  }

  // 先启动 Host 连接 Promise，同时立刻挂载画布（不等 Host RPC 握手导致画笔迟迟不可画）。
  // Host services 就绪后通过 service accessor 桥接引用（组件内 useServices 拿同一个可变代理），
  // 这样不会重挂载 <ScreenInkCanvas>，也就不会丢失已经画好的墨迹。
  const servicesBridge = createMutableServiceAccessor();
  const renderTree = () =>
    root.render(
      <PlatformProvider platform={platform}>
        <ServiceProvider services={servicesBridge.accessor} composerClientNamespace="screen-ink">
          <ZCodeIntlProvider
            initialLocale={ctx.locale}
            settingService={servicesBridge.current?.settingService}
            broadcastService={servicesBridge.current?.broadcastService}
            resolveSystemLocale={platform.getSystemLocale}
          >
            <StoreProvider broadcastService={servicesBridge.current?.broadcastService}>
              <TabStoreProvider>
                <TooltipProvider>
                  <ScreenInkOverlayWindowApp initialContext={ctx} servicesReady={servicesBridge.current} />
                  <ConfirmDialogHost />
                  <PluginUiFollowUpDialogHost />
                </TooltipProvider>
              </TabStoreProvider>
            </StoreProvider>
          </ZCodeIntlProvider>
        </ServiceProvider>
      </PlatformProvider>,
    );
  renderTree();
  document.body.classList.add("screen-ink-ready");

  let disposeTheme: (() => void) | undefined;
  window.addEventListener("beforeunload", () => disposeTheme?.(), { once: true });
  const connectPort = (port: MessagePort) => {
    disposeTheme?.();
    activeConnection?.dispose();
    const nextConnection = createMessagePortServiceConnection(port, {
      deviceSyncStateService: true,
    });
    activeConnection = nextConnection;
    servicesBridge.set(nextConnection.services);
    registerBaseWorkspaceServices(nextConnection.services);
    const refreshTheme = () => void nextConnection.services.settingService.get().then((settings) => {
      if (activeConnection === nextConnection) applyTheme(settings.theme ?? "system");
    }).catch(() => undefined);
    refreshTheme();
    disposeTheme = platform.onSettingsChanged?.(refreshTheme);
    renderTree();
  };
  attachPortHandler = connectPort;
  if (pendingPorts.length > 0) {
    const latestPort = pendingPorts.pop()!;
    while (pendingPorts.length > 0) {
      try {
        pendingPorts.shift()?.close();
      } catch {
        // ignore
      }
    }
    connectPort(latestPort);
  }
}

/** 可变引用转发 accessor：Host 未连接时返回 undefined 属性（消费方均以可选链读取），连接后透明切换。 */
function createMutableServiceAccessor(): {
  accessor: IServiceAccessor;
  current: IServiceAccessor | null;
  set(next: IServiceAccessor): void;
} {
  const state: { current: IServiceAccessor | null } = { current: null };
  const accessor = new Proxy({} as IServiceAccessor, {
    get(_target, prop) {
      if (!state.current) return undefined;
      const value = Reflect.get(state.current as object, prop);
      return typeof value === "function" ? value.bind(state.current) : value;
    },
  });
  return {
    accessor,
    get current() {
      return state.current;
    },
    set(next: IServiceAccessor) {
      state.current = next;
    },
  };
}
