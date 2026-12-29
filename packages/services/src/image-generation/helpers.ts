import { randomUUID } from "node:crypto";
import {
  DEFAULT_IMAGE_GENERATION_SETTINGS,
  IMAGE_GENERATION_DEFAULT_MODEL,
  normalizeImageGenerationModels,
  resolveImageGenerationDefaultModels,
  type ImageGenerateResultItem,
  type ImageGenerationDraftConfig,
  type ImageGenerationPublicConfig,
  type ImageGenerationRequestItem,
  type ImageGenerationSettings,
} from "@zcode/shared";
import {
  ImageGenerationRequestError,
  isImageModelRoutingError,
  maskImageGenerationApiKey,
  normalizeImageGenerationBaseUrl,
  type ResolvedImageGenerationConfig,
} from "./openaiClient.js";

export function toPublicConfig(settings: ImageGenerationSettings): ImageGenerationPublicConfig {
  const hasApiKey = settings.apiKey.trim().length > 0;
  const models = resolveImageGenerationDefaultModels(settings);
  return {
    enabled: settings.enabled === true,
    baseUrl: settings.baseUrl,
    defaultModels: models,
    defaultModel: models[0] ?? IMAGE_GENERATION_DEFAULT_MODEL,
    protocolMode: settings.protocolMode,
    defaultQuality: settings.defaultQuality,
    defaultOutputFormat: settings.defaultOutputFormat,
    hasApiKey,
    apiKeyMasked: hasApiKey ? maskImageGenerationApiKey(settings.apiKey) : "",
    // 与模型配置页一致：供本机设置页密码框（小圆点 + 点眼睛）直接编辑覆盖，绝不落日志与 localStorage。
    apiKey: settings.apiKey,
  };
}

export function resolveConfig(settings: ImageGenerationSettings): ResolvedImageGenerationConfig {
  const defaultModels = resolveImageGenerationDefaultModels(settings);
  return {
    baseUrl: normalizeImageGenerationBaseUrl(settings.baseUrl),
    apiKey: settings.apiKey,
    defaultModels,
    protocolMode: settings.protocolMode,
    defaultQuality: settings.defaultQuality,
    defaultOutputFormat: settings.defaultOutputFormat,
  };
}

export function resolveDraftConfig(
  settings: ImageGenerationSettings,
  draft: ImageGenerationDraftConfig | undefined,
): ResolvedImageGenerationConfig {
  if (!draft) return resolveConfig(settings);
  const explicitList =
    draft.defaultModels !== undefined
      ? normalizeImageGenerationModels(draft.defaultModels)
      : undefined;
  const fromLegacySingle =
    explicitList && explicitList.length > 0
      ? []
      : draft.defaultModel !== undefined
        ? normalizeImageGenerationModels([draft.defaultModel])
        : [];
  const defaultModels =
    (explicitList && explicitList.length > 0 && explicitList) ||
    (fromLegacySingle.length > 0 ? fromLegacySingle : undefined) ||
    resolveImageGenerationDefaultModels(settings);
  const merged: ImageGenerationSettings = {
    ...settings,
    ...(draft.baseUrl !== undefined ? { baseUrl: draft.baseUrl } : {}),
    defaultModels,
    ...(draft.protocolMode !== undefined ? { protocolMode: draft.protocolMode } : {}),
    ...(draft.defaultQuality !== undefined ? { defaultQuality: draft.defaultQuality } : {}),
    ...(draft.defaultOutputFormat !== undefined
      ? { defaultOutputFormat: draft.defaultOutputFormat }
      : {}),
    // 空 Key 回退已存 Key；草稿里非空 Key 优先。
    apiKey: draft.apiKey && draft.apiKey.trim() ? draft.apiKey.trim() : settings.apiKey,
  };
  return resolveConfig(merged);
}

export interface ModelAttemptSuccess<T> {
  ok: true;
  value: T;
  model: string;
  fallbackFrom: string[];
}

