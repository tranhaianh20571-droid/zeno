import { useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Eye,
  EyeOff,
  LoaderCircle,
  Plus,
  Trash2,
  XCircle,
} from "lucide-react";
import {
  IMAGE_GENERATION_GENERAL_QUALITIES,
  IMAGE_GENERATION_HIGH_END_QUALITIES,
  IMAGE_GENERATION_MAX_DEFAULT_MODELS,
  IMAGE_GENERATION_PROTOCOL_MODES,
  IMAGE_GENERATION_DEFAULT_OUTPUT_FORMATS,
  type ImageTestConnectionResult,
  type ImageTestGenerateResult,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  draftToPatch,
  isValidImageBaseUrlInput,
  type ImageGenerationDraft,
} from "./imageGenerationUiTypes.js";
import { useImageGenerationSettings } from "./useImageGenerationSettings.js";

function Field({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="grid gap-1.5">
      <span className="text-ui-base font-medium text-foreground">{label}</span>
      {description ? <span className="text-ui-sm text-foreground-subtle">{description}</span> : null}
      {children}
    </label>
  );
}

function SelectField({
  label,
  description,
  value,
  onChange,
  children,
}: {
  label: string;
  description?: string;
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Field label={label} description={description}>
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>{children}</SelectContent>
        </Select>
      </Field>
    </div>
  );
}

function formatQualityLabel(
  value: string,
  intl: ReturnType<typeof useZCodeIntl>["intl"],
): string {
  if (value === "auto") {
    return `auto (${intl.formatMessage({ id: "settings.imageGeneration.qualityAutoHint" })})`;
  }
  return value.toUpperCase();
}

