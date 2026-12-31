import "./desktopEarlyDataBaseDirBootstrap.js";
import { resolvePreinstalledToolsRelease } from "@zcode/shared/preinstalled-tools";
import {
  spawnPreinstalledToolsProcess,
  loadPreinstalledToolsCatalog,
  type PreinstalledToolsProcessHandle,
} from "@desktop/preinstalled-tools/index.js";
import {
  BROWSER_LOCAL_PREVIEW_PRIVILEGES,
  installBrowserLocalPreview,
} from "@desktop/main/browser-local-preview/index.js";
import { createRemoteConversationTelemetryDispatcher } from "@zcode/shared/conversation-telemetry";
import { installRequestSecurityDiagnostics } from "./request-security-edition/index.js";
import { createLocalTtftExporter } from "./localTtftExporter.js";
/* eslint-disable max-lines */
import "./desktopEarlyChromiumHardwareAccelerationBootstrap.js";
import { powerMonitor, powerSaveBlocker } from "electron";
import { crashCapturePaths } from "./appCrashCaptureBootstrap.js";
import { armsInitPromise } from "./appARMSBootstrap.js";
import {
  onLocalDatabaseStartupReady,
  configureDatabaseStartupQuit,
  getDatabaseStartupPortPayload,
} from "./databaseStartupRelay.js";
import armsRum from "@arms/rum-electron";
import { createArmsUserIdentitySync } from "./armsUserIdentity.js";
import { ensureDesktopDeviceMidSync } from "./desktopDeviceMid.js";
import {
  createDesktopContextPromptRollout,
  createElectronDesktopContextPromptConfigFetcher,
} from "./desktopContextPromptRollout.js";
import { buildBrowserViewCloseTabNotification } from "./browserView/browserCloseTabNotification.js";
import { BrowserGuestManager } from "./browserView/browserGuestManager.js";
import {
  createChromeExtensionBrowserBridge,
  registerChromeExtensionIpcHandlers,
  syncChromeExtensionDirectory,
} from "./browserView/chromeExtension/index.js";
import { createElectronBrowserWebmRecorder } from "./browserView/electronBrowserWebmRecorder.js";
import { installBrowserRestoreBootstrapProtocol } from "./browserView/browserRestoreBootstrapProtocol.js";
import {
  createLocalMediaPreviewPathRegistry,
  installLocalMediaPreviewProtocol,
  registerLocalMediaPreviewScheme,
} from "./localMediaPreviewProtocol.js";
import { createDesktopBrowserScreenshotSurfaceCoordinator } from "./browserView/browserScreenshotSurfaceCoordinatorWiring.js";
import { EMBEDDED_BROWSER_PARTITION } from "./browserDataManager.js";
import { EmbeddedBrowserJavaScriptDialogController } from "./embeddedBrowserJavaScriptDialog.js";
import {
  browserOperationResetsResizeBaseline,
  resolveBrowserOperationTabId,
} from "./browserView/browserOperationIndicator.js";
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  MessageChannelMain,
  nativeImage,
  net,
  protocol,
  screen,
  session,
  shell,
  webContents,
} from "electron";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { hostname } from "node:os";
import { resolveEffectiveProxyConfig } from "@zcode/provider-node";
import {
  createCredentialService,
  createSettingService,
  createTelemetryCore,
  createTelemetryMarketingParamsLoader,
  createTelemetryUserIdLoader,
  createTelemetryAuthorizationLoader,
  buildRuntimeProcessEnvPatch,
  captureLoginShellEnvSnapshot,
  getAppConfigDir,
  getConversationWorkspaceDir,
  getDataBaseDir,
  getExportLogDir,
  getZCodeDataRootDir,
  normalizeRuntimeProcessEnv,
  setDataBaseDir,
  migrateApplicationStorage,
  resolveDefaultZCodeAgentCommand,
  startupStorage,
} from "@zcode/services/node";
import {
  desktopMenuMessageIds,
  dataBaseDirRecoveryRequestSchema,
  type HostQuitBlocker,
  type HostDataBaseDirUpdateResult,
  type Locale,
  type AppSettings,
  type appSettingsPatchSchema,
  type DesktopWallpaperSettings,
  PlatformChannels,
  ZCODE_ENV,
  ZCODE_PRODUCT_FLAVOR,
  ZCODE_AUTO_UPDATE_ENABLED,
  DEFAULT_ZCODE_ENDPOINT_ORIGIN,
  DEFAULT_LOCALE,
  toZhOrEnLocale,
  TEST_ZCODE_ENDPOINT_ORIGIN,
  ZCODE_VERSION,
  buildZCodeEndpointUrls,
  resolveWebRemoteControlRelayWsUrl,
  resolveZCodeEndpointOrigin,
  shouldEnableE2ETestBridge,
  type UpdateStatePayload,
  type TelemetryEventPayload,
  HostMessageTypes,
  HostResponseTypes,
  InternalChannels,
  CUA_DRIVER_CONTROL_PIPE_ENV,
  CUA_MCP_TOKEN_ENV,
  CUA_MCP_URL_ENV,
  CUA_SHORTCUT_DEFAULTS,
  cuaToolIdSchema,
  type CuaToolId,
  type CuaToolInstallProgress,
  type MiniWindowSelectSessionPayload,
} from "@zcode/shared";
import { logger, webRemoteControlRelayLogger, flushLocalTtftLogs } from "./logger.js";
import {
  createMiniSkydiveProcessManager,
  type MiniSkydiveProcessManager,
  type MiniSkydiveRuntimeConfigSnapshot,
} from "./miniSkydiveProcessManager.js";
import {
  createMiniSkydiveFeedbackBarController,
  type MiniSkydiveFeedbackBarController,
} from "./miniSkydiveFeedbackBar.js";
import { createMiniSkydiveHostAttachmentBridge } from "./miniSkydiveHostBridge.js";
import { MINI_SKYDIVE_CONTROL_TOKEN_ENV, MINI_SKYDIVE_CONTROL_URL_ENV } from "@zcode/shared";
import {
  createCuaDriverProcessManager,
  type CuaDriverProcessManager,
} from "./cuaDriverProcessManager.js";
import { createCuaMcpBridge, type CuaMcpBridge } from "./cuaMcpBridge.js";
import {
  createCuaToolInstaller,
  resolveInstalledLocalSenseVoiceRuntime,
  type CuaToolInstaller,
} from "./cuaToolInstaller.js";
import {
  createLocalSenseVoiceProcessManager,
  LocalSenseVoiceError,
  type LocalSenseVoiceProcessManager,
} from "./localSenseVoiceProcessManager.js";
import {
  buildSherpaOnnxOfflineServerArgs,
  createLocalSenseVoiceWsBridge,
  type LocalSenseVoiceBackendTarget,
} from "./localSenseVoiceBridge.js";
import { markMainLaunchAppReady } from "./desktopLaunchMarks.js";
import { createCuaPipFocusRouter, resolveCuaPipWindowKey } from "./cuaPipFocusRouter.js";
import { createDesktopTelemetryFetch } from "./desktopTelemetryFetch.js";
import {
  acknowledgePostUpdateReleaseNotes,
  getAutoUpdaterState,
  hydratePendingPostUpdateReleaseNotes,
  initAutoUpdater,
  onAutoUpdaterStateChanged,
  refreshAutoUpdaterReleaseChannel,
  resolveUpdateFeedSourceFromStartupConfig,
  syncAutoUpdaterStateToWindow,
  syncPostUpdateReleaseNotesToWindow,
  syncReadyUpdateToWindow,
} from "./autoUpdater.js";
import { BroadcastHub } from "./broadcastHub.js";
import { TaskRealtimeBus } from "./taskRealtimeBus.js";
import { createAppLaunchGate } from "./appLaunchGate.js";
import { createAppLaunchCoordinator } from "./appLaunchCoordinator.js";
import { createAppTelemetryRuntime } from "./appTelemetryRuntime.js";
import { createRendererActionTraceBroker } from "./rendererActionTraceBroker.js";
import { createRendererActionTraceExporter } from "./rendererActionTraceExporter.js";
import { registerRendererActionTraceIpc } from "./rendererActionTraceIpc.js";
import { createRendererActionTraceRollout } from "./rendererActionTraceRollout.js";
import {
  resolveAppShutdownPolicy,
  selectAppShutdownPolicy,
  type AppShutdownKind,
} from "./appShutdownPolicy.js";
import { createPrimaryWindowCoordinator } from "./primaryWindowCoordinator.js";
import { createTempTextAttachment } from "./tempTextAttachment.js";
import { flushMainE2ECoverage } from "./e2eCoverage.js";
import { resolveStartupWindowBootstrap, type StartupWindowBootstrap } from "./startupWorkspace.js";
import {
  createStartupDeepLinkConsumptionGate,
  type ExplicitStartupWorkspaceRequest,
  resolveExplicitStartupWorkspaceBootstrap,
} from "./startupWorkspaceDeepLinkGate.js";
import { createWebRemoteControlManager } from "./webRemoteControlManager.js";
import { readBootstrapApplicationLocale } from "./desktopApplicationLocaleBootstrap.js";
import {
  resolveBootstrapSettingsFile,
  resolveResolvedDataBaseDir,
} from "./desktopDataBaseDirBootstrap.js";
import {
  createMobileLogSink,
  createWebRemoteControlDeviceStorage,
  pullAndExportMobileLogs,
  runWebRemoteControlActionInRenderer,
  type MobileLogSink,
} from "#src/main/web-remote-relay/index.js";
import { createWebRemoteControlFeatureGate } from "./webRemoteControlFeatureGate.js";
import { reconnectWebRemoteControlWorkspaceInRenderer } from "./webRemoteControlRendererReconnect.js";
import { sendWebRemoteControlStatusChangedToWindow } from "./webRemoteControlStatusEvents.js";
import {
  executeDesktopCommand,
  showRendererCrashDialog,
} from "@desktop/main/desktopCommandHandlers.js";
import { clampDesktopZoomLevel, resolveDesktopZoomLevelFromFactor } from "./desktopZoom.js";
import {
  getDesktopMenuLabel as getDesktopMenuLabelByLocale,
  rebuildApplicationMenu,
  resolveSystemApplicationLocale,
  updateZCodeStdioTapDevMenuState,
} from "./desktopApplicationMenu.js";
import {
  applyAppIcon,
  getWindowOverlayTheme,
  guardWindowNavigation,
} from "./desktopWindowChrome.js";
import {
  buildWindowsTitleBarOverlayColors,
  registerWindowsTitleBarOverlay,
} from "./desktopWindowButtonPosition.js";
import { resolveWindowsAppUserModelIdForFlavor } from "../../scripts/desktop-product-identity.mjs";
import type { DesktopWindowSize } from "./desktopWindowSize.js";
import { maybeWarnArchitectureMismatch } from "./desktopArchitectureGuard.js";
import { maybeBlockStartupForForceUpdate } from "./forceUpdateGuard.js";
import { createDesktopTray, updateWindowsDesktopTrayMenu } from "./desktopTray.js";
import {
  createCloseToTrayCapabilityMonitor,
  resolveCloseToTrayBootstrapValue,
  resolveCloseToTrayRuntimeValue,
  resolveCloseToTraySupported,
} from "./desktopTraySupport.js";
import { createWindowsCuaOperationIndicator } from "./windowsCuaOperationIndicator.js";
import {
  createScreenInkOverlayController,
  setRevealMiniWindowForBackgroundReplyHandler,
  type ScreenInkOverlayController,
} from "./screenInkOverlay.js";
import { isWindowsWindowFullyOccluded } from "./windows-occlusion/index.js";
import {
  createMiniWindowAttachToHost,
  createSettingServiceMiniWindowPersistence,
  createZCodeMiniWindowController,
  resolveMiniWindowRendererTarget,
  type MiniWindowGlobalShortcutPort,
  type MiniWindowRendererTarget,
  type MiniWindowScreenAdapter,
  type MiniWindowWindowLike,
  type ZCodeMiniWindowController,
} from "./zcodeMiniWindow.js";
import {
  createMiniWindowExpandToMainHandler,
  createMiniWindowRevealHandler,
  registerMiniWindowIpc,
  shouldCloseMiniWindowOnMainWindowClosed,
} from "./zcodeMiniWindowIpc.js";
import {
  configureDockMenu,
  createWindow,
  focusWorkspaceInExistingWindow,
  showCurrentWindowFromDock,
  syncApplicationUnreadBadge,
  handleDesktopWindowCloseRequest,
} from "./desktopWindowLifecycle.js";
import { resolveZCodeBuiltinProviderConfigFilePath } from "./desktopProviderConfig.js";
import {
  getCredentialsDir,
  isDockerDaemonAvailable,
  listSSHConfigAliases,
  listAvailableDockerContainers,
  listAvailableWSLDistros,
  loadHostProcessEnvFromLocalFiles,
  resolveBundledGlmBinaryPath,
  resolveRemoteAssetDirs,
  resolveZCodeEndpointEnvBaseOrigin,
  desktopRuntimeEnv,
  resolvePreinstalledEntryShimPath,
  runtimeApplicationName,
  runtimeHomePath,
  runtimeSessionDataPath,
  runtimeUserDataPath,
  shouldUseElectronDefaultUserDataPath,
} from "./desktopRuntimeEnv.js";
import {
  disposeHostProcess,
  disposeHostProcessAndWait,
  listDisposingHostProcesses,
  loadWindow,
  spawnHostProcess,
} from "./desktopHostProcess.js";
import { spawnCronScheduler, type CronSchedulerHandle } from "./desktopCronScheduler.js";
import { createExtensionHostSupervisor } from "#src/main/extensionHostSupervisor.js";
import {
  clearOAuthRoutesForWindow,
  handleDeepLink,
  handleOpenAttachmentPaths,
  handleOpenWorkspacePath,
  registerDeepLinkProtocol,
  resolveExternalWorkspaceOpenDialogCopy,
} from "./desktopOAuthDeepLink.js";
import { handleSecondInstanceWorkspaceRequest } from "./desktopSecondInstanceDeepLink.js";
import { installFinderOpenFolderWorkflow } from "./desktopFinderOpenFolderWorkflow.js";
import { installWindowsOpenFolderContextMenu } from "./desktopWindowsOpenFolderContextMenu.js";
import {
  createDeepLinkSingleInstanceData,
  extractWorkspaceOpenPath,
  extractDeepLinkUrlFromArgs,
  extractOpenAttachmentPathsFromArgs,
  extractOpenAttachmentPathsFromSingleInstanceData,
  extractOpenWorkspacePathFromArgs,
  isWorkspaceOpenUrl,
} from "./desktopDeepLinkUrl.js";
import { createRemoteWorkspaceSessionManager } from "./desktopRemoteSessions.js";
import {
  reportRemoteConnectionStateChangedToArms,
  reportRemoteDisconnectToArms,
  stopRemoteUsageArmsPeriodicSampling,
} from "./desktopRemoteUsageArmsTelemetry.js";
import { resolveCanonicalWslTarget } from "./desktopWslTargetResolver.js";
import {
  listRegisteredHostAgentProcessIds,
  setBrowserUseGuestWebContentsIdsProvider,
} from "./resourceManagerWindow.js";
import { createWebRemoteControlSharedHostAttachments } from "./webRemoteControlSharedHostAttachments.js";
import { createDesktopHelpConfigReader } from "./desktopHelpConfig.js";
import { registerPlatformIpcHandlers } from "./desktopMainIpcPlatform.js";
import {
  DESKTOP_WALLPAPER_PRIVILEGED_SCHEME,
  getDesktopWallpaperStoreDir,
  installDesktopWallpaperProtocol,
  registerDesktopWallpaperIpc,
} from "./desktop-wallpaper/index.js";
import { createExecutableFileOpenConfirmer } from "@desktop/main/file-open-apps/index.js";
import { registerAppControlNavigationIpc } from "#src/app-control-navigation/main.js";
import {
  loadCliMcpFromUserDirectory,
  migrateLegacyCommonMcp,
  saveCliMcpToUserDirectory,
} from "./mcpUserDirectory/index.js";
import { registerRemoteIpcHandlers } from "./desktopMainIpcRemote.js";
import {
  configureDesktopStabilityTelemetry,
  getStabilityLifecycleScene,
  notifyStabilityAppExit,
  notifyStabilityLifecycle,
  reportAgentProcessExitToArms,
  reportAgentProcessReadyToArms,
  reportAgentProcessStartToArms,
  reportAgentProcessSpawnErrorToArms,
  reportAgentProcessExceptionToArms,
  registerDesktopStabilityMonitors,
  registerStabilityMainWindow,
  scheduleReportPerfAppStartAfterMainViewReady,
} from "./desktopStabilityTelemetry.js";
import {
  configureDesktopResourceTelemetry,
  registerDesktopResourceTelemetry,
  resolveResourceUsageScene,
  stopDesktopResourceTelemetry,
} from "./desktopResourceTelemetry.js";
import { registerRendererHeapSampleIpc } from "./processResourceRendererHeapSource.js";
import {
  registerDesktopZCodeDataSizeTelemetry,
  stopDesktopZCodeDataSizeTelemetry,
} from "./desktopZCodeDataSizeTelemetry.js";
import { configureDesktopMcpTelemetry, reportMcpTelemetryToArms } from "./desktopMcpTelemetry.js";
import {
  configureDesktopNetworkTelemetry,
  registerDesktopNetworkTelemetry,
  stopDesktopNetworkTelemetry,
} from "./desktopNetworkTelemetry.js";
import { applyDesktopChromiumNetworkPolicies } from "./desktopNetworkPolicy.js";
import { applyEmbeddedBrowserPermissionPolicy } from "./embeddedBrowserPermissionPolicy.js";
import { createEmbeddedBrowserSitePermissionStore } from "./embeddedBrowserSitePermissionStore.js";
import {
  createEmbeddedBrowserPermissionUiBridge,
  setActiveEmbeddedBrowserPermissionUiBridge,
} from "./embeddedBrowserPermissionUiBridge.js";
import { mapZCodeEnvToArmsRumEnv } from "@zcode/shared";
import type { BrowserCommand, DesktopFloatingOverlayVisibility } from "@zcode/shared";
import {
  findWindowsProcessesReferencingResourceMarkers,
  probeWindowsPackagedResourceWritable,
  resolveWindowsPackagedResourceLockMarkers,
  runWindowsUpdateProcessCleanup,
  snapshotWindowsPackagedResources,
  WINDOWS_UPDATE_LOCK_RELEASE_GRACE_MS,
} from "./windowsInstallResourceLocks.js";
import { mainMemoryDiagnosticsRegistry } from "./mainMemoryDiagnostics.js";
import {
  GEN_UI_IFRAME_PRIVILEGED_SCHEME,
  PLUGIN_SANDBOX_PRIVILEGED_SCHEME,
  getGenUiIframeHost,
  getGenUiInspector,
  getPluginSandboxHost,
  installGenUiIframeHost,
  installPluginSandboxHost,
} from "./pluginSandbox/index.js";
import {
  enablePrivateFileKeyFallback,
  observeCredentialKeyFailures,
} from "@zcode/shared/credential-security";

// 修复原因：3.18.2 Windows 用户 Credential Manager 已满时 CredWrite 失败，日志只有统一的
// “System credential storage is unavailable”，分不清模块加载、系统库读写还是文件层，
// 排查需要多轮用户侧探针。Main 是系统库唯一 owner，在首次访问凭据前注册观察者：
// 每次密钥加载失败记录一条受控诊断（阶段 + 错误码），不含密钥、路径或原生错误正文。
observeCredentialKeyFailures((diagnostic) =>
  logger.warn("[credential] 系统凭据库密钥加载失败", diagnostic),
);

// Bug 原因：系统凭据库可能不可用——Linux 没有 Secret Service 或 keyring 未解锁、Windows
// Credential Manager 已满、macOS 授权框被拒绝或登录钥匙串被锁。Main 取不到系统密钥时失败缓存到
// 进程退出，登录永远保存失败；已绑定系统库的目录丢失密钥后，用户手动删除凭据前一直无法登录。
// 修复：Main 在首次访问凭据前开启（全平台）：未绑定来源的目录回退到私有文件密钥；已绑定来源且
// 密钥确定拿不到时，后台备份并清空凭据库、解除绑定，用户重新登录即可。界面不提示，只记日志。
// Host/内置 CLI 经凭据桥跟随 Main；独立 CLI、Server 不开启。
const fallbackEnabled = enablePrivateFileKeyFallback({
  onFallback: (diagnostic) =>
    logger.warn("[credential] 系统凭据库不可用，已改用私有文件密钥", {
      ...diagnostic,
      platform: process.platform,
    }),
  onReset: ({ status, ...event }) => {
    const detail = { ...event, platform: process.platform };
    if (status === "reset")
      logger.info("[credential] 凭据密钥不可用，已备份并重置凭据存储", detail);
    else if (status === "failed") logger.warn("[credential] 凭据存储自动重置失败", detail);
    else logger.info("[credential] 凭据存储自动重置已放弃（锁内复核不再满足）", detail);
  },
});
if (!fallbackEnabled) {
  logger.warn("[credential] 凭据已在回退开启前被访问，本次进程保持系统凭据库规则");
}

registerLocalMediaPreviewScheme(protocol, [
  DESKTOP_WALLPAPER_PRIVILEGED_SCHEME,
  PLUGIN_SANDBOX_PRIVILEGED_SCHEME,
  GEN_UI_IFRAME_PRIVILEGED_SCHEME,
  BROWSER_LOCAL_PREVIEW_PRIVILEGES,
]);
const localMediaPreviewPathRegistry = createLocalMediaPreviewPathRegistry();

// e2e 由 Chromedriver 管理远程调试端口；如果这里继续固定到 9229，
// 会和开发态已打开的 ZCode Dev 抢端口，导致 WebDriver session 创建前白屏超时。
// 仅本地开发运行默认开启远程调试端口，并允许 e2e 通过环境变量交给 Chromedriver 接管。
if (!app.isPackaged && process.env.ZCODE_DISABLE_FIXED_REMOTE_DEBUGGING_PORT !== "1") {
  app.commandLine.appendSwitch("remote-debugging-port", "9229");
}

app.setName(runtimeApplicationName);
if (runtimeHomePath) {
  app.setPath("home", runtimeHomePath);
}
if (!shouldUseElectronDefaultUserDataPath) {
  if (!runtimeUserDataPath || !runtimeSessionDataPath) {
    throw new Error(
      "Desktop runtime data paths are required when Electron default userData is disabled",
    );
  }
  app.setPath("userData", runtimeUserDataPath);
  app.setPath("sessionData", runtimeSessionDataPath);
}
process.title = runtimeApplicationName;

process.on("unhandledRejection", (reason) => {
  logger.error("unhandledRejection:", reason);
});

const iconPath =
  process.platform === "win32"
    ? // Windows 窗口图标直接使用多分辨率 .ico，避免 1024 PNG 在任务栏/标题栏被缩放出模糊边缘。
      app.isPackaged
      ? join(process.resourcesPath, "tray_icon.ico")
      : join(import.meta.dirname, "../../build/icon.ico")
    : app.isPackaged
      ? join(process.resourcesPath, "icon.png")
      : join(import.meta.dirname, "../../build/icon.png");
const linuxDesktopIntegrationIconPath =
  process.platform === "linux"
    ? app.isPackaged
      ? join(process.resourcesPath, "icon_512x512.png")
      : join(import.meta.dirname, "../../build/icons/512x512.png")
    : iconPath;
// 冷启动竞态修复：初值取 setting.json 里持久化的界面语言（同步读取），而不是 DEFAULT_LOCALE。
// 以前要等 whenReady 异步读完设置才赋值，这之前发出的请求（远控 notification/status、遥测等）
// 都带 X-Client-Language=zh-CN。首次启动没有设置文件时，在 app ready 后按系统语言确定。
const bootstrapApplicationLocale = readBootstrapApplicationLocale();
let currentApplicationLocale: Locale = bootstrapApplicationLocale ?? DEFAULT_LOCALE;
// 界面语言是否已确定（持久化设置 / 系统语言 / renderer 推送三者之一）。未确定前，
// 可选带语言头的请求一律不带 X-Client-Language，不能拿 DEFAULT_LOCALE 冒充用户语言。
let applicationLocaleResolved = bootstrapApplicationLocale !== undefined;
/**
 * Agent 回复语言的实时值（docs/i18n/agent-reply-language.md）。每个窗口有自己的 Local Host，
 * 所以由 Main 持有、写盘后推送给所有 Host；Host 只认 InitLocal 初值与 reply-language-changed。
 * 启动时在 spawn 任何 Host 之前从 setting.json 读初值。
 */
let currentReplyLanguage: string | null = null;
function resolveKnownApplicationLocale(): Locale | undefined {
  return applicationLocaleResolved ? currentApplicationLocale : undefined;
}
let closeToTrayOnWindows = true;
// CR-01：托盘实例创建结果（模块级，关窗分支读取）。DBus 能力探测通过不等于 Electron
// Tray 创建成功；隐藏窗口前必须确认最终用户入口真实存在，否则隐藏即失联。
let desktopTrayReady = false;
// 关闭驻留托盘能力 monitor（spec：docs/desktop/linux-close-to-tray.md）。
// Linux 关窗分支是同步回调，只能读缓存；启动后首次探测完成前按"不可用"安全默认。
const closeToTrayCapabilityMonitor = createCloseToTrayCapabilityMonitor({
  platform: process.platform,
});
// keep-awake：全局开关 keepAwakeWhileRunning。打开后主进程持有
// powerSaveBlocker("prevent-app-suspension")，阻止系统闲置休眠（防不了合盖/手动睡眠）。
// 不再绑定闲时任务活跃计数——设置页「常规」与 Automations 入口镜像同一配置。
let keepAwakeWhileRunning = false;
let powerSaveBlockerId: number | null = null;
function reconcileKeepAwakeBlocker(): void {
  const shouldBlock = keepAwakeWhileRunning;
  if (shouldBlock && powerSaveBlockerId === null) {
    powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    logger.info(`[keep-awake] powerSaveBlocker started id=${powerSaveBlockerId}`);
  } else if (!shouldBlock && powerSaveBlockerId !== null) {
    try {
      powerSaveBlocker.stop(powerSaveBlockerId);
    } catch {
      // 忽略：id 可能已失效。
    }
    logger.info(`[keep-awake] powerSaveBlocker stopped id=${powerSaveBlockerId}`);
    powerSaveBlockerId = null;
  }
}

const embeddedBrowserDialogController = new EmbeddedBrowserJavaScriptDialogController({
  iconPath,
  getLocale: () => currentApplicationLocale,
  logger,
});
ipcMain.on(PlatformChannels.EmbeddedBrowserJavaScriptDialog, (event, payload: unknown) => {
  event.returnValue = embeddedBrowserDialogController.handleDialogRequest(
    event.sender.id,
    event.senderFrame?.url ?? "",
    payload,
  );
});
// browser-use CDP-on-guest pivot：main 进程按 key 管理 `<webview>` guest 的
// webContents + CDP，为 executor 提供 ControlledView。所有 execute/attach 出口都走这里。
// BrowserGuestManager 虽是 main singleton，但 tab owner 带 window/workspace/session/generation；
// create/close 只投递到 owner window，禁止旧的全窗口广播造成跨窗口 attach。
const browserScreenshotSurfaceCoordinator = createDesktopBrowserScreenshotSurfaceCoordinator({
  fromId: (windowId) => BrowserWindow.fromId(windowId),
  fromWebContentsId: (webContentsId) => webContents.fromId(webContentsId) ?? null,
  log: (message) => logger.debug(message),
  warn: (message) => logger.warn(message),
});
/** 高分辨率截图降采样到 CSS 像素；内置浏览器与 Chrome 扩展 backend 共用同一个宿主图像引擎实现。 */
function resizeBrowserScreenshotToCssPixels(
  base64Png: string,
  target: { width: number; height: number },
): string | undefined {
  const source = nativeImage.createFromBuffer(Buffer.from(base64Png, "base64"));
  if (source.isEmpty()) return undefined;
  const resized = source.resize({
    width: target.width,
    height: target.height,
    quality: "best",
  });
  if (resized.isEmpty()) return undefined;
  return resized.toPNG().toString("base64");
}

