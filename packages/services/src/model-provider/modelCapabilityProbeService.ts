import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { isOpenCodeGoBaseUrl } from "@zcode/provider";
import {
  modelCapabilityProbeRequestSchema,
  type ModelCapabilityProbeId,
  type ModelCapabilityProbeItemResult,
  type ModelCapabilityProbeRequest,
  type ModelCapabilityProbeResult,
} from "@zcode/shared";
import type { IProviderSettingsService } from "./providerFacadeServices.js";
import {
  IModelCapabilityProbeService,
  type IModelCapabilityProbeService as IModelCapabilityProbeServiceType,
} from "./modelCapabilityProbeContract.js";

export { IModelCapabilityProbeService };

const PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_HEADERS: Readonly<Record<string, string>> = {
  "User-Agent": "ZCode/capability-probe",
};

// 构建 16×16 纯红 RGB PNG（~120 字节，零外部文件）。
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  const body = Buffer.concat([tag, data]);
  crcBuf.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crcBuf]);
}

function buildTinyPngBase64(): string {
  const w = 16;
  const h = 16;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * (w * 3 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < w; x += 1) {
      raw[rowStart + 1 + x * 3] = 220;
      raw[rowStart + 1 + x * 3 + 1] = 40;
      raw[rowStart + 1 + x * 3 + 2] = 40;
    }
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return png.toString("base64");
}

// 构建 1 页最小合法 PDF（含文本 "OK"，~520 字节，零外部文件）。
function buildTinyPdfBase64(): string {
  const stream = "BT /F1 18 Tf 20 20 Td (OK) Tj ET";
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 60] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
    `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj\n`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii").toString("base64");
}

// 极简合法 MP4 容器头 + 空 mdat（~250 字节占位，避免捆绑二进制视频资产）。
// 注意：部分网关要求完整 H.264 帧，遇格式/时长拒绝一律判为 unknown（防误取消勾选）。
const TINY_MP4_BASE64 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
  0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
  0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65,
  0x00, 0x00, 0x00, 0x08, 0x6d, 0x64, 0x61, 0x74,
]).toString("base64");

const TINY_PNG_BASE64 = buildTinyPngBase64();
const TINY_PDF_BASE64 = buildTinyPdfBase64();

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, "");
}

function sanitizeKey(text: string, apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed || trimmed.length < 6) return text;
  return text.replaceAll(trimmed, "[REDACTED]");
}

/** 所有错误文案统一先脱敏再截断，既避免 Key 泄露也满足结果 schema 的长度上限。 */
function sanitizeErrorText(rawText: string, apiKey: string): string {
  return sanitizeKey(rawText, apiKey).slice(0, 300);
}

/**
 * 大小写不敏感合并请求头：后者覆盖前者并移除旧大小写键，
 * 防止 fetch 同时发出 `Authorization` 与 `authorization` 等重复头。
 */
function mergeHeaders(
  ...sources: ReadonlyArray<Readonly<Record<string, string>> | null | undefined>
): Record<string, string> {
  const normalized = new Map<string, { key: string; value: string }>();
  for (const source of sources) {
    if (!source) continue;
    for (const [rawKey, value] of Object.entries(source)) {
      const key = rawKey.trim();
      if (!key) continue;
      const lower = key.toLowerCase();
      normalized.delete(lower);
      normalized.set(lower, { key, value });
    }
  }
  const result: Record<string, string> = {};
  for (const { key, value } of normalized.values()) {
    result[key] = value;
  }
  return result;
}

function hasHeader(headers: Readonly<Record<string, string>> | undefined, name: string): boolean {
  if (!headers) return false;
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.trim().toLowerCase() === lower);
}

async function loadProviderHiddenHeaders(
  providerSettingsService: Pick<IProviderSettingsService, "getView"> | undefined,
  providerId: string | undefined,
): Promise<Record<string, string>> {
  const id = providerId?.trim();
  if (!id || !providerSettingsService) return {};
  try {
    const view = await providerSettingsService.getView();
    const headers = view.providers.find((provider) => provider.providerId === id)?.effectiveConfig
      .api?.headers;
    if (!headers) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === "string") result[key] = value;
    }
    return result;
  } catch {
    // 读取已落盘的供应商配置失败不能阻塞探测，静默回退到请求入参 headers。
    return {};
  }
}

/**
 * 仅当上游返回明确的协议/参数/媒体拒绝（400/422 且文案指向所测能力）才判 unsupported；
 * 401/403/429/5xx/超时/断网/模糊错误一律返回 unknown，防止临时异常误关用户勾选。
 */