export interface ModelAttemptFailure {
  ok: false;
  error: unknown;
  /** 全部尝试过的模型（按顺序）。 */
  attemptedModels: string[];
  /** 实际发生回退前被跳过的模型（全部失败时等于除最后一个外的前序失败模型；这里统一返回前序失败模型列表）。 */
  fallbackFrom: string[];
}

/**
 * 按默认模型列表顺序尝试执行一次生图动作：
 * 仅当失败属于明确的「模型不存在 / 无可用渠道」路由错误且未取消时，才换下一个模型；
 * 遇到鉴权、限流、参数审核、超时、网络或内容格式不符错误立即返回，避免双倍扣费。
 */
export async function runWithImageModelFallback<T>(options: {
  models: readonly string[];
  signal?: AbortSignal;
  run: (model: string) => Promise<T>;
}): Promise<ModelAttemptSuccess<T> | ModelAttemptFailure> {
  const candidates = normalizeImageGenerationModels([...options.models]);
  const list = candidates.length > 0 ? candidates : [IMAGE_GENERATION_DEFAULT_MODEL];
  const attemptedModels: string[] = [];
  let lastError: unknown;
  for (let index = 0; index < list.length; index += 1) {
    const model = list[index]!;
    if (options.signal?.aborted) {
      throw new ImageGenerationRequestError(
        "image_generation_aborted",
        "Image generation was cancelled",
      );
    }
    attemptedModels.push(model);
    try {
      const value = await options.run(model);
      return { ok: true, value, model, fallbackFrom: attemptedModels.slice(0, -1) };
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted || !isImageModelRoutingError(error)) {
        return { ok: false, error, attemptedModels, fallbackFrom: attemptedModels.slice(0, -1) };
      }
    }
  }
  return {
    ok: false,
    error: lastError,
    attemptedModels,
    fallbackFrom: attemptedModels.slice(0, -1),
  };
}

/** 全部模型候选都失败时生成清晰可读的汇总错误（已尝试列表 + 最后一次上游错误）。 */
export function formatModelFallbackFailureMessage(
  failure: ModelAttemptFailure,
): string {
  const base = errorMessageOf(failure.error);
  if (failure.attemptedModels.length <= 1) return base;
  return `${base} (tried models: ${failure.attemptedModels.join(" -> ")})`;
}

export function sanitizeErrorMessage(message: string, apiKey: string): string {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) return message;
  return message.split(trimmedKey).join("***");
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCodeOf(error: unknown): string {
  return error instanceof ImageGenerationRequestError ? error.code : "image_generation_failed";
}

export function newImageId(generator: () => string): string {
  return `img_${generator().replace(/[^A-Za-z0-9]/gu, "").slice(0, 24)}`;
}

export function defaultIdGenerator(): string {
  return randomUUID();
}

export function toDataUrl(mimeType: string, data: Uint8Array): string {
  return `data:${mimeType};base64,${Buffer.from(data).toString("base64")}`;
}

export function buildFailedItem(
  item: ImageGenerationRequestItem,
  error: string,
  errorCode: string,
  index: number,
): ImageGenerateResultItem {
  return {
    id: null,
    status: "failed",
    label: item.label ?? null,
    format: null,
    mimeType: null,
    isAnimated: false,
    frameCount: null,
    frameDurationMs: null,
    width: null,
    height: null,
    bytes: null,
    aspectRatio: item.aspectRatio ?? null,
    prompt: item.prompt,
    revisedPrompt: null,
    model: null,
    error: error || `Image ${index + 1} generation failed`,
    errorCode,
    savedWorkspacePath: null,
  };
}

export const TEST_GENERATE_GIF_PROMPT =
  "A small minimal looping geometric animation, smooth motion, centered on a plain background";
export const TEST_GENERATE_STATIC_PROMPT =
  "A small simple geometric icon centered on a plain solid background";