const browserGuestManager = new BrowserGuestManager(
  (msg) => logger.debug(msg),
  undefined,
  (tabId, owner) => {
    const win = owner ? BrowserWindow.fromId(owner.windowId) : null;
    if (win && !win.isDestroyed()) {
      win.webContents.send(
        PlatformChannels.BrowserViewCloseTab,
        buildBrowserViewCloseTabNotification(tabId, owner),
      );
    }
  },
  (tabId, owner, options) => {
    const win = BrowserWindow.fromId(owner.windowId);
    if (win && !win.isDestroyed()) {
      win.webContents.send(PlatformChannels.BrowserViewReady, {
        workspaceKey: owner.workspaceKey,
        ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
        sessionId: owner.sessionId,
        tabId,
        browserId: owner.browserId,
        browserGeneration: owner.browserGeneration,
        reveal: options?.reveal ?? true,
      });
    }
  },
  (visible, owner, tabId) => {
    const win = BrowserWindow.fromId(owner.windowId);
    if (win && !win.isDestroyed()) {
      win.webContents.send(PlatformChannels.BrowserViewVisibility, {
        visible,
        workspaceKey: owner.workspaceKey,
        remoteSessionId: owner.remoteSessionId,
        sessionId: owner.sessionId,
        ...(tabId ? { tabId } : {}),
        browserId: owner.browserId,
        browserGeneration: owner.browserGeneration,
      });
    }
  },
  (viewport, owner, tabId) => {
    const win = BrowserWindow.fromId(owner.windowId);
    if (win && !win.isDestroyed()) {
      win.webContents.send(PlatformChannels.BrowserViewViewportChanged, {
        workspaceKey: owner.workspaceKey,
        ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
        sessionId: owner.sessionId,
        tabId,
        browserId: owner.browserId,
        browserGeneration: owner.browserGeneration,
        viewport,
      });
    }
  },
  resizeBrowserScreenshotToCssPixels,
  browserScreenshotSurfaceCoordinator,
  {
    // Browser shell/pageState 不跨进程恢复，以保持“完整退出即清空”的语义，
    // 并避免恢复的 shell 与新 webview 重复 attach。因此不注入 recoveryStore；
    // 进程内 residency 事件仍保留给现有 IPC 兼容层。
    onSuspendTabRequested: (payload) => {
      const tabOwner = browserGuestManager.getTabOwner(payload.tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewSuspend, payload);
      }
    },
    onRestoreTabRequested: (payload) => {
      const tabOwner = browserGuestManager.getTabOwner(payload.tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewRestore, payload);
      }
    },
    onResidencyChanged: (payload) => {
      const tabOwner = browserGuestManager.getTabOwner(payload.tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewRestore, payload);
      }
    },
    onRecoveryOrphanCloseRequested: ({ tabId, reason }) => {
      const tabOwner = browserGuestManager.getTabOwner(tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewCloseTab, {
          tabId,
          reason,
        });
      }
    },
    warn: (message) => logger.warn(message),
    recording: {
      createRecorder: (input) =>
        createElectronBrowserWebmRecorder(input, (message) => logger.debug(message)),
    },
  },
  // 隐藏窗口截图的透明 presentation：capture 期间 showInactive + opacity 0 主动要帧。
  (windowId) => BrowserWindow.fromId(windowId),
);
setBrowserUseGuestWebContentsIdsProvider(() => browserGuestManager.listGuestWebContentsIds());

// Chrome 扩展 backend：用户 Chrome 里的「ZCode 浏览器连接器」经 127.0.0.1 WebSocket 连进来，
// 与内置浏览器并列出现在 browser discovery 中。会话与 tab 归属只在 bridge 内维护（唯一事实源）。
const chromeExtensionBrowserBridge = createChromeExtensionBrowserBridge({
  appName: app.getName(),
  logger: {
    info: (message) => logger.info(message),
    warn: (message) => logger.warn(message),
    debug: (message) => logger.debug(message),
  },
  resizeScreenshotToCssPixels: resizeBrowserScreenshotToCssPixels,
});
chromeExtensionBrowserBridge.onDescriptorsChanged(() => {
  const browsers = chromeExtensionBrowserBridge.descriptors();
  for (const child of windowHostProcessMap.values()) {
    child.postMessage({ type: HostMessageTypes.BrowserExtensionBackendsChanged, browsers });
  }
});

// browser-use：带诊断日志地执行 browser 命令（两处 spawnHostProcess wiring 共用）。
// 打入口/出口便于定位卡点（如 navigate loadURL 挂起、CDP 报错等）。
// CDP-on-guest pivot：execute 走 browserGuestManager（不再传 win —— guest 已由 attachGuest 关联）。
async function runBrowserCommandOnView(params: {
  win: BrowserWindow;
  requestId: string;
  browserId?: string;
  browserGeneration?: number;
  controlScopeId?: string;
  sessionId: string;
  turnId?: string;
  workspaceKey?: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  clientMode?: "desktop-continuous" | "web-remote-replayable";
  sessionContext?: "live" | "cached";
  command: unknown;
}): Promise<{ ok: boolean; [k: string]: unknown }> {
  if (chromeExtensionBrowserBridge.ownsBrowserId(params.browserId)) {
    // Chrome 扩展 tab 不属于任何 ZCode 窗口：不点亮内置浏览器操作图标，也不接管内置浏览器弹窗。
    // command 已由 hostBrowserExecuteRequestResponseSchema 在 IPC 边界校验。
    return await chromeExtensionBrowserBridge.execute(
      {
        requestId: params.requestId,
        browserId: params.browserId ?? "",
        browserGeneration: params.browserGeneration ?? 0,
        sessionId: params.sessionId,
        ...(params.turnId ? { turnId: params.turnId } : {}),
        workspaceKey:
          params.workspaceIdentity?.trim() ||
          params.workspaceKey ||
          params.workspacePath ||
          params.sessionId,
        ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
      },
      params.command as BrowserCommand,
    );
  }
  const endDialogAutomation = embeddedBrowserDialogController.beginAutomation(params.win.id);
  const command = params.command as { method?: string; tabId?: unknown } | null;
  const method = command?.method ?? "?";
  const workspaceKey =
    params.workspaceIdentity?.trim() ||
    params.workspaceKey ||
    params.workspacePath ||
    params.sessionId;
  const requestedTabId = resolveBrowserOperationTabId(command);
  const resetsResizeBaseline = browserOperationResetsResizeBaseline(command);
  const sendOperation = (tabId: string) => {
    if (params.win.isDestroyed()) return;
    params.win.webContents.send(PlatformChannels.BrowserViewOperation, {
      workspaceKey,
      ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
      sessionId: params.sessionId,
      tabId,
      browserId: params.browserId ?? "legacy-iab",
      browserGeneration: params.browserGeneration ?? 0,
      resetsResizeBaseline,
    });
  };
  // 交互说明：绝大多数 Tab API 都显式携带 tabId，可在命令真正执行前亮起操作图标；
  // newTab / default-tab 兼容调用要等 manager 返回真实 meta.tabId 后再补发，避免猜 tab identity。
  if (requestedTabId) sendOperation(requestedTabId);
  logger.debug(
    `[browser-use] execute start browserId=${params.browserId ?? "legacy-iab"} sessionId=${params.sessionId} method=${method}`,
  );
  try {
    const result = await browserGuestManager.execute(
      {
        requestId: params.requestId,
        controlScopeId: params.controlScopeId,
        browserId: params.browserId ?? "legacy-iab",
        browserGeneration: params.browserGeneration ?? 0,
        windowId: params.win.id,
        workspaceKey,
        sessionId: params.sessionId,
        ...(params.turnId ? { turnId: params.turnId } : {}),
        ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
        clientMode: params.clientMode ?? "desktop-continuous",
      },
      params.command as Parameters<typeof browserGuestManager.execute>[1],
    );
    logger.debug(
      `[browser-use] execute done sessionId=${params.sessionId} method=${method} ok=${result.ok} elapsedMs=${(result as { elapsedMs?: number }).elapsedMs ?? "?"}`,
    );
    if (!requestedTabId) {
      const resolvedTabId = resolveBrowserOperationTabId(command, result);
      if (resolvedTabId) sendOperation(resolvedTabId);
    }
    return result;
  } catch (error) {
    logger.error(
      `[browser-use] execute threw sessionId=${params.sessionId} method=${method}:`,
      error,
    );
    throw error;
  } finally {
    endDialogAutomation();
  }
}
let currentDesktopZoomLevel = 0;
let currentDesktopWindowSize: DesktopWindowSize | undefined;
// 桌面壁纸启动快照：setting.json 的投影，只用于新窗口首屏预取；权威值仍由 renderer 读设置。
let currentDesktopWallpaper: DesktopWallpaperSettings | null = null;
const preloadPath = join(import.meta.dirname, "../preload/index.cjs");
const settingsFile = resolveBootstrapSettingsFile();
let activeAppShutdownPolicy = resolveAppShutdownPolicy("normal", process.platform);
let activeAppShutdownKind: AppShutdownKind | null = null;
const WINDOWS_AGENT_FORCE_KILL_TIMEOUT_MS = 2_000;

const broadcastHub = new BroadcastHub();
const taskRealtimeBus = new TaskRealtimeBus({ logger });
// 内存诊断计数器：desktopResourceTelemetry 每 60s collect
// 一次写主日志。will-download 监听数用于观察关窗后 defaultSession 是否残留监听。
mainMemoryDiagnosticsRegistry.register("taskBus", () => taskRealtimeBus.collectMemoryDiagnostics());
mainMemoryDiagnosticsRegistry.register("broadcast", () => broadcastHub.collectMemoryDiagnostics());
mainMemoryDiagnosticsRegistry.register("guest", () =>
  browserGuestManager.collectMemoryDiagnostics(),
);
mainMemoryDiagnosticsRegistry.register("app", () => ({
  windows: BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed()).length,
  willDownloadListeners: session.defaultSession.listenerCount("will-download"),
}));
const hostProcessLocalEnv = loadHostProcessEnvFromLocalFiles();
interface RuntimeProcessEnvPreparation {
  patchPromise: Promise<Record<string, string>>;
  fallbackPatch: Record<string, string>;
}

let runtimeProcessEnvPrewarmSequence = 0;
function createRuntimeProcessEnvPreparation(): RuntimeProcessEnvPreparation {
  const prewarmId = ++runtimeProcessEnvPrewarmSequence;
  const startedAt = Date.now();
  // Windows process.env 保留 Path 的原始大小写，展开到普通对象后不再大小写不敏感。
  // dotenv 先合并、真实进程环境后合并，再统一成唯一 PATH，保持旧 Host 继承的优先级语义。
  const baseEnv = normalizeRuntimeProcessEnv(
    {
      ...hostProcessLocalEnv,
      ...process.env,
    },
    process.platform,
  );
  const fallbackPatch = buildRuntimeProcessEnvPatch(baseEnv, null, {
    platform: process.platform,
  });
  const patchPromise = captureLoginShellEnvSnapshot({
    baseEnv,
    platform: process.platform,
  }).then(
    (snapshot) => {
      const patch = buildRuntimeProcessEnvPatch(baseEnv, snapshot, {
        platform: process.platform,
      });
      if (process.platform !== "win32" && !snapshot) {
        logger.warn(
          `[startup] login shell env unavailable id=${prewarmId}; using shell-free fallback after ${Date.now() - startedAt}ms`,
        );
        return patch;
      }
      logger.info(
        `[startup] runtime process env prepared asynchronously id=${prewarmId} in ${Date.now() - startedAt}ms`,
      );
      return patch;
    },
    (error) => {
      logger.warn(
        `[startup] runtime process env prewarm failed id=${prewarmId}; using shell-free fallback`,
        error,
      );
      return fallbackPatch;
    },
  );
  return { patchPromise, fallbackPatch };
}

// 首窗在 Main import 时就开始采集；后续窗口各自刷新，避免永久复用进程启动时的 shell snapshot。
let initialRuntimeProcessEnvPreparation: RuntimeProcessEnvPreparation | null =
  createRuntimeProcessEnvPreparation();
function takeRuntimeProcessEnvPreparation(): RuntimeProcessEnvPreparation {
  const initialPreparation = initialRuntimeProcessEnvPreparation;
  if (initialPreparation) {
    initialRuntimeProcessEnvPreparation = null;
    return initialPreparation;
  }
  return createRuntimeProcessEnvPreparation();
}
const forceQuitRef = { current: false };
const explicitQuitRef = { current: false };
let appQuitPreparationInFlight: Promise<void> | null = null;
let hasPreparedAppQuit = false;
const windowWorkspaceMap = new Map<number, Set<string>>();
const windowTaskRealtimeHostIdMap = new Map<number, string>();
const windowUnreadCountMap = new Map<number, number>();
const windowHostProcessMap = new Map<number, ElectronUtilityProcess>();
const closingWindows = new WeakSet<BrowserWindow>();
let quitConfirmationOpen = false;
let activeDataBaseDirMigration: {
  host: ElectronUtilityProcess;
  requestId: string;
  settle: (error?: Error) => void;
} | null = null;