export function ImageGenerationServiceSection() {
  const { intl } = useZCodeIntl();
  const {
    imageService,
    config,
    draft,
    updateDraft,
    dirty,
    save,
    clearApiKey,
    saving,
    loading,
    error,
    testConnection,
    testGenerate,
  } = useImageGenerationSettings();
  const [showKey, setShowKey] = useState(false);
  const [checking, setChecking] = useState<"connection" | "static" | "gif" | null>(null);
  const [connection, setConnection] = useState<ImageTestConnectionResult | null>(null);
  const [probe, setProbe] = useState<ImageTestGenerateResult | null>(null);
  const [probeMode, setProbeMode] = useState<"static" | "gif">("static");
  const [baseUrlError, setBaseUrlError] = useState(false);
  const [modelInput, setModelInput] = useState("");
  const [modelListHint, setModelListHint] = useState<string | null>(null);

  const buildDraftConfig = () => {
    const patch = draftToPatch(draft);
    // testConnection / testGenerate 的 draftConfig 不含 enabled 字段。
    const { enabled: _enabled, ...draftConfig } = patch;
    return draftConfig;
  };

  const addModels = () => {
    const candidates = modelInput
      .split(/[\s,，;；]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
    setModelListHint(null);
    if (candidates.length === 0) {
      setModelListHint(intl.formatMessage({ id: "settings.imageGeneration.modelRequired" }));
      return;
    }
    const next = [...draft.defaultModels];
    let added = 0;
    let limitHit = false;
    for (const candidate of candidates) {
      if (next.includes(candidate)) continue;
      if (next.length >= IMAGE_GENERATION_MAX_DEFAULT_MODELS) {
        limitHit = true;
        break;
      }
      next.push(candidate);
      added += 1;
    }
    if (limitHit) {
      setModelListHint(
        intl.formatMessage(
          { id: "settings.imageGeneration.modelLimitReached" },
          { count: IMAGE_GENERATION_MAX_DEFAULT_MODELS },
        ),
      );
      updateDraft({ defaultModels: next });
      setModelInput("");
      return;
    }
    if (added === 0) {
      setModelListHint(intl.formatMessage({ id: "settings.imageGeneration.modelDuplicate" }));
      return;
    }
    updateDraft({ defaultModels: next });
    setModelInput("");
  };

  const removeModelAt = (index: number) => {
    if (draft.defaultModels.length <= 1) return;
    const next = draft.defaultModels.filter((_, i) => i !== index);
    setModelListHint(null);
    updateDraft({ defaultModels: next });
  };

  const moveModel = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draft.defaultModels.length) return;
    const next = [...draft.defaultModels];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    setModelListHint(null);
    updateDraft({ defaultModels: next });
  };

  const checkConnection = async () => {
    if (!isValidImageBaseUrlInput(draft.baseUrl)) {
      setBaseUrlError(true);
      return;
    }
    if (draft.defaultModels.length === 0) {
      setModelListHint(intl.formatMessage({ id: "settings.imageGeneration.modelRequired" }));
      return;
    }
    setBaseUrlError(false);
    setChecking("connection");
    setConnection(null);
    try {
      const result = await testConnection(buildDraftConfig());
      setConnection(result);
    } catch (reason) {
      setConnection({
        ok: false,
        statusCode: null,
        latencyMs: 0,
        modelFound: false,
        fallbackToProbeHint: false,
        error: reason instanceof Error ? reason.message : String(reason),
      });
    } finally {
      setChecking(null);
    }
  };

  const runProbe = async () => {
    if (!isValidImageBaseUrlInput(draft.baseUrl)) {
      setBaseUrlError(true);
      return;
    }
    if (draft.defaultModels.length === 0) {
      setModelListHint(intl.formatMessage({ id: "settings.imageGeneration.modelRequired" }));
      return;
    }
    setBaseUrlError(false);
    setChecking(probeMode);
    setProbe(null);
    try {
      const result = await testGenerate(probeMode, buildDraftConfig());
      setProbe(result);
    } catch (reason) {
      setProbe({
        ok: false,
        isAnimated: false,
        latencyMs: 0,
        bytes: 0,
        error: reason instanceof Error ? reason.message : String(reason),
        errorCode: "image_test_failed",
      });
    } finally {
      setChecking(null);
    }
  };

  const commit = async () => {
    if (!isValidImageBaseUrlInput(draft.baseUrl)) {
      setBaseUrlError(true);
      return;
    }
    const cleanedModels = draft.defaultModels.map((item) => item.trim()).filter(Boolean);
    if (cleanedModels.length === 0) {
      setModelListHint(intl.formatMessage({ id: "settings.imageGeneration.modelRequired" }));
      return;
    }
    setBaseUrlError(false);
    const result = await save();
    if (result) {
      toast(intl.formatMessage({ id: "settings.imageGeneration.savedToast" }));
    }
  };

  if (!imageService) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{intl.formatMessage({ id: "settings.imageGeneration.serviceTitle" })}</CardTitle>
          <CardDescription>{intl.formatMessage({ id: "settings.imageGeneration.unavailable" })}</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const qualityLabel = (value: string) => formatQualityLabel(value, intl);

  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader>
          <CardTitle>{intl.formatMessage({ id: "settings.imageGeneration.serviceTitle" })}</CardTitle>
          <CardDescription>{intl.formatMessage({ id: "settings.imageGeneration.serviceDescription" })}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-surface px-3 py-2.5">
            <div className="grid gap-0.5">
              <div className="text-ui-base font-medium">{intl.formatMessage({ id: "settings.imageGeneration.enabled" })}</div>
              <div className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "settings.imageGeneration.enabledDescription" })}
              </div>
            </div>
            <Switch
              checked={draft.enabled}
              onCheckedChange={(enabled) => updateDraft({ enabled })}
              aria-label={intl.formatMessage({ id: "settings.imageGeneration.enabled" })}
            />
          </div>
          <Field
            label={intl.formatMessage({ id: "settings.imageGeneration.baseUrl" })}
            description={
              baseUrlError
                ? intl.formatMessage({ id: "settings.imageGeneration.baseUrlInvalid" })
                : intl.formatMessage({ id: "settings.imageGeneration.baseUrlDescription" })
            }
          >
            <Input
              value={draft.baseUrl}
              onChange={(event) => {
                updateDraft({ baseUrl: event.target.value });
                setBaseUrlError(false);
              }}
              placeholder="https://api.openai.com/v1"
              inputMode="url"
              aria-invalid={baseUrlError}
            />
          </Field>
          <Field
            label={intl.formatMessage({ id: "settings.imageGeneration.apiKey" })}
            description={
              config?.hasApiKey
                ? intl.formatMessage({ id: "settings.imageGeneration.apiKeyConfigured" }, { masked: config.apiKeyMasked })
                : intl.formatMessage({ id: "settings.imageGeneration.apiKeyDescription" })
            }
          >
            <div className="flex flex-wrap gap-2">
              <Input
                type={showKey ? "text" : "password"}
                value={draft.apiKey}
                onChange={(event) => updateDraft({ apiKey: event.target.value })}
                placeholder={config?.hasApiKey ? config.apiKeyMasked : "sk-…"}
                autoComplete="new-password"
                className="min-w-56 flex-1"
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => setShowKey((value) => !value)}
                aria-label={intl.formatMessage({
                  id: showKey ? "settings.imageGeneration.hideKey" : "settings.imageGeneration.showKey",
                })}
              >
                {showKey ? <EyeOff /> : <Eye />}
              </Button>
              {config?.hasApiKey ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void clearApiKey().then((next) => next && toast(intl.formatMessage({ id: "settings.imageGeneration.keyCleared" })))}
                  disabled={saving}
                >
                  {intl.formatMessage({ id: "settings.imageGeneration.clearKey" })}
                </Button>
              ) : null}
            </div>
          </Field>

          <div className="grid gap-2" data-testid="image-generation-models">
            <span className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "settings.imageGeneration.model" })}
            </span>
            <span className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "settings.imageGeneration.modelDescription" })}
            </span>
            <div className="grid gap-1.5">
              {draft.defaultModels.map((model, index) => (
                <div
                  key={model}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2"
                >
                  <span className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-ui-xs text-foreground">
                    {index === 0
                      ? intl.formatMessage({ id: "settings.imageGeneration.modelPrimaryBadge" })
                      : `#${index + 1}`}
                  </span>
                  <span className="min-w-0 flex-1 break-all font-mono text-ui-sm text-foreground">
                    {model}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      disabled={index === 0}
                      onClick={() => moveModel(index, -1)}
                      aria-label={intl.formatMessage({ id: "settings.imageGeneration.modelMoveUp" })}
                      title={intl.formatMessage({ id: "settings.imageGeneration.modelMoveUp" })}
                    >
                      <ArrowUp className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      disabled={index === draft.defaultModels.length - 1}
                      onClick={() => moveModel(index, 1)}
                      aria-label={intl.formatMessage({ id: "settings.imageGeneration.modelMoveDown" })}
                      title={intl.formatMessage({ id: "settings.imageGeneration.modelMoveDown" })}
                    >
                      <ArrowDown className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      disabled={draft.defaultModels.length <= 1}
                      onClick={() => removeModelAt(index)}
                      aria-label={intl.formatMessage({ id: "settings.imageGeneration.delete" })}
                      title={intl.formatMessage({ id: "settings.imageGeneration.delete" })}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={modelInput}
                onChange={(event) => {
                  setModelInput(event.target.value);
                  setModelListHint(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addModels();
                  }
                }}
                placeholder={intl.formatMessage({ id: "settings.imageGeneration.modelInputPlaceholder" })}
                className="min-w-56 flex-1 font-mono"
              />
              <Button type="button" variant="outline" onClick={addModels}>
                <Plus className="size-4" />
                {intl.formatMessage({ id: "settings.imageGeneration.addModel" })}
              </Button>
            </div>
            {modelListHint ? (
              <span className="text-ui-xs text-warning">{modelListHint}</span>
            ) : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <SelectField
              label={intl.formatMessage({ id: "settings.imageGeneration.protocol" })}
              value={draft.protocolMode}
              onChange={(value) => updateDraft({ protocolMode: value as ImageGenerationDraft["protocolMode"] })}
            >
              {IMAGE_GENERATION_PROTOCOL_MODES.map((value) => (
                <SelectItem key={value} value={value}>
                  {value === "images-api"
                    ? intl.formatMessage({ id: "settings.imageGeneration.protocol.imagesApi" })
                    : intl.formatMessage({ id: "settings.imageGeneration.protocol.chat" })}
                </SelectItem>
              ))}
            </SelectField>
            <SelectField
              label={intl.formatMessage({ id: "settings.imageGeneration.quality" })}
              description={intl.formatMessage({ id: "settings.imageGeneration.qualityHint" })}
              value={draft.defaultQuality}
              onChange={(value) => updateDraft({ defaultQuality: value as ImageGenerationDraft["defaultQuality"] })}
            >
              <SelectGroup>
                <SelectLabel>
                  {intl.formatMessage({ id: "settings.imageGeneration.qualityGeneralGroup" })}
                </SelectLabel>
                {IMAGE_GENERATION_GENERAL_QUALITIES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {qualityLabel(value)}
                  </SelectItem>
                ))}
              </SelectGroup>
              <SelectGroup>
                <SelectLabel>
                  {intl.formatMessage({ id: "settings.imageGeneration.qualityHighEndGroup" })}
                </SelectLabel>
                {IMAGE_GENERATION_HIGH_END_QUALITIES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {qualityLabel(value)}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectField>
            <SelectField
              label={intl.formatMessage({ id: "settings.imageGeneration.outputFormat" })}
              description={
                draft.defaultOutputFormat === "gif"
                  ? intl.formatMessage({ id: "settings.imageGeneration.outputFormatGifHint" })
                  : undefined
              }
              value={draft.defaultOutputFormat}
              onChange={(value) => updateDraft({ defaultOutputFormat: value as ImageGenerationDraft["defaultOutputFormat"] })}
            >
              {IMAGE_GENERATION_DEFAULT_OUTPUT_FORMATS.map((value) => (
                <SelectItem key={value} value={value}>
                  {value.toUpperCase()}
                </SelectItem>
              ))}
            </SelectField>
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
            <Button type="button" onClick={() => void commit()} disabled={saving || loading || !dirty}>
              {saving ? <LoaderCircle className="animate-spin" /> : null}
              {intl.formatMessage({ id: "settings.imageGeneration.save" })}
            </Button>
            {dirty ? (
              <span className="text-ui-sm text-warning">{intl.formatMessage({ id: "settings.imageGeneration.unsavedChanges" })}</span>
            ) : null}
            {!dirty && !saving ? (
              <span className="text-ui-sm text-success">{intl.formatMessage({ id: "settings.imageGeneration.saved" })}</span>
            ) : null}
            {error ? <span className="text-ui-sm text-destructive">{error}</span> : null}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{intl.formatMessage({ id: "settings.imageGeneration.availabilityTitle" })}</CardTitle>
          <CardDescription>{intl.formatMessage({ id: "settings.imageGeneration.availabilityDescription" })}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={() => void checkConnection()} disabled={checking !== null}>
              {checking === "connection" ? <LoaderCircle className="animate-spin" /> : null}
              {intl.formatMessage({ id: "settings.imageGeneration.testConnection" })}
            </Button>
            <span className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "settings.imageGeneration.freeCheck" })}</span>
          </div>
          {connection ? (
            <div className="rounded-lg border border-border bg-surface p-3 text-ui-sm" data-testid="image-connection-result">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {connection.ok ? (
                  <span className="inline-flex items-center gap-1 font-medium text-success">
                    <CheckCircle2 className="size-4" />
                    {intl.formatMessage({ id: "settings.imageGeneration.connectionOk" })}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 font-medium text-destructive">
                    <XCircle className="size-4" />
                    {connection.fallbackToProbeHint
                      ? intl.formatMessage({ id: "settings.imageGeneration.modelsUnsupportedTitle" })
                      : intl.formatMessage({ id: "settings.imageGeneration.connectionFailed" })}
                  </span>
                )}
                {connection.statusCode ? <span className="text-foreground-subtle">HTTP {connection.statusCode}</span> : null}
                <span className="text-foreground-subtle">{connection.latencyMs} ms</span>
                {connection.ok ? (
                  connection.modelFound ? (
                    <span className="text-ui-xs text-success">
                      {intl.formatMessage({ id: "settings.imageGeneration.modelFound" })}
                      {connection.foundModels?.length ? ` (${connection.foundModels.join(", ")})` : ""}
                    </span>
                  ) : (
                    <span className="text-ui-xs text-warning">{intl.formatMessage({ id: "settings.imageGeneration.modelNotFound" })}</span>
                  )
                ) : null}
              </div>
              {connection.error ? <div className="mt-1 text-ui-xs text-foreground-subtle">{connection.error}</div> : null}
              {connection.fallbackToProbeHint ? (
                <div className="mt-1 text-ui-sm text-warning">{intl.formatMessage({ id: "settings.imageGeneration.modelsUnsupported" })}</div>
              ) : null}
            </div>
          ) : null}

          <div className="grid gap-3 rounded-lg border border-border bg-surface p-3">
            <div className="font-medium">{intl.formatMessage({ id: "settings.imageGeneration.realProbe" })}</div>
            <div className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "settings.imageGeneration.realProbeDescription" })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-border p-0.5" role="group" aria-label={intl.formatMessage({ id: "settings.imageGeneration.realProbe" })}>
                <Button
                  type="button"
                  size="sm"
                  variant={probeMode === "static" ? "secondary" : "ghost"}
                  onClick={() => setProbeMode("static")}
                >
                  {intl.formatMessage({ id: "settings.imageGeneration.modeStatic" })}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={probeMode === "gif" ? "secondary" : "ghost"}
                  onClick={() => setProbeMode("gif")}
                >
                  {intl.formatMessage({ id: "settings.imageGeneration.modeGif" })}
                </Button>
              </div>
              <Button type="button" onClick={() => void runProbe()} disabled={checking !== null}>
                {checking === probeMode ? <LoaderCircle className="animate-spin" /> : null}
                {probeMode === "gif"
                  ? intl.formatMessage({ id: "settings.imageGeneration.runTestGif" })
                  : intl.formatMessage({ id: "settings.imageGeneration.runTestStatic" })}
              </Button>
            </div>
            {probe ? (
              <div className="mt-1 grid gap-2 text-ui-sm" data-testid="image-probe-result">
                {probe.dataUrl ? (
                  <div className="relative w-fit max-w-full">
                    <img
                      src={probe.dataUrl}
                      alt={intl.formatMessage({ id: "settings.imageGeneration.testPreview" })}
                      className="max-h-72 max-w-full rounded-lg border border-border bg-background object-contain"
                    />
                    {probe.mimeType === "image/gif" || probe.isAnimated ? (
                      <span className="absolute right-2 bottom-2 rounded bg-black/70 px-1.5 py-0.5 text-ui-xs font-semibold text-white">
                        GIF
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <div className={probe.ok ? "flex items-center gap-1 text-success" : "flex items-start gap-1 text-destructive"}>
                  {probe.ok ? <CheckCircle2 className="size-4 shrink-0" /> : <AlertTriangle className="size-4 shrink-0" />}
                  <span>
                    {probe.ok
                      ? probeMode === "gif"
                        ? intl.formatMessage({ id: "settings.imageGeneration.gifProbeOk" })
                        : intl.formatMessage({ id: "settings.imageGeneration.probeOk" })
                      : probe.error || intl.formatMessage({ id: "settings.imageGeneration.probeFailed" })}
                  </span>
                </div>
                {probe.fallbackFrom?.length ? (
                  <div className="text-ui-xs text-warning">
                    {intl.formatMessage(
                      { id: "settings.imageGeneration.fallbackNotice" },
                      { from: probe.fallbackFrom.join(", "), to: probe.model ?? "" },
                    )}
                  </div>
                ) : null}
                <div className="text-ui-xs text-foreground-subtle">
                  {[
                    probe.model,
                    probe.mimeType,
                    probe.width && probe.height ? `${probe.width}×${probe.height}` : null,
                    probe.frameCount ? `${probe.frameCount} frames × ${probe.frameDurationMs ?? 250}ms` : null,
                    `${probe.bytes} B`,
                    `${probe.latencyMs} ms`,
                    probe.statusCode ? `HTTP ${probe.statusCode}` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
