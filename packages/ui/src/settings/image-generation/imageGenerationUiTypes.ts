import type {
  ImageGenerationConfigPatch,
  ImageGenerationDefaultOutputFormat,
  ImageGenerationDefaultQuality,
  ImageGenerationProtocolMode,
} from "@zcode/shared";

export interface ImageGenerationDraft {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  /** 有序模型列表：第一个为主用模型，后续按序作为「无可用渠道/模型不存在」时的回退候选。 */
  defaultModels: string[];
  protocolMode: ImageGenerationProtocolMode;
  defaultQuality: ImageGenerationDefaultQuality;
  defaultOutputFormat: ImageGenerationDefaultOutputFormat;
}

export function draftToPatch(draft: ImageGenerationDraft): ImageGenerationConfigPatch {
  const models = draft.defaultModels.map((item) => item.trim()).filter(Boolean);
  return {
    enabled: draft.enabled,
    baseUrl: draft.baseUrl.trim(),
    ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
    defaultModels: models,
    ...(models[0] ? { defaultModel: models[0] } : {}),
    protocolMode: draft.protocolMode,
    defaultQuality: draft.defaultQuality,
    defaultOutputFormat: draft.defaultOutputFormat,
  };
}

export function isValidImageBaseUrlInput(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.host);
  } catch {
    return false;
  }
}