function updateDataBaseDirForWindow(win: BrowserWindow, dataBaseDir: string | undefined) {
  if (forceQuitRef.current || quitConfirmationOpen || activeDataBaseDirMigration) {
    throw new Error("Data directory migration or shutdown is already in progress");
  }
  const host = windowHostProcessMap.get(win.webContents.id);
  if (!host?.pid || closingWindows.has(win) || listDisposingHostProcesses().includes(host)) {
    throw new Error("Data directory migration requires a live window Host");
  }

  return new Promise<void>((resolve, reject) => {
    const requestId = randomUUID();
    const windowId = win.webContents.id;
    const { port1, port2 } = new MessageChannelMain();
    const promptAbort = new AbortController();
    const closeConfirmation = () => {
      promptAbort.abort();
      port1.close();
    };
    const canConfirm = () =>
      activeDataBaseDirMigration?.requestId === requestId &&
      activeDataBaseDirMigration.host === host &&
      windowHostProcessMap.get(windowId) === host &&
      !win.isDestroyed() &&
      !closingWindows.has(win) &&
      !promptAbort.signal.aborted &&
      !forceQuitRef.current &&
      !quitConfirmationOpen;
    const onExit = () => settle(new Error("Window Host exited during data directory migration"));
    const settle = (error?: Error) => {
      if (activeDataBaseDirMigration?.requestId !== requestId) return;
      activeDataBaseDirMigration = null;
      host.off("exit", onExit);
      win.off("closed", closeConfirmation);
      closeConfirmation();
      logger.info(`[data-directory-migration] ${error ? "failed" : "completed"} (${requestId})`);
      if (error) reject(error);
      else resolve();
    };
    // Renderer 的保存状态不随窗口/Host 生命周期延续。先在 Main 同步登记，再向唯一 Host 发令；
    // 不因 Renderer 重载、隐藏或超时释放，只接受同一 Host 的对应结果或真实退出。
    activeDataBaseDirMigration = { host, requestId, settle };
    host.once("exit", onExit);
    win.once("closed", closeConfirmation);
    port1.once("message", ({ data }) => {
      const request = dataBaseDirRecoveryRequestSchema.safeParse(data);
      if (
        !canConfirm() ||
        !request.success ||
        request.data.requestId !== requestId ||
        request.data.dataBaseDir !== dataBaseDir
      ) {
        closeConfirmation();
        return;
      }
      const isZh = currentApplicationLocale === "zh-CN";
      void dialog
        .showMessageBox(win, {
          type: "warning",
          title: isZh ? "恢复数据存储路径" : "Recover data directory",
          message: isZh
            ? "目标任务库已损坏。要移开它并继续吗？"
            : "The target task database is corrupt. Move it aside and continue?",
          detail: isZh
            ? "原有任务库及其配套文件将保留在同一磁盘的恢复目录。迁移不会合并坏库中的数据。"
            : "The original database and its companion files will stay in a recovery folder on the same drive. Migration does not merge data from the corrupt database.",
          buttons: isZh
            ? ["移开坏库并继续", "取消"]
            : ["Move corrupt database and continue", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          signal: promptAbort.signal,
        })
        .then(({ response }) => {
          // 弹窗等待不改变迁移归属。旧窗口/Host 退出后，即便原生弹窗晚返回也不能授权。
          if (canConfirm())
            port1.postMessage({ requestId, dataBaseDir, confirmed: response === 0 });
          else closeConfirmation();
        })
        .catch((error) => {
          logger.warn(`[data-directory-migration] confirmation unavailable (${requestId})`, error);
          closeConfirmation();
        });
    });
    port1.start();
    logger.info(`[data-directory-migration] admitted (${requestId}), webContents=${windowId}`);
    try {
      host.postMessage({ type: HostMessageTypes.UpdateDataBaseDir, requestId, dataBaseDir }, [
        port2,
      ]);
    } catch {
      port2.close();
      settle(new Error("Could not request data directory migration from window Host"));
    }
  });
}

function onDataBaseDirUpdateResult(
  host: ElectronUtilityProcess,
  result: HostDataBaseDirUpdateResult,
) {
  const migration = activeDataBaseDirMigration;
  if (!migration || migration.host !== host || migration.requestId !== result.requestId) return;
  migration.settle(
    result.ok ? undefined : new Error(result.errorCode ?? "Data directory migration failed"),
  );
}

const cuaPipFocusRouter = createCuaPipFocusRouter({
  send: (windowId, event) => {
    windowHostProcessMap.get(windowId)?.postMessage({
      type: HostMessageTypes.CuaPipFocusChanged,
      event,
    });
  },
});
const hostRunningTaskCountMap = new Map<ElectronUtilityProcess, number>();
const hostQuitBlockersMap = new Map<ElectronUtilityProcess, HostQuitBlocker[]>();
const windowsCuaOperationIndicator = createWindowsCuaOperationIndicator({
  platform: process.platform,
  getLocale: () => currentApplicationLocale,
  logger,
});
// 工单 04 Track F：单屏用户画笔控制器在 getMainApplicationWindows 定义后实例化（避免函数声明引用时序问题）；
// 这里先用可空引用供 getApplicationWindowsExcludingCuaIndicator / syncImmediateAppSettings 等早期函数安全访问。
let screenInkOverlayControllerRef: ScreenInkOverlayController | null = null;
// 工单 05 Track H：后台小浮窗控制器（同样在 getMainApplicationWindows 定义后实例化）。
// 小浮窗不拥有独立 Host，仅作为主窗口 Host 的附加 attachment；这里用可空引用供早期函数安全访问。
let miniWindowControllerRef: ZCodeMiniWindowController | null = null;
let miniWindowBrowserWindow: BrowserWindow | null = null;
let miniWindowPendingSelectSession: MiniWindowSelectSessionPayload | null = null;
let miniWindowRevealTarget: import("@zcode/shared").ScreenInkTargetSession | null = null;
let miniWindowBoundMainWindowId: number | null = null;

// 常驻 cron scheduler 进程句柄；app ready 后拉起，退出前销毁。
let cronScheduler: CronSchedulerHandle | null = null;
let preinstalledToolsProcess: PreinstalledToolsProcessHandle | undefined;
// 全 App 唯一的扩展进程监管器（docs/plugins/extension-host.md §12.1）。
// 先于任何窗口创建，以便登记每个 Window Host；扩展进程在首个 Window Host 就绪时才拉起。
// 每次启动扩展进程前读一次设置页的网络出口（§18.1 H3）；读取发生在拉起时，晚于 mainSettingService 初始化。
async function resolveEffectiveMainNetworkOptions(signal?: AbortSignal): Promise<{
  httpProxy?: string;
  noProxy?: string;
  caCertPath?: string;
}> {
  const settings = await mainSettingService.get();
  // 统一代理优先级：Zeno 设置代理 > 环境变量 > Windows/macOS 系统代理 > 直连。
  const effective = await resolveEffectiveProxyConfig({
    configured: {
      httpProxy: settings.httpProxy,
      httpProxyNoProxy: settings.httpProxyNoProxy,
      httpProxyCaCertPath: settings.httpProxyCaCertPath,
    },
    signal,
  });
  return {
    httpProxy: effective.httpProxy,
    noProxy: effective.noProxy,
    caCertPath: effective.caCertPath,
  };
}

let extensionHostSupervisor: ReturnType<typeof createExtensionHostSupervisor> | null =
  createExtensionHostSupervisor({
    logger,
    readNetworkSettings: () => resolveEffectiveMainNetworkOptions(),
  });
// host → main 的定时任务派发结果，转交给 scheduler 结算。经模块变量转发以避免 spawn 顺序耦合。
function forwardCronRunResult(
  result: Parameters<CronSchedulerHandle["handleCronRunResult"]>[0],
): void {
  cronScheduler?.handleCronRunResult(result);
}
function forwardOffPeakRunResult(
  result: Parameters<CronSchedulerHandle["handleOffPeakRunResult"]>[0],
): void {
  cronScheduler?.handleOffPeakRunResult(result);
}
function wakeCronScheduler(automationId: string): void {
  cronScheduler?.wake(automationId);
}
function wakeOffPeakScheduler(offPeakTaskId?: string): void {
  // 复用同一条 scheduler-wake 通道（tick 同时覆盖 cron 与 off-peak 分支），仅日志标签区分。
  cronScheduler?.wake(`offpeak:${offPeakTaskId ?? "sync"}`);
}
// 选一个本地 host 执行派发：本期本地 workspace 由任一本地窗口 host 的 createTask 按 path 拉起/复用 agent。
function resolveCronDispatchHost(): ElectronUtilityProcess | null {
  const first = windowHostProcessMap.values().next();
  return first.done ? null : first.value;
}
const disposingHostProcessTimers = new WeakMap<
  ElectronUtilityProcess,
  ReturnType<typeof setTimeout>
>();
const webRemoteControlManagerRef = {
  current: null as ReturnType<typeof createWebRemoteControlManager> | null,
};
let updateStatusWindow: BrowserWindow | null = null;
const closingUpdateStatusWindows = new WeakSet<BrowserWindow>();
const UPDATE_STATUS_WINDOW_WIDTH = 512;
const UPDATE_STATUS_WINDOW_COMPACT_HEIGHT = 205;
const UPDATE_STATUS_WINDOW_PROGRESS_HEIGHT = 224;
const UPDATE_STATUS_WINDOW_READY_HEIGHT = UPDATE_STATUS_WINDOW_PROGRESS_HEIGHT - 54;
const UPDATE_STATUS_WINDOW_TRAFFIC_LIGHT_POSITION = { x: 10, y: 10 } as const;
const mainSettingService = createSettingService();
let cachedMiniSkydiveKeepAliveMinutes = 3;
let cachedMiniSkydiveProactiveWatch = false;
let cachedMiniSkydiveMicSource: "renderer" | "python" = "renderer";
let cachedMiniSkydiveRuntimeConfig: MiniSkydiveRuntimeConfigSnapshot = {
  proactiveScreenWatch: false,
  earlyActionOnPartial: true,
  slowBashEnabled: true,
  persistentDesktopMemory: true,
  virtualCursor: true,
  displayTarget: "auto",
  vadBackend: "energy",
  vadHangoverMs: 450,
  asrMode: "ws",
  asrLocalProfile: "sensevoice-small",
  ttsEnabled: false,
  ttsMode: "native",
};
let cachedMiniSkydiveSessionWsActive = false;
let cachedMiniSkydiveActiveTasks = 0;
let cachedMiniSkydiveBarGeometry: import("@zcode/shared").MiniSkydiveBarGeometry | undefined;
let miniSkydiveFeedbackBarRef: MiniSkydiveFeedbackBarController | null = null;
let miniSkydiveActiveTaskId: string | null = null;
let registeredMiniSkydiveShowShortcut: string | null = null;
let registeredMiniSkydiveToggleShortcut: string | null = null;
let registeredMiniSkydiveEscapeShortcut = false;
let cachedMiniSkydiveEnabled = false;
const isMiniSkydiveDesktopLocalAuthority = (): boolean =>
  (process.env.SERVICE_AUTHORITY_MODE?.trim() || "desktop-local") === "desktop-local";
/** 统一门控：只有 desktop-local 且 miniSkydiveEnabled && 已安装（.venv python 存在）才允许横栏/快捷键/Python。 */
const isMiniSkydiveActiveAllowed = (): boolean =>
  isMiniSkydiveDesktopLocalAuthority() &&
  cachedMiniSkydiveEnabled &&
  miniSkydiveProcessManager.getStatus().installed;

const miniSkydiveHostBridge = createMiniSkydiveHostAttachmentBridge({
  resolveHost: () => {
    const candidates = getMainApplicationWindows().filter((w) => !w.isDestroyed());
    const ordered = [
      ...candidates.filter((w) => w.isFocused()),
      ...candidates.filter((w) => !w.isFocused()),
    ];
    const targetHost = ordered
      .map((w) => windowHostProcessMap.get(w.webContents.id))
      .find((h) => h && !listDisposingHostProcesses().includes(h));
    return targetHost ? { process: targetHost } : null;
  },
  createMessageChannel: () => new MessageChannelMain(),
  logger: { warn: (...args) => logger.warn(...args) },
});

let miniSkydiveBarRendererAttachment: {
  host: ElectronUtilityProcess;
  attachmentId: string;
} | null = null;

function detachMiniSkydiveBarRendererAttachment(): void {
  const current = miniSkydiveBarRendererAttachment;
  if (!current) return;
  miniSkydiveBarRendererAttachment = null;
  try {
    current.host.postMessage({
      type: HostMessageTypes.DetachServicePort,
      attachmentId: current.attachmentId,
    });
  } catch {
    // ignore
  }
}

function attachMiniSkydiveBarRendererPort(win: {
  webContents: {
    isDestroyed(): boolean;
    postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
  };
}): void {
  if (!isMiniSkydiveActiveAllowed()) return;
  if (win.webContents.isDestroyed()) return;
  const candidates = getMainApplicationWindows().filter((w) => !w.isDestroyed());
  const ordered = [
    ...candidates.filter((w) => w.isFocused()),
    ...candidates.filter((w) => !w.isFocused()),
  ];
  const targetHost = ordered
    .map((w) => windowHostProcessMap.get(w.webContents.id))
    .find((h) => h && !listDisposingHostProcesses().includes(h));
  if (!targetHost) return;
  detachMiniSkydiveBarRendererAttachment();
  const { port1, port2 } = new MessageChannelMain();
  const attachmentId = `miniskydive-bar-renderer-${randomUUID()}`;
  try {
    targetHost.postMessage(
      {
        type: HostMessageTypes.AttachServicePort,
        requestId: `miniskydive-bar-renderer-req-${randomUUID()}`,
        attachmentId,
        clientMode: "desktop-continuous",
        scope: { kind: "local" },
      },
      [port2],
    );
    win.webContents.postMessage(InternalChannels.MiniSkydiveBarServicePort, { attachmentId }, [
      port1,
    ]);
    miniSkydiveBarRendererAttachment = { host: targetHost, attachmentId };
  } catch (error) {
    logger.warn("[miniskydive-bar] deliver renderer service port failed", error);
    try {
      port1.close();
    } catch {
      // ignore
    }
  }
}

async function stopActiveMiniSkydiveTask(): Promise<void> {
  if (!miniSkydiveProcessManager.isRunning()) return;
  // 优先用横栏自身直连的 WS /v1/session 停止（Python GlobalEscMonitor 亦监听物理 Esc）；
  // WS 未连通时走 Host mini-skydive 兜底或直接 HTTP /v1/control/stop，绝不触发 CuaTask。
  const ep =
    miniSkydiveProcessManager.getActiveEndpoint() ??
    (await miniSkydiveProcessManager.ensureStarted().catch(() => null));
  if (!ep) return;
  await fetch(`${ep.url}/v1/control/stop`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ep.token}`,
    },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(3000),
  }).catch(() => undefined);
}

function syncMiniSkydiveEscapeShortcut(activeCount: number): void {
  cachedMiniSkydiveActiveTasks = activeCount;
  // 横栏 WS /v1/session 活跃时由原版 GlobalEscMonitor（Win32 只读 GetAsyncKeyState）负责 Esc，
  // 仅在无 WS 会话且 miniSkydiveEnabled 时启用兜底拦截，空闲或未启用立即释放，避免劫持日常应用按键。
  const shouldRegister =
    isMiniSkydiveActiveAllowed() && activeCount > 0 && !cachedMiniSkydiveSessionWsActive;
  if (shouldRegister === registeredMiniSkydiveEscapeShortcut) return;
  if (shouldRegister) {
    try {
      const ok = globalShortcut.register("Escape", () => {
        if (shortcutRecordingActive || !isMiniSkydiveActiveAllowed()) return;
        void stopActiveMiniSkydiveTask();
      });
      registeredMiniSkydiveEscapeShortcut = ok;
    } catch (err) {
      logger.warn("[miniskydive] register global Escape failed", err);
    }
    return;
  }
  try {
    globalShortcut.unregister("Escape");
  } catch {
    // ignore
  }
  registeredMiniSkydiveEscapeShortcut = false;
}

function unregisterAllMiniSkydiveShortcuts(): void {
  if (registeredMiniSkydiveShowShortcut) {
    try {
      globalShortcut.unregister(registeredMiniSkydiveShowShortcut);
    } catch {
      // ignore
    }
    registeredMiniSkydiveShowShortcut = null;
  }
  if (registeredMiniSkydiveToggleShortcut) {
    try {
      globalShortcut.unregister(registeredMiniSkydiveToggleShortcut);
    } catch {
      // ignore
    }
    registeredMiniSkydiveToggleShortcut = null;
  }
  try {
    globalShortcut.unregister("Escape");
  } catch {
    // ignore
  }
  registeredMiniSkydiveEscapeShortcut = false;
}

/** 关闭开关 / 卸载 / 退出的立即强清：注销快捷键、销毁浮条、释放 SenseVoice、停止 Python 进程树。 */
async function forceStopMiniSkydive(
  reason: string,
  options?: { keepProcessManager?: boolean },
): Promise<void> {
  unregisterAllMiniSkydiveShortcuts();
  cachedMiniSkydiveSessionWsActive = false;
  cachedMiniSkydiveActiveTasks = 0;
  miniSkydiveFeedbackBar.destroyWindow();
  localSenseVoiceProcessManager.releaseSession("miniskydive-bar");
  localSenseVoiceProcessManager.releaseSession("miniskydive-bar"); // 双保险清引用（内部幂等）
  miniSkydiveHostBridge.detach();
  detachMiniSkydiveBarRendererAttachment();
  if (options?.keepProcessManager === false) {
    await miniSkydiveProcessManager.dispose().catch((error) => {
      logger.warn(`[miniskydive] process manager dispose failed (${reason})`, error);
    });
  } else {
    await miniSkydiveProcessManager.stop(reason).catch((error) => {
      logger.warn(`[miniskydive] process stop failed (${reason})`, error);
    });
  }
}

function applyMiniSkydiveSettingsSnapshot(s: {
  miniSkydiveEnabled?: boolean;
  miniSkydiveKeepAliveMinutes?: number;
  miniSkydiveProactiveScreenWatch?: boolean;
  miniSkydiveEarlyActionOnPartial?: boolean;
  miniSkydiveSlowBashEnabled?: boolean;
  miniSkydivePersistentDesktopMemory?: boolean;
  miniSkydiveShowVirtualCursor?: boolean;
  miniSkydiveDisplayTarget?: string;
  miniSkydiveMicSource?: "renderer" | "python";
  miniSkydiveVadBackend?: "energy" | "silero";
  miniSkydiveVadHangoverMs?: number;
  miniSkydiveAsrMode?: "ws" | "local" | "http";
  miniSkydiveAsrLocalProfile?: "sensevoice-small" | "paraformer-zh" | "whisper-small";
  miniSkydiveTtsEnabled?: boolean;
  miniSkydiveTtsMode?: "native" | "http";
  miniSkydiveBarGeometry?: import("@zcode/shared").MiniSkydiveBarGeometry;
}): void {
  cachedMiniSkydiveEnabled = s.miniSkydiveEnabled === true;
  cachedMiniSkydiveKeepAliveMinutes = s.miniSkydiveKeepAliveMinutes ?? 3;
  cachedMiniSkydiveProactiveWatch = s.miniSkydiveProactiveScreenWatch === true;
  cachedMiniSkydiveMicSource = s.miniSkydiveMicSource === "python" ? "python" : "renderer";
  cachedMiniSkydiveRuntimeConfig = {
    proactiveScreenWatch: cachedMiniSkydiveProactiveWatch,
    earlyActionOnPartial: s.miniSkydiveEarlyActionOnPartial !== false,
    slowBashEnabled: s.miniSkydiveSlowBashEnabled !== false,
    persistentDesktopMemory: s.miniSkydivePersistentDesktopMemory !== false,
    virtualCursor: s.miniSkydiveShowVirtualCursor !== false,
    displayTarget: s.miniSkydiveDisplayTarget?.trim() || "auto",
    vadBackend: s.miniSkydiveVadBackend === "silero" ? "silero" : "energy",
    vadHangoverMs: s.miniSkydiveVadHangoverMs ?? 450,
    asrMode:
      s.miniSkydiveAsrMode === "local" || s.miniSkydiveAsrMode === "http"
        ? s.miniSkydiveAsrMode
        : "ws",
    asrLocalProfile:
      s.miniSkydiveAsrLocalProfile === "paraformer-zh" ||
      s.miniSkydiveAsrLocalProfile === "whisper-small"
        ? s.miniSkydiveAsrLocalProfile
        : "sensevoice-small",
    ttsEnabled: s.miniSkydiveTtsEnabled === true,
    ttsMode: s.miniSkydiveTtsMode === "http" ? "http" : "native",
  };
  cachedMiniSkydiveBarGeometry = s.miniSkydiveBarGeometry;
  localSenseVoiceProcessManager.setKeepAliveMinutes(cachedMiniSkydiveKeepAliveMinutes);
}

function resolveMiniSkydiveRuntimeSourceDir(): string {
  const devDir = resolve(app.getAppPath(), "../../apps/miniskydive-runtime");
  if (existsSync(devDir)) return devDir;
  return join(process.resourcesPath, "miniskydive-runtime");
}

const miniSkydiveProcessManager: MiniSkydiveProcessManager = createMiniSkydiveProcessManager({
  dataBaseDir: getDataBaseDir(),
  runtimeSourceDir: resolveMiniSkydiveRuntimeSourceDir(),
  tempDir: app.getPath("temp"),
  isDesktopLocal: isMiniSkydiveDesktopLocalAuthority,
  isEnabled: () => cachedMiniSkydiveEnabled,
  getKeepAliveMinutes: () => cachedMiniSkydiveKeepAliveMinutes,
  getProactiveScreenWatch: () => cachedMiniSkydiveProactiveWatch,
  getRuntimeConfig: () => cachedMiniSkydiveRuntimeConfig,
  isFeedbackBarVisible: () => miniSkydiveFeedbackBarRef?.isVisible() ?? false,
  isVoiceActive: () => miniSkydiveFeedbackBar.isVoiceActive(),
  onActiveTasksChanged: (count) => {
    syncMiniSkydiveEscapeShortcut(count);
  },
  onIdleShutdown: () => {
    // 空闲回收：必须 destroy() 浮条窗口并释放 SenseVoice 引用，而不只是 hide()。
    miniSkydiveFeedbackBar.destroyWindow();
    localSenseVoiceProcessManager.releaseSession("miniskydive-bar");
  },
  onInstallProgress: (progress) => {
    for (const win of getMainApplicationWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(PlatformChannels.MiniSkydiveInstallProgress, progress);
      }
    }
  },
  logger: {
    info: (...args) => logger.info(...args),
    warn: (...args) => logger.warn(...args),
    debug: (...args) => logger.debug(...args),
  },
});

const miniSkydiveFeedbackBar: MiniSkydiveFeedbackBarController =
  createMiniSkydiveFeedbackBarController({
    processManager: miniSkydiveProcessManager,
    canShow: () => isMiniSkydiveActiveAllowed(),
    createWindow: (opts) => new BrowserWindow(opts as Electron.BrowserWindowConstructorOptions),
    getPreloadPath: () => preloadPath,
    // electron-vite 开发态注入 ELECTRON_RENDERER_URL（与 screenInkOverlay 保持一致）。
    getRendererDevUrl: () =>
      !app.isPackaged ? (process.env["ELECTRON_RENDERER_URL"]?.trim() ?? null) : null,
    getRendererHtmlPath: () => join(import.meta.dirname, "../renderer/miniskydive/index.html"),
    getPrimaryBounds: () => screen.getPrimaryDisplay().bounds,
    getSavedGeometry: () => cachedMiniSkydiveBarGeometry,
    saveGeometry: (geometry) => {
      cachedMiniSkydiveBarGeometry = geometry;
      void mainSettingService.update({ miniSkydiveBarGeometry: geometry }).catch(() => undefined);
    },
    attachHostServicePort: (win) => attachMiniSkydiveBarRendererPort(win),
    detachHostServicePort: () => detachMiniSkydiveBarRendererAttachment(),
    syncHostConfig: async () => {
      if (!isMiniSkydiveActiveAllowed()) return;
      await miniSkydiveHostBridge.syncConfig().catch((error: unknown) => {
        logger.warn("[miniskydive] syncConfig via mini-skydive RPC failed", error);
      });
    },
    ensureAsrReady: async () => {
      const asrMode = cachedMiniSkydiveRuntimeConfig.asrMode;
      // 仅在 MiniSkydive 选择本地 SenseVoice 桥模式（ws）时懒启动 318MB 本机 sherpa-onnx 守护进程。
      if (asrMode !== "ws") return;
      if (!resolveInstalledLocalSenseVoiceRuntime(getDataBaseDir())) {
        throw new Error("未检测到本地 SenseVoice 模型，请先在设置页安装或配置远程 ASR 端点");
      }
      // 懒启动本机 SenseVoice 守护进程与 127.0.0.1 WS 桥，将真实端口与一次性 Token 内存注入 MiniSkydive。
      const endpoint = await localSenseVoiceProcessManager.ensureStarted("miniskydive-bar");
      activeLocalSenseVoiceBackend = { url: endpoint.url, token: endpoint.token };
      const bridgeUrl = await localSenseVoiceWsBridge.ensureStarted();
      await miniSkydiveProcessManager.applyLiveConfig({
        asr: {
          mode: "ws",
          endpoint: bridgeUrl,
          model: "sensevoice-small",
          api_key: endpoint.token,
        },
      });
    },
    releaseAsr: () => {
      localSenseVoiceProcessManager.releaseSession("miniskydive-bar");
    },
    getMicSource: () => cachedMiniSkydiveMicSource,
    getTtsEnabled: () => cachedMiniSkydiveRuntimeConfig.ttsEnabled,
    setTtsEnabled: async (enabled) => {
      cachedMiniSkydiveRuntimeConfig = { ...cachedMiniSkydiveRuntimeConfig, ttsEnabled: enabled };
      await mainSettingService.update({ miniSkydiveTtsEnabled: enabled }).catch(() => undefined);
    },
    onSessionWsActiveChanged: (active) => {
      cachedMiniSkydiveSessionWsActive = active;
      syncMiniSkydiveEscapeShortcut(cachedMiniSkydiveActiveTasks);
    },
    onSubmitPrompt: async (text) => {
      if (!isMiniSkydiveActiveAllowed())
        throw new Error("MiniSkydive is disabled or not installed");
      // 直连 WS 不可用时的兜底：走独立 mini-skydive RPC → Python HTTP /v1/input/text（不进 CuaTask 队列）。
      const result = await miniSkydiveHostBridge.submitPrompt(text);
      if (!result.ok) throw new Error(result.error || "MiniSkydive submit failed");
    },
    onStopTask: () => stopActiveMiniSkydiveTask(),
    logger: {
      info: (...args) => logger.info(...args),
      warn: (...args) => logger.warn(...args),
    },
  });
miniSkydiveFeedbackBarRef = miniSkydiveFeedbackBar;

let miniSkydiveShortcutRefreshSeq = 0;
function refreshMiniSkydiveShortcuts(): void {
  const seq = ++miniSkydiveShortcutRefreshSeq;
  void mainSettingService
    .get()
    .then(async (settings) => {
      if (seq !== miniSkydiveShortcutRefreshSeq) return;
      cachedMiniSkydiveEnabled = settings.miniSkydiveEnabled === true;
      const allowed =
        isMiniSkydiveDesktopLocalAuthority() &&
        cachedMiniSkydiveEnabled &&
        existsSync(
          process.platform === "win32"
            ? join(
                getDataBaseDir(),
                ".zcode",
                "tools",
                "miniskydive",
                ".venv",
                "Scripts",
                "python.exe",
              )
            : join(getDataBaseDir(), ".zcode", "tools", "miniskydive", ".venv", "bin", "python"),
        );
      // 先清理旧注册，保证未开启/未安装时 0 全局快捷键。
      if (registeredMiniSkydiveShowShortcut) {
        try {
          globalShortcut.unregister(registeredMiniSkydiveShowShortcut);
        } catch {
          /* ignore */
        }
        registeredMiniSkydiveShowShortcut = null;
      }
      if (registeredMiniSkydiveToggleShortcut) {
        try {
          globalShortcut.unregister(registeredMiniSkydiveToggleShortcut);
        } catch {
          /* ignore */
        }
        registeredMiniSkydiveToggleShortcut = null;
      }
      if (!allowed) return;
      const showKey = settings.miniSkydiveShortcuts?.summon || "Alt+Shift+Space";
      const ensureCanStillRun = (): boolean =>
        isMiniSkydiveDesktopLocalAuthority() &&
        cachedMiniSkydiveEnabled &&
        miniSkydiveProcessManager.getStatus().installed;
      try {
        if (
          globalShortcut.register(showKey, () => {
            if (shortcutRecordingActive || !ensureCanStillRun()) return;
            miniSkydiveFeedbackBar.show();
          })
        ) {
          registeredMiniSkydiveShowShortcut = showKey;
        }
      } catch (err) {
        logger.warn(`[miniskydive] register show shortcut ${showKey} failed`, err);
      }
    })
    .catch(() => undefined);
}

// 机器级 cua-driver 管理器（唯一持有 cuaEnabled / keepAliveMinutes 状态，仅 desktop-local 允许，不在聊天启动守护进程）。
const cuaDriverProcessManager: CuaDriverProcessManager = createCuaDriverProcessManager({
  serviceAuthorityMode: isMiniSkydiveDesktopLocalAuthority()
    ? "desktop-local"
    : "remote-fail-closed",
  dataBaseDir: () => getDataBaseDir(),
  resourcesPath: process.resourcesPath,
  logger: {
    debug: (...args) => logger.debug(...args),
    info: (...args) => logger.info(...args),
    warn: (...args) => logger.warn(...args),
    error: (...args) => logger.error(...args),
  },
});
// Main 单例懒启 MCP 桥（loopback HTTP，0 常驻子进程；仅真实 tools/call 才懒启 `cua-driver mcp --foreground`）。
const cuaMcpBridge: CuaMcpBridge = createCuaMcpBridge({
  dataBaseDir: () => getDataBaseDir(),
  isEnabled: () => isMiniSkydiveDesktopLocalAuthority() && cuaDriverProcessManager.isCuaEnabled(),
  getKeepAliveMinutes: () => cuaDriverProcessManager.getState().keepAliveMinutes,
  runDoctor: () => cuaDriverProcessManager.doctor(),
  resourcesPath: process.resourcesPath,
  logger: {
    debug: (...args) => logger.debug(...args),
    info: (...args) => logger.info(...args),
    warn: (...args) => logger.warn(...args),
    error: (...args) => logger.error(...args),
  },
});
// 机器级按需工具安装器（cua-driver 与 sensevoice 共用）：代理、SHA-256 校验、原子切换与进度推送。
const cuaToolInstaller: CuaToolInstaller = createCuaToolInstaller({
  dataBaseDir: () => getDataBaseDir(),
  serviceAuthorityMode: "desktop-local",
  resolveNetworkOptions: (signal) => resolveEffectiveMainNetworkOptions(signal),
  onProgress: (progress: CuaToolInstallProgress) => {
    for (const win of getMainApplicationWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(PlatformChannels.CuaToolInstallProgress, progress);
      }
    }
  },
  logger: {
    info: (...args) => logger.info(...args),
    warn: (...args) => logger.warn(...args),
    error: (...args) => logger.error(...args),
  },
});
// 机器级本地离线 SenseVoice（sherpa-onnx）守护进程单例：懒启动、127.0.0.1 协议桥 + 私有 token、热保活回收。
const localSenseVoiceProcessManager: LocalSenseVoiceProcessManager =
  createLocalSenseVoiceProcessManager({
    serviceAuthorityMode: "desktop-local",
    resolveRuntime: () => resolveInstalledLocalSenseVoiceRuntime(getDataBaseDir()),
    // 上游 sherpa-onnx v2.0.4 offline-websocket-server 不支持 --host / --silero-vad-model，
    // 使用实测参数启动，并由下方 localSenseVoiceWsBridge 承接 127.0.0.1 鉴权与 sensevoice-ws 帧转换。
    buildArgs: buildSherpaOnnxOfflineServerArgs,
    logger: {
      debug: (...args) => logger.debug(...args),
      info: (...args) => logger.info(...args),
      warn: (...args) => logger.warn(...args),
      error: (...args) => logger.error(...args),
    },
  });
let activeLocalSenseVoiceBackend: LocalSenseVoiceBackendTarget | null = null;
const localSenseVoiceWsBridge = createLocalSenseVoiceWsBridge({
  resolveBackend: () => activeLocalSenseVoiceBackend,
  logger: {
    debug: (...args) => logger.debug(...args),
    warn: (...args) => logger.warn(...args),
  },
});
// Main-only 本机回环控制桥：仅通过 hostProcessLocalEnv 注入给 Host（绝不发给 renderer 或落日志）。
const localSenseVoiceControlToken = randomBytes(32).toString("base64url");
let localSenseVoiceControlServer: HttpServer | null = null;
function isAuthorizedLocalSenseVoiceControlHeader(header: string | undefined): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice(7).trim(), "utf8");
  const expected = Buffer.from(localSenseVoiceControlToken, "utf8");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
async function ensureLocalSenseVoiceControlBridgeStarted(): Promise<void> {
  if (localSenseVoiceControlServer) return;
  const server = createHttpServer((req, res) => {
    const sendJson = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST") {
      sendJson(405, { ok: false, code: "method_not_allowed", message: "POST required" });
      return;
    }
    if (!isAuthorizedLocalSenseVoiceControlHeader(req.headers.authorization)) {
      sendJson(401, { ok: false, code: "unauthorized", message: "invalid control token" });
      return;
    }
    const chunks: Buffer[] = [];
    let bodyBytes = 0;
    req.on("data", (chunk: Buffer) => {
      bodyBytes += chunk.byteLength;
      if (bodyBytes > 16 * 1024) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      let sessionId = "default";
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          sessionId?: unknown;
        };
        if (typeof parsed.sessionId === "string" && parsed.sessionId.trim()) {
          sessionId = parsed.sessionId.trim().slice(0, 128);
        }
      } catch {
        sendJson(400, { ok: false, code: "invalid_payload", message: "invalid JSON body" });
        return;
      }
      if (req.url === "/acquire") {
        void localSenseVoiceProcessManager
          .ensureStarted(sessionId)
          .then(async (endpoint) => {
            activeLocalSenseVoiceBackend = { url: endpoint.url, token: endpoint.token };
            const bridgeUrl = await localSenseVoiceWsBridge.ensureStarted();
            sendJson(200, {
              ok: true,
              url: bridgeUrl,
              token: endpoint.token,
              pid: endpoint.pid,
              version: endpoint.version,
            });
          })
          .catch((error: unknown) => {
            const code = error instanceof LocalSenseVoiceError ? error.code : "startup_failed";
            const message = error instanceof Error ? error.message : String(error);
            sendJson(200, { ok: false, code, message });
          });
        return;
      }
      if (req.url === "/release") {
        localSenseVoiceProcessManager.releaseSession(sessionId);
        sendJson(200, { ok: true });
        return;
      }
      sendJson(404, { ok: false, code: "not_found", message: "unknown control route" });
    });
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectPromise);
      resolvePromise();
    });
  });
  server.unref();
  localSenseVoiceControlServer = server;
  const address = server.address();
  if (address && typeof address !== "string") {
    hostProcessLocalEnv.ZCODE_LOCAL_SENSEVOICE_CONTROL_URL = `http://127.0.0.1:${address.port}`;
    hostProcessLocalEnv.ZCODE_LOCAL_SENSEVOICE_CONTROL_TOKEN = localSenseVoiceControlToken;
  }
}
function closeLocalSenseVoiceControlBridge(): void {
  activeLocalSenseVoiceBackend = null;
  localSenseVoiceWsBridge.close();
  const server = localSenseVoiceControlServer;
  localSenseVoiceControlServer = null;
  if (!server) return;
  try {
    server.close();
  } catch {
    // ignore
  }
}
// 保留旧 pipe 环境变量设置以免破坏遗留 cuaDriverService.ts 引用。
hostProcessLocalEnv[CUA_DRIVER_CONTROL_PIPE_ENV] = cuaDriverProcessManager.getControlPipePath();
// 模块初始化阶段即启动 loopback HTTP MCP 桥（仅几毫秒、0 子进程），保证 hostProcessLocalEnv 携带 URL/TOKEN。
const cuaMcpBridgeStartPromise = cuaMcpBridge
  .start()
  .then(({ url, token }) => {
    hostProcessLocalEnv[CUA_MCP_URL_ENV] = url;
    hostProcessLocalEnv[CUA_MCP_TOKEN_ENV] = token;
  })
  .catch((error) => {
    logger.warn("[cua-mcp-bridge] failed to start loopback MCP bridge", error);
  });
void mainSettingService
  .get()
  .then((settings) => {
    cuaDriverProcessManager.setSettings({
      cuaEnabled: settings.cuaEnabled === true,
      ...(settings.cuaKeepAliveMinutes !== undefined
        ? { cuaKeepAliveMinutes: settings.cuaKeepAliveMinutes }
        : {}),
    });
    if (settings.cuaEnabled !== true) {
      void cuaMcpBridge.terminateProxy("cua-disabled");
    } else if (settings.cuaKeepAliveMinutes !== undefined) {
      cuaMcpBridge.rescheduleIdleTimer();
    }
    applyMiniSkydiveSettingsSnapshot(settings);
  })
  .catch(() => undefined);
const webRemoteControlCredentialService = createCredentialService();
const appLaunchGate = createAppLaunchGate();
const appLaunchCoordinator = createAppLaunchCoordinator(appLaunchGate);
const appTelemetryCredentialService = createCredentialService();
const autoUpdateCredentialService = createCredentialService();
async function resolveCurrentZCodeEndpointOrigin() {
  return resolveZCodeEndpointOrigin({
    env: ZCODE_ENV,
    envBaseOrigin: resolveZCodeEndpointEnvBaseOrigin(hostProcessLocalEnv),
    overrideOrigin: (await mainSettingService.get()).zcodeEndpointOrigin,
  });
}
let desktopContextPromptRollout: ReturnType<typeof createDesktopContextPromptRollout> | undefined;
function resolveDesktopContextPromptEnabledForHost(): boolean {
  const rollout = desktopContextPromptRollout;
  if (!rollout) {
    return false;
  }
  // Host 创建时顺便触发过期刷新，但只读取当前快照；网络请求不能阻塞 Local/Remote Host。
  void rollout.refresh();
  return rollout.getSnapshot().enabled;
}

// 首个 Host 创建前的有界灰度裁决门。Host/Agent 的 presentation surface 在进程启动时
// 冻结（services/node.ts 顶层 const + CLI --surface），而灰度请求是旁路、不阻塞 Host。若首个
// Host fork 早于请求 resolve，成功结果（enabled:true）对已冻结的 Host/Agent 无可达生效路径。
// 这里给"成功结果"一条有界的生效路径：首 Host fork 前 await 一次裁决（≤2s），失败/超时仍按当前
// 快照继续（desktopContextPrompt fail-open）。first-only 永久
// latch——后续 Host fork await 已 resolve 的 promise（近乎 0ms），且各 resolve*ForHost()
// 同步读取已被刷新的 live 快照。
const DESKTOP_FIRST_HOST_SPAWN_DECISION_TIMEOUT_MS = 2_000;
let firstHostSpawnDecisionPromise: Promise<void> | null = null;
function awaitFirstHostSpawnDecision(): Promise<void> {
  if (firstHostSpawnDecisionPromise) {
    return firstHostSpawnDecisionPromise;
  }
  firstHostSpawnDecisionPromise = (async () => {
    const rollout = desktopContextPromptRollout;
    if (!rollout) {
      return;
    }
    try {
      const decision = await rollout.awaitFirstDecision(
        DESKTOP_FIRST_HOST_SPAWN_DECISION_TIMEOUT_MS,
      );
      logger.info("[desktop-context-prompt] first host spawn decision resolved", {
        enabled: decision.enabled,
        configVersion: decision.configVersion,
      });
    } catch (error) {
      // awaitFirstDecision 永不 reject（refresh 内部已 catch + timeout 回退快照），此处仅兜底。
      logger.warn("[desktop-context-prompt] first host spawn decision failed, fail-open", {
        error,
      });
    }
  })();
  return firstHostSpawnDecisionPromise;
}
const appTelemetryCore = createTelemetryCore({
  loadUserId: createTelemetryUserIdLoader(appTelemetryCredentialService),
  loadAuthorization: createTelemetryAuthorizationLoader(appTelemetryCredentialService),
  loadMarketingParams: createTelemetryMarketingParamsLoader(appTelemetryCredentialService),
  resolveZCodeEndpointOrigin: resolveCurrentZCodeEndpointOrigin,
  // 遥测的语言取 Main 的实时界面语言，不用 renderer 的 Intl 系统语言；未确定前不覆盖。
  resolveClientLanguage: resolveKnownApplicationLocale,
  fetchImpl: createDesktopTelemetryFetch({
    fetch: (input, init) => net.fetch(input instanceof URL ? input.toString() : input, init),
  }),
});
const appTelemetryRuntime = createAppTelemetryRuntime({
  telemetryCore: appTelemetryCore,
  appLaunchCoordinator,
});

const reportRemoteConversationTelemetry = createRemoteConversationTelemetryDispatcher(
  async (event) => {
    const locale = Intl.DateTimeFormat().resolvedOptions();
    const context = appTelemetryRuntime.getLatestRendererContext() ?? {
      clientTimezone: locale.timeZone,
      // 没有 renderer context 时也用界面语言；TelemetryCore 发送时还会再按界面语言覆盖。
      clientLanguage: currentApplicationLocale,
      screenResolution: "",
    };
    await appTelemetryCore.reportEvent({ ...event, context });
  },
  appTelemetryCore.trackPendingReport,
);

function reportRemoteUsageEventForRenderer(rendererId: number, event: TelemetryEventPayload): void {
  const context =
    appTelemetryRuntime.getRendererContext(rendererId) ??
    appTelemetryRuntime.getLatestRendererContext();
  if (!context) {
    logger.warn("[remote-usage-telemetry] renderer context unavailable", {
      elementName: event.elementName,
      rendererId,
    });
    return;
  }
  // 最终失败由 TelemetryCore 统一记录一条脱敏告警；这里仅隔离远程连接主链路。
  void appTelemetryCore.reportEvent({ context, ...event }).catch(() => {});
}

function syncAppTelemetryInteractiveState(): void {
  appTelemetryRuntime.setInteractive(
    getApplicationWindowsExcludingCuaIndicator().some(
      (win) => !win.isDestroyed() && win.isVisible() && win.isFocused(),
    ),
  );
  // 登出/切号发生在 host 子进程，主进程无即时信号；窗口聚焦时兜底刷新 ARMS user.name
  void armsUserIdentitySync.refresh();
}