function classifyProbeFailure(
  probeId: ModelCapabilityProbeId,
  status: number,
  message: string,
): "unsupported" | "unknown" {
  if (status === 401 || status === 403 || status === 408 || status === 429 || status >= 500) {
    return "unknown";
  }
  if (status !== 400 && status !== 404 && status !== 415 && status !== 422) {
    return "unknown";
  }
  if (probeId === "image") {
    return /image|vision|multimodal|content.*type|media_type|inline_?data|mime_?type|not support.*image/i.test(
      message,
    )
      ? "unsupported"
      : "unknown";
  }
  if (probeId === "pdf") {
    return /pdf|document|file|application\/pdf|media_type|content.*type|inline_?data|mime_?type/i.test(
      message,
    )
      ? "unsupported"
      : "unknown";
  }
  if (probeId === "video") {
    // 视频兼容性五花八门，极小 MP4 容易因时长/编码被拒，默认保守标 unknown 避免假阴性。
    return /video.*not.*supported|unsupported.*modalit|does not support video/i.test(message)
      ? "unsupported"
      : "unknown";
  }
  if (probeId === "structuredOutput") {
    // Anthropic 用 output_config，Gemini 用 response_schema/responseMimeType；拒绝这些字段即明确不支持结构化输出。
    return /response_format|json_schema|structured|schema.*not.*support|output_config|response_schema|responseschema|responsemimetype/i.test(
      message,
    )
      ? "unsupported"
      : "unknown";
  }
  if (probeId === "midConversationSystemMessage") {
    return /system.*role|system.*message|invalid.*role|only.*beginning|must be first/i.test(message)
      ? "unsupported"
      : "unknown";
  }
  if (probeId === "nativeWebSearch") {
    return /web_search|google_search|server_tool|tool.*type.*not.*support|unknown tool/i.test(
      message,
    )
      ? "unsupported"
      : "unknown";
  }
  return "unknown";
}

