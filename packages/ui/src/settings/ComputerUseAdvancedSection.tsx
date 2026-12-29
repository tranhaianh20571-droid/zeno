/**
 * 电脑控制高级设置（精简版）：仅包含原版纯 MIT `cua-driver` 运行环境（状态/安装/重新检测/卸载/进度）
 * 与空闲自动回收时间（`cuaKeepAliveMinutes`）。
 * 语音输入（SenseVoice / 自定义 ASR 端点）已迁至 MiniSkydive 设置页；主聊天框/小浮窗/画笔固定走官方语音。
 */
import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import type { IServiceAccessor } from "@zcode/services";
import type {
  AppSettings,
  CuaDriverDoctorResult,
  CuaToolInstallProgress,
  CuaToolInstallStatus,
} from "@zcode/shared";
import {
  CUA_KEEP_ALIVE_DEFAULT_MINUTES,
  CUA_KEEP_ALIVE_MAX_MINUTES,
  CUA_KEEP_ALIVE_MIN_MINUTES,
} from "@zcode/shared";
import { HelpCircle } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Progress } from "@/components/ui/progress.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsBadge, SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

const BYTES_PER_KB = 1024;
const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;

function formatToolBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < BYTES_PER_KB) return `${Math.round(safe)} B`;
  if (safe < BYTES_PER_MB) return `${(safe / BYTES_PER_KB).toFixed(1)} KB`;
  if (safe < BYTES_PER_GB) {
    const mb = safe / BYTES_PER_MB;
    return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  }
  return `${(safe / BYTES_PER_GB).toFixed(2)} GB`;
}

function isToolInstallPhaseActive(phase: CuaToolInstallProgress["phase"] | undefined): boolean {
  return phase === "downloading" || phase === "verifying" || phase === "extracting";
}

function formatDoctorCapabilities(checks: CuaDriverDoctorResult["checks"]): string {
  if (!checks) return "";
  const items: string[] = [];
  if (checks.com) items.push("COM");
  if (checks.uia) items.push("UIA");
  if (checks.wgc) items.push("WGC");
  if (checks.postMessage) items.push("PostMessage");
  if (checks.dpiAwareness) items.push("DPI");
  return items.join(" / ");
}

export interface ComputerUseAdvancedSectionProps {
  services: IServiceAccessor;
  settings: AppSettings;
  update: (patch: Partial<AppSettings>) => Promise<void>;
  enabled: boolean;
}

function HelpTip(props: { text: string; label: string }): JSX.Element {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={props.label}
          title={props.text}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground"
        >
          <HelpCircle className="size-3.5" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="max-w-72 p-2.5 text-ui-sm leading-relaxed">
        {props.text}
      </PopoverContent>
    </Popover>
  );
}

