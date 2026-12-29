/**
 * 独立 MiniSkydive 设置页（`settings.miniSkydive` 分区）。
 *
 * 布局与产品契约（spec：docs/specs/miniskydive-optional-extension.md）：
 * - 非 desktop-local：明确提示「仅本机桌面可用」，不展示安装或启停控件；
 * - 未安装：引导卡 + 一键安装（可选同时装原生音频组件），安装时展示流式进度条与取消按钮；
 * - 已安装：总开关 `miniSkydiveEnabled`（独立于 `cuaEnabled`）+ 全部原有可配项（绑定 `miniSkydive*` 键，
 *   说明文案统一收进 `?` `ControlHintTooltip` 保持行内清爽）+ 快捷键配置 + 卸载二次确认；
 * - 样式遵循 DESIGN.md：`text-ui-*` 字号、语义色 token、SettingsGroupCard/SettingsRow 响应式窄屏布局。
 */
import { useCallback, useMemo, useState, type JSX, type ReactNode } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, CircleAlert, HelpCircle, Sparkles } from "lucide-react";
import type { AppSettings, CuaVisualModelSelection, MiniSkydiveRuntimeStatus, RemoteTarget } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Progress } from "@/components/ui/progress.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { toast } from "@/components/ui/toast.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useMiniSkydive } from "@/hooks/useMiniSkydive.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { MiniSkydiveAsrControls } from "@/settings/MiniSkydiveAsrControls.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

const FOLLOW_SESSION_VALUE = "__follow_session__";
const DEFAULT_SUMMON = "Alt+Shift+Space";
const DEFAULT_TOGGLE_BAR = "Alt+Shift+H";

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

function RowLabel({ label, hint }: { label: string; hint: string }): ReactNode {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span>{label}</span>
      <HintTip label={label} text={hint} />
    </span>
  );
}

function ShortcutInput({
  label,
  hint,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  placeholder: string;
  onChange: (next: string) => void;
}): JSX.Element {
  const { intl } = useZCodeIntl();
  const [draft, setDraft] = useState(value);
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-sm font-medium text-foreground-subtle">{label}</span>
        <HintTip label={label} text={hint} />
      </div>
      <Input
        value={draft || placeholder}
        aria-label={label}
        className="font-mono"
        onChange={(e) => setDraft(e.currentTarget.value)}
        onBlur={() => {
          const next = draft.trim() || placeholder;
          setDraft(next);
          if (next !== value) onChange(next);
        }}
      />
      <span className="block text-ui-xs text-foreground-subtlest">
        {intl.formatMessage({ id: "miniSkydive.shortcuts.defaultHint" }, { key: placeholder })}
      </span>
    </div>
  );
}

function ShortcutFields(props: {
  summon: string;
  toggleBar: string;
  onSave: (shortcuts: { summon: string; toggleBar: string }) => void;
}): JSX.Element {
  const { intl } = useZCodeIntl();
  return (
    <div className="grid gap-4 px-4 py-4 sm:grid-cols-2">
      <ShortcutInput
        key={`summon:${props.summon}`}
        label={intl.formatMessage({ id: "miniSkydive.shortcuts.summon" })}
        hint={intl.formatMessage({ id: "miniSkydive.shortcuts.summonHint" })}
        value={props.summon}
        placeholder={DEFAULT_SUMMON}
        onChange={(summon) => props.onSave({ summon, toggleBar: props.toggleBar })}
      />
      <ShortcutInput
        key={`toggle:${props.toggleBar}`}
        label={intl.formatMessage({ id: "miniSkydive.shortcuts.toggleBar" })}
        hint={intl.formatMessage({ id: "miniSkydive.shortcuts.toggleBarHint" })}
        value={props.toggleBar}
        placeholder={DEFAULT_TOGGLE_BAR}
        onChange={(toggleBar) => props.onSave({ summon: props.summon, toggleBar })}
      />
    </div>
  );
}

