import { useCallback, useEffect, useMemo, useState } from "react";
import { DEFAULT_IMAGE_GENERATION_SETTINGS, type ImageGenerationPublicConfig } from "@zcode/shared";
import { useImageGenerationConfig } from "@/hooks/useImageGeneration.js";
import { draftToPatch, type ImageGenerationDraft } from "./imageGenerationUiTypes.js";

function toDraft(config: ImageGenerationPublicConfig): ImageGenerationDraft {
  const defaultModels =
    Array.isArray(config.defaultModels) && config.defaultModels.length > 0
      ? [...config.defaultModels]
      : config.defaultModel
        ? [config.defaultModel]
        : [...DEFAULT_IMAGE_GENERATION_SETTINGS.defaultModels];
  return {
    enabled: config.enabled,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey ?? "",
    defaultModels,
    protocolMode: config.protocolMode,
    defaultQuality: config.defaultQuality,
    defaultOutputFormat: config.defaultOutputFormat,
  };
}

function sameModels(left: readonly string[], right: readonly string[]): boolean {
  const a = left.map((item) => item.trim()).filter(Boolean);
  const b = right.map((item) => item.trim()).filter(Boolean);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function draftEquals(left: ImageGenerationDraft, right: ImageGenerationDraft): boolean {
  return (
    left.enabled === right.enabled &&
    left.baseUrl.trim() === right.baseUrl.trim() &&
    left.apiKey.trim() === right.apiKey.trim() &&
    sameModels(left.defaultModels, right.defaultModels) &&
    left.protocolMode === right.protocolMode &&
    left.defaultQuality === right.defaultQuality &&
    left.defaultOutputFormat === right.defaultOutputFormat
  );
}

export function useImageGenerationSettings() {
  const { imageService, config, loading, saving, error, saveConfig, testConnection, testGenerate } =
    useImageGenerationConfig();
  const [draft, setDraft] = useState<ImageGenerationDraft>(() =>
    toDraft({
      enabled: DEFAULT_IMAGE_GENERATION_SETTINGS.enabled,
      baseUrl: DEFAULT_IMAGE_GENERATION_SETTINGS.baseUrl,
      defaultModels: [...DEFAULT_IMAGE_GENERATION_SETTINGS.defaultModels],
      defaultModel: DEFAULT_IMAGE_GENERATION_SETTINGS.defaultModel,
      protocolMode: DEFAULT_IMAGE_GENERATION_SETTINGS.protocolMode,
      defaultQuality: DEFAULT_IMAGE_GENERATION_SETTINGS.defaultQuality,
      defaultOutputFormat: DEFAULT_IMAGE_GENERATION_SETTINGS.defaultOutputFormat,
      hasApiKey: false,
      apiKeyMasked: "",
    }),
  );
  const [hydrated, setHydrated] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  useEffect(() => {
    if (config && !hydrated) {
      setDraft(toDraft(config));
      setHydrated(true);
    }
  }, [config, hydrated]);

  const updateDraft = useCallback((patch: Partial<ImageGenerationDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setSavedAt(null);
  }, []);

  const dirty = useMemo(() => {
    if (!config || !hydrated) return false;
    return !draftEquals(draft, toDraft(config));
  }, [config, draft, hydrated]);

  const save = useCallback(async () => {
    const next = await saveConfig(draftToPatch(draft));
    if (next) {
      setDraft(toDraft(next));
      setSavedAt(Date.now());
    }
    return next;
  }, [draft, saveConfig]);

  const clearApiKey = useCallback(async () => {
    const next = await saveConfig({ clearApiKey: true });
    if (next) {
      setDraft(toDraft(next));
      setSavedAt(Date.now());
    }
    return next;
  }, [saveConfig]);

  return {
    imageService,
    config,
    draft,
    updateDraft,
    dirty,
    loading,
    saving,
    error,
    savedAt,
    save,
    clearApiKey,
    testConnection,
    testGenerate,
  };
}