export function ComputerUseAdvancedSection({
  services,
  settings,
  update,
  enabled,
}: ComputerUseAdvancedSectionProps) {
  const { intl } = useZCodeIntl();
  const label = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );
  const platform = useOptionalPlatform();
  const getCuaToolStatus = platform?.getCuaToolStatus;
  const installCuaTool = platform?.installCuaTool;
  const cancelCuaToolInstall = platform?.cancelCuaToolInstall;
  const uninstallCuaTool = platform?.uninstallCuaTool;
  const onCuaToolInstallProgress = platform?.onCuaToolInstallProgress;
  const canInstallTools = typeof installCuaTool === "function";
  const canCancelTools = typeof cancelCuaToolInstall === "function";
  const canUninstallTools = typeof uninstallCuaTool === "function";

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const localInstallActiveRef = useRef(false);

  const cuaDriverService = services.cuaDriverService;
  const [doctor, setDoctor] = useState<CuaDriverDoctorResult | null>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const doctorRunSeqRef = useRef(0);
  const runDoctor = useCallback(async () => {
    if (!cuaDriverService) {
      setDoctor(null);
      return;
    }
    const seq = ++doctorRunSeqRef.current;
    setDoctorLoading(true);
    try {
      const result = await cuaDriverService.doctor().catch(
        (error: unknown): CuaDriverDoctorResult => ({
          available: false,
          status: "pipe_error",
          platform: "",
          agplPerceptionLoaded: false,
          authority: "desktop-local",
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
      if (seq !== doctorRunSeqRef.current || !mountedRef.current) return;
      setDoctor(result);
    } finally {
      if (seq === doctorRunSeqRef.current && mountedRef.current) setDoctorLoading(false);
    }
  }, [cuaDriverService]);

  useEffect(() => {
    if (enabled) void runDoctor();
    else setDoctor(null);
  }, [enabled, runDoctor]);

  const [toolStatus, setToolStatus] = useState<CuaToolInstallStatus | null>(null);
  const [toolProgress, setToolProgress] = useState<CuaToolInstallProgress | null>(null);
  const [toolPending, setToolPending] = useState<"install" | "cancel" | "uninstall" | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);

  const refreshToolStatus = useCallback(async () => {
    if (!getCuaToolStatus) return;
    try {
      const status = await getCuaToolStatus("cua-driver");
      if (!mountedRef.current) return;
      setToolStatus(status);
      if (status.progress && isToolInstallPhaseActive(status.progress.phase)) {
        setToolProgress(status.progress);
      }
    } catch (error) {
      logger.warn("[settings] 查询 cua-driver 状态失败", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [getCuaToolStatus]);

  useEffect(() => {
    if (getCuaToolStatus) void refreshToolStatus();
  }, [getCuaToolStatus, refreshToolStatus]);

  useEffect(() => {
    if (!onCuaToolInstallProgress) return;
    return onCuaToolInstallProgress((progress) => {
      if (!mountedRef.current || progress.toolId !== "cua-driver") return;
      setToolProgress(progress);
      if (progress.phase === "error" && progress.message) setToolError(progress.message);
      else if (progress.phase !== "error") setToolError(null);
      if (progress.phase === "ready" && !localInstallActiveRef.current) {
        void refreshToolStatus();
        if (enabled) void runDoctor();
      }
    });
  }, [enabled, onCuaToolInstallProgress, refreshToolStatus, runDoctor]);

  const handleInstall = useCallback(async () => {
    if (!installCuaTool) return;
    localInstallActiveRef.current = true;
    setToolError(null);
    setToolPending("install");
    setToolProgress({
      toolId: "cua-driver",
      phase: "downloading",
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
    });
    try {
      const nextStatus = await installCuaTool("cua-driver");
      if (!mountedRef.current) return;
      setToolStatus(nextStatus);
      if (nextStatus.phase === "ready" || nextStatus.installed) {
        setToolProgress(null);
        if (enabled) await runDoctor();
      } else if (nextStatus.phase === "error") {
        setToolProgress(null);
        setToolError(nextStatus.error ?? nextStatus.progress?.message ?? "unknown error");
      } else if (nextStatus.phase === "cancelled") {
        setToolProgress(
          nextStatus.progress ?? {
            toolId: "cua-driver",
            phase: "cancelled",
            downloadedBytes: 0,
            totalBytes: 0,
            percent: 0,
          },
        );
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setToolProgress(null);
      setToolError(error instanceof Error ? error.message : String(error));
    } finally {
      localInstallActiveRef.current = false;
      if (mountedRef.current) setToolPending(null);
    }
  }, [enabled, installCuaTool, runDoctor]);

  const handleCancel = useCallback(async () => {
    if (!cancelCuaToolInstall) return;
    setToolPending("cancel");
    try {
      await cancelCuaToolInstall("cua-driver");
    } finally {
      if (mountedRef.current) setToolPending((prev) => (prev === "cancel" ? null : prev));
    }
  }, [cancelCuaToolInstall]);

  const handleUninstall = useCallback(async () => {
    if (!uninstallCuaTool) return;
    setToolError(null);
    setToolPending("uninstall");
    try {
      const nextStatus = await uninstallCuaTool("cua-driver");
      if (!mountedRef.current) return;
      setToolStatus(nextStatus);
      setToolProgress(null);
      if (enabled) await runDoctor();
    } catch (error) {
      if (!mountedRef.current) return;
      setToolError(
        label("settings.computerUse.tool.uninstallFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      if (mountedRef.current) setToolPending(null);
    }
  }, [enabled, label, runDoctor, uninstallCuaTool]);

  const persistedKeepAlive = settings.cuaKeepAliveMinutes ?? CUA_KEEP_ALIVE_DEFAULT_MINUTES;
  const [keepAliveDraft, setKeepAliveDraft] = useState(String(persistedKeepAlive));
  const [keepAliveError, setKeepAliveError] = useState<string | null>(null);
  useEffect(() => {
    setKeepAliveDraft(String(persistedKeepAlive));
  }, [persistedKeepAlive]);

  const commitKeepAlive = useCallback(
    async (raw: string) => {
      setKeepAliveError(null);
      const parsed = Math.round(Number(raw.trim()));
      if (
        !raw.trim() ||
        !Number.isInteger(parsed) ||
        parsed < CUA_KEEP_ALIVE_MIN_MINUTES ||
        parsed > CUA_KEEP_ALIVE_MAX_MINUTES
      ) {
        setKeepAliveDraft(String(persistedKeepAlive));
        setKeepAliveError(label("settings.computerUse.advanced.invalidNumber"));
        return;
      }
      setKeepAliveDraft(String(parsed));
      if (parsed === persistedKeepAlive) return;
      try {
        await update({ cuaKeepAliveMinutes: parsed });
      } catch (error) {
        if (!mountedRef.current) return;
        setKeepAliveDraft(String(persistedKeepAlive));
        setKeepAliveError(
          label("settings.computerUse.advanced.saveFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    },
    [label, persistedKeepAlive, update],
  );

  const renderProgress = (): ReactNode => {
    const progress = toolProgress ?? toolStatus?.progress;
    const phase = progress && isToolInstallPhaseActive(progress.phase) ? progress.phase : "downloading";
    const downloadedBytes = Math.max(0, progress?.downloadedBytes ?? 0);
    const totalBytes = Math.max(0, progress?.totalBytes ?? 0);
    const hasDeterminateTotal = phase === "downloading" && totalBytes > 0;
    const percent = hasDeterminateTotal
      ? Math.min(100, Math.max(0, Math.round(progress?.percent ?? (downloadedBytes / totalBytes) * 100)))
      : Math.min(100, Math.max(0, Math.round(progress?.percent ?? 0)));
    const phaseText =
      phase === "verifying"
        ? label("settings.computerUse.tool.phase.verifying")
        : phase === "extracting"
          ? label("settings.computerUse.tool.phase.extracting")
          : label("settings.computerUse.tool.phase.downloading");
    const sizeText = hasDeterminateTotal
      ? label("settings.computerUse.tool.progressWithTotal", {
          downloaded: formatToolBytes(downloadedBytes),
          total: formatToolBytes(totalBytes),
          percent,
        })
      : label("settings.computerUse.tool.progressIndeterminate", {
          downloaded: formatToolBytes(downloadedBytes),
        });
    return (
      <div
        className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2.5"
        data-testid="cua-tool-progress-cua-driver"
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
            <span className="font-medium text-foreground">{phaseText}</span>
            <span className="font-mono text-ui-xs tabular-nums text-foreground-subtle">{sizeText}</span>
          </div>
          <Progress
            value={percent}
            indeterminate={!hasDeterminateTotal}
            aria-label={phaseText}
            indicatorClassName={
              hasDeterminateTotal
                ? "bg-progress-surface-foreground"
                : "bg-progress-surface-foreground tool-call-progress-indeterminate"
            }
          />
        </div>
        {canCancelTools ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={toolPending === "cancel"}
            data-testid="cua-tool-cancel-cua-driver"
            onClick={() => void handleCancel()}
          >
            {label("settings.computerUse.tool.cancel")}
          </Button>
        ) : null}
      </div>
    );
  };

  const installing =
    isToolInstallPhaseActive(toolProgress?.phase) ||
    isToolInstallPhaseActive(toolStatus?.phase) ||
    toolPending === "install";
  const remoteBlocked =
    toolStatus?.authority === "remote-fail-closed" || doctor?.status === "remote_blocked";
  const installed = toolStatus?.installed === true || doctor?.available === true;
  const cancelled = toolProgress?.phase === "cancelled" && !installing;
  const version = toolStatus?.version ?? doctor?.version;
  const exePath = toolStatus?.executablePath ?? toolStatus?.installDir ?? doctor?.executablePath;
  const capabilities = formatDoctorCapabilities(doctor?.checks);
  const doctorFailed =
    enabled &&
    doctor !== null &&
    !doctor.available &&
    doctor.status !== "not_installed" &&
    doctor.status !== "disabled";

  return (
    <SettingsGroupCard>
      <SettingsRow
        searchId="settings.computerUse.diagnostics.title"
        label={
          <span className="inline-flex flex-wrap items-center gap-1.5" title={exePath || undefined}>
            <span>{label("settings.computerUse.diagnostics.title")}</span>
            <HelpTip
              label={label("settings.computerUse.diagnostics.title")}
              text={label("settings.computerUse.diagnostics.cuaDriverHint")}
            />
            {remoteBlocked ? (
              <SettingsBadge>{label("settings.computerUse.diagnostics.unavailable")}</SettingsBadge>
            ) : installed ? (
              <span
                className={
                  doctorFailed
                    ? "rounded-md bg-warning-surface px-2 py-0.5 text-ui-xs font-medium text-warning-surface-foreground"
                    : "rounded-md bg-success-surface px-2 py-0.5 text-ui-xs font-medium text-success-surface-foreground"
                }
                data-testid="cua-driver-badge-installed"
              >
                {enabled && doctor?.available
                  ? label("settings.computerUse.diagnostics.available")
                  : doctorFailed
                    ? label("settings.computerUse.diagnostics.unavailable")
                    : label("settings.computerUse.tool.installed")}
              </span>
            ) : (
              <span
                className="rounded-md bg-warning-surface px-2 py-0.5 text-ui-xs font-medium text-warning-surface-foreground"
                data-testid="cua-driver-badge-not-installed"
              >
                {label("settings.computerUse.tool.notInstalled")}
              </span>
            )}
            {version ? (
              <span className="font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                v{version}
              </span>
            ) : null}
            {toolStatus?.sizeBytes ? (
              <span className="font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                {formatToolBytes(toolStatus.sizeBytes)}
              </span>
            ) : null}
            {capabilities ? (
              <span className="font-mono text-ui-xs text-foreground-subtlest">{capabilities}</span>
            ) : null}
          </span>
        }
        control={
          !installing && !remoteBlocked ? (
            <div className="flex flex-wrap items-center justify-end gap-2 compact-web:justify-start">
              {!installed && canInstallTools ? (
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={toolPending !== null}
                  data-testid="cua-tool-install-cua-driver"
                  onClick={() => void handleInstall()}
                >
                  {label("settings.computerUse.diagnostics.install")}
                </Button>
              ) : null}
              {installed ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!enabled || doctorLoading || !cuaDriverService || toolPending !== null}
                  data-testid="cua-driver-recheck"
                  onClick={() => void runDoctor()}
                >
                  {label("settings.computerUse.diagnostics.recheck")}
                </Button>
              ) : null}
              {installed && canInstallTools ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={toolPending !== null}
                  data-testid="cua-tool-reinstall-cua-driver"
                  onClick={() => void handleInstall()}
                >
                  {label("settings.computerUse.diagnostics.reinstall")}
                </Button>
              ) : null}
              {installed && canUninstallTools ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  disabled={toolPending !== null}
                  data-testid="cua-tool-uninstall-cua-driver"
                  onClick={() => void handleUninstall()}
                >
                  {label("settings.computerUse.diagnostics.uninstall")}
                </Button>
              ) : null}
            </div>
          ) : null
        }
        detail={
          installing || cancelled || toolError || doctorFailed ? (
            <div className="space-y-2" data-testid="cua-tool-card-cua-driver">
              {installing ? renderProgress() : null}
              {cancelled ? (
                <p className="text-ui-xs text-foreground-subtlest">
                  {label("settings.computerUse.tool.phase.cancelled")}
                </p>
              ) : null}
              {toolError ? (
                <Alert variant="destructive">
                  <AlertDescription>
                    {label("settings.computerUse.tool.installFailed", { error: toolError })}
                  </AlertDescription>
                </Alert>
              ) : null}
              {doctorFailed ? (
                <Alert variant="warning">
                  <AlertDescription>
                    {doctor.reason
                      ? label("settings.computerUse.diagnostics.reason", { reason: doctor.reason })
                      : label("settings.computerUse.diagnostics.pipeErrorHint")}
                  </AlertDescription>
                </Alert>
              ) : null}
            </div>
          ) : undefined
        }
      />

      <SettingsRow
        label={
          <span className="inline-flex items-center gap-1.5">
            <span>{label("settings.computerUse.keepAlive.label")}</span>
            <HelpTip
              label={label("settings.computerUse.keepAlive.label")}
              text={label("settings.computerUse.keepAlive.cuaDriverHint")}
            />
          </span>
        }
        control={
          <Input
            id="cua-keep-alive"
            type="number"
            min={CUA_KEEP_ALIVE_MIN_MINUTES}
            max={CUA_KEEP_ALIVE_MAX_MINUTES}
            step={1}
            inputMode="numeric"
            aria-label={label("settings.computerUse.keepAlive.label")}
            className="w-24"
            value={keepAliveDraft}
            onChange={(event) => {
              const raw = event.currentTarget.value;
              setKeepAliveDraft(raw);
              const parsed = Math.round(Number(raw));
              if (
                raw.trim() &&
                Number.isInteger(parsed) &&
                parsed >= CUA_KEEP_ALIVE_MIN_MINUTES &&
                parsed <= CUA_KEEP_ALIVE_MAX_MINUTES
              ) {
                void commitKeepAlive(raw);
              }
            }}
            onBlur={() => void commitKeepAlive(keepAliveDraft)}
          />
        }
        detail={
          keepAliveError ? <p className="text-ui-sm text-destructive">{keepAliveError}</p> : undefined
        }
      />
    </SettingsGroupCard>
  );
}