function AudioCapTile(props: {
  name: string;
  role: string;
  installed: boolean;
  unknown: boolean;
  yes: string;
  no: string;
  footer?: ReactNode;
}): JSX.Element {
  const pill = props.unknown
    ? <span className="shrink-0 rounded-md bg-surface px-1.5 py-0.5 text-ui-xs font-medium text-foreground-subtle">—</span>
    : props.installed
      ? <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-success-surface px-1.5 py-0.5 text-ui-xs font-medium text-success-surface-foreground"><CheckCircle2 className="size-3" aria-hidden="true" />{props.yes}</span>
      : <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-warning-surface px-1.5 py-0.5 text-ui-xs font-medium text-warning-surface-foreground"><CircleAlert className="size-3" aria-hidden="true" />{props.no}</span>;
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2.5">
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-ui-xs font-medium text-foreground">{props.name}</span>
          <span className="truncate text-ui-xs text-foreground-subtlest">{props.role}</span>
        </div>
        {props.footer ? <div className="mt-1">{props.footer}</div> : null}
      </div>
      {pill}
    </div>
  );
}

type MiniSkydiveBusy =
  | "install" | "audio" | "audio-uninstall" | "silero-install" | "silero-uninstall"
  | "uninstall" | "cancel" | "enable" | null;