app.on("browser-window-focus", (_event, win) => {
  syncAppTelemetryInteractiveState();
  rebuildMenu();
  // 设置/更新等无 Host 的 ZCode 窗口也算前台：router 会先把旧 workspace Host 清成 null，
  // 再把无 Host 的新窗口事实静默丢弃，避免旧会话 PiP 继续显示。
  cuaPipFocusRouter.focusWindow(resolveCuaPipWindowKey(win));
});
app.on("browser-window-blur", (_event, win) => {
  syncAppTelemetryInteractiveState();
  cuaPipFocusRouter.blurWindow(resolveCuaPipWindowKey(win));
});
app.on("browser-window-created", (_event, win) => {
  const windowKey = resolveCuaPipWindowKey(win);
  win.once("closed", () => cuaPipFocusRouter.removeWindow(windowKey));
});

const remoteSessionManager = createRemoteWorkspaceSessionManager({
  logger,
  windowHostProcessMap,
  resolveRemoteAssetDirs: () =>
    resolveRemoteAssetDirs({ locale: currentApplicationLocale }, hostProcessLocalEnv),
  resolveWslTarget: resolveCanonicalWslTarget,
  reportRemoteConnectionStateChanged: reportRemoteConnectionStateChangedToArms,
  reportRemoteDisconnect: reportRemoteDisconnectToArms,
  webRemoteControlManagerRef,
});

// 复用既有只读账号入口；HTTP 由 main 的 Node fetch 执行，不触发 host OAuth 登出。
const loadRemoteControlUserId = createTelemetryUserIdLoader(webRemoteControlCredentialService);
const loadRemoteControlAuthorization = createTelemetryAuthorizationLoader(
  webRemoteControlCredentialService,
);
const webRemoteControlSharedHostAttachments = createWebRemoteControlSharedHostAttachments({
  windowHostProcessMap,
  attachRemoteWorkspaceSessionHost: remoteSessionManager.attachRemoteWorkspaceSessionHost,
  logger,
});
const deviceMid = ensureDesktopDeviceMidSync();
// 帮助和灰度共用当前凭据来源，但分别维护各自裁剪后的配置缓存。
const readHelpConfig = createDesktopHelpConfigReader({
  resolveZcodeJwtToken: () => autoUpdateCredentialService.load("zcodejwttoken"),
  appVersion: ZCODE_VERSION || app.getVersion(),
  deviceMid,
  getClientLanguage: () => currentApplicationLocale,
  resolveEndpointOrigin: resolveCurrentZCodeEndpointOrigin,
});
// 同一个 /api/v1/client/configs fetcher 供两个灰度 rollout 共用（请求参数与鉴权完全一致，
// 各自独立缓存/去重，服务端按 data.configs.<key> 区分功能）。
const electronClientConfigsFetcher = createElectronDesktopContextPromptConfigFetcher({
  resolveZcodeJwtToken: () => autoUpdateCredentialService.load("zcodejwttoken"),
  appVersion: ZCODE_VERSION || app.getVersion(),
  deviceMid,
  getClientLanguage: () => currentApplicationLocale,
  resolveEndpointOrigin: resolveCurrentZCodeEndpointOrigin,
});
desktopContextPromptRollout = createDesktopContextPromptRollout({
  fetchConfig: electronClientConfigsFetcher,
  logger,
});
const rendererActionTraceRollout = createRendererActionTraceRollout({
  fetchConfig: electronClientConfigsFetcher,
  logger,
});
const localTtftExporter = createLocalTtftExporter({
  env: { ...hostProcessLocalEnv, ...process.env },
  version: ZCODE_VERSION || app.getVersion(),
  logger,
});
ipcMain.on(PlatformChannels.ReportLocalTtftBatch, (_event, batch: unknown) =>
  localTtftExporter.enqueue(batch),
);
const rendererActionTraceBroker = createRendererActionTraceBroker({
  exporter: createRendererActionTraceExporter({
    ...hostProcessLocalEnv,
    ...process.env,
  }),
  logger,
});
let disposeRendererActionTraceIpc: (() => void) | undefined;
const armsUserIdentitySync = createArmsUserIdentitySync({
  deviceMid,
  setUser: (user) => armsRum.setConfig("user", user),
});
const webRemoteControlAppVersion = ZCODE_VERSION || app.getVersion();
const defaultZCodeEndpointUrls = buildZCodeEndpointUrls(DEFAULT_ZCODE_ENDPOINT_ORIGIN, {
  appVersion: webRemoteControlAppVersion,
});
const webRemoteControlRelayWsEnvOverride =
  process.env["ZCODE_WEB_REMOTE_CONTROL_RELAY_WS_URL"]?.trim();
const webRemoteControlUrlEnvOverride = process.env["ZCODE_WEB_REMOTE_CONTROL_URL"]?.trim();

function extractOpenWorkspacePathFromDeepLinkUrl(url: string): string | null {
  try {
    const parsedUrl = new URL(url);
    return isWorkspaceOpenUrl(parsedUrl) ? extractWorkspaceOpenPath(parsedUrl) : null;
  } catch {
    return null;
  }
}

const startupOpenWorkspaceArgPath = extractOpenWorkspacePathFromArgs(process.argv);
const startupProtocolUrl = extractDeepLinkUrlFromArgs(process.argv);
const startupDeepLinkWorkspacePath = startupOpenWorkspaceArgPath
  ? null
  : extractOpenWorkspacePathFromDeepLinkUrl(startupProtocolUrl ?? "");
const startupDeepLinkConsumptionGate = createStartupDeepLinkConsumptionGate(startupProtocolUrl);
let startupOpenWorkspaceRequest: ExplicitStartupWorkspaceRequest | null =
  startupOpenWorkspaceArgPath
    ? { path: startupOpenWorkspaceArgPath, source: "open-workspace-arg" }
    : startupDeepLinkWorkspacePath
      ? { path: startupDeepLinkWorkspacePath, source: "deep-link" }
      : null;

// 手机实时日志落盘目录：放在 logs/ 下，「导出日志」打包时自动带上。
function getMobileRealtimeLogDir(): string {
  return join(getAppConfigDir(), "logs", "mobile");
}
let mobileLogSink: MobileLogSink | undefined;
// 首次收到 mobile-log 时再创建：数据目录在启动后才最终确定，不能在模块加载时固化路径。
function getMobileLogSink(): MobileLogSink {
  mobileLogSink ??= createMobileLogSink({ rootDir: getMobileRealtimeLogDir(), logger });
  return mobileLogSink;
}

const webRemoteControlManager = createWebRemoteControlManager({
  mobileLogSink: { append: (target, events) => getMobileLogSink().append(target, events) },
  getEndpointUrls: async () => {
    const derived = buildZCodeEndpointUrls(await resolveCurrentZCodeEndpointOrigin(), {
      appVersion: webRemoteControlAppVersion,
    });
    return {
      ...derived,
      relayWsUrl: resolveWebRemoteControlRelayWsUrl({
        endpointOrigin: derived.origin,
        overrideUrl: webRemoteControlRelayWsEnvOverride,
      }),
      remoteUrl: webRemoteControlUrlEnvOverride || derived.remoteUrl,
    };
  },
  relayWsUrl: resolveWebRemoteControlRelayWsUrl({
    endpointOrigin: DEFAULT_ZCODE_ENDPOINT_ORIGIN,
    overrideUrl: webRemoteControlRelayWsEnvOverride,
  }),
  mobileRemoteControlUrl: webRemoteControlUrlEnvOverride || defaultZCodeEndpointUrls.remoteUrl,
  // 远控通知轮询在模块加载时就启动，界面语言确定前不带语言头（不拿默认中文冒充）。
  getClientLanguage: resolveKnownApplicationLocale,
  deviceMid,
  deviceName: hostname(),
  appVersion: webRemoteControlAppVersion,
  getLogin: async () => {
    const userId = await loadRemoteControlUserId();
    const authorization = await loadRemoteControlAuthorization(userId);
    return authorization ? { userId, jwt: authorization.slice("Bearer ".length) } : undefined;
  },
  deviceStorage: createWebRemoteControlDeviceStorage({
    deleteLegacyCredential: () =>
      webRemoteControlCredentialService.delete("web-remote-control:external-relay:pass_hash"),
    loadSettings: () => mainSettingService.get(),
    patchSettings: (patch) => mainSettingService.update(patch),
  }),
  startupRestoreStorageProvider: {
    load: async () => (await mainSettingService.get()).webRemoteControlLastEnabledContext,
    save: async (context) => {
      await mainSettingService.update({
        webRemoteControlLastEnabledContext: {
          workspacePath: context.workspacePath,
          workspaceIdentity: context.workspaceIdentity,
          initialTaskId: context.initialTaskId,
        },
      });
    },
    clear: async () => {
      await mainSettingService.update({
        webRemoteControlLastEnabledContext: undefined,
      });
    },
  },
  featureGate: createWebRemoteControlFeatureGate(),
  logger,
  relayMessageLogger: webRemoteControlRelayLogger,
  platformHandlers: {
    isDockerAvailable: () => isDockerDaemonAvailable(),
    listWSLDistros: () => listAvailableWSLDistros(),
    listDockerContainers: () => listAvailableDockerContainers(),
    listSSHConfigAliases: () => listSSHConfigAliases(),
    createTempTextAttachment: (payload) => createTempTextAttachment(payload),
    loadMcpFromUserDirectory: (payload) => loadCliMcpFromUserDirectory(payload),
    saveMcpToUserDirectory: async (payload) => {
      try {
        await saveCliMcpToUserDirectory(payload);
        return { success: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[web-remote-control] MCP save failed", message);
        return { success: false, error: message };
      }
    },
    migrateLegacyCommonMcp: (payload) => migrateLegacyCommonMcp(payload),
  },
  reconnectWorkspace: reconnectWebRemoteControlWorkspaceInRenderer,
  runRendererAction: runWebRemoteControlActionInRenderer,
  prepareProjectWorkspace: async (windowId, project, requestId) => {
    const win = BrowserWindow.fromId(windowId);
    if (!win || win.isDestroyed()) throw new Error("项目导航窗口已关闭");
    return remoteSessionManager.prepareProjectWorkspace(win, project, requestId);
  },
  cancelProjectPreparation: (windowId, requestId) => {
    const win = BrowserWindow.fromId(windowId);
    if (win && !win.isDestroyed())
      remoteSessionManager.cancelPendingRemoteWorkspaceSessionsForWindow(
        win.webContents.id,
        "mobile-navigation-superseded",
        requestId,
      );
  },
  reportRendererTelemetryEvent: (event) => {
    void appTelemetryCore.reportEvent(event).catch(() => {});
  },
  reportRemoteUsageEvent: (windowId, event) => {
    const win = BrowserWindow.fromId(windowId);
    if (!win || win.webContents.isDestroyed()) {
      return;
    }
    reportRemoteUsageEventForRenderer(win.webContents.id, event);
  },
  onStatusChanged: (windowId, status) => {
    sendWebRemoteControlStatusChangedToWindow(BrowserWindow.fromId(windowId), status);
  },
  attachWorkspaceHost: webRemoteControlSharedHostAttachments.attachWorkspaceHost,
  setTerminalOwner: webRemoteControlSharedHostAttachments.setTerminalOwner,
  releaseWorkspaceHostAttachment: webRemoteControlSharedHostAttachments.releaseAttachment,
  disposeWorkspaceHostAttachmentsForWindow: (windowId) =>
    webRemoteControlSharedHostAttachments.disposeWindow(windowId),
  disposeWorkspaceHostAttachmentsForRemoteSession: (remoteSessionId) =>
    webRemoteControlSharedHostAttachments.disposeRemoteSession(remoteSessionId),
});
webRemoteControlManagerRef.current = webRemoteControlManager;
webRemoteControlManager.startNotifications();
broadcastHub.onMobilePushRun = (run) => webRemoteControlManager.observeNotificationRun(run);
// owner 必须在事件到达时同步确认；开关与 locale 由 MobilePushConnection 在确认后再异步读取。
broadcastHub.onMobilePushEvent = (event) =>
  webRemoteControlManager.sendNotification(event, () =>
    mainSettingService.get().then(
      (settings) => ({
        enabled: settings.mobilePushEnabled !== false,
        // 手机推送契约只有中英两套文案，非中文界面语言推英文。
        locale: toZhOrEnLocale(settings.locale),
      }),
      () => {
        logger.warn("[mobile-push] notification settings unavailable");
        throw new Error("settings_unavailable");
      },
    ),
  );
app
  .whenReady()
  .then(() => powerMonitor.on("resume", () => void webRemoteControlManager.refreshNotifications()));
app.on("will-quit", () => webRemoteControlManager.disposeNotifications());
registerChromeExtensionIpcHandlers({ bridge: chromeExtensionBrowserBridge, logger });
// E2E 运行不监听扩展端口：开发者本机 Chrome 若装了扩展，会连进测试实例并改变 browser discovery 结果。
if (!process.env.ZCODE_E2E_RUN_ID?.trim()) {
  void app.whenReady().then(async () => {
    await chromeExtensionBrowserBridge.start();
    // 用户已加载过扩展时，把稳定目录同步到当前 App 版本；Chrome 下次重启扩展即生效。
    await syncChromeExtensionDirectory({ onlyIfInstalled: true }).catch((error: unknown) =>
      logger.warn("[chrome-extension] sync extension directory failed", error),
    );
  });
}
app.on("will-quit", () => void chromeExtensionBrowserBridge.close());

let forceUpdateMainWindowCreationBlocked = false;

function resolveExternalWorkspaceConfirmationCopy() {
  const effectiveLocale =
    currentApplicationLocale === DEFAULT_LOCALE && app.isReady()
      ? resolveSystemApplicationLocale()
      : currentApplicationLocale;
  return resolveExternalWorkspaceOpenDialogCopy(effectiveLocale);
}

function focusForceUpdateGateWindow() {
  const gateWindow = getApplicationWindowsExcludingCuaIndicator()[0];
  if (!gateWindow) {
    return;
  }

  if (gateWindow.isMinimized()) {
    gateWindow.restore();
  }
  if (!gateWindow.isVisible()) {
    gateWindow.show();
  }
  gateWindow.focus();
}

const primaryWindowCoordinator = createPrimaryWindowCoordinator({
  listWindows: getApplicationWindowsExcludingCuaIndicator,
  resolveStartupWindowBootstrap: () => {
    if (startupOpenWorkspaceRequest) {
      const request = startupOpenWorkspaceRequest;
      startupOpenWorkspaceRequest = null;
      startupDeepLinkConsumptionGate.markStartupRequestConsumed(request);
      const explicitBootstrap = resolveExplicitStartupWorkspaceBootstrap(request, {
        confirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
        logger,
      });
      if (explicitBootstrap) {
        return Promise.resolve(explicitBootstrap);
      }
    }

    return resolveStartupWindowBootstrap({
      settingsFile,
      // dataBaseDir 可能在 bootstrap 设置阶段被覆盖，必须在真正解析启动工作区时再取值。
      conversationWorkspaceDir: getConversationWorkspaceDir(),
      logger,
    });
  },
  createWindow: (startupBootstrap) => {
    createWindowInstance(startupBootstrap);
  },
  canCreateWindow: (reason) => {
    if (!forceUpdateMainWindowCreationBlocked) {
      return true;
    }

    // 强制升级命中后，Dock/托盘/activate/deep link 不能绕过 app-ready gate 创建旧版主界面。
    logger.warn(`[force-update] 已阻止主窗口创建入口：${reason}`);
    focusForceUpdateGateWindow();
    return false;
  },
  logger,
});

function markForceQuit(reason: string) {
  if (forceQuitRef.current) {
    return;
  }

  forceQuitRef.current = true;
  logger.info(`[app-quit] forceQuit enabled (${reason})`);
}

function markExplicitQuit(reason: string) {
  explicitQuitRef.current = true;
  logger.info(`[app-quit] explicit quit requested (${reason})`);
}

function syncCloseToTrayOnWindows(value: unknown) {
  if (typeof value !== "boolean") {
    return;
  }

  closeToTrayOnWindows = value;
  logger.info(`[settings] closeToTrayOnWindows=${value}`);
}

function syncImmediateAppSettings(patch: ReturnType<typeof appSettingsPatchSchema.parse>) {
  syncCloseToTrayOnWindows(patch.closeToTrayOnWindows);

  if (patch.cuaShortcuts) {
    void screenInkOverlayControllerRef?.refreshShortcut();
    if (patch.cuaShortcuts.miniWindow) {
      void applyMiniWindowShortcutSetting(patch.cuaShortcuts.miniWindow);
    }
  }

  // MiniSkydive 只响应独立的 miniSkydive* 键（与 CUA cuaEnabled / cua* 彻底解耦）。
  if (typeof patch.miniSkydiveEnabled === "boolean") {
    cachedMiniSkydiveEnabled = patch.miniSkydiveEnabled;
  }
  if (typeof patch.miniSkydiveKeepAliveMinutes === "number") {
    cachedMiniSkydiveKeepAliveMinutes = patch.miniSkydiveKeepAliveMinutes;
    localSenseVoiceProcessManager.setKeepAliveMinutes(patch.miniSkydiveKeepAliveMinutes);
  }
  if (typeof patch.miniSkydiveProactiveScreenWatch === "boolean") {
    cachedMiniSkydiveProactiveWatch = patch.miniSkydiveProactiveScreenWatch;
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      proactiveScreenWatch: patch.miniSkydiveProactiveScreenWatch,
    };
  }
  const livePatch: Record<string, unknown> = {};
  if (typeof patch.miniSkydiveEarlyActionOnPartial === "boolean") {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      earlyActionOnPartial: patch.miniSkydiveEarlyActionOnPartial,
    };
    livePatch.early_action_on_partial = patch.miniSkydiveEarlyActionOnPartial;
  }
  if (typeof patch.miniSkydiveSlowBashEnabled === "boolean") {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      slowBashEnabled: patch.miniSkydiveSlowBashEnabled,
    };
    livePatch.allow_slow_bash = patch.miniSkydiveSlowBashEnabled;
  }
  if (typeof patch.miniSkydivePersistentDesktopMemory === "boolean") {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      persistentDesktopMemory: patch.miniSkydivePersistentDesktopMemory,
    };
    livePatch.persistent_desktop_memory = patch.miniSkydivePersistentDesktopMemory;
    livePatch.restore_recent_memory = patch.miniSkydivePersistentDesktopMemory;
  }
  if (typeof patch.miniSkydiveShowVirtualCursor === "boolean") {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      virtualCursor: patch.miniSkydiveShowVirtualCursor,
    };
    livePatch.virtual_cursor = patch.miniSkydiveShowVirtualCursor;
  }
  if (typeof patch.miniSkydiveDisplayTarget === "string" && patch.miniSkydiveDisplayTarget.trim()) {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      displayTarget: patch.miniSkydiveDisplayTarget.trim(),
    };
  }
  if (patch.miniSkydiveMicSource === "renderer" || patch.miniSkydiveMicSource === "python") {
    cachedMiniSkydiveMicSource = patch.miniSkydiveMicSource;
  }
  if (patch.miniSkydiveVadBackend === "energy" || patch.miniSkydiveVadBackend === "silero") {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      vadBackend: patch.miniSkydiveVadBackend,
    };
    livePatch.vad = {
      ...(livePatch.vad as Record<string, unknown> | undefined),
      backend: patch.miniSkydiveVadBackend,
    };
  }
  if (typeof patch.miniSkydiveVadHangoverMs === "number") {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      vadHangoverMs: patch.miniSkydiveVadHangoverMs,
    };
    livePatch.vad = {
      ...(livePatch.vad as Record<string, unknown> | undefined),
      hangover_ms: patch.miniSkydiveVadHangoverMs,
    };
  }
  if (
    patch.miniSkydiveAsrMode === "ws" ||
    patch.miniSkydiveAsrMode === "local" ||
    patch.miniSkydiveAsrMode === "http"
  ) {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      asrMode: patch.miniSkydiveAsrMode,
    };
    livePatch.asr = {
      ...(livePatch.asr as Record<string, unknown> | undefined),
      mode: patch.miniSkydiveAsrMode,
    };
  }
  if (patch.miniSkydiveAsrLocalProfile) {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      asrLocalProfile: patch.miniSkydiveAsrLocalProfile,
    };
    livePatch.asr = {
      ...(livePatch.asr as Record<string, unknown> | undefined),
      local_profile: patch.miniSkydiveAsrLocalProfile,
    };
  }
  if (typeof patch.miniSkydiveTtsEnabled === "boolean") {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      ttsEnabled: patch.miniSkydiveTtsEnabled,
    };
    livePatch.tts = {
      ...(livePatch.tts as Record<string, unknown> | undefined),
      enabled: patch.miniSkydiveTtsEnabled,
    };
  }
  if (patch.miniSkydiveTtsMode === "native" || patch.miniSkydiveTtsMode === "http") {
    cachedMiniSkydiveRuntimeConfig = {
      ...cachedMiniSkydiveRuntimeConfig,
      ttsMode: patch.miniSkydiveTtsMode,
    };
    livePatch.tts = {
      ...(livePatch.tts as Record<string, unknown> | undefined),
      mode: patch.miniSkydiveTtsMode,
    };
  }

  // 仅在已开启且已安装时下发实时配置；关闭 miniSkydiveEnabled 立即强清，不等保活倒计时。
  if (isMiniSkydiveActiveAllowed()) {
    if (Object.keys(livePatch).length > 0) {
      void miniSkydiveProcessManager.applyLiveConfig(livePatch);
    }
    if (
      typeof patch.miniSkydiveDisplayTarget === "string" &&
      patch.miniSkydiveDisplayTarget.trim()
    ) {
      void miniSkydiveProcessManager.setDisplayTarget(patch.miniSkydiveDisplayTarget.trim());
    }
    if (
      patch.miniSkydiveFallbackVisualModel !== undefined ||
      patch.miniSkydiveRealtimeModel !== undefined ||
      patch.miniSkydiveVisualModel !== undefined ||
      Object.keys(livePatch).length > 0
    ) {
      void miniSkydiveHostBridge.syncConfig().catch(() => undefined);
    }
    if (typeof patch.miniSkydiveKeepAliveMinutes === "number") {
      miniSkydiveProcessManager.refreshIdleTimer();
    }
  }

  if (patch.miniSkydiveEnabled === false) {
    void forceStopMiniSkydive("disabled");
  }
  if (typeof patch.miniSkydiveEnabled === "boolean" || patch.miniSkydiveShortcuts !== undefined) {
    refreshMiniSkydiveShortcuts();
  }

  if (typeof patch.cuaMiniWindowEnabled === "boolean") {
    miniWindowControllerRef?.setEnabled(patch.cuaMiniWindowEnabled);
  }

  if (typeof patch.keepAwakeWhileRunning === "boolean") {
    keepAwakeWhileRunning = patch.keepAwakeWhileRunning;
    reconcileKeepAwakeBlocker();
  }

  if (typeof patch.receivePreviewUpdates === "boolean") {
    // receivePreviewUpdates 由 renderer host 写入 setting.json。
    // main 进程的自动更新器不会订阅 host 设置变化，必须借 syncAppSettings 这条即时通道刷新 manifest channel。
    refreshAutoUpdaterReleaseChannel(
      patch.receivePreviewUpdates,
      "settings receivePreviewUpdates changed",
    );
  }

  if (patch.desktopWallpaper !== undefined) {
    // 壁纸由设置页写入 setting.json 后经本通道到达：刷新新窗口的启动快照，
    // 并通知所有窗口刷新设置快照，让其他窗口的壁纸层随之切换。
    currentDesktopWallpaper = patch.desktopWallpaper;
    for (const win of getApplicationWindowsExcludingCuaIndicator()) {
      if (!win.isDestroyed()) {
        win.webContents.send(PlatformChannels.SettingsChanged);
      }
    }
  }

  if (patch.shortcutBindings !== undefined) {
    // 快捷键改绑：
    // 落盘已完成（useSettings.update 先 await settingService.update 再走本通道），
    // 这里重建应用菜单 accelerator，并通知所有窗口刷新设置快照 —— 其他窗口的
    // useAppKeyboard 生效表与设置页跟随更新。先例：setAutoDownloadAndInstallUpdates 的全窗口广播。
    rebuildMenu();
    for (const win of getApplicationWindowsExcludingCuaIndicator()) {
      if (!win.isDestroyed()) {
        win.webContents.send(PlatformChannels.SettingsChanged);
      }
    }
  }

  if (
    typeof patch.voiceInputProvider === "string" &&
    patch.voiceInputProvider !== "local-sensevoice"
  ) {
    // 切离本地离线语音立即终止守护进程树并释放内存，不等保活超期。
    void localSenseVoiceProcessManager.handleProviderChange(patch.voiceInputProvider);
  }

  if (typeof patch.cuaEnabled === "boolean" || typeof patch.cuaKeepAliveMinutes === "number") {
    // cuaEnabled 是唯一总开关：关闭时立即终止懒启 MCP 代理与驱动进程树；开启时不预拉子进程，仅由真实 tools/call 懒启。
    // 修复原因：
    // 1. 直接按 patch 同步更新内存态（不绕异步读盘，避免快速切换竞态）；
    // 2. 开启开关时广播 tools/list_changed，补偿安装阶段探活失败或外部路径就绪的老会话热激活；
    // 3. 断开误用 cuaKeepAliveMinutes 覆盖离线语音 localSenseVoiceProcessManager 保活分钟数的遗留耦合
    //    （离线语音保活仅由独立的 miniSkydiveKeepAliveMinutes 驱动）。
    const nextCuaEnabled =
      typeof patch.cuaEnabled === "boolean"
        ? patch.cuaEnabled
        : cuaDriverProcessManager.isCuaEnabled();
    cuaDriverProcessManager.setSettings({
      ...(typeof patch.cuaEnabled === "boolean" ? { cuaEnabled: patch.cuaEnabled } : {}),
      ...(typeof patch.cuaKeepAliveMinutes === "number"
        ? { cuaKeepAliveMinutes: patch.cuaKeepAliveMinutes }
        : {}),
    });
    if (!nextCuaEnabled) {
      void cuaMcpBridge.terminateProxy("cua-disabled");
    } else {
      if (typeof patch.cuaKeepAliveMinutes === "number") {
        cuaMcpBridge.rescheduleIdleTimer();
      }
      if (patch.cuaEnabled === true) {
        cuaMcpBridge.notifyToolsListChanged();
      }
    }
  }
}

async function getAutoUpdatePreferences() {
  const settings = await mainSettingService.get();
  return {
    autoDownloadAndInstallUpdates: settings.autoDownloadAndInstallUpdates ?? false,
  };
}

/**
 * 保存 Agent 回复语言（空串清除）。先写盘：值不合法（设置 schema 校验，≤256）或写盘失败时抛给设置页，
 * 内存与各 Host 保持旧值；成功后再更新内存并推送。连续保存时写队列按序完成，内存最后等于后一次的值。
 */
async function applyReplyLanguage(raw: string) {
  const language = raw.trim() || null;
  // 进程内调用不经 RPC，undefined 不会被吞掉：合并后该字段为空，setting.json 里删除。
  await mainSettingService.update({ replyLanguage: language ?? undefined });
  currentReplyLanguage = language;
  for (const child of windowHostProcessMap.values()) {
    child.postMessage({ type: HostMessageTypes.ReplyLanguageChanged, replyLanguage: language });
  }
  for (const win of getApplicationWindowsExcludingCuaIndicator()) {
    if (!win.isDestroyed()) {
      win.webContents.send(PlatformChannels.SettingsChanged);
    }
  }
}

async function setAutoDownloadAndInstallUpdates(enabled: boolean) {
  await mainSettingService.update({
    autoDownloadAndInstallUpdates: enabled,
  });
  syncImmediateAppSettings({
    autoDownloadAndInstallUpdates: enabled,
  });
  for (const win of getApplicationWindowsExcludingCuaIndicator()) {
    if (!win.isDestroyed()) {
      win.webContents.send(PlatformChannels.SettingsChanged);
    }
  }
}

