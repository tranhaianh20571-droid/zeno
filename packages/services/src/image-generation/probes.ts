import {
  IMAGE_GENERATION_ERROR_CODES,
  imageTestConnectionParamsSchema,
  imageTestGenerateParamsSchema,
  type ImageGenerationRequestItem,
  type ImageGenerationSettings,
  type ImageTestConnectionParams,
  type ImageTestConnectionResult,
  type ImageTestGenerateParams,
  type ImageTestGenerateResult,
} from "@zcode/shared";
import { inspectImageBinary, type ImageBinaryInfo } from "./imageFormat.js";
import {
  ImageGenerationRequestError,
  isValidImageGenerationBaseUrl,
  requestGeneratedImage,
  testImageGenerationConnection,
} from "./openaiClient.js";
import {
  errorCodeOf,
  errorMessageOf,
  formatModelFallbackFailureMessage,
  resolveDraftConfig,
  runWithImageModelFallback,
  sanitizeErrorMessage,
  TEST_GENERATE_GIF_PROMPT,
  TEST_GENERATE_STATIC_PROMPT,
  toDataUrl,
} from "./helpers.js";

export interface ImageGenerationProbeDeps {
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}

/** 一级免费连通检测：GET {baseUrl}/models，失败或 404/405 时提示走实测探测。 */
export async function runImageConnectionTest(
  raw: ImageTestConnectionParams | undefined,
  settings: ImageGenerationSettings,
  deps: ImageGenerationProbeDeps,
): Promise<ImageTestConnectionResult> {
  const parsed = imageTestConnectionParamsSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      latencyMs: 0,
      modelFound: false,
      error: "Invalid connection test request",
    };
  }
  const config = resolveDraftConfig(settings, parsed.data.draftConfig);
  const result = await testImageGenerationConnection({ config, fetchImpl: deps.fetchImpl });
  return {
    ...result,
    error:
      result.error && typeof result.error === "string"
        ? sanitizeErrorMessage(result.error, config.apiKey)
        : result.error,
  };
}

/** 二级实测生图探测：绝不写入图片库；GIF 模式校验魔数确为 GIF；模型无可用渠道时按列表顺序回退。 */
export async function runImageGenerateProbe(
  raw: ImageTestGenerateParams | undefined,
  settings: ImageGenerationSettings,
  deps: ImageGenerationProbeDeps,
): Promise<ImageTestGenerateResult> {
  const parsed = imageTestGenerateParamsSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      latencyMs: 0,
      isAnimated: false,
      error: "Invalid generation probe request",
      errorCode: "image_generation_invalid_request",
    };
  }
  const { mode } = parsed.data;
  const config = resolveDraftConfig(settings, parsed.data.draftConfig);
  if (!isValidImageGenerationBaseUrl(config.baseUrl)) {
    return {
      ok: false,
      latencyMs: 0,
      isAnimated: false,
      error: "Base URL must start with http:// or https://",
      errorCode: "image_generation_invalid_base_url",
    };
  }
  if (!config.apiKey.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      isAnimated: false,
      error: "API Key is not configured",
      errorCode: IMAGE_GENERATION_ERROR_CODES.notConfigured,
    };
  }
  const startedAt = Date.now();
  // 每个候选模型保留完整单次超时（上游低档位实测可能需 70s+），路由类失败本身在秒级返回。
  const timeoutMs = deps.timeoutMs !== undefined ? Math.min(deps.timeoutMs, 90_000) : 90_000;
  const item: ImageGenerationRequestItem =
    mode === "gif"
      ? {
          prompt: TEST_GENERATE_GIF_PROMPT,
          outputFormat: "gif",
          frameCount: 4,
          frameDurationMs: 250,
          size: "512x512",
          quality: "low",
        }
      : {
          prompt: TEST_GENERATE_STATIC_PROMPT,
          outputFormat: config.defaultOutputFormat === "gif" ? "png" : config.defaultOutputFormat,
          size: "512x512",
          quality: "low",
        };

  const attempt = await runWithImageModelFallback({
    models: config.defaultModels,
    run: (model) =>
      requestGeneratedImage({
        config,
        item,
        model,
        fetchImpl: deps.fetchImpl,
        timeoutMs,
      }),
  });

  const latencyMs = Date.now() - startedAt;
  if (!attempt.ok) {
    return {
      ok: false,
      latencyMs,
      isAnimated: false,
      statusCode: attempt.error instanceof ImageGenerationRequestError ? (attempt.error.statusCode ?? null) : null,
      model: null,
      fallbackFrom: attempt.fallbackFrom.length > 0 ? attempt.fallbackFrom : undefined,
      error: sanitizeErrorMessage(formatModelFallbackFailureMessage(attempt), config.apiKey),
      errorCode: errorCodeOf(attempt.error),
    };
  }

  const decoded = attempt.value[0];
  if (!decoded) {
    return {
      ok: false,
      latencyMs,
      isAnimated: false,
      model: attempt.model,
      fallbackFrom: attempt.fallbackFrom.length > 0 ? attempt.fallbackFrom : undefined,
      error: "Upstream returned no image data",
      errorCode: "image_response_empty",
    };
  }
  const info: ImageBinaryInfo | null = inspectImageBinary(decoded.data);
  if (!info) {
    return {
      ok: false,
      latencyMs,
      isAnimated: false,
      bytes: decoded.data.byteLength,
      model: attempt.model,
      fallbackFrom: attempt.fallbackFrom.length > 0 ? attempt.fallbackFrom : undefined,
      error: "Upstream returned bytes that are not a supported PNG/JPEG/WebP/GIF image",
      errorCode: IMAGE_GENERATION_ERROR_CODES.unsupportedFormat,
    };
  }
  const common = {
    model: attempt.model,
    ...(attempt.fallbackFrom.length > 0 ? { fallbackFrom: attempt.fallbackFrom } : {}),
  };
  if (mode === "gif" && info.format !== "gif") {
    return {
      ok: false,
      dataUrl: toDataUrl(info.mimeType, decoded.data),
      mimeType: info.mimeType,
      format: info.format,
      isAnimated: false,
      width: info.width,
      height: info.height,
      bytes: decoded.data.byteLength,
      latencyMs,
      frameCount: info.frameCount,
      frameDurationMs: null,
      ...common,
      error: `接口返回的是 ${info.format.toUpperCase()} 而非 GIF，当前模型或代理可能不支持 GIF 输出`,
      errorCode: "gif_output_unsupported",
    };
  }
  return {
    ok: true,
    dataUrl: toDataUrl(info.mimeType, decoded.data),
    mimeType: info.mimeType,
    format: info.format,
    isAnimated: info.format === "gif" && info.isAnimated,
    width: info.width,
    height: info.height,
    bytes: decoded.data.byteLength,
    latencyMs,
    frameCount: info.format === "gif" ? info.frameCount : null,
    frameDurationMs: info.format === "gif" ? 250 : null,
    ...common,
  };
}
