import {
  IMAGE_GENERATION_DEFAULT_FRAME_COUNT,
  IMAGE_GENERATION_DEFAULT_FRAME_DURATION_MS,
  IMAGE_GENERATION_DEFAULT_MODEL,
  IMAGE_GENERATION_ERROR_CODES,
  IMAGE_GENERATION_MAX_FRAME_COUNT,
  IMAGE_GENERATION_MAX_FRAME_DURATION_MS,
  IMAGE_GENERATION_MIN_FRAME_COUNT,
  IMAGE_GENERATION_MIN_FRAME_DURATION_MS,
  type ImageGenerationComplexity,
  type ImageGenerationOutputFormat,
  type ImageGenerationProtocolMode,
  type ImageGenerationQuality,
  type ImageGenerationRequestItem,
} from "@zcode/shared";

export const IMAGE_GENERATION_REQUEST_TIMEOUT_MS = 240_000;
export const IMAGE_GENERATION_TEST_TIMEOUT_MS = 90_000;
export const IMAGE_GENERATION_DOWNLOAD_TIMEOUT_MS = 60_000;
export const IMAGE_GENERATION_MAX_CONCURRENCY = 4;

export interface ResolvedImageGenerationConfig {
  baseUrl: string;
  apiKey: string;
  /** 有序默认模型列表（非空，首元素为主用模型，其余按序回退）。 */
  defaultModels: string[];
  protocolMode: ImageGenerationProtocolMode;
  defaultQuality: ImageGenerationQuality;
  defaultOutputFormat: ImageGenerationOutputFormat;
}

export interface ReferenceImagePayload {
  data: Uint8Array;
  mimeType: string;
}

export interface DecodedGeneratedImage {
  data: Buffer;
  revisedPrompt: string | null;
}

export class ImageGenerationRequestError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  /** 上游响应体 error.code（例如 model_not_found / no_available_channel），用于精确区分模型路由失败。 */
  readonly upstreamCode?: string;

  constructor(
    code: string,
    message: string,
    options?: { statusCode?: number; upstreamCode?: string; cause?: unknown },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = "ImageGenerationRequestError";
    this.code = code;
    this.statusCode = options?.statusCode;
    if (options?.upstreamCode) this.upstreamCode = options.upstreamCode;
  }
}

const UPSTREAM_MODEL_UNAVAILABLE_CODES = new Set([
  "model_not_found",
  "no_available_channel",
  "model_not_available",
  "no_available_provider",
  "channel_not_found",
]);

/**
 * 仅当明确属于「模型不存在 / 模型无可用渠道」、且上游尚未开始计费生成时才允许换下一个模型。
 * 超时、取消、网络错误、401/403、429、参数/审核 400、200 但内容格式不符等一律不回退，防双倍扣费。
 */
export function isImageModelRoutingError(error: unknown): boolean {
  if (!(error instanceof ImageGenerationRequestError)) return false;
  if (
    error.code === IMAGE_GENERATION_ERROR_CODES.timeout ||
    error.code === IMAGE_GENERATION_ERROR_CODES.abort ||
    error.code === "image_generation_network_error" ||
    error.code === "image_download_failed"
  ) {
    return false;
  }
  const upstreamCode = (error.upstreamCode ?? "").trim().toLowerCase();
  if (UPSTREAM_MODEL_UNAVAILABLE_CODES.has(upstreamCode)) return true;
  const message = error.message;
  if (
    /no_available_channel|model_not_found|model_not_available/i.test(message) ||
    /无可用渠道|暂无可用服务|模型不存在/.test(message) ||
    /model[^\n.]{0,60}does not exist|does not exist[^\n.]{0,60}model/i.test(message)
  ) {
    return true;
  }
  return error.statusCode === 404;
}

export function normalizeImageGenerationBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/u, "");
}

export function isValidImageGenerationBaseUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!/^https?:\/\//iu.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 掩码展示已存 API Key；绝不返回明文，也不暴露可逆片段。 */
export function maskImageGenerationApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••••";
  return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`;
}

export function clampFrameCount(value: number | undefined): number {
  const candidate = Number.isFinite(value) ? Math.round(value as number) : IMAGE_GENERATION_DEFAULT_FRAME_COUNT;
  return Math.min(
    IMAGE_GENERATION_MAX_FRAME_COUNT,
    Math.max(IMAGE_GENERATION_MIN_FRAME_COUNT, candidate),
  );
}

export function clampFrameDurationMs(value: number | undefined): number {
  const candidate = Number.isFinite(value)
    ? Math.round((value as number) / 10) * 10
    : IMAGE_GENERATION_DEFAULT_FRAME_DURATION_MS;
  return Math.min(
    IMAGE_GENERATION_MAX_FRAME_DURATION_MS,
    Math.max(IMAGE_GENERATION_MIN_FRAME_DURATION_MS, candidate),
  );
}

export interface EffectiveImageRequestOptions {
  model: string;
  outputFormat: ImageGenerationOutputFormat;
  size: string | undefined;
  quality: ImageGenerationQuality | undefined;
  transparentBackground: boolean;
  complexity: ImageGenerationComplexity | undefined;
  frameCount: number | undefined;
  frameDurationMs: number | undefined;
}

/** 计算实际透传参数：可选字段仅在明确提供/配置时附带；GIF 专属字段仅 gif 时附带。
 *  画质防覆写：用户已配置非 auto 默认画质且模型未显式声明 overrideQuality=true 时，强制沿用默认画质。 */
export function resolveEffectiveImageRequestOptions(
  config: ResolvedImageGenerationConfig,
  item: Pick<
    ImageGenerationRequestItem,
    | "outputFormat"
    | "size"
    | "quality"
    | "overrideQuality"
    | "transparentBackground"
    | "complexity"
    | "frameCount"
    | "frameDurationMs"
  >,
): EffectiveImageRequestOptions {
  const outputFormat = item.outputFormat ?? config.defaultOutputFormat;
  // 设置页不设默认尺寸：仅当单次工具请求显式指定非 auto 的 size 时才透传。
  const rawSize = item.size;
  const size = rawSize && rawSize !== "auto" ? rawSize : undefined;
  // 修复原因：模型常惯性传入 quality="high"，会覆盖用户在设置页选择的 xhigh/max；
  // 只有 overrideQuality=true 才允许覆盖非 auto 的用户默认画质。
  const rawQuality =
    item.overrideQuality === true && item.quality
      ? item.quality
      : config.defaultQuality !== "auto"
        ? config.defaultQuality
        : item.quality;
  const quality = rawQuality && rawQuality !== "auto" ? rawQuality : undefined;
  const isGif = outputFormat === "gif";
  return {
    model: config.defaultModels[0] ?? IMAGE_GENERATION_DEFAULT_MODEL,
    outputFormat,
    size,
    quality,
    transparentBackground: item.transparentBackground === true && outputFormat !== "jpeg",
    complexity: item.complexity,
    frameCount: isGif ? clampFrameCount(item.frameCount) : undefined,
    frameDurationMs: isGif ? clampFrameDurationMs(item.frameDurationMs) : undefined,
  };
}

function buildCommonImageFields(options: EffectiveImageRequestOptions): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    model: options.model,
    n: 1,
  };
  if (options.size) fields.size = options.size;
  if (options.quality) fields.quality = options.quality;
  if (options.transparentBackground) fields.background = "transparent";
  // 绝不发送 response_format：GPT-Image-2.6 / GPT-Image-1 原生返回 b64_json，盲传会被拒收。
  fields.output_format = options.outputFormat;
  if (options.outputFormat === "gif") {
    fields.frame_count = options.frameCount;
    fields.frame_duration_ms = options.frameDurationMs;
  }
  if (options.complexity) fields.complexity = options.complexity;
  return fields;
}

function isTimeoutReason(reason: unknown): boolean {
  return (
    reason instanceof Error &&
    (reason.name === "TimeoutError" || reason.name === "AbortError")
  ) && (reason as { name?: string }).name === "TimeoutError";
}

export function combineRequestSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

function mapTransportError(
  error: unknown,
  callerSignal: AbortSignal | undefined,
  combinedSignal: AbortSignal,
): ImageGenerationRequestError {
  if (error instanceof ImageGenerationRequestError) return error;
  if (callerSignal?.aborted) {
    return new ImageGenerationRequestError(
      IMAGE_GENERATION_ERROR_CODES.abort,
      "Image generation was cancelled",
      { cause: error },
    );
  }
  if (
    combinedSignal.aborted &&
    (combinedSignal.reason instanceof Error
      ? combinedSignal.reason.name === "TimeoutError"
      : isTimeoutReason(combinedSignal.reason))
  ) {
    return new ImageGenerationRequestError(
      IMAGE_GENERATION_ERROR_CODES.timeout,
      "Image generation request timed out; not retried automatically to avoid double billing",
      { cause: error },
    );
  }
  return new ImageGenerationRequestError(
    "image_generation_network_error",
    error instanceof Error ? error.message : String(error),
    { cause: error },
  );
}

function authHeaders(apiKey: string): Record<string, string> {
  const trimmed = apiKey.trim();
  return trimmed ? { Authorization: `Bearer ${trimmed}` } : {};
}

interface UpstreamHttpErrorDetails {
  message: string;
  upstreamCode?: string;
}

async function readUpstreamHttpError(response: Response): Promise<UpstreamHttpErrorDetails> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    return { message: `HTTP ${response.status}` };
  }
  if (!text) return { message: `HTTP ${response.status}` };
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string; code?: string | number } | string;
      message?: string;
    };
    const message =
      typeof parsed.error === "string"
        ? parsed.error
        : (parsed.error?.message ?? parsed.message ?? "");
    const code =
      typeof parsed.error === "object" && parsed.error !== null && typeof parsed.error.code === "string"
        ? parsed.error.code
        : undefined;
    if (message || code) {
      return {
        message: `HTTP ${response.status}: ${(message || code || "").slice(0, 500)}`,
        ...(code ? { upstreamCode: code } : {}),
      };
    }
  } catch {
    // 非 JSON 响应，直接截断原始文本。
  }
  return { message: `HTTP ${response.status}: ${text.slice(0, 500)}` };
}

function decodeBase64Image(value: string): Buffer {
  const withoutPrefix = value.startsWith("data:")
    ? (value.slice(value.indexOf(",") + 1) ?? "")
    : value;
  return Buffer.from(withoutPrefix.replace(/\s+/gu, ""), "base64");
}

async function downloadImageUrl(
  url: string,
  fetchImpl: typeof fetch,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Buffer> {
  const combined = combineRequestSignal(callerSignal, timeoutMs);
  let response: Response;
  try {
    // 临时外链不附带 Authorization，避免把 API Key 泄露给第三方存储。
    response = await fetchImpl(url, { method: "GET", signal: combined });
  } catch (error) {
    throw mapTransportError(error, callerSignal, combined);
  }
  if (!response.ok) {
    throw new ImageGenerationRequestError(
      "image_download_failed",
      `Failed to download generated image: HTTP ${response.status}`,
      { statusCode: response.status },
    );
  }
  try {
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw mapTransportError(error, callerSignal, combined);
  }
}

async function decodeImagesApiResponse(
  response: Response,
  fetchImpl: typeof fetch,
  callerSignal: AbortSignal | undefined,
): Promise<DecodedGeneratedImage[]> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new ImageGenerationRequestError(
      "image_response_invalid",
      "Image API returned a non-JSON response",
      { cause: error },
    );
  }
  const record = (payload && typeof payload === "object" ? payload : {}) as {
    data?: unknown;
    revised_prompt?: unknown;
  };
  const entries = Array.isArray(record.data) ? record.data : [];
  const decoded: DecodedGeneratedImage[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as {
      b64_json?: unknown;
      url?: unknown;
      revised_prompt?: unknown;
    };
    const revisedPrompt =
      typeof item.revised_prompt === "string"
        ? item.revised_prompt
        : typeof record.revised_prompt === "string"
          ? record.revised_prompt
          : null;
    if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
      decoded.push({ data: decodeBase64Image(item.b64_json), revisedPrompt });
      continue;
    }
    if (typeof item.url === "string" && item.url.length > 0) {
      // 临时 URL 必须立刻经同一代理下载落盘，绝不持久化外链。
      const data = await downloadImageUrl(
        item.url,
        fetchImpl,
        callerSignal,
        IMAGE_GENERATION_DOWNLOAD_TIMEOUT_MS,
      );
      decoded.push({ data, revisedPrompt });
    }
  }
  return decoded;
}

const MARKDOWN_IMAGE_PATTERN = /!\[[^\]]*\]\((data:image\/[^)\s]+|https?:\/\/[^)\s]+)\)/gu;
const DATA_URL_PATTERN = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gu;

function extractChatCompletionImageRefs(content: unknown): {
  dataUrls: string[];
  urls: string[];
  text: string;
} {
  const dataUrls: string[] = [];
  const urls: string[] = [];
  const textParts: string[] = [];

  const pushUrl = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return;
    const trimmed = value.trim();
    if (trimmed.startsWith("data:image/")) dataUrls.push(trimmed);
    else if (/^https?:\/\//iu.test(trimmed)) urls.push(trimmed);
  };

  const pushText = (value: string) => {
    textParts.push(value);
    for (const match of value.matchAll(MARKDOWN_IMAGE_PATTERN)) {
      pushUrl(match[1]);
    }
    for (const match of value.matchAll(DATA_URL_PATTERN)) {
      dataUrls.push(match[0]);
    }
  };

  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      pushText(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (!value || typeof value !== "object") return;
    const part = value as {
      type?: unknown;
      text?: unknown;
      image_url?: unknown;
      url?: unknown;
      data?: unknown;
      b64_json?: unknown;
      source?: { data?: unknown; media_type?: unknown };
    };
    if (part.type === "text" && typeof part.text === "string") {
      pushText(part.text);
      return;
    }
    if (typeof part.image_url === "string") {
      pushUrl(part.image_url);
    } else if (part.image_url && typeof part.image_url === "object") {
      pushUrl((part.image_url as { url?: unknown }).url);
    }
    if (typeof part.url === "string") pushUrl(part.url);
    if (typeof part.b64_json === "string" && part.b64_json) {
      dataUrls.push(part.b64_json);
    }
    if (typeof part.data === "string" && part.data) {
      const mediaType =
        typeof part.source?.media_type === "string" ? part.source.media_type : "image/png";
      dataUrls.push(
        part.data.startsWith("data:") ? part.data : `data:${mediaType};base64,${part.data}`,
      );
    }
    if (part.source && typeof part.source.data === "string" && part.source.data) {
      const mediaType =
        typeof part.source.media_type === "string" ? part.source.media_type : "image/png";
      dataUrls.push(`data:${mediaType};base64,${part.source.data}`);
    }
  };

  visit(content);
  return { dataUrls, urls, text: textParts.join("\n") };
}

async function decodeChatCompletionsResponse(
  response: Response,
  fetchImpl: typeof fetch,
  callerSignal: AbortSignal | undefined,
): Promise<DecodedGeneratedImage[]> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new ImageGenerationRequestError(
      "image_response_invalid",
      "Chat completions API returned a non-JSON response",
      { cause: error },
    );
  }
  const record = (payload && typeof payload === "object" ? payload : {}) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const firstMessage = record.choices?.[0]?.message;
  const extracted = extractChatCompletionImageRefs(firstMessage?.content);
  const decoded: DecodedGeneratedImage[] = [];
  for (const dataUrl of extracted.dataUrls) {
    decoded.push({ data: decodeBase64Image(dataUrl), revisedPrompt: null });
  }
  for (const url of extracted.urls) {
    const data = await downloadImageUrl(
      url,
      fetchImpl,
      callerSignal,
      IMAGE_GENERATION_DOWNLOAD_TIMEOUT_MS,
    );
    decoded.push({ data, revisedPrompt: null });
  }
  if (decoded.length === 0) {
    const snippet = extracted.text.trim().slice(0, 300);
    throw new ImageGenerationRequestError(
      "image_response_empty",
      snippet
        ? `Chat completions response did not contain an image: ${snippet}`
        : "Chat completions response did not contain an image",
    );
  }
  return decoded;
}

export interface RequestGeneratedImageOptions {
  config: ResolvedImageGenerationConfig;
  item: ImageGenerationRequestItem;
  /** 本次实际尝试的模型（多模型回退由 service 层逐候选传入），缺省用列表首个。 */
  model?: string;
  /** 兼容单张参考图参数。 */
  referenceImage?: ReferenceImagePayload;
  /** 多参考图参数（最多 5 张；优先于 referenceImage）。 */
  referenceImages?: readonly ReferenceImagePayload[];
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function referenceExtensionForMime(mimeType: string): string {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "image/gif") return "gif";
  return "png";
}

/**
 * 对单个请求项发起一次 n=1 的 OpenAI 兼容请求。
 * - images-api：有参考图走 /images/edits（multipart：1 张用 image，2-5 张用 image[]），否则 /images/generations（JSON）。
 * - chat-completions：/chat/completions，参考图以多模态 image_url block 逐张传入。
 * 超时/中止不重试，避免上游已扣费导致双倍计费。
 */
export async function requestGeneratedImage(
  options: RequestGeneratedImageOptions,
): Promise<DecodedGeneratedImage[]> {
  const { config, item, fetchImpl, signal } = options;
  const refs: readonly ReferenceImagePayload[] =
    options.referenceImages && options.referenceImages.length > 0
      ? options.referenceImages
      : options.referenceImage
        ? [options.referenceImage]
        : [];
  const baseUrl = normalizeImageGenerationBaseUrl(config.baseUrl);
  if (!isValidImageGenerationBaseUrl(baseUrl)) {
    throw new ImageGenerationRequestError(
      "image_generation_invalid_base_url",
      "Image generation Base URL must start with http:// or https://",
    );
  }
  const timeoutMs = options.timeoutMs ?? IMAGE_GENERATION_REQUEST_TIMEOUT_MS;
  const combined = combineRequestSignal(signal, timeoutMs);
  const targetModel = options.model?.trim() || config.defaultModels[0] || IMAGE_GENERATION_DEFAULT_MODEL;

  if (config.protocolMode === "chat-completions") {
    const content: unknown[] = [{ type: "text", text: item.prompt }];
    for (const ref of refs) {
      content.push({
        type: "image_url",
        image_url: {
          url: `data:${ref.mimeType};base64,${Buffer.from(ref.data).toString("base64")}`,
        },
      });
    }
    const requestBody = {
      model: targetModel,
      messages: [{ role: "user", content }],
      stream: false,
    };
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          ...authHeaders(config.apiKey),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        signal: combined,
      });
    } catch (error) {
      throw mapTransportError(error, signal, combined);
    }
    if (!response.ok) {
      const details = await readUpstreamHttpError(response);
      throw new ImageGenerationRequestError("image_generation_http_error", details.message, {
        statusCode: response.status,
        ...(details.upstreamCode ? { upstreamCode: details.upstreamCode } : {}),
      });
    }
    return decodeChatCompletionsResponse(response, fetchImpl, signal);
  }

  const effective = resolveEffectiveImageRequestOptions(config, item);
  const fields = buildCommonImageFields({ ...effective, model: targetModel });

  let response: Response;
  if (refs.length > 0) {
    // GPT-Image-2.6 官方 /images/edits 不支持 GIF 动图，调用前已在 service 层 fail-fast。
    const form = new FormData();
    form.append("prompt", item.prompt);
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null) form.append(key, String(value));
    }
    const fieldName = refs.length === 1 ? "image" : "image[]";
    refs.forEach((ref, index) => {
      const extension = referenceExtensionForMime(ref.mimeType);
      const filename =
        refs.length === 1 ? `reference.${extension}` : `reference-${index + 1}.${extension}`;
      form.append(
        fieldName,
        new Blob([new Uint8Array(ref.data)], { type: ref.mimeType }),
        filename,
      );
    });
    try {
      response = await fetchImpl(`${baseUrl}/images/edits`, {
        method: "POST",
        headers: authHeaders(config.apiKey),
        body: form,
        signal: combined,
      });
    } catch (error) {
      throw mapTransportError(error, signal, combined);
    }
  } else {
    const requestBody = { prompt: item.prompt, ...fields };
    try {
      response = await fetchImpl(`${baseUrl}/images/generations`, {
        method: "POST",
        headers: {
          ...authHeaders(config.apiKey),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        signal: combined,
      });
    } catch (error) {
      throw mapTransportError(error, signal, combined);
    }
  }

  if (!response.ok) {
    const details = await readUpstreamHttpError(response);
    throw new ImageGenerationRequestError("image_generation_http_error", details.message, {
      statusCode: response.status,
      ...(details.upstreamCode ? { upstreamCode: details.upstreamCode } : {}),
    });
  }
  const decoded = await decodeImagesApiResponse(response, fetchImpl, signal);
  if (decoded.length === 0) {
    throw new ImageGenerationRequestError(
      "image_response_empty",
      "Image API response did not contain b64_json or url image data",
    );
  }
  return decoded;
}

export interface ConnectionTestResult {
  ok: boolean;
  statusCode?: number | null;
  latencyMs: number;
  /** 配置的默认模型列表中至少一个命中上游 /models 即为 true。 */
  modelFound: boolean;
  foundModels?: string[];
  availableModelsCount?: number;
  fallbackToProbeHint?: boolean;
  error?: string | null;
}

/** 免费连通检测：GET {baseUrl}/models，检查鉴权与目标模型是否命中。 */
export async function testImageGenerationConnection(options: {
  config: ResolvedImageGenerationConfig;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<ConnectionTestResult> {
  const { config, fetchImpl } = options;
  const startedAt = Date.now();
  const baseUrl = normalizeImageGenerationBaseUrl(config.baseUrl);
  if (!isValidImageGenerationBaseUrl(baseUrl)) {
    return {
      ok: false,
      latencyMs: 0,
      modelFound: false,
      error: "Base URL must start with http:// or https://",
    };
  }
  const combined = combineRequestSignal(undefined, options.timeoutMs ?? 20_000);
  try {
    const response = await fetchImpl(`${baseUrl}/models`, {
      method: "GET",
      headers: { ...authHeaders(config.apiKey), Accept: "application/json" },
      signal: combined,
    });
    const latencyMs = Date.now() - startedAt;
    if (response.status === 404 || response.status === 405) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs,
        modelFound: false,
        fallbackToProbeHint: true,
        error:
          "This proxy does not expose GET /models; use the real generation probe below to verify image generation",
      };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs,
        modelFound: false,
        error: `Authentication failed (HTTP ${response.status}); check the API Key`,
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs,
        modelFound: false,
        error: (await readUpstreamHttpError(response)).message,
      };
    }
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const record = (payload && typeof payload === "object" ? payload : {}) as {
      data?: Array<{ id?: unknown }>;
      models?: Array<{ id?: unknown; name?: unknown }>;
    };
    const list: Array<{ id?: unknown; name?: unknown }> = Array.isArray(record.data)
      ? (record.data as Array<{ id?: unknown; name?: unknown }>)
      : Array.isArray(record.models)
        ? (record.models as Array<{ id?: unknown; name?: unknown }>)
        : [];
    const ids = list
      .map((entry) =>
        typeof entry?.id === "string"
          ? entry.id
          : typeof entry?.name === "string"
            ? entry.name
            : "",
      )
      .filter((id) => id.length > 0);
    const foundModels = config.defaultModels.filter((model) => {
      const trimmed = model.trim();
      return Boolean(trimmed) && ids.some((id) => id === trimmed || id.endsWith(`/${trimmed}`));
    });
    return {
      ok: true,
      statusCode: response.status,
      latencyMs,
      modelFound: foundModels.length > 0,
      foundModels,
      availableModelsCount: ids.length,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    return {
      ok: false,
      latencyMs,
      modelFound: false,
      error:
        combined.aborted && combined.reason instanceof Error && combined.reason.name === "TimeoutError"
          ? "Connection test timed out"
          : error instanceof Error
            ? error.message
            : String(error),
    };
  }
}

/** 有界并发执行：最多 limit 个任务同时运行，使用 Promise.allSettled 保留局部成功。 */
export async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  const results: Array<PromiseSettledResult<R>> = Array.from(
    { length: items.length },
    () => undefined as unknown as PromiseSettledResult<R>,
  );
  let nextIndex = 0;
  const runNext = async (): Promise<void> => {
    const current = nextIndex;
    nextIndex += 1;
    if (current >= items.length) return;
    try {
      results[current] = { status: "fulfilled", value: await worker(items[current]!, current) };
    } catch (reason) {
      results[current] = { status: "rejected", reason };
    }
    await runNext();
  };
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    () => runNext(),
  );
  await Promise.all(workers);
  return results;
}