function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      logger.warn(`[app-quit] ${label} exceeded ${timeoutMs}ms hard limit; proceeding with exit`);
      resolve();
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    promise
      .catch((error) => {
        logger.warn(`[app-quit] ${label} failed`, error);
      })
      .finally(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

async function forceKillMiniSkydiveProcessTreeFallback(): Promise<void> {
  // 正常路径已由 miniSkydiveProcessManager.stop() 处理优雅退出 + 2s 后 taskkill；
  // 这里提供独立 2.2s 兜底：若 Python 进程仍存活，直接读取状态里的 pid 强杀进程树。
  await new Promise((resolve) => setTimeout(resolve, 2_200)).catch(() => undefined);
  const status = miniSkydiveProcessManager.getStatus();
  if (!status.running || !status.pid) return;
  const { execFile } = await import("node:child_process");
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(status.pid), "/T", "/F"], { windowsHide: true }, () =>
        resolve(),
      );
    });
  } else {
    try {
      process.kill(-status.pid, "SIGKILL");
    } catch {
      try {
        process.kill(status.pid, "SIGKILL");
      } catch {
        /* exited */
      }
    }
  }
}

async function prepareAppQuit(reason: string, kind: AppShutdownKind = "normal"): Promise<void> {
  const selection = selectAppShutdownPolicy(activeAppShutdownKind, kind, process.platform);
  activeAppShutdownKind = selection.kind;
  activeAppShutdownPolicy = selection.policy;
  if (selection.upgraded && (hasPreparedAppQuit || appQuitPreparationInFlight)) {
    // 更新请求可能晚于普通退出屏障。已创建的 4s timer 无法靠修改全局策略延长；
    // 明确保留既有预算，并允许更新继续进入 fail-open 资源扫描和安装器。
    logger.warn(
      `[app-quit] update install joined an existing normal shutdown barrier (${reason}); existing timers keep their original budget`,
    );
  }
  if (hasPreparedAppQuit) {
    return;
  }
  if (appQuitPreparationInFlight) {
    await appQuitPreparationInFlight;
    return;
  }

  markForceQuit(reason);
  // 应用退出统一强清（spec §2.5）：MiniSkydive、CuaDriver、SenseVoice、画笔、小浮窗并行执行，
  // 整体 2.5 秒硬上限（超时后由各进程管理器自身 taskkill /T /F / 进程组强杀兜底），绝不卡死退出。
  closeLocalSenseVoiceControlBridge();
  unregisterAllMiniSkydiveShortcuts();
  detachMiniSkydiveBarRendererAttachment();
  miniSkydiveHostBridge.detach();
  miniSkydiveFeedbackBar.destroyWindow();
  localSenseVoiceProcessManager.releaseSession("miniskydive-bar");
  screenInkOverlayControllerRef?.dispose();
  windowsCuaOperationIndicator.dispose();
  browserScreenshotSurfaceCoordinator.dispose();
  setRevealMiniWindowForBackgroundReplyHandler(null);

  const desktopRuntimeCleanupWithDeadline = withHardTimeout(
    Promise.allSettled([
      miniSkydiveProcessManager.stop("app-quit"),
      localSenseVoiceProcessManager.dispose(),
      cuaMcpBridge.dispose(),
      cuaDriverProcessManager.dispose(),
      cuaToolInstaller.dispose(),
      miniWindowControllerRef?.dispose() ?? Promise.resolve(),
      // 双保险兜底：即使 stop() 在 POST /v1/shutdown 卡住，也直接杀 PID 进程树。
      forceKillMiniSkydiveProcessTreeFallback(),
    ]),
    2_500,
    "desktop-runtime-quit-cleanup",
  );
  // 超时后也立即取消画笔/小浮窗窗口定时器（dispose 已在上方同步执行），并确保进程被杀。
  desktopRuntimeCleanupWithDeadline.catch(() => undefined);

  const localSenseVoiceDispose = localSenseVoiceProcessManager.dispose().catch((error) => {
    logger.warn(`[app-quit] local-sensevoice dispose failed (${reason}):`, error);
  });
  const miniSkydiveDispose = miniSkydiveProcessManager.dispose().catch((error) => {
    logger.warn(`[app-quit] miniskydive dispose failed (${reason}):`, error);
  });
  const cuaDriverDispose = cuaDriverProcessManager.dispose().catch((error) => {
    logger.warn(`[app-quit] cua-driver dispose failed (${reason}):`, error);
  });
  const miniWindowDispose =
    miniWindowControllerRef?.dispose().catch((error) => {
      logger.warn(`[app-quit] mini window dispose failed (${reason}):`, error);
    }) ?? Promise.resolve();
  // Bug 根因：资源样本改为 5 分钟窗口后，退出仍直接 stop 会清空未满窗口的数据。
  // 退出时只排空已存在的角色 / Agent 内存窗口，不启动新采样、目录扫描或外部探针。
  stopDesktopResourceTelemetry({ flushPendingWindows: true });
  stopDesktopZCodeDataSizeTelemetry();
  stopDesktopNetworkTelemetry();
  stopRemoteUsageArmsPeriodicSampling();
  disposeRendererActionTraceIpc?.();
  disposeRendererActionTraceIpc = undefined;
  notifyStabilityAppExit(
    getStabilityLifecycleScene() === "update_install" ? "update_install" : "app_quit",
    logger,
    { exitCode: 0, exitKind: "normal" },
  );

  const preinstalledToolsToDispose = preinstalledToolsProcess;
  preinstalledToolsProcess = undefined;
  const cronSchedulerToDispose = cronScheduler;
  cronScheduler = null;
  const extensionHostToDispose = extensionHostSupervisor;
  extensionHostSupervisor = null;

  const hostProcesses = [
    ...new Set([...windowHostProcessMap.values(), ...listDisposingHostProcesses()]),
  ];
  logger.info(
    `[app-quit] waiting for host process cleanup (${reason}), kind=${activeAppShutdownKind}, hosts=${hostProcesses.length}, forceKillDelayMs=${activeAppShutdownPolicy.forceKillDelayMs}, waitTimeoutMs=${activeAppShutdownPolicy.waitTimeoutMs}`,
  );

  appQuitPreparationInFlight = Promise.all([
    desktopRuntimeCleanupWithDeadline,
    localSenseVoiceDispose,
    miniSkydiveDispose,
    cuaDriverDispose,
    miniWindowDispose,
    preinstalledToolsToDispose?.dispose(),
    // 退出屏障结束后再启动窗口尺寸写入，可能在 app.exit 前留下 setting.json.lock。
    // 尺寸已在 resize 防抖或最大化状态变化时保存，退出屏障不再创建新的尺寸写入。
    // 修复原因：Main 过去不会等待仍在发送的 /event/report，正常退出也会直接丢事件。
    // 与其它 owner 并行进入既有屏障，最多等待 2 秒，避免 telemetry 串行放大退出预算。
    appTelemetryCore.flushPendingReports({ timeoutMs: 2_000 }),
    localTtftExporter.shutdown(),
    flushLocalTtftLogs(),
    rendererActionTraceBroker.shutdown().catch((error) => {
      logger.warn(`[app-quit] renderer action trace shutdown failed (${reason}):`, error);
    }),
    // 旧流程先等待 Cron 的 1.5s deadline，再启动 Host timer，导致声明的
    // 4.5s/9s 退出总预算被串行放大。两类 owner 无关闭依赖，统一并行进入同一屏障。
    (async () => {
      try {
        await cronSchedulerToDispose?.dispose();
      } catch (error) {
        logger.warn(`[app-quit] cron scheduler dispose failed (${reason}):`, error);
      }
    })(),
    // 扩展进程与 Host、Cron 无关闭依赖，并行进入同一屏障；自身 1.5 秒内强杀，不放大退出预算。
    (async () => {
      try {
        await extensionHostToDispose?.dispose();
      } catch (error) {
        logger.warn(`[app-quit] extension host dispose failed (${reason}):`, error);
      }
    })(),
    // remote session、attachment 和 transport 都由窗口 Host 持有；这里先清理
    // Main 的请求关联，再由下方每窗口唯一 Host 的 shutdown barrier 释放真实连接与 Agent。
    remoteSessionManager.disposeAllAndWaitForAppShutdown(reason),
    ...hostProcesses.map((child, index) =>
      disposeHostProcessAndWait(
        child,
        `${reason}-${index + 1}`,
        disposingHostProcessTimers,
        logger,
        {
          forceKillDelayMs: activeAppShutdownPolicy.forceKillDelayMs,
          waitTimeoutMs: activeAppShutdownPolicy.waitTimeoutMs,
        },
      ),
    ),
  ])
    .then(() => {
      logger.info(`[app-quit] host process cleanup completed (${reason})`);
    })
    .catch((error) => {
      logger.error(`[app-quit] host process cleanup failed (${reason}):`, error);
    })
    .finally(() => {
      // before-quit 是同步事件。只发 Dispose 就继续退出 main 的话，
      // host 还没等到 agent 进程树的 SIGTERM/SIGKILL 兜底完成就被带走，zcode-cli 会被 init 接管成残留进程。
      // 这里先拦截第一次退出，等待 host 清理完成后再放行第二次 app.quit。
      hasPreparedAppQuit = true;
      appQuitPreparationInFlight = null;
    });

  await appQuitPreparationInFlight;
}

function exitPreparedApp(reason: string): never | void {
  logger.info(`[app-quit] exiting prepared app (${reason})`);
  if (process.env.ZCODE_E2E_RUN_ID?.trim()) {
    flushMainE2ECoverage((error) => {
      logger.warn("[e2e-coverage] main coverage flush failed", error);
    });
    // ChromeDriver 正在执行 deleteSession 时，Electron app.exit(0)
    // 和进程内的 process.kill 都可能被 Electron 生命周期吞掉。这里只在 E2E
    // run 身份明确、且 prepareAppQuit 已完成 host/agent 回收之后，启动独立系统
    // 命令终止当前 PID；不按名称扫描，也不会影响产品退出或下一轮 session。
    const killer =
      process.platform === "win32"
        ? spawn("taskkill", ["/PID", String(process.pid), "/F"], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          })
        : spawn("kill", ["-9", String(process.pid)], {
            detached: true,
            stdio: "ignore",
          });
    killer.unref();
    return;
  }
  app.exit(0);
}

function getRunningAgentSessionCount() {
  return [...hostRunningTaskCountMap.values()].reduce((total, count) => total + count, 0);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(ms, 0));
    timer.unref?.();
  });
}

async function execWithTimeout(
  file: string,
  args: string[],
  timeoutMs: number,
  spawnOptions: { windowsHide?: boolean; encoding?: BufferEncoding } = {},
): Promise<{
  timedOut: boolean;
  code?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
}> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    const child = execFile(file, args, {
      windowsHide: spawnOptions.windowsHide,
      encoding: spawnOptions.encoding,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(child.pid!, "SIGKILL");
      } catch {
        // 进程可能已自行退出，忽略
      }
    }, timeoutMs);
    child.on("close", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut, code, signal });
    });
    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut, error: error.message });
    });
  });
}

async function forceTerminateWindowsAgentProcesses(pids: number[]): Promise<
  Array<{
    pid: number;
    timedOut: boolean;
    code?: number | null;
    signal?: NodeJS.Signals | null;
    error?: string;
  }>
> {
  const uniquePids = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  return Promise.all(
    uniquePids.map((pid) =>
      execWithTimeout(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        WINDOWS_AGENT_FORCE_KILL_TIMEOUT_MS,
        {
          windowsHide: true,
        },
      ).then((result) => ({ pid, ...result })),
    ),
  );
}

function logWindowsPackagedResourceSnapshot(stage: string) {
  logger.info(
    `[auto-update] Windows packaged resources snapshot (${stage}): ${JSON.stringify(
      snapshotWindowsPackagedResources(process.resourcesPath),
    )}`,
  );
}

function logWindowsPackagedResourceWritableProbe(stage: string) {
  const probes = probeWindowsPackagedResourceWritable(process.resourcesPath);
  const failed = probes.filter((probe) => probe.exists && !probe.writable);
  logger.info(
    `[auto-update] Windows packaged resources writable probe (${stage}): ${JSON.stringify(probes)}`,
  );
  if (failed.length > 0) {
    logger.warn(
      `[auto-update] Windows packaged resource dirs are not writable (${stage}): ${JSON.stringify(
        failed,
      )}`,
    );
  }
}

function logWindowsBundledRuntimeIntegrityDiagnostic() {
  if (process.platform !== "win32" || !app.isPackaged) {
    return;
  }

  const binaryPaths = {
    glm: resolveBundledGlmBinaryPath(),
  };
  const missingProviders = Object.entries(binaryPaths)
    .filter(([, binaryPath]) => !binaryPath)
    .map(([provider]) => provider);
  if (missingProviders.length === 0) {
    return;
  }

  // bundled runtime 缺失不一定影响用户当前 provider，启动阶段只静默落日志。
  // 这样既能在下次用户日志里确认安装资源是否已损坏，也不会因为未使用的 provider 缺失打断启动。
  logger.warn(
    `[startup] Windows bundled runtime missing providers: ${missingProviders.join(", ")} resources=${JSON.stringify(
      snapshotWindowsPackagedResources(process.resourcesPath),
    )}`,
  );
}

async function prepareWindowsProcessesForUpdateInstall() {
  const trackedAgentCount = listRegisteredHostAgentProcessIds().length;

  logger.info(`[auto-update] preparing Windows update install: trackedAgent=${trackedAgentCount}`);
  logWindowsPackagedResourceSnapshot("before-dispose");

  const resourceLockMarkers = resolveWindowsPackagedResourceLockMarkers(process.resourcesPath);
  // prepareAppQuit 已经用同一屏障回收每窗口唯一 Host，并在 7.5 秒强杀、
  // 9 秒收口；Windows 专项阶段不能再追加一轮等待，也不能用退出前记录的 Host/Agent PID
  // 强杀，因为 PID 可能已经复用。这里只清理实时扫描仍引用随包资源的 runtime 进程，
  // 当前 main/renderer 的最终退出交给 updater 与 NSIS。
  const cleanup = await runWindowsUpdateProcessCleanup({
    resourceLockMarkers,
    lockReleaseGraceMs: WINDOWS_UPDATE_LOCK_RELEASE_GRACE_MS,
    scan: findWindowsProcessesReferencingResourceMarkers,
    terminate: forceTerminateWindowsAgentProcesses,
    delay,
  });

  logger.info(
    `[auto-update] Windows resource lock scan: matches=${cleanup.initialLockProcesses.length} trackedAgent=${trackedAgentCount} details=${JSON.stringify(
      cleanup.initialLockProcesses,
    )}`,
  );
  for (const error of cleanup.errors) {
    logger.warn(`[auto-update] Windows process cleanup degraded: ${error}`);
  }

  if (cleanup.terminationPids.length === 0) {
    logWindowsPackagedResourceWritableProbe("no-lock-processes");
    return;
  }

  // 少量 Windows 用户更新后安装目录里的 bundled agent 文件会缺失。
  // 根因通常是 NSIS 覆盖 resources/glm 等目录时，旧 agent/helper 进程或杀软触发的残留进程仍持有句柄；
  // 只杀 host 上报过的 agent pid 会漏掉未登记或已经脱离登记的后代。这里在更新前按命令行再扫描一次安装资源路径，
  // 对仍引用随包资源的进程树做强制清理，降低半更新导致环境损坏的概率。
  logger.info(
    `[auto-update] Windows taskkill results: ${JSON.stringify(cleanup.terminationResults)}`,
  );
  logger.info(
    `[auto-update] Windows resource lock release grace elapsed: ${WINDOWS_UPDATE_LOCK_RELEASE_GRACE_MS}ms`,
  );

  if (cleanup.remainingLockProcesses.length > 0) {
    logger.warn(
      `[auto-update] Windows resource lock processes still alive after taskkill: ${JSON.stringify(
        cleanup.remainingLockProcesses,
      )}`,
    );
  }
  logWindowsPackagedResourceWritableProbe("after-taskkill");
}

type WorktreeQuitBlockerCounts = Record<HostQuitBlocker["kind"], number>;

/** 正在新 worktree 中启动的任务数与正在删除的 worktree 数；hosts 缺省为全部 Host（docs/git/worktree.md §6.4）。 */
function getWorktreeQuitBlockerCounts(
  hosts: Iterable<ElectronUtilityProcess> = hostQuitBlockersMap.keys(),
): WorktreeQuitBlockerCounts {
  const counts: WorktreeQuitBlockerCounts = { "worktree-creating": 0, "worktree-removing": 0 };
  for (const host of hosts)
    for (const blocker of hostQuitBlockersMap.get(host) ?? [])
      counts[blocker.kind] += blocker.count;
  return counts;
}

function hasWorktreeQuitBlockers(counts: WorktreeQuitBlockerCounts): boolean {
  return counts["worktree-creating"] > 0 || counts["worktree-removing"] > 0;
}

function shouldConfirmAppQuit() {
  // 开发环境里的普通会话经常需要重启 Electron，只在 production 下拦截，避免打断调试。
  // 正在创建或删除的 worktree 关闭后无法恢复，任何环境都要确认。
  return (
    activeDataBaseDirMigration !== null ||
    (ZCODE_ENV === "production" && getRunningAgentSessionCount() > 0) ||
    hasWorktreeQuitBlockers(getWorktreeQuitBlockerCounts())
  );
}

function worktreeQuitBlockerDetailLines(
  counts: WorktreeQuitBlockerCounts,
  isZh: boolean,
): string[] {
  const creating = counts["worktree-creating"];
  const removing = counts["worktree-removing"];
  return [
    creating > 0
      ? isZh
        ? `正在新 worktree 中启动的任务：${creating} 个，关闭后会丢失。`
        : `Tasks starting in new worktrees: ${creating}. They will be lost after closing.`
      : null,
    removing > 0
      ? isZh
        ? `正在删除的 worktree：${removing} 个，关闭后删除会中断。`
        : `Worktrees being deleted: ${removing}. Deletion will be interrupted after closing.`
      : null,
  ].filter((line): line is string => line !== null);
}

function dataBaseDirMigrationQuitDetail(isZh: boolean): string {
  return isZh
    ? "正在迁移数据目录。继续关闭会中断迁移。"
    : "Data directory migration is in progress. Closing will interrupt it.";
}

function showQuitConfirmation(
  targetWindow: BrowserWindow | null,
  options: Pick<Electron.MessageBoxSyncOptions, "buttons" | "title" | "message" | "detail">,
): boolean {
  if (quitConfirmationOpen) return false;
  quitConfirmationOpen = true;
  try {
    const dialogOptions = {
      type: "question" as const,
      defaultId: 1,
      cancelId: 1,
      icon: nativeImage.createFromPath(iconPath),
      ...options,
    };
    // 托盘退出时主窗口可能都已隐藏，不能把确认框绑在不可见窗口上。
    const result =
      targetWindow && !targetWindow.isDestroyed() && targetWindow.isVisible()
        ? dialog.showMessageBoxSync(targetWindow, dialogOptions)
        : dialog.showMessageBoxSync(dialogOptions);
    return result === 0;
  } finally {
    quitConfirmationOpen = false;
  }
}

/** 只关闭一个窗口时，只确认会在该窗口的 Host 中断的事项。 */
function confirmWindowCloseWithQuitBlockers(win: BrowserWindow): boolean {
  if (quitConfirmationOpen) return false;
  // Host map 以 webContents.id 为键，不是 BrowserWindow.id；混用会漏掉本窗口的退出保护。
  const host = windowHostProcessMap.get(win.webContents.id);
  const isZh = currentApplicationLocale === "zh-CN";
  const details = host
    ? worktreeQuitBlockerDetailLines(getWorktreeQuitBlockerCounts([host]), isZh)
    : [];
  if (host && activeDataBaseDirMigration?.host === host) {
    details.push(dataBaseDirMigrationQuitDetail(isZh));
  }
  if (
    details.length > 0 &&
    !showQuitConfirmation(win, {
      buttons: isZh ? ["关闭", "取消"] : ["Close", "Cancel"],
      title: isZh ? "关闭确认" : "Confirm Close",
      message: isZh ? "确认关闭这个窗口？" : "Close this window?",
      detail: details.join("\n"),
    })
  ) {
    return false;
  }
  // close 已获准，但 closed 尚未清理 Host：不能让此间隙内的旧 renderer 再发起迁移。
  if (!closingWindows.has(win) && !win.isDestroyed()) {
    closingWindows.add(win);
    win.webContents.once("will-prevent-unload", () => closingWindows.delete(win));
  }
  return true;
}

function confirmAppQuit(originWindow?: BrowserWindow | null) {
  if (quitConfirmationOpen) return false;
  if (!shouldConfirmAppQuit()) {
    logger.info(`[app-quit] quit confirmation skipped in ${ZCODE_ENV}`);
    return true;
  }

  const isZh = currentApplicationLocale === "zh-CN";
  const runningAgentSessionCount = getRunningAgentSessionCount();
  const detailLines = [
    runningAgentSessionCount > 0
      ? isZh
        ? `正在进行的会话：${runningAgentSessionCount} 个，退出后会被中断。`
        : `In-progress sessions: ${runningAgentSessionCount}. They will be interrupted after quitting.`
      : null,
    ...worktreeQuitBlockerDetailLines(getWorktreeQuitBlockerCounts(), isZh),
    activeDataBaseDirMigration ? dataBaseDirMigrationQuitDetail(isZh) : null,
  ].filter((line): line is string => line !== null);
  const targetWindow =
    originWindow && !originWindow.isDestroyed()
      ? originWindow
      : (BrowserWindow.getFocusedWindow() ??
        getApplicationWindowsExcludingCuaIndicator()[0] ??
        null);
  return showQuitConfirmation(targetWindow, {
    buttons: isZh ? ["退出", "取消"] : ["Quit", "Cancel"],
    title: isZh ? "退出确认" : "Confirm Quit",
    message: isZh ? "确认退出 Z Code?" : "Quit Z Code?",
    detail: detailLines.join("\n"),
  });
}

async function executeDesktopCommandForApp(
  command: Parameters<typeof executeDesktopCommand>[0]["command"],
  senderWindow?: BrowserWindow | null,
) {
  return executeDesktopCommand({
    fetchHelpConfig: readHelpConfig,
    command,
    senderWindow,
    logger,
    updateZCodeStdioTapDevMenuState,
    onDesktopZoomChanged: (zoomLevel) => {
      currentDesktopZoomLevel = clampDesktopZoomLevel(zoomLevel);
      rebuildMenu();
    },
    settingService: mainSettingService,
    onZCodeEndpointChanged: handleZCodeEndpointChanged,
    zcodeEndpointEnvBaseOrigin: resolveZCodeEndpointEnvBaseOrigin(hostProcessLocalEnv),
    onRelaunchApp: async () => {
      if (quitConfirmationOpen || (activeDataBaseDirMigration && !confirmAppQuit(senderWindow))) {
        return;
      }
      await prepareAppQuit("desktop-command-relaunch");
      app.relaunch();
      app.quit();
    },
    beforeClearAllData: () => {
      if (activeDataBaseDirMigration || quitConfirmationOpen || forceQuitRef.current) {
        throw new Error("Cannot clear data during data directory migration or shutdown");
      }
      return prepareAppQuit("desktop-command-clear-all-data");
    },
    credentialsDir: getCredentialsDir(),
    currentApplicationLocale,
    pullMobileLogs: (windowId) =>
      pullAndExportMobileLogs(windowId, {
        findTarget: (id) => webRemoteControlManager.findMobileLogPullTarget(id),
        pull: (id, query, onShard) => webRemoteControlManager.pullMobileLogs(id, query, onShard),
        exportDir: getExportLogDir(),
        realtimeLogDir: getMobileRealtimeLogDir(),
        locale: currentApplicationLocale,
        showMessage: async (options) => {
          const parent = senderWindow && !senderWindow.isDestroyed() ? senderWindow : undefined;
          const result = parent
            ? await dialog.showMessageBox(parent, options)
            : await dialog.showMessageBox(options);
          return result.response;
        },
        showItemInFolder: (path) => shell.showItemInFolder(path),
        logger,
      }),
  });
}

async function resolveZCodeEndpointSelection(): Promise<"production" | "test" | "custom"> {
  if (ZCODE_ENV === "production") {
    return "production";
  }
  const origin = await resolveCurrentZCodeEndpointOrigin();
  if (origin === DEFAULT_ZCODE_ENDPOINT_ORIGIN) {
    return "production";
  }
  if (origin === TEST_ZCODE_ENDPOINT_ORIGIN) {
    return "test";
  }
  return "custom";
}

async function handleZCodeEndpointChanged() {
  rebuildMenu();
  for (const win of getApplicationWindowsExcludingCuaIndicator()) {
    await webRemoteControlManagerRef.current?.suspend(win.id, "endpoint-changed");
  }
}

/** 快捷键设置页录制态（renderer 经 SetShortcutRecordingActive 同步）；true 时菜单摘除可配置 accelerator。 */
let shortcutRecordingActive = false;
/** 发起录制的 webContents id；窗口关闭/崩溃时 renderer 不会发复位 IPC，main 侧据此收口。 */
let shortcutRecordingOwnerWebContentsId: number | null = null;

function setShortcutRecordingActive(active: boolean, ownerWebContentsId: number | null = null) {
  if (active) {
    shortcutRecordingOwnerWebContentsId = ownerWebContentsId;
  }
  if (shortcutRecordingActive === active) {
    return;
  }
  shortcutRecordingActive = active;
  if (!active) {
    shortcutRecordingOwnerWebContentsId = null;
  }
  rebuildMenu();
}

/**
 * 录制态是跨进程的临时全局状态，收口不能依赖 renderer 合作——录制中关窗
 * 或渲染进程崩溃时 React cleanup 与复位 IPC 都不会执行，标志会永久为 true，之后所有
 * rebuildMenu（切语言/zoom/设置同步）都建出无 accelerator 的菜单且波及全部窗口。
 * 在既有窗口销毁清理里按发起 webContents 复位。
 */
function resetShortcutRecordingForWebContents(webContentsId: number) {
  if (!shortcutRecordingActive || shortcutRecordingOwnerWebContentsId !== webContentsId) {
    return;
  }
  shortcutRecordingOwnerWebContentsId = null;
  shortcutRecordingActive = false;
  rebuildMenu();
}

function rebuildMenu() {
  void Promise.all([resolveZCodeEndpointSelection(), mainSettingService.get()]).then(
    ([zcodeEndpointSelection, settings]) => {
      rebuildApplicationMenu({
        currentApplicationLocale,
        zcodeEndpointSelection,
        executeDesktopCommand: executeDesktopCommandForApp,
        currentZoomLevel: resolveFocusedDesktopZoomLevel(),
        // 菜单 accelerator 跟随用户快捷键设置（shortcutBindings 用户覆盖）
        shortcutBindings: settings.shortcutBindings,
        // 快捷键录制态：摘掉可配置 accelerator，防止录制 menu 通道命令时按键直接触发原命令
        // （macOS 系统菜单先于 renderer 吃掉按键，renderer 侧 preventDefault 拦不住）。
        disableShortcutAccelerators: shortcutRecordingActive,
      });
    },
  );
  updateWindowsDesktopTrayMenu();
}

function resolveFocusedDesktopZoomLevel(): number {
  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (!focusedWindow || focusedWindow.isDestroyed()) {
    return 0;
  }
  return resolveDesktopZoomLevelFromFactor(focusedWindow.webContents.getZoomFactor());
}

function getApplicationWindowsExcludingCuaIndicator(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter(
    (win) =>
      !win.isDestroyed() &&
      !windowsCuaOperationIndicator.ownsWindow(win) &&
      !screenInkOverlayControllerRef?.ownsWindow(win) &&
      !miniSkydiveFeedbackBar.ownsWindow(win) &&
      !miniWindowControllerRef?.isWindow(win),
  );
}

function getMainApplicationWindows(): BrowserWindow[] {
  return getApplicationWindowsExcludingCuaIndicator().filter(
    (win) => win !== updateStatusWindow && !closingUpdateStatusWindows.has(win),
  );
}