function buildProbeRequest(
  req: ModelCapabilityProbeRequest,
  probeId: ModelCapabilityProbeId,
  baseHeaders: Readonly<Record<string, string>>,
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null {
  const baseUrl = normalizeBaseUrl(req.baseUrl);
  const apiKey = req.apiKey?.trim() ?? "";

  if (req.apiType === "anthropic-messages") {
    const url = baseUrl.endsWith("/messages") ? baseUrl : `${baseUrl}/messages`;
    const headers = mergeHeaders(baseHeaders, {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(apiKey ? { "x-api-key": apiKey, Authorization: `Bearer ${apiKey}` } : {}),
    });
    if (probeId === "video") return null;
    if (probeId === "image") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_tokens: 16,
          messages: [
            {
              role: "user",
              content: [
                { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } },
                { type: "text", text: "Reply OK." },
              ],
            },
          ],
        },
      };
    }
    if (probeId === "pdf") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_tokens: 16,
          messages: [
            {
              role: "user",
              content: [
                { type: "document", source: { type: "base64", media_type: "application/pdf", data: TINY_PDF_BASE64 } },
                { type: "text", text: "Reply OK." },
              ],
            },
          ],
        },
      };
    }
    if (probeId === "structuredOutput") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_tokens: 32,
          messages: [{ role: "user", content: 'Return JSON {"ok": true}' }],
          output_config: {
            format: {
              type: "json_schema",
              schema: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
                additionalProperties: false,
              },
            },
          },
        },
      };
    }
    if (probeId === "midConversationSystemMessage") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_tokens: 16,
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "hello" },
            { role: "system", content: "Reply with OK only." },
            { role: "user", content: "go" },
          ],
        },
      };
    }
    if (probeId === "nativeWebSearch") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_tokens: 64,
          messages: [{ role: "user", content: "Search the web for openai.com and return 1 word." }],
          tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
        },
      };
    }
    return null;
  }

  if (req.apiType === "google-generative-ai") {
    if (probeId === "midConversationSystemMessage") return null;
    const url = baseUrl.includes(":generateContent")
      ? baseUrl
      : `${baseUrl}/models/${encodeURIComponent(req.modelId)}:generateContent`;
    const headers = mergeHeaders(baseHeaders, {
      "Content-Type": "application/json",
      ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
    });
    if (probeId === "image") {
      return {
        url,
        headers,
        body: {
          contents: [
            {
              role: "user",
              parts: [
                { inlineData: { mimeType: "image/png", data: TINY_PNG_BASE64 } },
                { text: "Reply OK." },
              ],
            },
          ],
          generationConfig: { maxOutputTokens: 16 },
        },
      };
    }
    if (probeId === "pdf") {
      return {
        url,
        headers,
        body: {
          contents: [
            {
              role: "user",
              parts: [
                { inlineData: { mimeType: "application/pdf", data: TINY_PDF_BASE64 } },
                { text: "Reply OK." },
              ],
            },
          ],
          generationConfig: { maxOutputTokens: 16 },
        },
      };
    }
    if (probeId === "video") {
      return {
        url,
        headers,
        body: {
          contents: [
            {
              role: "user",
              parts: [
                { inlineData: { mimeType: "video/mp4", data: TINY_MP4_BASE64 } },
                { text: "Reply OK." },
              ],
            },
          ],
          generationConfig: { maxOutputTokens: 16 },
        },
      };
    }
    if (probeId === "structuredOutput") {
      return {
        url,
        headers,
        body: {
          contents: [{ role: "user", parts: [{ text: 'Return JSON {"ok": true}' }] }],
          generationConfig: {
            maxOutputTokens: 32,
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              properties: { ok: { type: "BOOLEAN" } },
              required: ["ok"],
            },
          },
        },
      };
    }
    if (probeId === "nativeWebSearch") {
      return {
        url,
        headers,
        body: {
          contents: [
            { role: "user", parts: [{ text: "Search for openai.com and return 1 word." }] },
          ],
          tools: [{ google_search: {} }],
          generationConfig: { maxOutputTokens: 64 },
        },
      };
    }
    return null;
  }

  // openai-chat-completions & openai-responses
  const headers = mergeHeaders(baseHeaders, {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  });
  if (req.apiType === "openai-responses") {
    const url = baseUrl.endsWith("/responses") ? baseUrl : `${baseUrl}/responses`;
    if (probeId === "nativeWebSearch") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_output_tokens: 64,
          input: "Search for openai.com",
          tools: [{ type: "web_search_preview" }],
        },
      };
    }
    if (probeId === "image") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_output_tokens: 16,
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: "Reply OK." },
                { type: "input_image", image_url: `data:image/png;base64,${TINY_PNG_BASE64}` },
              ],
            },
          ],
        },
      };
    }
    if (probeId === "pdf") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_output_tokens: 16,
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: "Reply OK." },
                { type: "input_file", filename: "test.pdf", file_data: `data:application/pdf;base64,${TINY_PDF_BASE64}` },
              ],
            },
          ],
        },
      };
    }
    if (probeId === "structuredOutput") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_output_tokens: 32,
          input: 'Return {"ok": true}',
          text: {
            format: {
              type: "json_schema",
              name: "probe",
              strict: true,
              schema: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
                additionalProperties: false,
              },
            },
          },
        },
      };
    }
    if (probeId === "midConversationSystemMessage") {
      return {
        url,
        headers,
        body: {
          model: req.modelId,
          max_output_tokens: 16,
          input: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "hello" },
            { role: "system", content: "Reply OK." },
            { role: "user", content: "go" },
          ],
        },
      };
    }
    return null;
  }

  // openai-chat-completions
  const url = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  if (probeId === "image") {
    return {
      url,
      headers,
      body: {
        model: req.modelId,
        max_tokens: 16,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Reply OK." },
              { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_BASE64}` } },
            ],
          },
        ],
      },
    };
  }
  if (probeId === "pdf") {
    return {
      url,
      headers,
      body: {
        model: req.modelId,
        max_tokens: 16,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Reply OK." },
              { type: "file", file: { filename: "test.pdf", file_data: `data:application/pdf;base64,${TINY_PDF_BASE64}` } },
            ],
          },
        ],
      },
    };
  }
  if (probeId === "video") {
    return {
      url,
      headers,
      body: {
        model: req.modelId,
        max_tokens: 16,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Reply OK." },
              { type: "video_url", video_url: { url: `data:video/mp4;base64,${TINY_MP4_BASE64}` } },
            ],
          },
        ],
      },
    };
  }
  if (probeId === "structuredOutput") {
    return {
      url,
      headers,
      body: {
        model: req.modelId,
        max_tokens: 32,
        messages: [{ role: "user", content: 'Return {"ok": true}' }],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "probe",
            strict: true,
            schema: {
              type: "object",
              properties: { ok: { type: "boolean" } },
              required: ["ok"],
              additionalProperties: false,
            },
          },
        },
      },
    };
  }
  if (probeId === "midConversationSystemMessage") {
    return {
      url,
      headers,
      body: {
        model: req.modelId,
        max_tokens: 16,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
          { role: "system", content: "Reply OK." },
          { role: "user", content: "go" },
        ],
      },
    };
  }
  return null;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export interface CreateModelCapabilityProbeServiceOptions {
  networkFetch?: typeof fetch;
  now?: () => number;
  /** Host 已落盘的供应商配置视图来源，用于回填 UI 表单未暴露的隐藏 api.headers。 */
  providerSettingsService?: Pick<IProviderSettingsService, "getView">;
  /** 服务端默认请求头（含 User-Agent），按请求头优先级语义合并。 */
  defaultHeaders?: Readonly<Record<string, string>>;
  /** 生成 OpenCode Go 临时会话标识；默认 probe_<uuid>，测试可注入确定性实现。 */
  createSessionId?: () => string;
}

function isMaxCompletionTokensRetry(
  apiType: ModelCapabilityProbeRequest["apiType"],
  status: number,
  body: Record<string, unknown>,
  errorText: string,
): boolean {
  return (
    apiType === "openai-chat-completions" &&
    status === 400 &&
    typeof body.max_tokens === "number" &&
    /max_completion_tokens/i.test(errorText) &&
    /max_tokens|unsupported[_ ]parameter/i.test(errorText)
  );
}

export function createModelCapabilityProbeService(
  options: CreateModelCapabilityProbeServiceOptions = {},
): IModelCapabilityProbeServiceType {
  const fetchImpl: typeof fetch = options.networkFetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const createSessionId = options.createSessionId ?? (() => `probe_${randomUUID()}`);
  const defaultHeaders = mergeHeaders(DEFAULT_PROBE_HEADERS, options.defaultHeaders);

  return {
    async probe(rawInput, callOptions): Promise<ModelCapabilityProbeResult> {
      const parsed = modelCapabilityProbeRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { ok: false, items: [] };
      }
      const req = parsed.data;
      const apiKey = req.apiKey ?? "";
      const isOpenCodeGo = isOpenCodeGoBaseUrl(req.baseUrl);
      const hiddenProviderHeaders = await loadProviderHiddenHeaders(
        options.providerSettingsService,
        req.providerId,
      );

      const buildBaseHeaders = (): Record<string, string> =>
        mergeHeaders(
          defaultHeaders,
          // 命中 OpenCode Go 且默认头未显式提供时自动生成临时会话头；
          // 后续供应商隐藏头与请求入参仍可按优先级覆盖它。
          isOpenCodeGo && !hasHeader(defaultHeaders, "x-opencode-session")
            ? { "x-opencode-session": createSessionId() }
            : undefined,
          hiddenProviderHeaders,
          req.headers,
        );

      const items = await Promise.all(
        req.probes.map(async (probeId): Promise<ModelCapabilityProbeItemResult> => {
          const startedAt = now();
          const built = buildProbeRequest(req, probeId, buildBaseHeaders());
          if (!built) {
            const protocolUnsupported =
              (req.apiType === "anthropic-messages" && probeId === "video") ||
              (req.apiType === "google-generative-ai" && probeId === "midConversationSystemMessage");
            return {
              id: probeId,
              status: protocolUnsupported ? "unsupported" : "unknown",
              latencyMs: 0,
              detail: "protocol_unsupported",
            };
          }
          const timer = AbortSignal.timeout(PROBE_TIMEOUT_MS);
          // 跨进程 ProxyChannel 可能把 AbortSignal 序列化成普通对象 {}，必须先校验 instanceof。
          const callerSignal =
            callOptions?.signal instanceof AbortSignal ? callOptions.signal : undefined;
          const signal = callerSignal ? AbortSignal.any([callerSignal, timer]) : timer;
          try {
            // 根因：resolveHostProxyForUrl 不默认放行 127.0.0.1，本机中转探测必须直连 globalThis.fetch。
            const doFetch = isLoopbackUrl(built.url) ? globalThis.fetch : fetchImpl;
            const send = (body: Record<string, unknown>) =>
              doFetch(built.url, {
                method: "POST",
                headers: built.headers,
                body: JSON.stringify(body),
                signal,
              });
            let response = await send(built.body);
            if (response.ok) {
              return {
                id: probeId,
                status: "supported",
                latencyMs: Math.max(0, now() - startedAt),
                statusCode: response.status,
              };
            }
            let rawText = await response.text().catch(() => "");
            let cleanText = sanitizeErrorText(rawText, apiKey);
            if (isMaxCompletionTokensRetry(req.apiType, response.status, built.body, cleanText)) {
              const retryBody: Record<string, unknown> = {
                ...built.body,
                max_completion_tokens: built.body.max_tokens,
              };
              delete retryBody.max_tokens;
              response = await send(retryBody);
              if (response.ok) {
                return {
                  id: probeId,
                  status: "supported",
                  latencyMs: Math.max(0, now() - startedAt),
                  statusCode: response.status,
                };
              }
              rawText = await response.text().catch(() => "");
              cleanText = sanitizeErrorText(rawText, apiKey);
            }
            const status = classifyProbeFailure(probeId, response.status, cleanText);
            return {
              id: probeId,
              status,
              latencyMs: Math.max(0, now() - startedAt),
              statusCode: response.status,
              error: cleanText || `HTTP ${response.status}`,
            };
          } catch (error) {
            const latencyMs = Math.max(0, now() - startedAt);
            const message = sanitizeErrorText(
              error instanceof Error ? error.message : String(error),
              apiKey,
            );
            return { id: probeId, status: "unknown", latencyMs, error: message };
          }
        }),
      );
      return { ok: true, items };
    },
  };
}
