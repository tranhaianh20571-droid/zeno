/**
 * 小浮窗 Renderer 入口（Track G，未接线；Track H 把本目录 `index.html` 作为 Vite multi-page entry `mini` 接入）。
 *
 * 职责与边界（对齐 docs/agents/runtime-boundaries.md）：
 * - 本窗口**绝不**通过 InitLocal 拉起新的 Local Host 或 CLI 进程；
 * - 等待 Main 发来的 `InternalChannels.ServicePort`（由 preload/index.ts 经 window.postMessage 转发 port1），
 *   通过 `createMessagePortServiceConnection(port)` 连接主窗口已有 Host 的第二个 attachment；
 * - Host 数据库未 ready 时由 Host `pendingStartupAttachments` 挂起并在 ready 后补挂，`ChannelClient`
 *   在收到 Initialize 前自动排队 RPC，不重走主窗 DatabaseStartup 准入或迁移流程；
 * - 只有本入口适配层接触 `window.zcode`（窄接口桥）；UI 组件全部走 `useServices()` / `usePlatform()` 与 props 回调。
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  createMessagePortServiceConnection,
  type MessagePortServiceConnection,
} from "@zcode/client";
import {
  DEFAULT_LOCALE,
  InternalChannels,
  databaseStartupPortPayloadSchema,
  isLocale,
  type AppSettings,
  type Locale,
} from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";
// 按子路径精准导入（不走 @zcode/ui 根 barrel，避免把主窗口 App.tsx 整棵依赖树拖进小浮窗 bundle）
import "../../../../ui/src/styles.css";
import { AppErrorBoundary } from "../../../../ui/src/ErrorBoundary.js";
import { PlatformProvider } from "../../../../ui/src/hooks/usePlatform.js";
import { ServiceProvider } from "../../../../ui/src/hooks/useServices.js";
import { ZCodeIntlProvider } from "../../../../ui/src/i18n/IntlProvider.js";
import {
  applyUiFontSizePx,
  loadUiFontSizePx,
  subscribeToUiFontSizeStorageChanges,
} from "../../../../ui/src/lib/uiFontSize.js";
import { createMiniWindowPlatform } from "../../../../ui/src/mini-window/miniPlatform.js";
import { createDesktopMiniWindowBridges } from "./miniPlatformBridge.js";
import { createMiniWindowBasePlatform } from "./miniBasePlatform.js";
import { MiniWindowSessionHost } from "./MiniWindowSessionHost.js";

type ThemePreference = "light" | "dark" | "zai-light" | "zai-dark" | "system";

function applyMiniWindowTheme(saved: ThemePreference): void {
  const resolvedDark =
    saved === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : saved === "dark" || saved === "zai-dark";
  const applied =
    saved === "system"
      ? resolvedDark
        ? "zai-dark"
        : "zai-light"
      : saved === "dark"
        ? "zai-dark"
        : saved === "light"
          ? "zai-light"
          : saved;
  document.documentElement.classList.toggle("dark", resolvedDark);
  document.documentElement.classList.toggle("theme-zai-light", applied === "zai-light");
  document.documentElement.classList.toggle("theme-zai-dark", applied === "zai-dark");
}

function readSavedTheme(): ThemePreference {
  const saved = localStorage.getItem("zcode-theme");
  if (
    saved === "light" ||
    saved === "dark" ||
    saved === "zai-light" ||
    saved === "zai-dark" ||
    saved === "system"
  ) {
    return saved;
  }
  return "zai-dark";
}

applyMiniWindowTheme(readSavedTheme());
applyUiFontSizePx(loadUiFontSizePx());
subscribeToUiFontSizeStorageChanges();

const isMacDesktop = navigator.userAgent.includes("Mac");
const isWindowsDesktop = navigator.userAgent.includes("Windows");
document.documentElement.classList.toggle("platform-windows-desktop", isWindowsDesktop);
document.documentElement.classList.toggle("platform-mac-desktop", isMacDesktop);

const params = new URLSearchParams(window.location.search);
const localeParam = params.get("locale");
const initialLocale: Locale = isLocale(localeParam) ? localeParam : DEFAULT_LOCALE;
const initialSessionId = params.get("sessionId") || params.get("initialTaskId") || undefined;
const initialWorkspacePath =
  params.get("workspacePath") || params.get("initialWorkspacePath") || undefined;
const initialWorkspaceIdentity = params.get("workspaceIdentity") || undefined;

// window.zcode 只由桥适配器 miniPlatformBridge.ts 读取；本入口与所有 UI 组件均不直触它
const bridges = createDesktopMiniWindowBridges();
const platform = createMiniWindowPlatform({
  base: createMiniWindowBasePlatform({
    bridge: bridges.basePlatform,
    initialLocale,
  }),
  bridge: bridges.ipc,
});
bridges.notifyRendererReady();

// 在模块顶层提前缓冲 preload 转发的 ServicePort：
// 若只放在 useEffect 内监听，Main 在首屏加载期间发来的 port1 可能早于 React 提交到达并被丢弃，
// 导致小浮窗永久停留在 "Connecting to main window session…"。
type PendingServicePortEntry = { port: MessagePort; databaseStartupId: string };
let pendingServicePort: PendingServicePortEntry | null = null;
let activeServicePortListener: ((entry: PendingServicePortEntry) => void) | null = null;

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window) return;
  if (!event.data || typeof event.data !== "object") return;
  if ((event.data as { type?: unknown }).type !== InternalChannels.ServicePort) return;
  const port = event.ports[0];
  if (!port) return;
  // Bug 根因：preload 转发时会在 payload 上附加 type: InternalChannels.ServicePort，
  // 而 databaseStartupPortPayloadSchema 是 .strict()（仅允许 databaseStartupId），
  // 直接 safeParse(event.data) 必然失败并误调 port.close()，导致小浮窗永远卡在 "Connecting…"。
  const parsed = databaseStartupPortPayloadSchema.safeParse({
    databaseStartupId: (event.data as { databaseStartupId?: unknown }).databaseStartupId,
  });
  if (!parsed.success) {
    port.close();
    return;
  }
  const entry: PendingServicePortEntry = {
    port,
    databaseStartupId: parsed.data.databaseStartupId,
  };
  if (activeServicePortListener) {
    activeServicePortListener(entry);
    return;
  }
  pendingServicePort?.port.close();
  pendingServicePort = entry;
});

function MiniWindowConnectingPlaceholder() {
  return (
    <div className="flex h-full w-full min-w-80 flex-col overflow-hidden bg-background text-foreground ring-1 ring-inset ring-border">
      <header
        data-slot="mini-window-top-bar"
        className="flex h-10 shrink-0 items-center border-b border-border bg-header px-3 text-ui-caption text-foreground select-none [app-region:drag]"
      >
        <span>ZCode Mini</span>
      </header>
      <div className="flex flex-1 items-center justify-center p-4 text-ui-caption text-foreground-subtle [app-region:drag]">
        Connecting to main window session…
      </div>
    </div>
  );
}

function MiniWindowApp() {
  const [services, setServices] = useState<IServiceAccessor | null>(null);
  const [settingsLocale, setSettingsLocale] = useState<Locale | undefined>(undefined);
  const [theme, setTheme] = useState<ThemePreference>(readSavedTheme);

  // 监听 preload 转发的主 Host attachment port（同一 Host 的第二 attachment）
  useEffect(() => {
    let currentConnection: MessagePortServiceConnection | null = null;

    const connectPort = ({ port }: PendingServicePortEntry) => {
      // Main 每次 reattachToHost 都会先 detach 旧 attachment 再投递新 port（即使 databaseStartupId 相同）；
      // 因此必须以新 port 替换旧连接，绝不能按相同 databaseStartupId 丢弃新 port。
      currentConnection?.dispose(new Error("Mini window service port replaced"));
      const next = createMessagePortServiceConnection(port, {
        sourceServerManagementService: false,
        // 小浮窗语音输入（voiceInputService）只在桌面本机 Host 注册。
        // Host 提供，且与 deviceSyncStateService 同开关；必须开启才能共享主窗口 Host 的同一服务。
        deviceSyncStateService: true,
        managedWorktreeService: false,
        managedWorktreeInventoryService: false,
        extensionsService: false,
      });
      currentConnection = next;
      setServices(next.services);
    };

    activeServicePortListener = connectPort;
    if (pendingServicePort) {
      const buffered = pendingServicePort;
      pendingServicePort = null;
      connectPort(buffered);
    }

    return () => {
      if (activeServicePortListener === connectPort) {
        activeServicePortListener = null;
      }
      currentConnection?.dispose();
      currentConnection = null;
    };
  }, []);

  // 主题与字号跨窗口跟随（localStorage storage 事件 + 系统外观变化）
  useEffect(() => {
    const syncFromLocalStorage = () => {
      const nextTheme = readSavedTheme();
      applyMiniWindowTheme(nextTheme);
      setTheme(nextTheme);
      applyUiFontSizePx(loadUiFontSizePx());
    };
    window.addEventListener("storage", syncFromLocalStorage);
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", syncFromLocalStorage);
    return () => {
      window.removeEventListener("storage", syncFromLocalStorage);
      media.removeEventListener("change", syncFromLocalStorage);
    };
  }, []);

  useEffect(() => {
    if (!services) return;
    let cancelled = false;
    void services.settingService
      .get()
      .then((settings: AppSettings) => {
        if (cancelled) return;
        const candidate = (settings as { locale?: string }).locale;
        if (candidate && isLocale(candidate)) setSettingsLocale(candidate);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [services]);

  const effectiveLocale = settingsLocale ?? initialLocale;

  return (
    <AppErrorBoundary
      isDesktop
      isMacDesktop={isMacDesktop}
      isWindowsDesktop={isWindowsDesktop}
      onRestart={async () => {
        window.location.reload();
      }}
    >
      <PlatformProvider platform={platform}>
        <ZCodeIntlProvider
          initialLocale={effectiveLocale}
          settingService={services?.settingService}
          broadcastService={services?.broadcastService}
        >
          {services ? (
            <ServiceProvider services={services}>
              <MiniWindowSessionHost
                theme={theme}
                {...(initialSessionId ? { initialSessionId } : {})}
                {...(initialWorkspacePath ? { initialWorkspacePath } : {})}
                {...(initialWorkspaceIdentity ? { initialWorkspaceIdentity } : {})}
              />
            </ServiceProvider>
          ) : (
            <MiniWindowConnectingPlaceholder />
          )}
        </ZCodeIntlProvider>
      </PlatformProvider>
    </AppErrorBoundary>
  );
}

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <MiniWindowApp />
    </StrictMode>,
  );
}