function getDesktopFloatingOverlayVisibility(): DesktopFloatingOverlayVisibility {
  return {
    miniWindowVisible: miniWindowControllerRef?.getState().visible ?? false,
    screenInkVisible: screenInkOverlayControllerRef?.isOpen() ?? false,
  };
}

let lastBroadcastFloatingOverlayVisibility = getDesktopFloatingOverlayVisibility();

function broadcastDesktopFloatingOverlayVisibility(): void {
  const next = getDesktopFloatingOverlayVisibility();
  if (
    next.miniWindowVisible === lastBroadcastFloatingOverlayVisibility.miniWindowVisible &&
    next.screenInkVisible === lastBroadcastFloatingOverlayVisibility.screenInkVisible
  )
    return;
  lastBroadcastFloatingOverlayVisibility = next;
  for (const win of getMainApplicationWindows()) {
    if (!win.webContents.isDestroyed()) {
      win.webContents.send(PlatformChannels.DesktopFloatingOverlayVisibilityChanged, next);
    }
  }
}

// 工单 04 Track F：单主屏用户画笔透明画布（Alt+D 可配置、WDA 排除自身、浮条纠偏 0ms 软暂停）。
// 画笔窗口作为主窗口 Host 的第二 attachment 连接（不另起 Host），纯提问 0 调用 CUA 驱动/大脑。
const screenInkOverlayController = createScreenInkOverlayController({
  platform: process.platform,
  logger,
  screen,
  globalShortcut,
  desktopCapturer: {
    getSources: (opts) => desktopCapturer.getSources(opts),
  },
  createWindow: (opts) => new BrowserWindow(opts as ConstructorParameters<typeof BrowserWindow>[0]),
  createMessageChannel: () => new MessageChannelMain(),
  getSettings: () => mainSettingService.get(),
  getLocale: () => currentApplicationLocale,
  getPreloadPath: () => preloadPath,
  // 使用独立轻量多页入口 screen-ink/index.html，避开主窗口 index.html/main.tsx 的数秒冷启加载。
  getRendererDevUrl: () => {
    const devBase = !app.isPackaged ? process.env["ELECTRON_RENDERER_URL"]?.trim() : undefined;
    if (!devBase) return undefined;
    return `${devBase.replace(/\/+$/, "")}/screen-ink/index.html`;
  },
  getRendererHtmlPath: () => join(import.meta.dirname, "../renderer/screen-ink/index.html"),
  getMainApplicationWindows: () => getMainApplicationWindows(),
  getTargetMainWindowId: () => resolveMiniWindowTargetMainWindow()?.webContents.id,
  getMiniWindowInitialTarget: () => miniWindowRevealTarget,
  getMainWindowBackgroundState: readMiniWindowMainWindowState,
  onOpenInBackground: () => {
    miniWindowControllerRef?.revealForBackgroundScreenInk();
  },
  onVisibilityChanged: (visible) => {
    // 小浮窗仅在后台触发画笔（onOpenInBackground）时唤出；前台 Zeno 内打开画笔不再强弹小浮窗。
    // 关闭画笔时统一收起小浮窗并复位临时置顶层级。
    if (!visible) {
      miniWindowControllerRef?.setElevatedForScreenInk(false);
      miniWindowControllerRef?.hide();
    }
    broadcastDesktopFloatingOverlayVisibility();
  },
  getExtraCaptureProtectionWindows: () =>
    miniWindowBrowserWindow &&
    !miniWindowBrowserWindow.isDestroyed() &&
    miniWindowBrowserWindow.isVisible()
      ? [miniWindowBrowserWindow]
      : [],
  getMiniWindow: () =>
    miniWindowBrowserWindow && !miniWindowBrowserWindow.isDestroyed()
      ? miniWindowBrowserWindow
      : null,
  getWindowHost: (originWebContentsId) => {
    const candidates =
      originWebContentsId !== undefined
        ? [originWebContentsId]
        : getMainApplicationWindows().map((w) => w.webContents.id);
    for (const wcId of candidates) {
      const host = windowHostProcessMap.get(wcId);
      if (host && !listDisposingHostProcesses().includes(host)) {
        return { process: host, webContentsId: wcId };
      }
    }
    return null;
  },
  getTempDir: () => app.getPath("temp"),
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  isShortcutRecordingActive: () => shortcutRecordingActive,
});
screenInkOverlayControllerRef = screenInkOverlayController;
app.on("will-quit", () => {
  screenInkOverlayController.dispose();
});

function syncUpdateStatusWindowChrome(win: BrowserWindow) {
  if (win.isDestroyed() || process.platform !== "darwin") {
    return;
  }
  // 独立更新窗口的红绿灯位置不能只依赖 BrowserWindow 构造参数。
  // macOS 在窗口 show / resize 后可能继续沿用 hidden titlebar 的默认坐标，
  // 因此每次同步布局时都显式写入更靠上的按钮位置。
  win.setWindowButtonPosition(UPDATE_STATUS_WINDOW_TRAFFIC_LIGHT_POSITION);
}

function resolveUpdateStatusWindowHeight(state: UpdateStatePayload) {
  if (state.kind === "download-progress") {
    return UPDATE_STATUS_WINDOW_PROGRESS_HEIGHT;
  }
  if (state.kind === "update-downloaded") {
    return state.installVerification
      ? UPDATE_STATUS_WINDOW_PROGRESS_HEIGHT
      : UPDATE_STATUS_WINDOW_READY_HEIGHT;
  }
  return UPDATE_STATUS_WINDOW_COMPACT_HEIGHT;
}

function shouldUseUpdateStatusWindowContentSize(): boolean {
  return process.platform === "linux";
}

function syncUpdateStatusWindowLayout(win: BrowserWindow) {
  if (win.isDestroyed()) {
    return;
  }
  const state = getAutoUpdaterState();
  const height = resolveUpdateStatusWindowHeight(state);
  const bounds = shouldUseUpdateStatusWindowContentSize()
    ? win.getContentBounds()
    : win.getBounds();
  if (!shouldUseUpdateStatusWindowContentSize()) {
    win.setMinimumSize(UPDATE_STATUS_WINDOW_WIDTH, height);
    win.setMaximumSize(UPDATE_STATUS_WINDOW_WIDTH, height);
  }
  if (bounds.width !== UPDATE_STATUS_WINDOW_WIDTH || bounds.height !== height) {
    // 独立更新窗口复用页内 Dialog 的 240px 高度后，普通状态只有两行内容，
    // footer 会吃掉剩余网格行形成大块空白；按状态收紧窗口高度，让内容贴合实际密度。
    // 取消下载会从 download-progress 回到 update-available；这里同步 min/max 再 setSize，
    // 避免 macOS 在非 resizable BrowserWindow 上沿用下载态高度，导致弹窗没有收回。
    if (shouldUseUpdateStatusWindowContentSize()) {
      // Linux 的系统标题栏会占用 BrowserWindow 外框高度。
      // 如果继续用 setSize 锁外框，WebContents 实际高度会少一截，底部按钮被裁掉。
      win.setContentSize(UPDATE_STATUS_WINDOW_WIDTH, height);
    } else {
      win.setSize(UPDATE_STATUS_WINDOW_WIDTH, height);
    }
  }
  syncUpdateStatusWindowChrome(win);
}

function openUpdateStatusWindow() {
  if (
    updateStatusWindow &&
    !updateStatusWindow.isDestroyed() &&
    !closingUpdateStatusWindows.has(updateStatusWindow)
  ) {
    if (updateStatusWindow.isMinimized()) {
      updateStatusWindow.restore();
    }
    updateStatusWindow.show();
    updateStatusWindow.focus();
    syncAutoUpdaterStateToWindow(updateStatusWindow);
    syncReadyUpdateToWindow(updateStatusWindow);
    syncPostUpdateReleaseNotesToWindow(updateStatusWindow);
    syncUpdateStatusWindowLayout(updateStatusWindow);
    return;
  }

  const parentWindow =
    getMainApplicationWindows().find((candidate) => candidate.isFocused()) ??
    getMainApplicationWindows()[0] ??
    undefined;
  const win = new BrowserWindow({
    width: UPDATE_STATUS_WINDOW_WIDTH,
    height: resolveUpdateStatusWindowHeight(getAutoUpdaterState()),
    useContentSize: shouldUseUpdateStatusWindowContentSize(),
    ...(shouldUseUpdateStatusWindowContentSize()
      ? {}
      : {
          minWidth: UPDATE_STATUS_WINDOW_WIDTH,
          minHeight: UPDATE_STATUS_WINDOW_READY_HEIGHT,
          maxWidth: UPDATE_STATUS_WINDOW_WIDTH,
          maxHeight: UPDATE_STATUS_WINDOW_PROGRESS_HEIGHT,
        }),
    resizable: false,
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    show: false,
    // 更新状态已经从页内 Dialog 改成独立 BrowserWindow。
    // 独立窗口应保留系统窗口控件，不能沿用页内弹窗时期的无边框透明窗口配置。
    frame: true,
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hidden" as const,
          trafficLightPosition: UPDATE_STATUS_WINDOW_TRAFFIC_LIGHT_POSITION,
        }
      : process.platform === "win32"
        ? {
            titleBarStyle: "hidden" as const,
            // 显示窗口本身的底色，避免深色正文上出现浅色的原生窗控底板。
            titleBarOverlay: buildWindowsTitleBarOverlayColors(getWindowOverlayTheme()),
          }
        : {}),
    transparent: false,
    backgroundColor: "#ffffff",
    title: "",
    icon: iconPath,
    parent: parentWindow,
    modal: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      additionalArguments: [`--device-id=${deviceMid}`],
    },
  });
  // 更新窗口要保留系统窗口控件，但不能允许缩放或全屏。
  // 构造参数之外再显式锁定一次，避免不同平台对标题栏控件能力的默认处理不一致。
  if (process.platform === "win32") registerWindowsTitleBarOverlay(win);
  win.setResizable(false);
  win.setMinimizable(true);
  win.setMaximizable(false);
  win.setFullScreenable(false);
  if (process.platform === "darwin") {
    syncUpdateStatusWindowChrome(win);
  }
  syncUpdateStatusWindowLayout(win);

  updateStatusWindow = win;
  // close 早于原生窗口销毁；立即重开不能复用旧窗口，也不能选它作为新窗口的 parent。
  win.once("close", () => {
    closingUpdateStatusWindows.add(win);
  });
  const disposeAutoUpdaterStateListener = onAutoUpdaterStateChanged(() => {
    if (!closingUpdateStatusWindows.has(win)) syncUpdateStatusWindowLayout(win);
  });
  const showUpdateStatusWindow = () => {
    if (closingUpdateStatusWindows.has(win) || win.isDestroyed()) {
      return;
    }
    if (!win.isVisible()) {
      win.center();
      syncUpdateStatusWindowChrome(win);
      win.show();
      syncUpdateStatusWindowChrome(win);
    }
    win.moveTop();
    win.focus();
    win.setAlwaysOnTop(true, "floating");
    setTimeout(() => {
      if (!win.isDestroyed()) {
        win.setAlwaysOnTop(false);
      }
    }, 250);
    logger.info(
      `[auto-update] update status window shown visible=${win.isVisible()} focused=${win.isFocused()} bounds=${JSON.stringify(win.getBounds())}`,
    );
  };
  // 更新状态窗口同样挂载了 window.zcode preload，导航守卫与主窗口共用同一判定。
  guardWindowNavigation(win.webContents, logger);
  win.webContents.on("dom-ready", () => {
    logger.info("[auto-update] update status window dom-ready");
    syncAutoUpdaterStateToWindow(win);
    syncReadyUpdateToWindow(win);
    syncPostUpdateReleaseNotesToWindow(win);
    // 更新窗口在开发态或部分 macOS 渲染路径下不一定稳定触发 ready-to-show。
    // 加载完成后也尝试显示，避免窗口已加载却保持隐藏，让更新入口看起来无响应。
    setTimeout(showUpdateStatusWindow, 0);
  });
  win.once("ready-to-show", () => {
    showUpdateStatusWindow();
  });
  win.on("closed", () => {
    // 下载由 main 的 autoUpdater 持有；关闭小窗只释放展示监听，不能取消或重启下载。
    disposeAutoUpdaterStateListener();
    if (updateStatusWindow === win) {
      updateStatusWindow = null;
    }
  });

  void loadWindow(win, "index", {
    restoreSession: false,
    supportsSettings: false,
    windowKind: "update-status",
    locale: currentApplicationLocale,
  }).catch((error: unknown) => {
    // 用户可以在页面加载完成前关窗；此时加载被中止，不应成为未处理的 Promise 拒绝。
    if (!closingUpdateStatusWindows.has(win) && !win.isDestroyed()) {
      logger.warn("[auto-update] update status window load failed:", error);
    }
  });
}

function createWindowInstance(startupBootstrap: StartupWindowBootstrap = {}) {
  const runtimeProcessEnvPreparation = takeRuntimeProcessEnvPreparation();
  const win = createWindow({
    iconPath,
    preloadPath,
    logger,
    forceQuitRef,
    handleBeforeClose: (win, label) =>
      handleDesktopWindowCloseRequest({
        platform: process.platform,
        forceQuit: forceQuitRef.current,
        explicitQuitRequested: explicitQuitRef.current,
        closeToTray: closeToTrayOnWindows,
        // 空缓存按不可用处理：隐藏前兜底确认托盘真的可渲染，防 GNOME 静默失败失联。
        // CR-01：DBus 探测 ∧ Tray 实例创建成功才可隐藏；任一不满足按不可用走确认退出。
        closeToTraySupported: resolveCloseToTraySupported({
          platform: process.platform,
          desktopTrayReady,
          capabilitySupported: closeToTrayCapabilityMonitor.getSync()?.supported,
        }),
        isLastWindow: getMainApplicationWindows().length === 1,
        label,
        logger,
        shouldConfirmQuit: quitConfirmationOpen || shouldConfirmAppQuit(),
        confirmQuit: () => confirmAppQuit(win),
        confirmWindowClose: () => confirmWindowCloseWithQuitBlockers(win),
        requestQuit: () => {
          markForceQuit(`last-window-close:${label}`);
          app.quit();
        },
        hideWindow: () => win.hide(),
      }),
    windowHostProcessMap,
    onHostProcessReady: (windowKey) => {
      cuaPipFocusRouter.refreshWindow(windowKey);
      // 登记新 Window Host；它的服务就绪（window-ready）后监管器再牵线扩展进程。
      const host = windowHostProcessMap.get(windowKey);
      if (host) extensionHostSupervisor?.trackWindowHost(host);
    },
    awaitFirstHostSpawnDecision,
    spawnHostProcess: (win, label, initMessage) => {
      const child = spawnHostProcess(
        win,
        label,
        {
          ...initMessage,
          browserBackendIdentity: browserGuestManager.getBackendIdentity(win.id),
          browserExtensionBackends: chromeExtensionBrowserBridge.descriptors(),
          zcodeBuiltinProviderConfigFilePath: resolveZCodeBuiltinProviderConfigFilePath(),
        },
        {
          hostProcessLocalEnv,
          desktopContextPromptEnabled: resolveDesktopContextPromptEnabledForHost,
          logger,
          broadcastHub,
          taskRealtimeBus,
          windowHostProcessMap,
          hostRunningTaskCountMap,
          hostQuitBlockersMap,
          onDataBaseDirUpdateResult,
          onCuaOperationStateChanged: (source, event) =>
            windowsCuaOperationIndicator.handleState(source, event),
          onCuaOperationStateSourceExited: (source) =>
            windowsCuaOperationIndicator.clearSource(source),
          onAgentProcessExited: (event) => reportAgentProcessExitToArms(event, logger),
          onAgentProcessError: (event) => reportAgentProcessSpawnErrorToArms(event, logger),
          onAgentProcessException: (event) => reportAgentProcessExceptionToArms(event, logger),
          onAgentProcessReady: (event) => reportAgentProcessReadyToArms(event, logger),
          onAgentProcessSpawned: (event) => reportAgentProcessStartToArms(event, logger),
          onMcpTelemetry: (message) =>
            reportMcpTelemetryToArms(message.event, message.runtimeSurface),
          onPluginTelemetry: (message) => {
            void appTelemetryCore.reportEvent(message.event).catch(() => {});
          },
          onRemoteConversationTelemetry: (message) => {
            void reportRemoteConversationTelemetry(message.event);
          },
          onSessionCreateTelemetry: (message) => {
            void appTelemetryCore.reportEvent(message.event).catch(() => {});
          },
          onCronRunResult: forwardCronRunResult,
          onOffPeakRunResult: forwardOffPeakRunResult,
          onCronSchedulerWakeRequested: wakeCronScheduler,
          onOffPeakSchedulerWakeRequested: wakeOffPeakScheduler,
          authorizeLocalMediaPreviewPath: localMediaPreviewPathRegistry.authorize,
          registerPluginSandbox: (input) => {
            const { requestId: _requestId, ...registerInput } = input;
            // Gen UI 已拆到独立轻量共进程 iframe 通道；第三方 MCP App / Extension View 保持原 <webview> 沙箱。
            if (registerInput.contentKind === "gen-ui") {
              const genUiHost = getGenUiIframeHost();
              if (!genUiHost) throw new Error("Gen UI iframe host is not installed.");
              return genUiHost.registerFromHost(registerInput);
            }
            const host = getPluginSandboxHost();
            if (!host) throw new Error("Plugin UI sandbox host is not installed.");
            return host.registerFromHost(registerInput);
          },
          // browser-use：main 用 WebContentsView+CDP 执行命令（替换 T4 占位）。
          handleBrowserExecuteRequest: ({ win: browserWin, ...request }) =>
            runBrowserCommandOnView({ win: browserWin, ...request }),
          // Gen UI 离屏沙箱预检：复用 zcode-gen-ui:// 协议与离线 vendor，在隐藏沙箱内完成 DOM 体检与截图。
          handleGenUiInspectRequest: (request) => getGenUiInspector().inspect(request),
          // 数据同步页「模型提供商」分类：最近结果与重试都以 Main 协调器的 lane 为唯一数据源。
          providerProvisioningLanes: {
            getStatus: (sourceServerId, laneOptions) =>
              remoteSessionManager.getProviderProvisioningLaneStatus(sourceServerId, laneOptions),
            retry: (sourceServerId) =>
              remoteSessionManager.retryProviderProvisioning(sourceServerId),
          },
        },
        {
          taskRealtime: {
            workspaceKeys: windowWorkspaceMap.get(win.id) ?? [],
            onHostId: (hostId) => {
              windowTaskRealtimeHostIdMap.set(win.id, hostId);
            },
          },
        },
      );
      child.on("message", (msg: unknown) => {
        screenInkOverlayController.handleHostPushMessage(msg);
      });
      child.once("exit", () => {
        if (miniSkydiveBarRendererAttachment?.host === child) {
          detachMiniSkydiveBarRendererAttachment();
        }
      });
      return child;
    },
    disposeHostProcess: (child, label, forceKillDelayMs) =>
      disposeHostProcess(
        child,
        label,
        disposingHostProcessTimers,
        logger,
        label.includes("window-closed")
          ? activeAppShutdownPolicy.forceKillDelayMs
          : forceKillDelayMs,
      ),
    syncAutoUpdaterStateToWindow,
    syncReadyUpdateToWindow,
    syncPostUpdateReleaseNotesToWindow,
    webRemoteControlManager,
    disposeRemoteWorkspaceSessionsForWindow:
      remoteSessionManager.disposeRemoteWorkspaceSessionsForWindow,
    reattachRemoteWorkspaceSessionsForWindow:
      remoteSessionManager.reattachRemoteWorkspaceSessionsForWindow,
    bootstrap: {
      restoreSession: startupBootstrap.restoreSession,
      initialWorkspacePath: startupBootstrap.initialWorkspacePath,
      initialWorkspacePurpose: startupBootstrap.initialWorkspacePurpose,
      unavailableWorkspacePath: startupBootstrap.unavailableWorkspacePath,
    },
    agentWarmupTargets: startupBootstrap.agentWarmupTargets,
    // startupBootstrap 只标记 active workspace 是否不可用，但 local Host 会为所有
    // 已恢复 workspace 建立后台索引。始终注入 canonical fallback，才能覆盖非 active 历史目录已删除的情况。
    agentSpawnFallbackCwd: getConversationWorkspaceDir(),
    deviceMid,
    remoteAssets: resolveRemoteAssetDirs({ locale: currentApplicationLocale }, hostProcessLocalEnv),
    runtimeProcessEnvPatchPromise: runtimeProcessEnvPreparation.patchPromise,
    runtimeProcessEnvFallbackPatch: runtimeProcessEnvPreparation.fallbackPatch,
    initialDesktopZoomLevel: currentDesktopZoomLevel,
    initialWindowSize: currentDesktopWindowSize,
    currentApplicationLocale: () => currentApplicationLocale,
    currentDesktopWallpaper: () => currentDesktopWallpaper,
    currentReplyLanguage: () => currentReplyLanguage,
    resolveBrowserViewOwner: (webContentsId) =>
      browserGuestManager.getTabOwnerByWebContentsId(webContentsId) ?? undefined,
    persistWindowSize: async (state) => {
      currentDesktopWindowSize = state;
      await mainSettingService.update({ desktopWindowSize: state });
    },
  });
  registerStabilityMainWindow(win);
  const mainWindowWebContentsId = win.webContents.id;
  // 工单 05 Track H：主窗最小化/隐藏/reload 时 Host 存活，小浮窗保持可用（不 detach、不隐藏）。
  win.on("minimize", () => miniWindowControllerRef?.notifyMainWindowBackgroundState());
  win.on("hide", () => miniWindowControllerRef?.notifyMainWindowBackgroundState());
  win.webContents.on("did-start-loading", () =>
    miniWindowControllerRef?.notifyMainWindowBackgroundState(),
  );
  // 主窗关闭：先关闭小浮窗并 detach 其 Host attachment；仅当绑定的是该主窗或已无其他主窗时。
  win.once("closed", () => {
    screenInkOverlayControllerRef?.forgetMainWindow(mainWindowWebContentsId);
    const controller = miniWindowControllerRef;
    if (!controller) return;
    const remainingMainWindowIds = getMainApplicationWindows()
      .filter((candidate) => candidate !== win && !candidate.isDestroyed())
      .map((candidate) => candidate.webContents.id);
    if (
      !shouldCloseMiniWindowOnMainWindowClosed({
        closedMainWindowId: mainWindowWebContentsId,
        boundMainWindowId: miniWindowBoundMainWindowId,
        remainingMainWindowIds,
      })
    ) {
      return;
    }
    miniWindowBoundMainWindowId = null;
    controller.notifyMainWindowClosed();
  });
  // 只为主业务窗口提供应用级恢复；网页 guest 和辅助窗口仍由各自 owner 处理。
  win.webContents.on("render-process-gone", (_event, details) => {
    // Electron 的 forcefullyCrashRenderer 在部分平台报告 killed + 非零退出码；
    // 不能把所有 killed 当作正常退出，否则真实 renderer 崩溃仍没有重启入口。
    if (details.reason === "clean-exit" || (details.reason === "killed" && details.exitCode === 0))
      return;
    void showRendererCrashDialog({
      window: win,
      locale: currentApplicationLocale,
      isQuitting: () =>
        forceQuitRef.current || hasPreparedAppQuit || appQuitPreparationInFlight !== null,
      logger,
    });
  });
  return win;
}

registerDeepLinkProtocol(logger, { iconPath: linuxDesktopIntegrationIconPath });

// 系统「用 ZCode 打开」文件（docs/desktop/open-file-with-zcode.md）：文件放进当前会话输入框作为附件。
// 从微信等外部应用打开时 ZCode 不在前台，getFocusedWindow() 为空；记下最近一次聚焦的主窗口，
// 多窗口时附件进用户最后在用的那个窗口，而不是窗口列表里的第一个（评审 CR-01）。
let lastFocusedMainWindow: BrowserWindow | null = null;
app.on("browser-window-focus", (_event, win) => {
  if (getMainApplicationWindows().includes(win)) {
    lastFocusedMainWindow = win;
  }
});
function resolveOpenAttachmentTargetWindow(): BrowserWindow | null {
  const windows = getMainApplicationWindows();
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && windows.includes(focused)) return focused;
  if (lastFocusedMainWindow && windows.includes(lastFocusedMainWindow)) {
    return lastFocusedMainWindow;
  }
  return windows[0] ?? null;
}
function routeOpenAttachmentPaths(paths: readonly string[], source: string): void {
  if (paths.length === 0) return;
  if (forceUpdateMainWindowCreationBlocked) {
    logger.warn("[force-update] 已忽略强制升级期间的打开文件请求", { source });
    focusForceUpdateGateWindow();
    return;
  }
  if (app.isReady() && getApplicationWindowsExcludingCuaIndicator().length === 0) {
    // macOS 关掉所有窗口后应用仍在运行，要先建窗口，附件等它的 renderer ready 后投递。
    void primaryWindowCoordinator.ensurePrimaryWindow("open-file");
  }
  void handleOpenAttachmentPaths(paths, logger, {
    resolveApplicationWindow: resolveOpenAttachmentTargetWindow,
    authorizePreviewPath: localMediaPreviewPathRegistry.authorize,
  });
}
// macOS 冷启动时 open-file 早于 ready，必须在这里（模块顶层）就注册，否则文件会丢。
app.on("open-file", (event, path) => {
  event.preventDefault();
  routeOpenAttachmentPaths(extractOpenAttachmentPathsFromArgs(["", path]), "open-file");
});
// Windows / Linux 冷启动：文件关联把路径作为启动参数传进来。
routeOpenAttachmentPaths(extractOpenAttachmentPathsFromArgs(process.argv), "startup-argv");

app.on("open-url", (event, url) => {
  event.preventDefault();
  const workspacePath = extractOpenWorkspacePathFromDeepLinkUrl(url);
  if (workspacePath && forceUpdateMainWindowCreationBlocked) {
    logger.warn("[force-update] 已忽略强制升级期间的 open-url workspace 请求");
    focusForceUpdateGateWindow();
    return;
  }
  if (workspacePath && getApplicationWindowsExcludingCuaIndicator().length === 0) {
    // macOS 冷启动 Finder Service 会先触发 open-url，再创建首窗。
    // 把目标目录按 deep link 来源记录，首窗 bootstrap 前仍要走确认 gate。
    startupOpenWorkspaceRequest = { path: workspacePath, source: "deep-link" };
    if (app.isReady()) {
      void primaryWindowCoordinator.ensurePrimaryWindow("open-url-workspace");
    }
    return;
  }
  handleDeepLink(url, logger, {
    confirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
    resolveApplicationWindow: () => getApplicationWindowsExcludingCuaIndicator()[0] ?? null,
  });
});
const gotTheLock = app.requestSingleInstanceLock(createDeepLinkSingleInstanceData(process.argv));
if (!gotTheLock) {
  app.quit();
}
app.on("second-instance", (_event, argv, _workingDirectory, additionalData) => {
  const openAttachmentPaths =
    extractOpenAttachmentPathsFromSingleInstanceData(additionalData) ??
    extractOpenAttachmentPathsFromArgs(argv);
  // 附件和 deep link / 打开目录可能在同一次启动里一起来（第二实例数据两样都带），
  // 早退会把 deep link 丢掉（OAuth、支付回调不处理），所以两样都处理：先路由 deep link / 目录，再投递附件。
  const handledWorkspaceRequest = handleSecondInstanceWorkspaceRequest({
    additionalData,
    argv,
    focusForceUpdateGateWindow,
    forceUpdateBlocked: forceUpdateMainWindowCreationBlocked,
    handleDeepLink: (url, options) => handleDeepLink(url, logger, options),
    handleOpenWorkspacePath: (path, options) =>
      handleOpenWorkspacePath(path, logger, {
        allowWithoutReadyWindow: true,
        ...options,
        resolveApplicationWindow:
          options?.resolveApplicationWindow ??
          (() => getApplicationWindowsExcludingCuaIndicator()[0] ?? null),
      }),
    resolveApplicationWindow: () => getApplicationWindowsExcludingCuaIndicator()[0] ?? null,
    logger,
    workspaceConfirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
  });
  if (openAttachmentPaths.length > 0) {
    // 附件路由自己负责把目标窗口切到前台。
    routeOpenAttachmentPaths(openAttachmentPaths, "second-instance");
    return;
  }
  if (handledWorkspaceRequest) return;

  const win = getApplicationWindowsExcludingCuaIndicator()[0];
  if (win) {
    if (win.isMinimized()) {
      win.restore();
    }
    if (!win.isVisible()) {
      win.show();
    }
    win.focus();
  }
});

