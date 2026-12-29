/**
 * MiniSkydive 专属「语音与音频」设置卡片与 ASR 运行环境控件。
 *
 * - 顶部常驻展示 onnxruntime / SileroVAD / sherpa-onnx / sounddevice 四项安装状态（全部已装时也保持可见）；
 * - 外层仅保留日常关心的「语音识别（ASR）」与「语音播报（TTS）」，并将 SenseVoice 318MB 安装项、
 *   本地模型选择、HTTP 端点表单作为缩进子面板紧贴 ASR 行下方，明确从属关系；
 * - 「麦克风采集源」与「VAD 自动断句」收拢进默认折叠的「高级音频设置」，折叠态显示当前摘要；
 * - 说明文案收进 `?` 浮层，全部字号与颜色遵循 DESIGN.md（text-ui-* 与语义色 token）。
 */
import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { CheckCircle2, CircleAlert, HelpCircle } from "lucide-react";
import type { AppSettings, CuaToolInstallProgress, CuaToolInstallStatus } from "@zcode/shared";
import { VOICE_INPUT_LANGUAGE_DEFAULT } from "@zcode/shared";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Progress } from "@/components/ui/progress.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsBadge } from "@/settings/SettingsPageParts.js";
import { SettingsFormActions } from "@/settings/SettingsFormActions.js";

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

function isInstallActive(phase: CuaToolInstallProgress["phase"] | undefined): boolean {
  return phase === "downloading" || phase === "verifying" || phase === "extracting";
}

function HintTip({ label, text }: { label: string; text: string }): JSX.Element {
  return (
    <ControlHintTooltip title={text} align="start">
      <button
        type="button"
        aria-label={label}
        className="inline-flex size-4 shrink-0 cursor-help items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground"
      >
        <HelpCircle className="size-3.5" aria-hidden="true" />
      </button>
    </ControlHintTooltip>
  );
}