function MiniSkydiveVoiceCard(props: {
  settings?: AppSettings | null;
  status: MiniSkydiveRuntimeStatus | null;
  busy: MiniSkydiveBusy;
  installing: boolean;
  onInstallAudio: () => Promise<void>;
  onUninstallAudio: () => Promise<void>;
  onInstallSilero: () => Promise<void>;
  onUninstallSilero: () => Promise<void>;
  savePatch: (patch: Partial<AppSettings>) => Promise<void>;
  t: (id: string, values?: Record<string, string | number>) => string;
}): JSX.Element {
  const { settings, status, busy, installing, onInstallAudio, onUninstallAudio, onInstallSilero, onUninstallSilero, savePatch, t } = props;
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const caps = status?.audioCapabilities;
  const statusKnown = Boolean(caps);
  const onnxOk = Boolean(caps?.onnxruntime);
  const sileroOk = Boolean(caps?.silero_vad);
  const sileroSource = caps?.silero_vad_source ?? null;
  const sileroPath = caps?.silero_vad_path;
  const sherpaOk = Boolean(caps?.sherpa_onnx);
  const sdOk = Boolean(caps?.sounddevice);
  const anyExtraInstalled = onnxOk || sherpaOk || sdOk;
  const extrasReady = onnxOk && sherpaOk && sdOk;
  const allReady = extrasReady && sileroOk;
  const locked = busy !== null || installing;
  const micSource = settings?.miniSkydiveMicSource ?? "renderer";
  const vadBackend = settings?.miniSkydiveVadBackend ?? "energy";
  const vadHangoverMs = settings?.miniSkydiveVadHangoverMs ?? 450;
  const asrMode = settings?.miniSkydiveAsrMode ?? "ws";
  const ttsEnabled = settings?.miniSkydiveTtsEnabled === true;
  const ttsMode = settings?.miniSkydiveTtsMode ?? "native";
  const yes = t("settings.computerUse.tool.installed");
  const no = t("settings.computerUse.tool.notInstalled");
  const summary = `${micSource === "python" ? "mic.py" : t("miniSkydive.audio.summaryRenderer")} · ${vadBackend === "silero" ? "SileroVAD" : "EnergyVAD"} · ${vadHangoverMs} ms`;
  const sileroAction = !statusKnown
    ? null
    : !sileroOk
      ? <Button type="button" variant="outline" size="xs" disabled={locked} onClick={() => void onInstallSilero()}>{busy === "silero-install" ? t("miniSkydive.installing") : t("miniSkydive.audio.installItem")}</Button>
      : sileroSource === "venv" || sileroSource === "managed-models"
        ? <Button type="button" variant="ghost" size="xs" className="text-destructive hover:text-destructive" disabled={locked} onClick={() => void onUninstallSilero()}>{busy === "silero-uninstall" ? t("miniSkydive.uninstalling") : t("miniSkydive.audio.uninstallItem")}</Button>
        : <span className="inline-block max-w-full truncate text-ui-xs text-foreground-subtlest" title={sileroPath}>{t(sileroSource === "runtime" ? "miniSkydive.audio.sourceBundled" : "miniSkydive.audio.sourceShared")}</span>;
  const extraGroupNote = <span className="text-ui-xs text-foreground-subtlest">{t("miniSkydive.audio.extrasGroupNote")}</span>;
  return (
    <SettingsGroupCard>
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-ui-base font-medium text-foreground">{t("miniSkydive.audio.sectionTitle")}</span>
          <HintTip label={t("miniSkydive.audio.sectionTitle")} text={t("miniSkydive.audio.hint")} />
          {statusKnown ? (allReady
            ? <span className="inline-flex items-center gap-1 rounded-md bg-success-surface px-2 py-0.5 text-ui-xs font-medium text-success-surface-foreground"><CheckCircle2 className="size-3" aria-hidden="true" />{t("miniSkydive.audio.allReady")}</span>
            : extrasReady
              ? <span className="rounded-md bg-surface px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">{t("miniSkydive.audio.extrasReadyOnly")}</span>
              : <span className="inline-flex items-center gap-1 rounded-md bg-warning-surface px-2 py-0.5 text-ui-xs font-medium text-warning-surface-foreground"><CircleAlert className="size-3" aria-hidden="true" />{t("miniSkydive.audio.missingSome")}</span>
          ) : null}
        </div>
        {statusKnown ? (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {!extrasReady ? (
              <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => void onInstallAudio()}>
                {busy === "audio" ? t("miniSkydive.installing") : t("miniSkydive.audio.install")}
              </Button>
            ) : null}
            {anyExtraInstalled ? (
              <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive" disabled={locked} onClick={() => void onUninstallAudio()}>
                {busy === "audio-uninstall" ? t("miniSkydive.uninstalling") : t("miniSkydive.audio.uninstall")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="border-t border-border bg-surface/40 px-4 py-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <AudioCapTile name="onnxruntime" role={t("miniSkydive.audio.roleOnnx")} installed={onnxOk} unknown={!statusKnown} yes={yes} no={no} footer={extraGroupNote} />
          <AudioCapTile name="SileroVAD" role={t("miniSkydive.audio.roleSilero")} installed={sileroOk} unknown={!statusKnown} yes={yes} no={no} footer={sileroAction} />
          <AudioCapTile name="sherpa-onnx" role={t("miniSkydive.audio.roleSherpa")} installed={sherpaOk} unknown={!statusKnown} yes={yes} no={no} footer={extraGroupNote} />
          <AudioCapTile name="sounddevice" role={t("miniSkydive.audio.roleSounddevice")} installed={sdOk} unknown={!statusKnown} yes={yes} no={no} footer={extraGroupNote} />
        </div>
        {statusKnown && extrasReady && !sileroOk ? (
          <p className="mt-2 text-ui-xs text-foreground-subtle">{t("miniSkydive.audio.sileroModelMissingHint")}</p>
        ) : null}
      </div>
      <div className="space-y-2.5 border-t border-border px-4 py-3">
        <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[minmax(0,1fr)_280px]">
          <RowLabel label={t("miniSkydive.asr.label")} hint={t("miniSkydive.asr.hint")} />
          <Select value={asrMode} onValueChange={(v) => void savePatch({ miniSkydiveAsrMode: v as "ws" | "local" | "http" })}>
            <SelectTrigger className="w-full min-w-0 justify-between" aria-label={t("miniSkydive.asr.label")}><SelectValue /></SelectTrigger>
            <SelectContent position="popper" align="end" sideOffset={4}>
              <SelectItem value="ws">{t("miniSkydive.asr.ws")}</SelectItem>
              <SelectItem value="local">{t("miniSkydive.asr.local")}</SelectItem>
              <SelectItem value="http">{t("miniSkydive.asr.http")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <MiniSkydiveAsrControls asrMode={asrMode} settings={settings} savePatch={savePatch} sherpaReady={sherpaOk} statusKnown={statusKnown} />
      </div>
      <div className="space-y-2.5 border-t border-border px-4 py-3">
        <div className="flex items-center justify-between gap-4">
          <RowLabel label={t("miniSkydive.tts.label")} hint={t("miniSkydive.tts.hint")} />
          <Switch aria-label={t("miniSkydive.tts.label")} checked={ttsEnabled} onCheckedChange={(v) => void savePatch({ miniSkydiveTtsEnabled: v })} />
        </div>
        {ttsEnabled ? (
          <div className="space-y-2 rounded-lg border border-border bg-surface/40 px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-ui-sm font-medium text-foreground-subtle">{t("miniSkydive.tts.modeLabel")}</span>
              <Select value={ttsMode} onValueChange={(v) => void savePatch({ miniSkydiveTtsMode: v as "native" | "http" })}>
                <SelectTrigger className="w-44 min-w-0 justify-between" aria-label={t("miniSkydive.tts.modeLabel")}><SelectValue /></SelectTrigger>
                <SelectContent position="popper" align="end" sideOffset={4}>
                  <SelectItem value="native">{t("miniSkydive.tts.native")}</SelectItem>
                  <SelectItem value="http">{t("miniSkydive.tts.http")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {ttsMode === "http" ? <p className="text-ui-xs text-foreground-subtle">{t("miniSkydive.tts.httpConfigHint")}</p> : null}
          </div>
        ) : null}
      </div>
      <button type="button" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen((p) => !p)} className="flex w-full items-center justify-between gap-3 border-t border-border px-4 py-2.5 text-left transition-colors hover:bg-surface/40">
        <span className="inline-flex shrink-0 items-center gap-1.5 text-ui-sm font-medium text-foreground-subtle">
          {advancedOpen ? <ChevronDown className="size-3.5" aria-hidden="true" /> : <ChevronRight className="size-3.5" aria-hidden="true" />}
          {t("miniSkydive.audio.advancedTitle")}
        </span>
        <span className="min-w-0 truncate font-mono text-ui-xs text-foreground-subtlest">{summary}</span>
      </button>
      {advancedOpen ? (
        <div className="space-y-3 border-t border-border bg-surface/20 px-4 py-3">
          <div className="space-y-1.5">
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[minmax(0,1fr)_280px]">
              <span className="text-ui-sm font-medium text-foreground"><RowLabel label={t("miniSkydive.micSource.label")} hint={t("miniSkydive.micSource.hint")} /></span>
              <Select value={micSource} onValueChange={(v) => void savePatch({ miniSkydiveMicSource: v as "renderer" | "python" })}>
                <SelectTrigger className="w-full min-w-0 justify-between" aria-label={t("miniSkydive.micSource.label")}><SelectValue /></SelectTrigger>
                <SelectContent position="popper" align="end" sideOffset={4}>
                  <SelectItem value="renderer">{t("miniSkydive.micSource.renderer")}</SelectItem>
                  <SelectItem value="python">{t("miniSkydive.micSource.python")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {statusKnown && micSource === "python" && !sdOk ? <p className="inline-flex items-center gap-1 text-ui-xs text-warning"><CircleAlert className="size-3 shrink-0" aria-hidden="true" />{t("miniSkydive.micSource.missingSounddeviceHint")}</p> : null}
          </div>
          <div className="space-y-1.5 border-t border-border pt-3">
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[minmax(0,1fr)_280px]">
              <span className="text-ui-sm font-medium text-foreground"><RowLabel label={t("miniSkydive.vad.label")} hint={t("miniSkydive.vad.hint")} /></span>
              <div className="flex w-full min-w-0 items-center gap-2">
                <Select value={vadBackend} onValueChange={(v) => void savePatch({ miniSkydiveVadBackend: v as "energy" | "silero" })}>
                  <SelectTrigger className="min-w-0 flex-1 justify-between" aria-label={t("miniSkydive.vad.label")}><SelectValue /></SelectTrigger>
                  <SelectContent position="popper" align="end" sideOffset={4}>
                    <SelectItem value="energy">EnergyVAD</SelectItem>
                    <SelectItem value="silero">SileroVAD</SelectItem>
                  </SelectContent>
                </Select>
                <Input type="number" min={150} max={2500} step={50} aria-label={t("miniSkydive.vad.hangoverLabel")} className="w-20 shrink-0" value={String(vadHangoverMs)} onChange={(e) => { const n = Math.round(Number(e.target.value)); if (Number.isInteger(n) && n >= 150 && n <= 2500) void savePatch({ miniSkydiveVadHangoverMs: n }); }} />
                <span className="shrink-0 text-ui-xs text-foreground-subtle">ms</span>
              </div>
            </div>
            {statusKnown && vadBackend === "silero" && (!onnxOk || !sileroOk) ? <p className="inline-flex items-center gap-1 text-ui-xs text-warning"><CircleAlert className="size-3 shrink-0" aria-hidden="true" />{t("miniSkydive.vad.sileroFallbackHint")}</p> : null}
          </div>
        </div>
      ) : null}
    </SettingsGroupCard>
  );
}

export function MiniSkydiveSettingsSection(props: {
  isDesktop?: boolean;
  remoteSessionId?: string | null;
  remoteTarget?: RemoteTarget | null;
  workspaceIdentity?: string | null;
}): JSX.Element {
  const { intl } = useZCodeIntl();
  const t = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );
  const platform = useOptionalPlatform();
  const localServices = useBaseWorkspaceServices();
  const requestConfirmation = useConfirmDialog();
  const providerRead = useProviderSettingsServiceView(localServices.providerSettingsService);
  const providerView = providerRead.state.status === "ready" ? providerRead.state.view : null;

  const {
    settings,
    status,
    progress,
    busy,
    installing,
    error,
    isDesktopLocal,
    install,
    uninstallAudio,
    installSileroVad,
    uninstallSileroVad,
    cancelInstall,
    uninstall,
    savePatch,
  } = useMiniSkydive({
    isDesktop: props.isDesktop,
    remoteSessionId: props.remoteSessionId,
    remoteTarget: props.remoteTarget,
    workspaceIdentity: props.workspaceIdentity,
  });

  const [displays, setDisplays] = useState<
    Array<{ id: string | number; name?: string; width?: number; height?: number }>
  >([]);
  const refreshDisplays = useCallback(async () => {
    if (!platform?.getMiniSkydiveDisplays) return;
    const res = await platform.getMiniSkydiveDisplays().catch(() => null);
    if (res) setDisplays(res.displays);
  }, [platform]);

  const visionOptions = useMemo(() => {
    if (!providerView) return [] as Array<{ value: string; label: string }>;
    const vision: Array<{ value: string; label: string }> = [];
    const all: Array<{ value: string; label: string }> = [];
    for (const provider of providerView.providers) {
      if (!provider.enabled || !provider.executable) continue;
      const providerLabel = provider.providerName?.trim() || provider.providerId;
      for (const model of provider.models) {
        if (!model.enabled || !model.executable) continue;
        const option = {
          value: `${provider.providerId}::${model.modelId}`,
          label: `${providerLabel} / ${model.modelId}`,
        };
        all.push(option);
        const cfg = model.effectiveConfig as
          | { inputFormat?: { supportsImage?: boolean } | null }
          | undefined;
        if (cfg?.inputFormat?.supportsImage === true) vision.push(option);
      }
    }
    return vision.length > 0 ? vision : all;
  }, [providerView]);

  const modelSelectValue = (sel?: CuaVisualModelSelection): string =>
    sel?.providerId && sel.model ? `${sel.providerId}::${sel.model}` : FOLLOW_SESSION_VALUE;

  const renderModelSelect = (params: {
    label: string;
    hint: string;
    value?: CuaVisualModelSelection;
    field: "miniSkydiveVisualModel" | "miniSkydiveFallbackVisualModel" | "miniSkydiveRealtimeModel";
    noneLabel: string;
  }): JSX.Element => (
    <SettingsRow
      controlLayout="wide"
      label={<RowLabel label={params.label} hint={params.hint} />}
      control={
        <Select
          value={modelSelectValue(params.value)}
          onValueChange={(value) => {
            if (value === FOLLOW_SESSION_VALUE) {
              void savePatch({
                [params.field]: "" as unknown as CuaVisualModelSelection,
              } as Partial<AppSettings>);
              return;
            }
            const sep = value.indexOf("::");
            if (sep <= 0) return;
            void savePatch({
              [params.field]: { providerId: value.slice(0, sep), model: value.slice(sep + 1) },
            } as Partial<AppSettings>);
          }}
        >
          <SelectTrigger className="w-full min-w-0 justify-between" aria-label={params.label}>
            <SelectValue placeholder={params.noneLabel} />
          </SelectTrigger>
          <SelectContent position="popper" align="start" sideOffset={4}>
            <SelectItem value={FOLLOW_SESSION_VALUE}>{params.noneLabel}</SelectItem>
            {visionOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );

  if (!isDesktopLocal) {
    return (
      <SettingsGroupCard>
        <div className="px-4 py-4">
          <Alert>
            <AlertDescription>{t("miniSkydive.authority.desktopLocalOnly")}</AlertDescription>
          </Alert>
        </div>
      </SettingsGroupCard>
    );
  }

  const installed = status?.installed === true;
  const enabled = settings?.miniSkydiveEnabled === true;
  const shortcuts = settings?.miniSkydiveShortcuts;

  const handleToggleEnabled = async (next: boolean): Promise<void> => {
    try {
      await savePatch({ miniSkydiveEnabled: next });
      toast(t(next ? "miniSkydive.enabledToast" : "miniSkydive.disabledToast"));
    } catch (err) {
      toast(t("miniSkydive.saveFailed", { error: err instanceof Error ? err.message : String(err) }));
    }
  };

  const handleUninstallClick = async (): Promise<void> => {
    const confirmed = await requestConfirmation({
      confirmVariant: "destructive",
      title: t("miniSkydive.uninstall.confirmTitle"),
      description: t("miniSkydive.uninstall.confirmDescription"),
    });
    if (!confirmed) return;
    await uninstall();
    toast(t("miniSkydive.uninstalledToast"));
  };

  return (
    <div className="space-y-4">
      <SettingsGroupCard>
        <SettingsRow
          label={
            <RowLabel label={t("miniSkydive.runtime.title")} hint={t("miniSkydive.runtime.hint")} />
          }
          description={t("miniSkydive.runtime.pathHint")}
          control={
            <div className="flex flex-wrap items-center justify-end gap-2 compact-web:justify-start">
              <span
                className={
                  installed
                    ? "rounded-md bg-success-surface px-2 py-0.5 text-ui-xs font-medium text-success-surface-foreground"
                    : "rounded-md bg-surface px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle"
                }
              >
                {installed
                  ? status?.running
                    ? t("miniSkydive.status.running", { pid: status.pid ?? 0 })
                    : t("miniSkydive.status.installed")
                  : t("miniSkydive.status.notInstalled")}
              </span>
              {!installed ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={busy !== null || !platform?.installMiniSkydive}
                  onClick={() => void install(false)}
                >
                  {installing ? t("miniSkydive.installing") : t("miniSkydive.install")}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy !== null || installing}
                  onClick={() => void handleUninstallClick()}
                >
                  {busy === "uninstall" ? t("miniSkydive.uninstalling") : t("miniSkydive.uninstall")}
                </Button>
              )}
            </div>
          }
          detail={
            progress && (installing || progress.phase === "error" || progress.phase === "cancelled") ? (
              <div className="mt-3 space-y-2">
                <Progress value={progress.percent} />
                <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs text-foreground-subtle">
                  <span>
                    {progress.message || t(`miniSkydive.phase.${progress.phase}`)} ({progress.percent}%)
                  </span>
                  {installing ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy === "cancel"}
                      onClick={() => void cancelInstall()}
                    >
                      {t("common.cancel")}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : undefined
          }
        />
        {!installed ? (
          <div className="border-t border-border bg-surface/40 px-4 py-4">
            <div className="flex items-start gap-2.5 text-ui-sm text-foreground-subtle">
              <Sparkles className="mt-0.5 size-4 shrink-0 text-icon-purple" aria-hidden="true" />
              <p>{t("miniSkydive.notInstalledGuide")}</p>
            </div>
          </div>
        ) : null}
        {installed ? (
          <SettingsRow
            label={<RowLabel label={t("miniSkydive.enabled.label")} hint={t("miniSkydive.enabled.hint")} />}
            description={t("miniSkydive.enabled.description")}
            control={
              <Switch
                checked={enabled}
                aria-label={t("miniSkydive.enabled.label")}
                disabled={!settings}
                onCheckedChange={(checked) => void handleToggleEnabled(checked)}
              />
            }
          />
        ) : null}
      </SettingsGroupCard>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {installed ? (
        <>
          <SettingsGroupCard>
            <SettingsRow
              label={
                <RowLabel label={t("miniSkydive.keepAlive.label")} hint={t("miniSkydive.keepAlive.hint")} />
              }
              control={
                <Input
                  type="number"
                  min={0}
                  max={10}
                  step={1}
                  aria-label={t("miniSkydive.keepAlive.label")}
                  className="w-28"
                  value={String(settings?.miniSkydiveKeepAliveMinutes ?? 3)}
                  onChange={(e) => {
                    const n = Math.round(Number(e.target.value));
                    if (Number.isInteger(n) && n >= 0 && n <= 10) {
                      void savePatch({ miniSkydiveKeepAliveMinutes: n });
                    }
                  }}
                />
              }
            />
            <SettingsRow
              label={
                <RowLabel label={t("miniSkydive.proactiveWatch.label")} hint={t("miniSkydive.proactiveWatch.hint")} />
              }
              control={
                <Switch
                  aria-label={t("miniSkydive.proactiveWatch.label")}
                  checked={settings?.miniSkydiveProactiveScreenWatch === true}
                  onCheckedChange={(v) => void savePatch({ miniSkydiveProactiveScreenWatch: v })}
                />
              }
            />
            {renderModelSelect({
              label: t("miniSkydive.visualModel.label"),
              hint: t("miniSkydive.visualModel.hint"),
              value: settings?.miniSkydiveVisualModel,
              field: "miniSkydiveVisualModel",
              noneLabel: t("miniSkydive.model.followSession"),
            })}
            {renderModelSelect({
              label: t("miniSkydive.fallbackModel.label"),
              hint: t("miniSkydive.fallbackModel.hint"),
              value: settings?.miniSkydiveFallbackVisualModel,
              field: "miniSkydiveFallbackVisualModel",
              noneLabel: t("miniSkydive.model.disabled"),
            })}
            {renderModelSelect({
              label: t("miniSkydive.realtimeModel.label"),
              hint: t("miniSkydive.realtimeModel.hint"),
              value: settings?.miniSkydiveRealtimeModel,
              field: "miniSkydiveRealtimeModel",
              noneLabel: t("miniSkydive.model.disabled"),
            })}
            <SettingsRow
              label={
                <RowLabel label={t("miniSkydive.earlyAction.label")} hint={t("miniSkydive.earlyAction.hint")} />
              }
              control={
                <Switch
                  aria-label={t("miniSkydive.earlyAction.label")}
                  checked={settings?.miniSkydiveEarlyActionOnPartial !== false}
                  onCheckedChange={(v) => void savePatch({ miniSkydiveEarlyActionOnPartial: v })}
                />
              }
            />
            <SettingsRow
              label={
                <RowLabel label={t("miniSkydive.slowBash.label")} hint={t("miniSkydive.slowBash.hint")} />
              }
              control={
                <Switch
                  aria-label={t("miniSkydive.slowBash.label")}
                  checked={settings?.miniSkydiveSlowBashEnabled !== false}
                  onCheckedChange={(v) => void savePatch({ miniSkydiveSlowBashEnabled: v })}
                />
              }
            />
            <SettingsRow
              label={
                <RowLabel label={t("miniSkydive.memory.label")} hint={t("miniSkydive.memory.hint")} />
              }
              control={
                <Switch
                  aria-label={t("miniSkydive.memory.label")}
                  checked={settings?.miniSkydivePersistentDesktopMemory !== false}
                  onCheckedChange={(v) => void savePatch({ miniSkydivePersistentDesktopMemory: v })}
                />
              }
            />
            <SettingsRow
              label={
                <RowLabel label={t("miniSkydive.virtualCursor.label")} hint={t("miniSkydive.virtualCursor.hint")} />
              }
              control={
                <Switch
                  aria-label={t("miniSkydive.virtualCursor.label")}
                  checked={settings?.miniSkydiveShowVirtualCursor !== false}
                  onCheckedChange={(v) => void savePatch({ miniSkydiveShowVirtualCursor: v })}
                />
              }
            />
            <SettingsRow
              label={
                <RowLabel label={t("miniSkydive.displayTarget.label")} hint={t("miniSkydive.displayTarget.hint")} />
              }
              control={
                <Select
                  value={settings?.miniSkydiveDisplayTarget || "auto"}
                  onValueChange={(value) => {
                    void savePatch({ miniSkydiveDisplayTarget: value });
                    void platform?.setMiniSkydiveDisplay?.(value);
                  }}
                  onOpenChange={(open) => {
                    if (open) void refreshDisplays();
                  }}
                >
                  <SelectTrigger className="w-48" aria-label={t("miniSkydive.displayTarget.label")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" align="end" sideOffset={4}>
                    <SelectItem value="auto">{t("miniSkydive.displayTarget.auto")}</SelectItem>
                    {displays.map((d) => (
                      <SelectItem key={String(d.id)} value={String(d.id)}>
                        {d.name || `${t("miniSkydive.displayTarget.monitor")} ${String(d.id)}`}
                        {d.width && d.height ? ` (${d.width}×${d.height})` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              }
            />
          </SettingsGroupCard>

          <MiniSkydiveVoiceCard
            settings={settings}
            status={status}
            busy={busy}
            installing={installing}
            onInstallAudio={() => install(true)}
            onUninstallAudio={uninstallAudio}
            onInstallSilero={installSileroVad}
            onUninstallSilero={uninstallSileroVad}
            savePatch={savePatch}
            t={t}
          />

          <SettingsGroupCard>
            <ShortcutFields
              summon={shortcuts?.summon ?? DEFAULT_SUMMON}
              toggleBar={shortcuts?.toggleBar ?? DEFAULT_TOGGLE_BAR}
              onSave={(next) =>
                void savePatch({
                  miniSkydiveShortcuts: next,
                }).catch((err: unknown) =>
                  toast(
                    t("miniSkydive.saveFailed", {
                      error: err instanceof Error ? err.message : String(err),
                    }),
                  ),
                )
              }
            />
          </SettingsGroupCard>
        </>
      ) : null}
    </div>
  );
}