// 工单 05 Track H：后台可自由拉伸小浮窗。
// 架构约束：小浮窗不拥有独立 Host / CLI，只通过 HostMessageTypes.AttachServicePort 作为主窗口
// Host 的第二个 renderer attachment 共享会话投影；每个主 BrowserWindow 仍只有一个 window-scoped Local Host。
function resolveMiniWindowTargetMainWindow(): BrowserWindow | null {
  const windows = getMainApplicationWindows();
  if (windows.length === 0) return null;
  if (
    lastFocusedMainWindow &&
    !lastFocusedMainWindow.isDestroyed() &&
    windows.includes(lastFocusedMainWindow)
  ) {
    return lastFocusedMainWindow;
  }
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && windows.includes(focused)) return focused;
  return windows[0] ?? null;
}

function readMiniWindowMainWindowState() {
  const win = resolveMiniWindowTargetMainWindow();
  if (!win || win.isDestroyed()) return null;
  const visible = win.isVisible();
  const minimized = win.isMinimized();
  const anyMainFocused = getMainApplicationWindows().some(
    (candidate) => !candidate.isDestroyed() && candidate.isFocused(),
  );
  const focused = win.isFocused() || anyMainFocused;
  // 部分遮挡仍算前台不弹小浮窗：仅在可见未最小化且失焦时执行 Win32 Z-order 全遮挡检测。
  let fullyOccluded: boolean | undefined;
  if (visible && !minimized && !focused) {
    const ignoreHandles: Array<Buffer | undefined> = [];
    if (miniWindowBrowserWindow && !miniWindowBrowserWindow.isDestroyed()) {
      ignoreHandles.push(miniWindowBrowserWindow.getNativeWindowHandle?.());
    }
    fullyOccluded = isWindowsWindowFullyOccluded(win, { ignoreHandles });
  }
  return {
    visible,
    minimized,
    focused,
    ...(typeof fullyOccluded === "boolean" ? { fullyOccluded } : {}),
  };
}

async function applyMiniWindowShortcutSetting(accelerator: string): Promise<void> {
  const controller = miniWindowControllerRef;
  if (!controller) return;
  try {
    const result = await controller.setShortcutAccelerator(accelerator);
    if (!result.ok && result.conflict) {
      // 改键冲突：保留仍生效的旧快捷键，并把设置回写为旧值，避免下次启动仍尝试冲突键。
      logger.warn(
        `[mini-window] shortcut "${accelerator}" conflicted; kept "${result.accelerator}"`,
      );
      const settings = await mainSettingService.get();
      await mainSettingService.update({
        cuaShortcuts: {
          miniWindow: result.accelerator,
          screenInk: settings.cuaShortcuts?.screenInk ?? CUA_SHORTCUT_DEFAULTS.screenInk,
          inkPalette: settings.cuaShortcuts?.inkPalette ?? CUA_SHORTCUT_DEFAULTS.inkPalette,
          voiceCommand: settings.cuaShortcuts?.voiceCommand ?? CUA_SHORTCUT_DEFAULTS.voiceCommand,
          feedbackBar: settings.cuaShortcuts?.feedbackBar ?? CUA_SHORTCUT_DEFAULTS.feedbackBar,
        },
      });
    }
  } catch (error) {
    logger.warn("[mini-window] failed to apply shortcut setting", error);
  }
}

const miniWindowScreenAdapter: MiniWindowScreenAdapter = {
  getAllDisplays: () => screen.getAllDisplays(),
  getPrimaryDisplay: () => screen.getPrimaryDisplay(),
  getDisplayNearestPoint: (point) => screen.getDisplayNearestPoint(point),
  getCursorScreenPoint: () => screen.getCursorScreenPoint(),
  on: (event, listener) => {
    (screen as unknown as { on(event: string, listener: () => void): void }).on(event, listener);
  },
  removeListener: (event, listener) => {
    (
      screen as unknown as {
        removeListener(event: string, listener: () => void): void;
      }
    ).removeListener(event, listener);
  },
};

const miniWindowGlobalShortcutAdapter: MiniWindowGlobalShortcutPort = {
  register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
  unregister: (accelerator) => globalShortcut.unregister(accelerator),
  isRegistered: (accelerator) => globalShortcut.isRegistered(accelerator),
};

function buildMiniWindowRendererTarget(): MiniWindowRendererTarget {
  const query: Record<string, string> = { windowKind: "mini" };
  const pending = miniWindowPendingSelectSession;
  if (pending) {
    query.sessionId = pending.sessionId;
    if (pending.workspacePath) query.workspacePath = pending.workspacePath;
    if (pending.workspaceIdentity) query.workspaceIdentity = pending.workspaceIdentity;
  }
  return resolveMiniWindowRendererTarget({
    rendererDir: join(import.meta.dirname, "../renderer"),
    devServerUrl: !app.isPackaged ? process.env["ELECTRON_RENDERER_URL"] : undefined,
    query,
  });
}

function sendMiniWindowSelectSession(payload: MiniWindowSelectSessionPayload): void {
  miniWindowPendingSelectSession = payload;
  const win = miniWindowBrowserWindow;
  if (!win || win.isDestroyed()) return; // 窗口尚未创建：创建时经 query 带入
  if (win.webContents.isLoading()) {
    // 冷首屏的显式后台回复也须可通过初始查询读取，避免在 React 挂载前丢失切换事件。
    if (payload.workspacePath)
      miniWindowRevealTarget = { ...payload, workspacePath: payload.workspacePath };
    return; // 加载完成后由 did-finish-load 补发
  }
  miniWindowPendingSelectSession = null;
  win.webContents.send(PlatformChannels.MiniWindowSelectSession, payload);
}

const miniWindowExpandToMainHandler = createMiniWindowExpandToMainHandler({
  getMainWindow: () => {
    const win = resolveMiniWindowTargetMainWindow();
    if (!win || win.isDestroyed()) return null;
    return {
      isMinimized: () => win.isMinimized(),
      restore: () => win.restore(),
      isVisible: () => win.isVisible(),
      show: () => win.show(),
      focus: () => win.focus(),
      sendFocusTask: (payload) => win.webContents.send(PlatformChannels.FocusTask, payload),
    };
  },
  logger,
});

const miniWindowController = createZCodeMiniWindowController({
  createWindow: (opts) =>
    new BrowserWindow(
      opts as unknown as ConstructorParameters<typeof BrowserWindow>[0],
    ) as unknown as MiniWindowWindowLike,
  attachToHost: createMiniWindowAttachToHost({
    createMessageChannel: () => new MessageChannelMain(),
    getMainHost: () => {
      const mainWin = resolveMiniWindowTargetMainWindow();
      if (!mainWin) return null;
      const child = windowHostProcessMap.get(mainWin.webContents.id);
      if (!child || listDisposingHostProcesses().includes(child)) return null;
      const startupPayload = getDatabaseStartupPortPayload(child);
      if (!startupPayload) return null;
      miniWindowBoundMainWindowId = mainWin.webContents.id;
      return { process: child, databaseStartupId: startupPayload.databaseStartupId };
    },
    logger,
  }),
  screen: miniWindowScreenAdapter,
  globalShortcut: miniWindowGlobalShortcutAdapter,
  persistence: createSettingServiceMiniWindowPersistence(mainSettingService),
  rendererTarget: buildMiniWindowRendererTarget,
  preloadPath,
  getMainWindowState: () => readMiniWindowMainWindowState() ?? { visible: false, minimized: false },
  onExpandToMain: (context) => miniWindowExpandToMainHandler(context),
  onVisibilityChanged: (visible) => {
    if (visible) {
      // 冷启动可能早于 renderer 订阅：保留这次显示时的目标供初始读取，不能在可见期间跟随主窗。
      const currentMainTarget = screenInkOverlayControllerRef?.getMainTarget() ?? null;
      const explicit = miniWindowPendingSelectSession;
      miniWindowRevealTarget = explicit?.workspacePath
        ? { ...explicit, workspacePath: explicit.workspacePath }
        : currentMainTarget;
      const win = miniWindowBrowserWindow;
      if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
        win.webContents.send(PlatformChannels.MiniWindowTargetSync, miniWindowRevealTarget);
      }
      const mainWindowId = resolveMiniWindowTargetMainWindow()?.webContents.id;
      if (miniWindowBoundMainWindowId !== null && miniWindowBoundMainWindowId !== mainWindowId) {
        void miniWindowController.reattachToHost();
      }
    }
    // 从小浮窗主动退出时同步关闭画笔，保持「一起退出」。
    if (!visible && screenInkOverlayControllerRef?.isOpen()) {
      void screenInkOverlayControllerRef.close("mini_window_hidden");
    }
    broadcastDesktopFloatingOverlayVisibility();
  },
  onShortcutConflict: (info) => {
    logger.warn(
      `[mini-window] global shortcut "${info.accelerator}" is unavailable; running without it until rebound in settings`,
    );
  },
  onWindowCreated: (win) => {
    const browserWin = win as unknown as BrowserWindow;
    miniWindowBrowserWindow = browserWin;
    browserWin.webContents.on("did-finish-load", () => {
      if (!browserWin.isDestroyed()) {
        // Bug 根因：首次 show() 在 loadURL 刚发起时就 postMessage ServicePort，此时 preload 尚未就绪会被丢弃，
        // 渲染层永久停在 "Connecting to main window session…"；重载后旧 port 也会随页面销毁。
        // 每次 did-finish-load 后统一 reattachToHost()（先 detach 旧句柄再挂载新 attachment）即可根治。
        void miniWindowController.reattachToHost();
        if (screenInkOverlayControllerRef?.isOpen()) {
          miniWindowController.setElevatedForScreenInk(true);
        }
      }
      const pending = miniWindowPendingSelectSession;
      if (!pending || browserWin.isDestroyed()) return;
      miniWindowPendingSelectSession = null;
      browserWin.webContents.send(PlatformChannels.MiniWindowSelectSession, pending);
    });
    browserWin.once("closed", () => {
      if (miniWindowBrowserWindow === browserWin) {
        miniWindowBrowserWindow = null;
        miniWindowRevealTarget = null;
      }
    });
  },
  logger,
});
miniWindowControllerRef = miniWindowController;
setRevealMiniWindowForBackgroundReplyHandler(
  createMiniWindowRevealHandler({
    controller: miniWindowController,
    getMainWindowState: () => readMiniWindowMainWindowState(),
    onSessionSelected: sendMiniWindowSelectSession,
    logger,
  }),
);
app.on("will-quit", () => {
  closeLocalSenseVoiceControlBridge();
  unregisterAllMiniSkydiveShortcuts();
  miniSkydiveFeedbackBar.destroyWindow();
  screenInkOverlayControllerRef?.dispose();
  setRevealMiniWindowForBackgroundReplyHandler(null);
});