export function MiniSkydiveAsrControls(props: {
  asrMode: "ws" | "local" | "http";
  settings?: AppSettings | null;
  savePatch: (patch: Partial<AppSettings>) => Promise<void>;
  sherpaReady?: boolean;
  statusKnown?: boolean;
}): JSX.Element | null {
  const { asrMode, settings, savePatch, sherpaReady = false, statusKnown = false } = props;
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

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [status, setStatus] = useState<CuaToolInstallStatus | null>(null);
  const [progress, setProgress] = useState<CuaToolInstallProgress | null>(null);
  const [pending, setPending] = useState<"install" | "cancel" | "uninstall" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    if (!getCuaToolStatus) return;
    try {
      const next = await getCuaToolStatus("sensevoice");
      if (!mountedRef.current) return;
      setStatus(next);
      if (next.progress && isInstallActive(next.progress.phase)) setProgress(next.progress);
    } catch (err) {
      logger.warn("[miniskydive] 查询 SenseVoice 状态失败", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, [getCuaToolStatus]);

  useEffect(() => {
    if (asrMode === "ws") void refreshStatus();
  }, [asrMode, refreshStatus]);

  useEffect(() => {
    if (!onCuaToolInstallProgress) return;
    return onCuaToolInstallProgress((next) => {
      if (!mountedRef.current || next.toolId !== "sensevoice") return;
      setProgress(next);
      if (next.phase === "error" && next.message) setError(next.message);
      else if (next.phase !== "error") setError(null);
      if (next.phase === "ready") void refreshStatus();
    });
  }, [onCuaToolInstallProgress, refreshStatus]);

  const handleInstall = useCallback(async () => {
    if (!installCuaTool) return;
    setError(null);
    setPending("install");
    setProgress({
      toolId: "sensevoice",
      phase: "downloading",
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
    });
    try {
      const next = await installCuaTool("sensevoice");
      if (!mountedRef.current) return;
      setStatus(next);
      if (next.phase === "error") setError(next.error ?? next.progress?.message ?? "unknown error");
      if (next.phase !== "cancelled") setProgress(null);
      else if (next.progress) setProgress(next.progress);
    } catch (err) {
      if (!mountedRef.current) return;
      setProgress(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setPending(null);
    }
  }, [installCuaTool]);

  const handleCancel = useCallback(async () => {
    if (!cancelCuaToolInstall) return;
    setPending("cancel");
    try {
      await cancelCuaToolInstall("sensevoice");
    } finally {
      if (mountedRef.current) setPending(null);
    }
  }, [cancelCuaToolInstall]);

  const handleUninstall = useCallback(async () => {
    if (!uninstallCuaTool) return;
    setError(null);
    setPending("uninstall");
    try {
      const next = await uninstallCuaTool("sensevoice");
      if (!mountedRef.current) return;
      setStatus(next);
      setProgress(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(
        label("settings.computerUse.tool.uninstallFailed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      if (mountedRef.current) setPending(null);
    }
  }, [label, uninstallCuaTool]);

  const [baseUrl, setBaseUrl] = useState(settings?.voiceInputBaseUrl ?? "");
  const [model, setModel] = useState(settings?.voiceInputModel ?? "");
  const [language, setLanguage] = useState(
    settings?.voiceInputLanguage ?? VOICE_INPUT_LANGUAGE_DEFAULT,
  );
  const [apiKey, setApiKey] = useState("");
  const [savingEndpoint, setSavingEndpoint] = useState(false);
  const [endpointError, setEndpointError] = useState<string | null>(null);
  const persistedEndpointSig = `${settings?.voiceInputBaseUrl ?? ""}\0${settings?.voiceInputModel ?? ""}\0${settings?.voiceInputLanguage ?? VOICE_INPUT_LANGUAGE_DEFAULT}`;
  const lastEndpointSigRef = useRef(persistedEndpointSig);
  useEffect(() => {
    if (lastEndpointSigRef.current === persistedEndpointSig) return;
    lastEndpointSigRef.current = persistedEndpointSig;
    setBaseUrl(settings?.voiceInputBaseUrl ?? "");
    setModel(settings?.voiceInputModel ?? "");
    setLanguage(settings?.voiceInputLanguage ?? VOICE_INPUT_LANGUAGE_DEFAULT);
  }, [
    persistedEndpointSig,
    settings?.voiceInputBaseUrl,
    settings?.voiceInputLanguage,
    settings?.voiceInputModel,
  ]);

  const handleSaveEndpoint = useCallback(async () => {
    setEndpointError(null);
    const trimmedUrl = baseUrl.trim();
    if (trimmedUrl) {
      try {
        const parsed = new URL(trimmedUrl);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("invalid");
      } catch {
        setEndpointError(label("settings.computerUse.advanced.invalidBaseUrl"));
        return;
      }
    }
    setSavingEndpoint(true);
    try {
      const trimmedKey = apiKey.trim();
      await savePatch({
        voiceInputBaseUrl: trimmedUrl,
        voiceInputModel: model.trim(),
        voiceInputLanguage: language.trim() || VOICE_INPUT_LANGUAGE_DEFAULT,
        ...(trimmedKey ? { voiceInputApiKey: trimmedKey } : {}),
      });
      setApiKey("");
    } catch (err) {
      setEndpointError(
        label("settings.computerUse.advanced.saveFailed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setSavingEndpoint(false);
    }
  }, [apiKey, baseUrl, label, language, model, savePatch]);

  if (asrMode === "ws") {
    const installed = status?.installed === true;
    const remoteBlocked = status?.authority === "remote-fail-closed";
    const installing =
      isInstallActive(progress?.phase) || isInstallActive(status?.phase) || pending === "install";
    const cancelled = progress?.phase === "cancelled" && !installing;
    const activeProgress = progress ?? status?.progress;
    const totalBytes = Math.max(0, activeProgress?.totalBytes ?? 0);
    const downloadedBytes = Math.max(0, activeProgress?.downloadedBytes ?? 0);
    const phase =
      activeProgress && isInstallActive(activeProgress.phase)
        ? activeProgress.phase
        : "downloading";
    const determinate = phase === "downloading" && totalBytes > 0;
    const percent = determinate
      ? Math.min(
          100,
          Math.max(0, Math.round(activeProgress?.percent ?? (downloadedBytes / totalBytes) * 100)),
        )
      : Math.min(100, Math.max(0, Math.round(activeProgress?.percent ?? 0)));

    return (
      <div className="space-y-2.5 rounded-lg border border-border bg-surface/40 px-3 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="flex min-w-0 flex-wrap items-center gap-1.5"
            title={status?.installDir || undefined}
          >
            <span className="text-ui-sm font-medium text-foreground">
              {label("miniSkydive.asr.senseVoiceSubLabel")}
            </span>
            <HintTip
              label={label("settings.computerUse.voice.localSenseVoiceTitle")}
              text={label("settings.computerUse.voice.localSenseVoiceSizeHint")}
            />
            {remoteBlocked ? (
              <SettingsBadge>{label("settings.computerUse.diagnostics.unavailable")}</SettingsBadge>
            ) : installed ? (
              <span
                className="inline-flex items-center gap-1 rounded-md bg-success-surface px-1.5 py-0.5 text-ui-xs font-medium text-success-surface-foreground"
                data-testid="sensevoice-badge-installed"
              >
                <CheckCircle2 className="size-3" aria-hidden="true" />
                {label("settings.computerUse.tool.installed")}
              </span>
            ) : (
              <span
                className="inline-flex items-center gap-1 rounded-md bg-warning-surface px-1.5 py-0.5 text-ui-xs font-medium text-warning-surface-foreground"
                data-testid="sensevoice-badge-not-installed"
              >
                <CircleAlert className="size-3" aria-hidden="true" />
                {label("settings.computerUse.tool.notInstalled")}
              </span>
            )}
            {installed && status?.sizeBytes ? (
              <span className="font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                {formatToolBytes(status.sizeBytes)}
              </span>
            ) : null}
          </div>
          {!installing && !remoteBlocked ? (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {!installed && installCuaTool ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={pending !== null}
                  onClick={() => void handleInstall()}
                >
                  {label("settings.computerUse.voice.localSenseVoiceDownload")}
                </Button>
              ) : null}
              {installed && installCuaTool ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending !== null}
                  onClick={() => void handleInstall()}
                >
                  {label("settings.computerUse.diagnostics.reinstall")}
                </Button>
              ) : null}
              {installed && uninstallCuaTool ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  disabled={pending !== null}
                  onClick={() => void handleUninstall()}
                >
                  {label("settings.computerUse.voice.localSenseVoiceUninstall")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {installing || cancelled || error ? (
          <div className="space-y-2" data-testid="cua-tool-card-sensevoice">
            {installing ? (
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-ui-xs text-foreground-subtle">
                    <span>{label(`settings.computerUse.tool.phase.${phase}`)}</span>
                    <span className="font-mono tabular-nums">
                      {determinate
                        ? label("settings.computerUse.tool.progressWithTotal", {
                            downloaded: formatToolBytes(downloadedBytes),
                            total: formatToolBytes(totalBytes),
                            percent,
                          })
                        : label("settings.computerUse.tool.progressIndeterminate", {
                            downloaded: formatToolBytes(downloadedBytes),
                          })}
                    </span>
                  </div>
                  <Progress value={percent} indeterminate={!determinate} />
                </div>
                {cancelCuaToolInstall ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={pending === "cancel"}
                    onClick={() => void handleCancel()}
                  >
                    {label("settings.computerUse.tool.cancel")}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {cancelled ? (
              <p className="text-ui-xs text-foreground-subtlest">
                {label("settings.computerUse.tool.phase.cancelled")}
              </p>
            ) : null}
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>
                  {label("settings.computerUse.tool.installFailed", { error })}
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  if (asrMode === "local") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface/40 px-3 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-ui-sm font-medium text-foreground-subtle">
            {label("miniSkydive.asr.profileLabel")}
          </span>
          {statusKnown && !sherpaReady ? (
            <span className="inline-flex items-center gap-1 rounded-md bg-warning-surface px-1.5 py-0.5 text-ui-xs font-medium text-warning-surface-foreground">
              <CircleAlert className="size-3" aria-hidden="true" />
              {label("miniSkydive.asr.requiresSherpa")}
            </span>
          ) : null}
        </div>
        <Select
          value={settings?.miniSkydiveAsrLocalProfile ?? "sensevoice-small"}
          onValueChange={(v) =>
            void savePatch({
              miniSkydiveAsrLocalProfile: v as
                | "sensevoice-small"
                | "paraformer-zh"
                | "whisper-small",
            })
          }
        >
          <SelectTrigger
            className="w-52 min-w-0 justify-between"
            aria-label={label("miniSkydive.asr.profileLabel")}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="end" sideOffset={4}>
            <SelectItem value="sensevoice-small">SenseVoice-Small</SelectItem>
            <SelectItem value="paraformer-zh">Paraformer-zh</SelectItem>
            <SelectItem value="whisper-small">Whisper-Small</SelectItem>
          </SelectContent>
        </Select>
      </div>
    );
  }

  if (asrMode === "http") {
    const hasSavedKey = Boolean(settings?.voiceInputApiKey?.trim());
    return (
      <div className="space-y-3 rounded-lg border border-border bg-surface/40 px-3 py-3">
        <div className="grid gap-3 md:grid-cols-2">
          <div className="min-w-0 space-y-1">
            <label
              htmlFor="miniskydive-asr-url"
              className="block text-ui-sm font-medium text-foreground-subtle"
            >
              {label("settings.computerUse.voice.baseUrl")}
            </label>
            <Input
              id="miniskydive-asr-url"
              value={baseUrl}
              spellCheck={false}
              placeholder={label("settings.computerUse.voice.baseUrlPlaceholder")}
              onChange={(e) => setBaseUrl(e.currentTarget.value)}
            />
          </div>
          <div className="min-w-0 space-y-1">
            <label
              htmlFor="miniskydive-asr-model"
              className="block text-ui-sm font-medium text-foreground-subtle"
            >
              {label("settings.computerUse.voice.model")}
            </label>
            <Input
              id="miniskydive-asr-model"
              value={model}
              spellCheck={false}
              placeholder={label("settings.computerUse.voice.modelPlaceholder")}
              onChange={(e) => setModel(e.currentTarget.value)}
            />
          </div>
          <div className="min-w-0 space-y-1">
            <label
              htmlFor="miniskydive-asr-language"
              className="block text-ui-sm font-medium text-foreground-subtle"
            >
              {label("settings.computerUse.voice.language")}
            </label>
            <Input
              id="miniskydive-asr-language"
              value={language}
              onChange={(e) => setLanguage(e.currentTarget.value)}
            />
          </div>
          <div className="min-w-0 space-y-1">
            <label
              htmlFor="miniskydive-asr-key"
              className="inline-flex items-center gap-1.5 text-ui-sm font-medium text-foreground-subtle"
            >
              <span>{label("settings.computerUse.voice.apiKey")}</span>
              <HintTip
                label={label("settings.computerUse.voice.apiKey")}
                text={label("settings.computerUse.voice.apiKeyHint")}
              />
            </label>
            <Input
              id="miniskydive-asr-key"
              type="password"
              autoComplete="off"
              value={apiKey}
              placeholder={label(
                hasSavedKey
                  ? "settings.computerUse.voice.apiKeySaved"
                  : "settings.computerUse.voice.apiKeyPlaceholder",
              )}
              onChange={(e) => setApiKey(e.currentTarget.value)}
            />
          </div>
        </div>
        {endpointError ? (
          <Alert variant="destructive">
            <AlertDescription>{endpointError}</AlertDescription>
          </Alert>
        ) : null}
        <SettingsFormActions>
          <Button
            type="button"
            size="sm"
            disabled={savingEndpoint}
            onClick={() => void handleSaveEndpoint()}
          >
            {savingEndpoint ? label("common.saving") : label("common.save")}
          </Button>
        </SettingsFormActions>
      </div>
    );
  }

  return null;
}
