/**
 * MiniSkydive 独立扩展设置 Hook：
 * - 平台能力（状态查询、安装/取消/卸载、进度订阅）统一走 useOptionalPlatform()（IPlatformService）；
 * - 设置读写固定走本机 Host（useBaseWorkspaceServices + useSettings），不随远端 workspace 切换而写错机器；
 * - 组件只消费该 Hook，不直接访问 window.zcode。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppSettings, MiniSkydiveInstallProgress, MiniSkydiveRuntimeStatus, RemoteTarget } from "@zcode/shared";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface MiniSkydiveAuthorityContext {
  isDesktop?: boolean;
  remoteSessionId?: string | null;
  remoteTarget?: RemoteTarget | null;
  workspaceIdentity?: string | null;
}

export function useMiniSkydive(authorityContext: MiniSkydiveAuthorityContext = {}) {
  const platform = useOptionalPlatform();
  const localServices = useBaseWorkspaceServices();
  const { settings, update: updateSettings } = useSettings({ services: localServices });
  const [status, setStatus] = useState<MiniSkydiveRuntimeStatus | null>(null);
  const [progress, setProgress] = useState<MiniSkydiveInstallProgress | null>(null);
  const [busy, setBusy] = useState<
    | "install"
    | "audio"
    | "audio-uninstall"
    | "silero-install"
    | "silero-uninstall"
    | "uninstall"
    | "cancel"
    | "enable"
    | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isRemoteContext = Boolean(
    authorityContext.remoteSessionId ||
      authorityContext.remoteTarget ||
      (authorityContext.workspaceIdentity?.trim() &&
        isRemoteWorkspaceIdentity(authorityContext.workspaceIdentity.trim())),
  );
  const hasLocalPlatformBridge = Boolean(platform?.getMiniSkydiveStatus && platform?.installMiniSkydive);
  const isDesktopLocal =
    Boolean(authorityContext.isDesktop) &&
    !isRemoteContext &&
    hasLocalPlatformBridge &&
    (status?.serviceAuthorityMode ? status.serviceAuthorityMode === "desktop-local" : true);

  const refresh = useCallback(async () => {
    if (!platform?.getMiniSkydiveStatus) return;
    try {
      const next = await platform.getMiniSkydiveStatus();
      if (!mountedRef.current) return;
      setStatus(next);
      if (next.progress && (next.installing || next.audioInstalling)) {
        setProgress(next.progress);
      } else if (!next.installing && !next.audioInstalling) {
        setProgress((prev) => (prev && prev.phase !== "error" && prev.phase !== "cancelled" ? null : prev));
      }
    } catch (err) {
      logger.warn("[miniskydive-settings] getMiniSkydiveStatus failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, [platform]);

  useEffect(() => {
    if (!isDesktopLocal) return;
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(timer);
  }, [isDesktopLocal, refresh]);

  useEffect(() => {
    const subscribe = platform?.onMiniSkydiveInstallProgress;
    if (!subscribe) return;
    return subscribe((next) => {
      if (!mountedRef.current) return;
      setProgress(next);
      if (next.phase === "error") {
        setError(next.message || "MiniSkydive install failed");
      }
      if (next.phase === "ready" || next.phase === "error" || next.phase === "cancelled") {
        void refresh();
      }
    });
  }, [platform, refresh]);

  const install = useCallback(async (withAudio = false) => {
    if (!platform?.installMiniSkydive) return;
    setBusy(withAudio ? "audio" : "install");
    setError(null);
    setProgress({ phase: withAudio ? "installing-audio" : "creating-venv", percent: 5 });
    try {
      if (withAudio) {
        await platform.installMiniSkydive?.();
        const next = await (platform.installMiniSkydiveAudio?.() ?? platform.installMiniSkydive());
        if (mountedRef.current) setStatus(next);
      } else {
        const next = await platform.installMiniSkydive();
        if (mountedRef.current) setStatus(next);
      }
      await refresh();
    } catch (err) {
      if (!mountedRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      if (!/cancelled/i.test(message)) {
        setError(message);
        logger.warn("[miniskydive-settings] install failed", { error: message });
      }
    } finally {
      if (mountedRef.current) {
        setBusy(null);
        setProgress((prev) => (prev?.phase === "ready" ? null : prev));
      }
    }
  }, [platform, refresh]);

  const runComponentOp = useCallback(
    async (
      kind: "audio-uninstall" | "silero-install" | "silero-uninstall",
      action: (() => Promise<MiniSkydiveRuntimeStatus>) | undefined,
    ) => {
      if (!action) return;
      setBusy(kind);
      setError(null);
      try {
        const next = await action();
        if (mountedRef.current) setStatus(next);
        await refresh();
      } catch (err) {
        if (!mountedRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        if (!/cancelled/i.test(message)) {
          setError(message);
          logger.warn(`[miniskydive-settings] ${kind} failed`, { error: message });
        }
      } finally {
        if (mountedRef.current) {
          setBusy(null);
          setProgress((prev) => (prev?.phase === "ready" ? null : prev));
        }
      }
    },
    [refresh],
  );

  const uninstallAudio = useCallback(
    () => runComponentOp("audio-uninstall", platform?.uninstallMiniSkydiveAudio),
    [platform?.uninstallMiniSkydiveAudio, runComponentOp],
  );
  const installSileroVad = useCallback(
    () => runComponentOp("silero-install", platform?.installMiniSkydiveSileroVad),
    [platform?.installMiniSkydiveSileroVad, runComponentOp],
  );
  const uninstallSileroVad = useCallback(
    () => runComponentOp("silero-uninstall", platform?.uninstallMiniSkydiveSileroVad),
    [platform?.uninstallMiniSkydiveSileroVad, runComponentOp],
  );

  const cancelInstall = useCallback(async () => {
    if (!platform?.cancelMiniSkydiveInstall) return;
    setBusy("cancel");
    try {
      await platform.cancelMiniSkydiveInstall();
    } finally {
      await refresh();
      if (mountedRef.current) {
        setBusy(null);
        setProgress(null);
      }
    }
  }, [platform, refresh]);

  const uninstall = useCallback(async () => {
    if (!platform?.uninstallMiniSkydive) return;
    setBusy("uninstall");
    setError(null);
    try {
      const next = await platform.uninstallMiniSkydive();
      if (mountedRef.current) {
        setStatus(next);
        setProgress(null);
      }
      // 卸载会把 miniSkydiveEnabled 复位为 false；强制刷新共享设置快照供其他分区同步。
      await updateSettings({ miniSkydiveEnabled: false }).catch(() => undefined);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
      logger.warn("[miniskydive-settings] uninstall failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [platform, updateSettings]);

  const savePatch = useCallback(
    async (patch: Partial<AppSettings>) => {
      await updateSettings(patch);
    },
    [updateSettings],
  );

  const installing =
    Boolean(status?.installing || status?.audioInstalling) ||
    busy === "install" ||
    busy === "audio" ||
    busy === "silero-install";

  return {
    settings,
    status,
    progress,
    busy,
    installing,
    error,
    setError,
    isDesktopLocal,
    refresh,
    install,
    uninstallAudio,
    installSileroVad,
    uninstallSileroVad,
    cancelInstall,
    uninstall,
    savePatch,
  };
}