app.whenReady().then(async () => {
  // Bugfix：!gotTheLock 时前面仅调用了异步 app.quit()，未阻止 whenReady 回调继续执行，
  // 导致次实例仍会初始化服务、读写 setting.json 甚至建出第二个窗口；未拿到单实例锁时立刻早退。
  if (!gotTheLock) {
    return;
  }
  markMainLaunchAppReady();
  installRequestSecurityDiagnostics(session.defaultSession.webRequest, logger);
  installLocalMediaPreviewProtocol(session.defaultSession.protocol, {
    isPathAuthorized: localMediaPreviewPathRegistry.isAuthorized,
  });
  // 桌面壁纸：库目录在调用时解析，跟随数据目录设置（spec：docs/ui/desktop-wallpaper.md）。
  const resolveDesktopWallpaperStoreDir = () => getDesktopWallpaperStoreDir(getAppConfigDir());
  installDesktopWallpaperProtocol(session.defaultSession.protocol, resolveDesktopWallpaperStoreDir);
  registerDesktopWallpaperIpc({
    ipcMain,
    fromWebContents: (contents) => BrowserWindow.fromWebContents(contents),
    dialog,
    screen,
    createImageFromBuffer: (buffer) => nativeImage.createFromBuffer(buffer),
    getStoreDir: resolveDesktopWallpaperStoreDir,
    getReferencedFileId: async () =>
      (await mainSettingService.get()).desktopWallpaper?.fileId ?? null,
    logger,
  });
  // 插件 UI 沙箱：注册表 + renderer 可调 IPC；scheme 的 privileged 注册已随 zcode-media 在 ready 前完成。
  installPluginSandboxHost({
    preloadPath: join(import.meta.dirname, "../preload/pluginSandbox.cjs"),
    rendererDir: join(import.meta.dirname, "../renderer"),
    aliasDir: join(import.meta.dirname, "../plugin-sandbox"),
    // Gen UI / MCP App 的摄像头/麦克风等权限确认框跟随界面语言（以前按系统语言）。
    getApplicationLocale: () => currentApplicationLocale,
    // 开发模式 out/renderer 没有 shell 产物，从 renderer dev server 代理（同 cua-permission-panel 的做法）。
    ...(!app.isPackaged && process.env["ELECTRON_RENDERER_URL"]
      ? { devServerUrl: process.env["ELECTRON_RENDERER_URL"] }
      : {}),
    logger: console,
    // e2e L05（配额）：只在 e2e run 里允许缩小注册表容量。
    ...(process.env.ZCODE_E2E_RUN_ID?.trim() &&
    Number.isInteger(Number(process.env.ZCODE_E2E_PLUGIN_SANDBOX_MAX_ENTRIES)) &&
    Number(process.env.ZCODE_E2E_PLUGIN_SANDBOX_MAX_ENTRIES) > 0
      ? { registryMaxEntries: Number(process.env.ZCODE_E2E_PLUGIN_SANDBOX_MAX_ENTRIES) }
      : {}),
  });
  // Gen UI 轻量共进程 iframe 宿主：独立 zcode-gen-ui:// 协议、按项目 group hash 与跨源 CSP；
  // 与 MCP App <webview> 沙箱和 64 配额彻底分离。
  installGenUiIframeHost({
    aliasDir: join(import.meta.dirname, "../plugin-sandbox"),
    protocol: session.defaultSession.protocol,
    logger: console,
  });
  installBrowserLocalPreview(
    session.fromPartition(EMBEDDED_BROWSER_PARTITION),
    (message) => logger.warn(message),
    (message) => logger.debug(message),
  );
  installBrowserRestoreBootstrapProtocol(
    session.fromPartition(EMBEDDED_BROWSER_PARTITION).protocol,
  );
  // Bootstrap: 从设置文件读取自定义数据目录，在所有 host 进程启动前生效
  let loadedBootstrapLocale = false;
  let bootstrapSettings: AppSettings | undefined;
  try {
    bootstrapSettings = await mainSettingService.get();
    if (bootstrapSettings.dataBaseDir) {
      setDataBaseDir(bootstrapSettings.dataBaseDir);
    }
    if (bootstrapSettings.locale) {
      loadedBootstrapLocale = true;
      currentApplicationLocale = bootstrapSettings.locale;
      applicationLocaleResolved = true;
    }
    currentReplyLanguage = bootstrapSettings.replyLanguage ?? null;
    // Linux 默认值归位迁移（spec：docs/desktop/linux-close-to-tray.md）：shared 迁移无平台
    // 概念、曾把存量 Linux 用户归为 true，但 Linux 此前无设置入口，存量 true 非用户显式
    // 选择；首次启动强制归位为默认关并落标记，之后尊重用户选择。
    const closeToTrayBootstrap = resolveCloseToTrayBootstrapValue({
      platform: process.platform,
      stored: bootstrapSettings.closeToTrayOnWindows,
      linuxMigrationInitialized: bootstrapSettings.closeToTrayLinuxMigrationInitialized,
    });
    // CR-02：必须 await 持久化完成再继续启动，renderer 设置页才不会读到文件旧值。
    // 写失败时不阻断启动，但内存值回退为文件当前值（resolveCloseToTrayRuntimeValue）：
    // 持久层不可写时维持"文件是唯一可信来源"，避免 main 按 false、设置页显示 true 的
    // 双数据源；迁移在下次启动重试，失败期间保持迁移未完成的旧行为。
    let closeToTrayMigrationPersisted = true;
    if (closeToTrayBootstrap.needsLinuxMigration) {
      try {
        await mainSettingService.update({
          closeToTrayOnWindows: false,
          closeToTrayLinuxMigrationInitialized: true,
        });
      } catch (error) {
        closeToTrayMigrationPersisted = false;
        logger.warn("[settings] failed to persist linux close-to-tray default migration", error);
      }
    }
    closeToTrayOnWindows = resolveCloseToTrayRuntimeValue({
      platform: process.platform,
      stored: bootstrapSettings.closeToTrayOnWindows,
      linuxMigrationInitialized: bootstrapSettings.closeToTrayLinuxMigrationInitialized,
      migrationPersisted: closeToTrayMigrationPersisted,
    });
    keepAwakeWhileRunning = bootstrapSettings.keepAwakeWhileRunning ?? false;
    currentDesktopZoomLevel = clampDesktopZoomLevel(bootstrapSettings.desktopZoomLevel ?? 0);
    currentDesktopWindowSize = bootstrapSettings.desktopWindowSize;
    currentDesktopWallpaper = bootstrapSettings.desktopWallpaper ?? null;
    // 窗口 Host 启动前先同步 CUA 总开关与保活分钟数，但不预拉 cua-driver 子进程（由 tools/call 懒启）。
    cuaDriverProcessManager.setSettings({
      cuaEnabled: bootstrapSettings.cuaEnabled === true,
      ...(bootstrapSettings.cuaKeepAliveMinutes !== undefined
        ? { cuaKeepAliveMinutes: bootstrapSettings.cuaKeepAliveMinutes }
        : {}),
    });
    if (bootstrapSettings.cuaEnabled !== true) {
      void cuaMcpBridge.terminateProxy("cua-disabled");
    } else if (bootstrapSettings.cuaKeepAliveMinutes !== undefined) {
      cuaMcpBridge.rescheduleIdleTimer();
    }
    applyMiniSkydiveSettingsSnapshot(bootstrapSettings);
    // 全局 keep-awake：启动时若设置已开，立刻持有 powerSaveBlocker，不必等设置变更事件。
    reconcileKeepAwakeBlocker();
  } catch {
    // 读取失败不影响启动，使用默认 homedir
  }

  // 首次启动尚无持久化语言时，先完成同一份系统回退，避免 CDN 误用默认中文。
  if (!loadedBootstrapLocale) {
    currentApplicationLocale = resolveSystemApplicationLocale();
  }
  applicationLocaleResolved = true;

  // 清单只属于预装进程；异步读取不能成为 Host 或聊天的启动屏障。
  const preinstalledToolsConfiguration = loadPreinstalledToolsCatalog(logger).then((tools) => ({
    dataRoot: getZCodeDataRootDir(),
    release: resolvePreinstalledToolsRelease({
      runtimeEnv: desktopRuntimeEnv,
      productFlavor: ZCODE_PRODUCT_FLAVOR,
    }),
    tools,
    windowsEntryShim: resolvePreinstalledEntryShimPath(),
  }));
  preinstalledToolsProcess = spawnPreinstalledToolsProcess({
    configuration: preinstalledToolsConfiguration,
    hostProcessLocalEnv,
    logger,
    windows: getMainApplicationWindows,
  });

  // scheduler 也会打开 tasks-index；等 Host 完成统一准备，避免在启动页出现前抢先迁移。
  configureDatabaseStartupQuit(() => {
    markExplicitQuit("database-startup-exit");
    app.quit();
  });
  onLocalDatabaseStartupReady(() => {
    try {
      cronScheduler = spawnCronScheduler({
        hostProcessLocalEnv,
        logger,
        resolveDispatchHost: resolveCronDispatchHost,
        // keep-awake 已改为纯设置驱动；计数上报保留给后续诊断/配额用途，不再联动 blocker。
        onOffPeakActiveCountChanged: () => {},
      });
    } catch (error) {
      logger.error("[cron-scheduler] failed to spawn scheduler process:", error);
    }
  });

  if (process.platform === "win32") {
    // 打包态必须与 NSIS 快捷方式使用同一 AUMID，否则 Shell 把它们当成不同应用。
    // 使用构建期产品身份，不依赖用户机器环境；开发态继续保持独立身份。
    app.setAppUserModelId(
      resolveWindowsAppUserModelIdForFlavor(ZCODE_PRODUCT_FLAVOR, { isPackaged: app.isPackaged }),
    );
  }

  applyAppIcon(iconPath);
  // Electron 的 net.request 只能在 app ready 后使用；灰度请求仍是旁路预热，不阻塞首个 Host。
  // 预热曾在读取持久化语言之前启动，X-Client-Language 会带默认语言并进入 1 小时缓存；
  // 必须在 currentApplicationLocale 确定之后再启动。
  void desktopContextPromptRollout?.refresh();
  installFinderOpenFolderWorkflow({
    platform: process.platform,
    locale: currentApplicationLocale,
    homeDir: app.getPath("home"),
    logger,
  });
  await installWindowsOpenFolderContextMenu({
    platform: process.platform,
    executablePath: process.execPath,
    argv: process.argv,
    isDefaultApp: Boolean(process.defaultApp),
    locale: currentApplicationLocale,
    logger,
  });
  try {
    await applyDesktopChromiumNetworkPolicies(session, bootstrapSettings ?? {}, logger);
  } catch (error) {
    logger.warn("[desktop-network] Chromium network policy bootstrap failed:", error);
  }

  // 内置浏览器权限闸门（CNVD 未授权访问修复）：必须在任何 guest attach 前完成注册。
  // 弹窗桥把策略决策点接到主窗口 UI；store 落盘「访问此网站时允许/阻止」的站点同意记录。
  const embeddedBrowserPermissionUiBridge = createEmbeddedBrowserPermissionUiBridge({ logger });
  embeddedBrowserPermissionUiBridge.registerResolveListener();
  setActiveEmbeddedBrowserPermissionUiBridge(embeddedBrowserPermissionUiBridge);
  try {
    await applyEmbeddedBrowserPermissionPolicy(session.fromPartition(EMBEDDED_BROWSER_PARTITION), {
      logger,
      prompt: embeddedBrowserPermissionUiBridge.promptPermission,
      devicePicker: embeddedBrowserPermissionUiBridge.devicePicker,
      onDisplayMediaRequest: embeddedBrowserPermissionUiBridge.onDisplayMediaRequest,
      store: createEmbeddedBrowserSitePermissionStore(
        join(app.getPath("userData"), "embedded-browser-site-permissions.json"),
      ),
    });
  } catch (error) {
    logger.warn("[embedded-browser-permission] policy bootstrap failed:", error);
  }

  await hydratePendingPostUpdateReleaseNotes(mainSettingService);
  logWindowsBundledRuntimeIntegrityDiagnostic();

  // 启动自动更新检查（后台执行，不阻塞主界面）
  // Preview 身份无论连接哪个后端都不自动更新：stable feed 上只分发正式 ZCode 安装包，
  // 不向 Preview 渠道提供更新。构建期未启用自动更新时同样不更新
  // （见 docs/desktop/build-time-optional-capabilities.md）。
  // Zeno 生产包默认启用 GitHub Releases 应用内自动更新（显式设置 ZCODE_AUTO_UPDATE=0 可关闭）；
  // 若切回官方 manifest 源（ZCODE_UPDATE_PROVIDER=manifest），仍严格遵循构建期 ZCODE_AUTO_UPDATE_ENABLED。
  const isManifestProviderExplicit = process.env.ZCODE_UPDATE_PROVIDER === "manifest";
  const shouldEnableGithubAutoUpdate =
    ZCODE_PRODUCT_FLAVOR === "production" &&
    !isManifestProviderExplicit &&
    process.env.ZCODE_AUTO_UPDATE !== "0";
  void initAutoUpdater({
    enabled:
      ZCODE_PRODUCT_FLAVOR === "production" &&
      (ZCODE_AUTO_UPDATE_ENABLED || shouldEnableGithubAutoUpdate),
    onInstallVerificationFailed: () => openUpdateStatusWindow(),
    onBeforeQuitAndInstall: async () => {
      // 更新安装不弹第二个退出框。若迁移先获准，保留已下载更新，等用户稍后重试。
      if (activeDataBaseDirMigration || quitConfirmationOpen) {
        logger.info(
          "[auto-update] install deferred during data directory migration or quit confirmation",
        );
        return false;
      }
      notifyStabilityLifecycle("update_install");
      await prepareAppQuit("auto-update quitAndInstall", "update-install");
      if (process.platform === "win32") {
        await prepareWindowsProcessesForUpdateInstall();
      }
    },
    settingService: mainSettingService,
    locale: currentApplicationLocale,
    deviceMid,
    resolveEndpointOrigin: resolveCurrentZCodeEndpointOrigin,
    resolveZcodeJwtToken: () => autoUpdateCredentialService.load("zcodejwttoken"),
    updateFeedSource: resolveUpdateFeedSourceFromStartupConfig({
      argv: process.argv,
      env: process.env,
    }),
  });

  if (process.platform === "darwin" || process.platform === "win32") {
    app.clearRecentDocuments();
  }

  rebuildMenu();
  configureDockMenu(
    () =>
      getDesktopMenuLabelByLocale(
        currentApplicationLocale,
        desktopMenuMessageIds.dockShowCurrentWindow,
      ),
    () => showCurrentWindowFromDock(primaryWindowCoordinator),
  );
  const desktopTrayOptions = {
    getLocale: () => currentApplicationLocale,
    showCurrentWindow: () =>
      primaryWindowCoordinator.ensurePrimaryWindow("tray-show-current-window"),
    executeDesktopCommand: executeDesktopCommandForApp,
    quitApp: () => {
      markExplicitQuit("tray-quit");
      app.quit();
    },
    logger,
  };
  // CR-01：托盘实例是否创建成功必须成为可隐藏能力的一部分。DBus watcher 只能证明桌面
  // 可能有 host，new Tray() 仍可能因图标缺失/会话未就绪抛错；此时隐藏窗口会让用户失去
  // 唯一入口（失联）。trayReady 由创建结果置位，关窗与设置页能力查询都读它。
  if (process.platform === "win32") {
    desktopTrayReady = createDesktopTray(desktopTrayOptions) !== null;
  }

  const ensureLinuxDesktopTray = async (): Promise<void> => {
    if (process.platform !== "linux" || desktopTrayReady) {
      return;
    }
    // Linux 托盘创建跟随能力而非设置开关（spec：docs/desktop/linux-close-to-tray.md）：
    // 无 StatusNotifierWatcher 的桌面（GNOME 默认）上 new Tray() 静默失败，注册无人渲染的
    // DBus name 没有意义；能力探测通过后再创建。用户装扩展后经设置页查询也会走到这里补建。
    const capability = await closeToTrayCapabilityMonitor.refresh();
    if (capability.supported) {
      desktopTrayReady = createDesktopTray({ ...desktopTrayOptions, platform: "linux" }) !== null;
      // 托盘补建成功时回放当前未读数：创建前已有的未读不能等到下一次计数变化才出现在红点上。
      if (desktopTrayReady) {
        syncApplicationUnreadBadge(windowUnreadCountMap);
      }
    }
  };
  if (process.platform === "linux") {
    void ensureLinuxDesktopTray().catch((error: unknown) => {
      logger.warn("[desktop-tray] linux tray capability probe failed", error);
    });
  }

  registerAppControlNavigationIpc(ipcMain, (contents) => BrowserWindow.fromWebContents(contents));
  // 平台与远控两组 IPC 共用同一确认器，打开可执行类文件时语言跟随当前应用设置。
  const confirmExecutableFileOpen = createExecutableFileOpenConfirmer(
    () => currentApplicationLocale,
  );
  ipcMain.handle(PlatformChannels.GetDesktopFloatingOverlayVisibility, () =>
    getDesktopFloatingOverlayVisibility(),
  );
  screenInkOverlayController.registerIpc(ipcMain);
  void screenInkOverlayController.refreshShortcut();
  miniSkydiveFeedbackBar.registerIpc(ipcMain);
  void mainSettingService
    .get()
    .then((s) => {
      applyMiniSkydiveSettingsSnapshot(s);
      refreshMiniSkydiveShortcuts();
    })
    .catch(() => undefined);
  await cuaMcpBridgeStartPromise;
  await miniSkydiveProcessManager
    .ensureControlBridge()
    .then(({ url, token }) => {
      hostProcessLocalEnv[MINI_SKYDIVE_CONTROL_URL_ENV] = url;
      hostProcessLocalEnv[MINI_SKYDIVE_CONTROL_TOKEN_ENV] = token;
    })
    .catch((error) => {
      logger.warn("[miniskydive] failed to start control bridge", error);
    });
  const assertMiniSkydiveLocalSender = (event: { sender?: { id?: number } }): void => {
    if (!isMiniSkydiveDesktopLocalAuthority()) {
      throw new Error("MiniSkydive is only available on desktop-local authority");
    }
    const senderId = event.sender?.id;
    if (
      senderId === undefined ||
      !getMainApplicationWindows().some(
        (win) => !win.isDestroyed() && win.webContents.id === senderId,
      )
    ) {
      throw new Error("Unauthorized MiniSkydive IPC sender");
    }
  };
  ipcMain.handle(PlatformChannels.GetMiniSkydiveStatus, () => ({
    ...miniSkydiveProcessManager.getStatus(),
    enabled: cachedMiniSkydiveEnabled,
    serviceAuthorityMode: isMiniSkydiveDesktopLocalAuthority()
      ? "desktop-local"
      : process.env.SERVICE_AUTHORITY_MODE || "standalone-server",
  }));
  ipcMain.handle(PlatformChannels.InstallMiniSkydive, async (event) => {
    assertMiniSkydiveLocalSender(event);
    const status = await miniSkydiveProcessManager.install();
    refreshMiniSkydiveShortcuts();
    return { ...status, enabled: cachedMiniSkydiveEnabled, serviceAuthorityMode: "desktop-local" };
  });
  ipcMain.handle(PlatformChannels.InstallMiniSkydiveAudio, async (event) => {
    assertMiniSkydiveLocalSender(event);
    return miniSkydiveProcessManager.installAudio();
  });
  ipcMain.handle(PlatformChannels.UninstallMiniSkydiveAudio, async (event) => {
    assertMiniSkydiveLocalSender(event);
    return miniSkydiveProcessManager.uninstallAudio();
  });
  ipcMain.handle(PlatformChannels.InstallMiniSkydiveSileroVad, async (event) => {
    assertMiniSkydiveLocalSender(event);
    return miniSkydiveProcessManager.installSileroVad();
  });
  ipcMain.handle(PlatformChannels.UninstallMiniSkydiveSileroVad, async (event) => {
    assertMiniSkydiveLocalSender(event);
    return miniSkydiveProcessManager.uninstallSileroVad();
  });
  ipcMain.handle(PlatformChannels.CancelMiniSkydiveInstall, async (event) => {
    assertMiniSkydiveLocalSender(event);
    return miniSkydiveProcessManager.cancelInstall();
  });
  ipcMain.handle(PlatformChannels.UninstallMiniSkydive, async (event) => {
    assertMiniSkydiveLocalSender(event);
    // 卸载顺序契约（spec §2.2）：先复位 miniSkydiveEnabled=false 并执行关闭强清（不等保活倒计时），
    // 再删除整个 {dataBaseDir}/.zcode/tools/miniskydive/ 目录，保证 Windows 下 .venv 不被进程锁占用。
    await mainSettingService.update({ miniSkydiveEnabled: false });
    applyMiniSkydiveSettingsSnapshot(await mainSettingService.get());
    await forceStopMiniSkydive("uninstall");
    const status = await miniSkydiveProcessManager.uninstall();
    refreshMiniSkydiveShortcuts();
    for (const win of getMainApplicationWindows()) {
      if (!win.isDestroyed()) win.webContents.send(PlatformChannels.SettingsChanged);
    }
    return { ...status, enabled: false, serviceAuthorityMode: "desktop-local" };
  });
  ipcMain.handle(PlatformChannels.GetMiniSkydiveDisplays, () =>
    isMiniSkydiveActiveAllowed()
      ? miniSkydiveProcessManager.getDisplays()
      : { displayTarget: cachedMiniSkydiveRuntimeConfig.displayTarget, displays: [] },
  );
  ipcMain.handle(PlatformChannels.SetMiniSkydiveDisplay, async (_event, target: unknown) => {
    const val = typeof target === "string" && target.trim() ? target.trim() : "auto";
    cachedMiniSkydiveRuntimeConfig = { ...cachedMiniSkydiveRuntimeConfig, displayTarget: val };
    await mainSettingService.update({ miniSkydiveDisplayTarget: val }).catch(() => undefined);
    if (isMiniSkydiveActiveAllowed()) await miniSkydiveProcessManager.setDisplayTarget(val);
  });
  const isAuthorizedCuaToolSender = (senderId: number | undefined): boolean =>
    senderId !== undefined &&
    getMainApplicationWindows().some(
      (win) => !win.isDestroyed() && win.webContents.id === senderId,
    );
  const parseCuaToolId = (raw: unknown): CuaToolId | null => {
    const parsed = cuaToolIdSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  };
  ipcMain.handle(PlatformChannels.GetCuaToolStatus, async (event, rawToolId: unknown) => {
    const toolId = parseCuaToolId(rawToolId);
    if (!toolId || !isAuthorizedCuaToolSender(event.sender?.id)) {
      return {
        toolId: toolId ?? "cua-driver",
        installed: false,
        phase: "error",
        authority: "remote-fail-closed",
        error: toolId ? "unauthorized_sender" : "invalid_tool_id",
      };
    }
    return cuaToolInstaller.getStatus(toolId);
  });
  ipcMain.handle(PlatformChannels.InstallCuaTool, async (event, rawToolId: unknown) => {
    const toolId = parseCuaToolId(rawToolId);
    if (!toolId || !isAuthorizedCuaToolSender(event.sender?.id)) {
      return {
        toolId: toolId ?? "cua-driver",
        installed: false,
        phase: "error",
        authority: "remote-fail-closed",
        error: toolId ? "unauthorized_sender" : "invalid_tool_id",
      };
    }
    const status = await cuaToolInstaller.install(toolId);
    if (toolId === "cua-driver" && status.installed) {
      const settings = await mainSettingService.get().catch(() => undefined);
      const cuaEnabled = settings?.cuaEnabled === true;
      cuaDriverProcessManager.setSettings({
        cuaEnabled,
        ...(settings?.cuaKeepAliveMinutes !== undefined
          ? { cuaKeepAliveMinutes: settings.cuaKeepAliveMinutes }
          : {}),
      });
      // 安装/升级后重置旧代理与守护进程，并广播 tools/list_changed 让已打开会话无需重开即可刷新工具列表。
      await Promise.all([
        cuaMcpBridge.terminateProxy("tool-installed"),
        cuaDriverProcessManager.terminate("tool-installed"),
      ]);
      cuaMcpBridge.notifyToolsListChanged();
    }
    return status;
  });
  ipcMain.handle(PlatformChannels.CancelCuaToolInstall, async (event, rawToolId: unknown) => {
    const toolId = parseCuaToolId(rawToolId);
    if (!toolId || !isAuthorizedCuaToolSender(event.sender?.id)) return false;
    return cuaToolInstaller.cancel(toolId);
  });
  ipcMain.handle(PlatformChannels.UninstallCuaTool, async (event, rawToolId: unknown) => {
    const toolId = parseCuaToolId(rawToolId);
    if (!toolId || !isAuthorizedCuaToolSender(event.sender?.id)) {
      return {
        toolId: toolId ?? "cua-driver",
        installed: false,
        phase: "error",
        authority: "remote-fail-closed",
        error: toolId ? "unauthorized_sender" : "invalid_tool_id",
      };
    }
    if (toolId === "cua-driver") {
      await Promise.all([
        cuaMcpBridge.terminateProxy("tool-uninstalled"),
        cuaDriverProcessManager.terminate("tool-uninstalled"),
      ]);
      const removed = await cuaToolInstaller.uninstall("cua-driver");
      cuaMcpBridge.notifyToolsListChanged();
      await cuaDriverProcessManager.doctor().catch(() => undefined);
      return removed;
    }
    // 卸载 sensevoice 前必须先终止本地守护进程，释放 Windows DLL/ONNX 文件锁。
    await localSenseVoiceProcessManager.prepareForUninstall();
    return cuaToolInstaller.uninstall("sensevoice");
  });
  await ensureLocalSenseVoiceControlBridgeStarted().catch((error) => {
    logger.warn("[local-sensevoice] failed to start control bridge", error);
  });
  if (miniWindowControllerRef) {
    registerMiniWindowIpc({
      ipcMain: {
        handle: (channel, listener) =>
          ipcMain.handle(channel, (event, payload) => listener(event, payload)),
      },
      controller: miniWindowControllerRef,
      isMainWindowWebContents: (webContentsId) =>
        getMainApplicationWindows().some((win) => win.webContents.id === webContentsId),
      logger,
    });
  }
  void miniWindowControllerRef?.initialize();
  // 让画笔窗口在 CUA 活跃时也把 host 广播中的 cursor-event 接入 Track D overlay 已由 Main 内部 attachment 承担。
  // 同时监听主窗口 Host 的原始 CUA 广播消息（即便画笔未打开，也保持 AI 虚拟光标正常隐藏/显示）。
  for (const child of windowHostProcessMap.values()) {
    child.on("message", (msg: unknown) => {
      screenInkOverlayController.handleHostPushMessage(msg);
    });
  }
  registerPlatformIpcHandlers({
    fetchHelpConfig: readHelpConfig,
    updateDataBaseDir: updateDataBaseDirForWindow,
    logger,
    confirmExecutableFileOpen,
    // CDP-on-guest pivot：renderer `<webview>` dom-ready 上报 guest webContentsId → attach。
    attachBrowserGuest: (key, webContentsId, options) => {
      const result = browserGuestManager.attachGuest(key, webContentsId, options);
      if (result.ok && options?.windowId !== undefined) {
        embeddedBrowserDialogController.bindGuest(key, webContentsId, options.windowId);
      }
      return result;
    },
    updateBrowserGuestViewport: (tabId, viewport, windowId) =>
      browserGuestManager.updateViewportFromRenderer(tabId, viewport, windowId),
    reportBrowserScreenshotSurfaceReady: (windowId, senderWebContentsId, payload) => {
      logger.debug("[browser-screenshot-surface] renderer ready", {
        windowId,
        senderWebContentsId,
        requestId: payload.requestId,
        tabId: payload.tabId,
        webContentsId: payload.webContentsId,
        viewport: payload.viewport,
        surfaceScale: payload.surfaceScale,
      });
      browserScreenshotSurfaceCoordinator.handleReady({
        windowId,
        senderWebContentsId,
        payload,
      });
    },
    browserViewResidencyHandlers: {
      detachBrowserGuest: (key, webContentsId, windowId) =>
        browserGuestManager.detachGuestBeforeReplacement(key, webContentsId, windowId),
      closeBrowserTab: (payload) => browserGuestManager.closeTabFromRenderer(payload),
      reportBrowserTabResidency: (payload) => browserGuestManager.reportResidency(payload),
      promoteDraftBrowserTabs: (payload) => browserGuestManager.promoteDraftTabs(payload),
      acknowledgeBrowserTabSuspend: (payload) => browserGuestManager.acknowledgeSuspend(payload),
      ensureBrowserTabResident: (payload) =>
        browserGuestManager.ensureResidentFromRenderer(payload),
      restoreBrowserTabs: (payload) => browserGuestManager.restoreTabs(payload),
    },
    applyReplyLanguage,
    applyApplicationLocale: async (locale) => {
      currentApplicationLocale = locale;
      applicationLocaleResolved = true;
      // Host 的 ZCode endpoint 请求以此为实时语言；setting.json 写入可能滞后或失败，不能作为来源。
      for (const child of windowHostProcessMap.values()) {
        child.postMessage({ type: HostMessageTypes.ApplicationLocaleChanged, locale });
      }
      windowsCuaOperationIndicator.refreshContent();
      rebuildMenu();
      for (const win of getApplicationWindowsExcludingCuaIndicator()) {
        if (!win.isDestroyed()) {
          win.webContents.send(PlatformChannels.ApplicationLocaleChanged, currentApplicationLocale);
        }
      }
      installFinderOpenFolderWorkflow({
        platform: process.platform,
        locale: currentApplicationLocale,
        homeDir: app.getPath("home"),
        logger,
      });
      // Windows Explorer 右键菜单是注册表持久项，renderer 切换语言不会自动刷新。
      // 这里跟 macOS Finder Service 一样在 locale 变化时重写菜单文案，避免继续显示旧语言。
      await installWindowsOpenFolderContextMenu({
        platform: process.platform,
        executablePath: process.execPath,
        argv: process.argv,
        isDefaultApp: Boolean(process.defaultApp),
        locale: currentApplicationLocale,
        logger,
      });
      configureDockMenu(
        () =>
          getDesktopMenuLabelByLocale(
            currentApplicationLocale,
            desktopMenuMessageIds.dockShowCurrentWindow,
          ),
        () => showCurrentWindowFromDock(primaryWindowCoordinator),
      );
    },
    focusWorkspaceInExistingWindow: (path, extra) =>
      focusWorkspaceInExistingWindow(path, windowWorkspaceMap, extra),
    windowWorkspaceMap,
    windowUnreadCountMap,
    resolveSystemLocale: resolveSystemApplicationLocale,
    currentApplicationLocale: () => currentApplicationLocale,
    executeDesktopCommand: executeDesktopCommandForApp,
    acknowledgePostUpdateReleaseNotes: (version) =>
      acknowledgePostUpdateReleaseNotes(version, mainSettingService),
    syncActiveTaskSession: (windowId, sessionId) =>
      cuaPipFocusRouter.updateActiveSession(windowId, sessionId),
    syncTaskRealtimeWorkspaceKeys: (windowId, workspaceKeys) => {
      const hostId = windowTaskRealtimeHostIdMap.get(windowId);
      if (hostId) {
        taskRealtimeBus.updateHostWorkspaceKeys(hostId, workspaceKeys);
      }
    },
    getUpdateState: getAutoUpdaterState,
    openUpdateStatusWindow,
    getAutoUpdatePreferences,
    setAutoDownloadAndInstallUpdates,
    getDesktopSessionActivity: () => ({
      runningAgentSessionCount: getRunningAgentSessionCount(),
    }),
    syncWebRemoteControlWorkspaces: (windowId, workspaces) => {
      webRemoteControlManager.syncAvailableWorkspaces(windowId, workspaces);
      void webRemoteControlManager.restorePreviouslyEnabled(windowId, workspaces);
    },
    syncAppSettings: syncImmediateAppSettings,
    // 设置页置灰查询：monitor 带 stale 缓存，装完 AppIndicator 扩展重开设置页即可刷新。
    // 设置页置灰查询：先确保托盘实例就绪（用户装扩展后首次查询会补建），再返回合并了
    // trayReady 的最终能力，避免设置页显示可开启但关窗实际走确认退出的不一致（CR-01）。
    refreshCloseToTrayCapability: async () => {
      await ensureLinuxDesktopTray();
      const capability = await closeToTrayCapabilityMonitor.refresh();
      return {
        supported: resolveCloseToTraySupported({
          platform: process.platform,
          desktopTrayReady,
          capabilitySupported: capability.supported,
        }),
        gnomeLikeWithoutTray: capability.gnomeLikeWithoutTray,
      };
    },
    setShortcutRecordingActive,
    deviceMid,
  });

  disposeRendererActionTraceIpc = registerRendererActionTraceIpc({
    rollout: rendererActionTraceRollout,
    broker: rendererActionTraceBroker,
    env: process.env,
    logger,
  });

  registerRemoteIpcHandlers({
    logger,
    confirmExecutableFileOpen,
    appTelemetryRuntime,
    onOAuthCallbackHandledSideEffect: () => {
      void armsUserIdentitySync.refresh();
    },
    appTelemetryCore,
    reportRemoteUsageEvent: reportRemoteUsageEventForRenderer,
    armsCustomContext: {
      deviceMid,
      platform: process.platform,
      appVersion: ZCODE_VERSION,
      armsEnv: mapZCodeEnvToArmsRumEnv(desktopRuntimeEnv),
    },
    finalArmsCustomEventE2EEnabled: shouldEnableE2ETestBridge(process.env),
    webRemoteControlManager,
    createRemoteWorkspaceSession: remoteSessionManager.createRemoteWorkspaceSession,
    getRemoteConnectionStats: remoteSessionManager.getRemoteConnectionStats,
    disposeRemoteWorkspaceSession: remoteSessionManager.disposeRemoteWorkspaceSession,
    cancelPendingRemoteWorkspaceSessionsForWindow:
      remoteSessionManager.cancelPendingRemoteWorkspaceSessionsForWindow,
    bindRemoteWorkspaceSessionContext: remoteSessionManager.bindRemoteWorkspaceSessionContext,
    confirmRendererAttachmentReady: remoteSessionManager.confirmRendererAttachmentReady,
    attachSourceSettings: (sender, sourceServerId) => {
      const child = windowHostProcessMap.get(sender.id);
      if (!child) throw new Error("Desktop Window Host is unavailable");
      const { port1, port2 } = new MessageChannelMain();
      const attachmentId = `source-settings-${randomUUID()}`;
      child.postMessage(
        {
          type: HostMessageTypes.AttachServicePort,
          requestId: randomUUID(),
          attachmentId,
          clientMode: "desktop-continuous",
          scope: { kind: "source-settings", sourceServerId },
        },
        [port2],
      );
      sender.postMessage(
        InternalChannels.SourceSettingsServicePort,
        { attachmentId, sourceServerId },
        [port1],
      );
      return { attachmentId };
    },
    isDockerDaemonAvailable,
    listAvailableWSLDistros,
    listAvailableDockerContainers,
    listSSHConfigAliases,
  });

  // 等待 ARMS 完成 init（含渲染进程注入监听），避免首窗 dom-ready 早于 SDK 注册导致无上报
  await armsInitPromise;

  // ARMS init 完成后首次写入 user.name（落 device_mid）
  void armsUserIdentitySync.refresh();

  configureDesktopStabilityTelemetry({
    deviceMid,
    platform: process.platform,
    appVersion: ZCODE_VERSION,
    armsEnv: mapZCodeEnvToArmsRumEnv(desktopRuntimeEnv),
  });
  configureDesktopResourceTelemetry({
    deviceMid,
    platform: process.platform,
    appVersion: ZCODE_VERSION,
    armsEnv: mapZCodeEnvToArmsRumEnv(desktopRuntimeEnv),
  });
  configureDesktopMcpTelemetry({
    deviceMid,
    appVersion: ZCODE_VERSION,
    armsEnv: mapZCodeEnvToArmsRumEnv(desktopRuntimeEnv),
  });
  configureDesktopNetworkTelemetry({
    deviceMid,
    platform: process.platform,
    appVersion: ZCODE_VERSION,
    armsEnv: mapZCodeEnvToArmsRumEnv(desktopRuntimeEnv),
  });
  registerDesktopStabilityMonitors(logger, crashCapturePaths);
  registerDesktopResourceTelemetry(logger);
  // 主窗口 renderer 的 60 秒 heap 样本入口；随 App 生命周期常驻，只注册一次。
  registerRendererHeapSampleIpc();
  const defaultDataBaseDir = resolveResolvedDataBaseDir();
  registerDesktopZCodeDataSizeTelemetry({
    context: {
      appVersion: ZCODE_VERSION,
      armsEnv: mapZCodeEnvToArmsRumEnv(desktopRuntimeEnv),
      dataRootKind:
        resolve(getDataBaseDir()) === resolve(defaultDataBaseDir) ? "default" : "custom",
      deviceMid,
      platform: process.platform,
    },
    getSystemIdleTimeSeconds: () => powerMonitor.getSystemIdleTime(),
    isAppBackground: () => resolveResourceUsageScene() === "background",
    isZCodeBusy: () => getRunningAgentSessionCount() > 0,
    logger,
    rootPath: getZCodeDataRootDir(),
    stateFile: join(app.getPath("userData"), "zcode-data-size-telemetry.json"),
  });
  registerDesktopNetworkTelemetry(logger);

  // 本地未打包 dev 构建（app.isPackaged === false）必须跳过远端强制升级 gate。
  // 原因：force-update gate 只看 ZCODE_ENV === "production"，但 dev 构建（如 dev:desktop:cua
  // 连真实后端测 computer use）虽指向 production 后端，版本号却滞后于线上 release（feature
  // 分支不 bump 版本），会被 release minimalVersion 误判为"需强制升级"而启动秒退。force-update
  // 是面向打包发布客户端的安全门，对未打包 dev 运行时无意义。打包版 app.isPackaged === true，
  // gate 照常生效，对真实用户零影响。
  const skipForceUpdateForLocalDevRuntime = !app.isPackaged;
  const forceUpdateGuardResult =
    ZCODE_PRODUCT_FLAVOR === "production" && !skipForceUpdateForLocalDevRuntime
      ? await maybeBlockStartupForForceUpdate({
          resolveZcodeJwtToken: () => autoUpdateCredentialService.load("zcodejwttoken"),
          locale: currentApplicationLocale,
          logger,
          endpointOrigin: await resolveCurrentZCodeEndpointOrigin(),
          onBlocked: () => {
            forceUpdateMainWindowCreationBlocked = true;
          },
        })
      : { blocked: false };
  if (ZCODE_PRODUCT_FLAVOR !== "production") {
    logger.info("[force-update] Preview 跳过远端强制升级检查");
  } else if (skipForceUpdateForLocalDevRuntime) {
    logger.info("[force-update] 本地 dev 构建（未打包）跳过远端强制升级检查");
  }
  if (forceUpdateGuardResult.blocked) {
    return;
  }

  logger.info("[startup] 创建主窗口");
  await primaryWindowCoordinator.ensurePrimaryWindow("app-ready");

  const primaryWindow = getApplicationWindowsExcludingCuaIndicator()[0];
  if (primaryWindow) {
    scheduleReportPerfAppStartAfterMainViewReady(primaryWindow.webContents, logger);
  }

  // 启动后检测 CPU 架构是否匹配（如 Apple 芯片误装 x64 版本经 Rosetta 转译运行），
  // 命中后异步弹框提示安装原生架构版本，不阻塞主界面。
  void maybeWarnArchitectureMismatch({
    locale: currentApplicationLocale,
    logger,
    parentWindow: getApplicationWindowsExcludingCuaIndicator()[0] ?? null,
    icon: nativeImage.createFromPath(iconPath),
  }).catch((error) => {
    logger.warn("[architecture] 架构检测弹框失败:", error);
  });

  const protocolUrl = extractDeepLinkUrlFromArgs(process.argv);
  if (protocolUrl && startupDeepLinkConsumptionGate.shouldHandleReadyProtocolUrl(protocolUrl)) {
    handleDeepLink(protocolUrl, logger, {
      confirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
      resolveApplicationWindow: () => getApplicationWindowsExcludingCuaIndicator()[0] ?? null,
    });
  }
});

app.on("browser-window-created", (_, win) => {
  const windowWebContentsId = win.webContents.id;
  win.on("closed", () => {
    browserScreenshotSurfaceCoordinator.handleWindowDestroyed(win.id);
    browserGuestManager.closeWindow(win.id);
    windowWorkspaceMap.delete(win.id);
    windowTaskRealtimeHostIdMap.delete(win.id);
    if (windowUnreadCountMap.delete(win.id)) {
      syncApplicationUnreadBadge(windowUnreadCountMap);
    }
    // Electron 进入 closed 回调时，win.webContents 可能已经被销毁。
    // 之前这里现取 win.webContents.id，会在关窗收尾阶段抛出 "Object has been destroyed"。
    // 改为在窗口创建时缓存 webContents id，确保清理 OAuth 路由时不再访问已销毁对象。
    clearOAuthRoutesForWindow(windowWebContentsId);
    // 录制中关窗/崩溃时 renderer 不会发复位 IPC，这里按发起 webContents 复位录制态，
    // 防止菜单 accelerator 被永久摘除。
    resetShortcutRecordingForWebContents(windowWebContentsId);
  });
  // 渲染进程崩溃但窗口存活时 closed 不会触发，崩溃路径同样按 owner 复位
  // （owner 不匹配时天然幂等）。
  win.webContents.on("render-process-gone", () => {
    resetShortcutRecordingForWebContents(windowWebContentsId);
  });
});
app.on("window-all-closed", () => {
  if (process.platform === "darwin") {
    // macOS: keep app running when all windows are closed
    return;
  }

  app.quit();
});
app.on("before-quit", (event) => {
  // Windows 最后窗口关闭会在 close 阶段提前确认并标记 forceQuit；
  // macOS 的 Cmd+Q / 菜单退出不会走该窗口关闭确认，必须在 before-quit 保留应用级确认兜底。
  if (
    !forceQuitRef.current &&
    (quitConfirmationOpen || shouldConfirmAppQuit()) &&
    !confirmAppQuit()
  ) {
    event.preventDefault();
    // 托盘退出等显式退出如果被确认框取消，不能继续保留 explicitQuit。
    // 否则用户下一次点 Windows 关闭按钮会绕过“隐藏到托盘”设置，误触发完整退出路径。
    explicitQuitRef.current = false;
    return;
  }

  if (!hasPreparedAppQuit) {
    localMediaPreviewPathRegistry.clear();
    event.preventDefault();
    // 首次 before-quit 立即并行发起 2.5s 硬上限桌面运行时清理（与 prepareAppQuit 共享幂等 dispose/stop），
    // 确保 MiniSkydive / CuaDriver / SenseVoice / 画笔 / 小浮窗在 2.5s 内强清完毕，绝不拖住 Electron 退出。
    void withHardTimeout(
      Promise.allSettled([
        forceStopMiniSkydive("before-quit", { keepProcessManager: false }),
        localSenseVoiceProcessManager.dispose(),
        cuaMcpBridge.dispose(),
        cuaDriverProcessManager.dispose(),
      ]),
      2_500,
      "before-quit-parallel-cleanup",
    );
    void prepareAppQuit("app-before-quit").finally(() => {
      const remainingWindows = getApplicationWindowsExcludingCuaIndicator();
      logger.info(
        `[app-quit] preparation finished, resuming quit with windows=${remainingWindows.length}`,
      );
      // ChromeDriver 关闭最后一个 renderer 后才触发 app.quit 时，
      // 第一次 before-quit 会被异步 host 清理拦截；清理完成时窗口可能仍处于
      // closing 状态，此时重入 app.quit 会被 Electron 忽略，ChromeDriver 会等待
      // 约 70 秒。这里把最后一次退出绑定到真实 closed 事件，不依赖超时猜测。
      if (remainingWindows.length === 0) {
        exitPreparedApp("no-windows-after-preparation");
        return;
      }

      let exitRequested = false;
      const exitAfterLastWindowClosed = () => {
        if (exitRequested || getApplicationWindowsExcludingCuaIndicator().length > 0) {
          return;
        }
        exitRequested = true;
        logger.info("[app-quit] all windows closed after preparation, exiting app");
        exitPreparedApp("all-windows-closed-after-preparation");
      };
      for (const win of remainingWindows) {
        win.once("closed", exitAfterLastWindowClosed);
      }
      app.quit();
    });
  }
});
app.on("activate", () => {
  void primaryWindowCoordinator.ensurePrimaryWindow("app-activate");
});
