import {
  WEB_CRAWL_DEFAULT_LIMIT,
  WEB_CRAWL_DEFAULT_MAX_BREADTH,
  WEB_CRAWL_DEFAULT_MAX_DEPTH,
  WEB_CRAWL_MAP_DEFAULT_LIMIT,
  WEB_CRAWL_MAP_MAX_LIMIT,
  WEB_CRAWL_MAX_BREADTH,
  WEB_CRAWL_MAX_DEPTH,
  WEB_CRAWL_MAX_LIMIT,
  type WebCrawlParams,
  type WebSearchCooldownReason,
  type WebSearchImageResultItem,
  type WebSearchProvider,
  type WebSearchResultItem,
} from "@zcode/shared";
import type { RawCrawlPage } from "./crawlArtifacts.js";

export const WEB_SEARCH_REQUEST_TIMEOUT_MS = 25_000;
export const WEB_SEARCH_USAGE_TIMEOUT_MS = 12_000;
export const WEB_FETCH_FALLBACK_TIMEOUT_MS = 35_000;
export const WEB_CRAWL_TIMEOUT_MS = 90_000;
export const DEEPSEEK_MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const FIRECRAWL_POLL_INTERVAL_MS = 2_500;

export interface ProviderSearchSuccess {
  ok: true;
  results: WebSearchResultItem[];
  images?: WebSearchImageResultItem[];
  matchMode: "text" | "text_to_image" | "visual_exact";
  summary?: string;
  creditsUsed?: number;
}

export interface ProviderFailure {
  ok: false;
  statusCode?: number;
  error: string;
  errorCode: string;
  cooldownReason?: WebSearchCooldownReason;
  retryAfterMs?: number;
  /** 用户中止或超时不触发自动冷却，也不静默重试下一个渠道。 */
  abortOrTimeout?: boolean;
}

export type ProviderSearchOutcome = ProviderSearchSuccess | ProviderFailure;

export interface ProviderFetchSuccess {
  ok: true;
  finalUrl: string;
  title?: string;
  markdown: string;
  creditsUsed?: number;
}
export type ProviderFetchOutcome = ProviderFetchSuccess | ProviderFailure;

export interface ProviderMapSuccess {
  ok: true;
  links: string[];
  creditsUsed?: number;
}
export type ProviderMapOutcome = ProviderMapSuccess | ProviderFailure;

export interface ProviderCrawlSuccess {
  ok: true;
  pages: RawCrawlPage[];
  failedCount?: number;
  partial?: boolean;
  cancelled?: boolean;
  creditsUsed?: number;
}
export type ProviderCrawlOutcome = ProviderCrawlSuccess | ProviderFailure;

export function nextUtcMidnightMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

export function resolveCooldownUntil(
  reason: WebSearchCooldownReason,
  provider: WebSearchProvider,
  nowMs: number,
  retryAfterMs?: number,
): number {
  if (reason === "rate_limited") {
    return nowMs + Math.max(5_000, Math.min(30 * 60_000, retryAfterMs ?? 60_000));
  }
  if (reason === "auth_invalid") {
    return nowMs + 24 * 3_600_000;
  }
  // AnySearch 免费额度按 UTC 00:00 重置；Tavily/DeepSeek/Firecrawl 冷却 6 小时（刷新有余额或手动恢复即解）。
  if (provider === "anysearch") return nextUtcMidnightMs(nowMs);
  return nowMs + 6 * 3_600_000;
}

export function parseRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs) && dateMs > Date.now()) return dateMs - Date.now();
  return undefined;
}

export function classifyHttpError(
  status: number,
  message: string,
  response: Response,
): Pick<ProviderFailure, "cooldownReason" | "retryAfterMs" | "errorCode"> {
  if (status === 401 || status === 403) {
    return { cooldownReason: "auth_invalid", errorCode: "web_search_auth_invalid" };
  }
  if (
    status === 402 ||
    status === 432 ||
    status === 433 ||
    /quota.*exhausted|usage limit|credit|insufficient.*balance|plan.*limit/i.test(message)
  ) {
    return { cooldownReason: "quota_exhausted", errorCode: "web_search_quota_exhausted" };
  }
  if (status === 429) {
    return {
      cooldownReason: "rate_limited",
      retryAfterMs: parseRetryAfterMs(response),
      errorCode: "web_search_rate_limited",
    };
  }
  return { errorCode: `web_search_http_${status}` };
}

export async function readErrorMessage(response: Response): Promise<string> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    return `HTTP ${response.status}`;
  }
  if (!text) return `HTTP ${response.status}`;
  try {
    const parsed = JSON.parse(text) as {
      detail?: { error?: string } | string;
      message?: string;
      error?: { message?: string } | string;
    };
    if (typeof parsed.detail === "string") return parsed.detail.slice(0, 300);
    if (typeof parsed.detail === "object" && parsed.detail?.error) {
      return parsed.detail.error.slice(0, 300);
    }
    if (typeof parsed.error === "string") return parsed.error.slice(0, 300);
    if (typeof parsed.error === "object" && parsed.error?.message) {
      return parsed.error.message.slice(0, 300);
    }
    if (typeof parsed.message === "string") return parsed.message.slice(0, 300);
  } catch {
    // 非 JSON 错误体直接截断
  }
  return text.slice(0, 300);
}

export function combinedSignal(caller: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timer]) : timer;
}

export function abortFailure(
  providerLabel: string,
  caller: AbortSignal | undefined,
  combined: AbortSignal,
  error: unknown,
  apiKey: string,
): ProviderFailure {
  if (caller?.aborted) {
    return {
      ok: false,
      error: "Request cancelled",
      errorCode: "web_search_aborted",
      abortOrTimeout: true,
    };
  }
  if (combined.aborted) {
    return {
      ok: false,
      error: `${providerLabel} request timed out`,
      errorCode: "web_search_timeout",
      abortOrTimeout: true,
    };
  }
  return {
    ok: false,
    error: sanitizeSecret(error instanceof Error ? error.message : String(error), apiKey),
    errorCode: "web_search_network_error",
  };
}

export function sanitizeSecret(text: string, secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed || trimmed.length < 6) return text;
  return text.replaceAll(trimmed, "[REDACTED]");
}

export function clampCrawlLimit(action: WebCrawlParams["action"], limit?: number): number {
  if (action === "map") {
    return Math.min(WEB_CRAWL_MAP_MAX_LIMIT, Math.max(1, limit ?? WEB_CRAWL_MAP_DEFAULT_LIMIT));
  }
  return Math.min(WEB_CRAWL_MAX_LIMIT, Math.max(1, limit ?? WEB_CRAWL_DEFAULT_LIMIT));
}

export function clampMaxDepth(depth?: number): number {
  return Math.min(WEB_CRAWL_MAX_DEPTH, Math.max(0, depth ?? WEB_CRAWL_DEFAULT_MAX_DEPTH));
}

export function clampMaxBreadth(breadth?: number): number {
  return Math.min(WEB_CRAWL_MAX_BREADTH, Math.max(1, breadth ?? WEB_CRAWL_DEFAULT_MAX_BREADTH));
}

export function stripDataUriPrefix(raw: string): string {
  const trimmed = raw.trim();
  const idx = trimmed.indexOf(";base64,");
  if (trimmed.startsWith("data:") && idx !== -1) {
    return trimmed.slice(idx + ";base64,".length).replace(/\s+/g, "");
  }
  return trimmed.replace(/\s+/g, "");
}

export function delay(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function normalizeTavilyImages(raw: unknown): WebSearchImageResultItem[] {
  if (!Array.isArray(raw)) return [];
  const items: WebSearchImageResultItem[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      items.push({ imageUrl: entry.trim(), provider: "tavily" });
    } else if (entry && typeof entry === "object") {
      const obj = entry as { url?: unknown; title?: unknown; description?: unknown };
      if (typeof obj.url === "string" && obj.url.trim()) {
        items.push({
          imageUrl: obj.url.trim(),
          ...(typeof obj.title === "string" && obj.title.trim() ? { title: obj.title.trim() } : {}),
          ...(typeof obj.description === "string" && obj.description.trim()
            ? { description: obj.description.trim() }
            : {}),
          provider: "tavily",
        });
      }
    }
  }
  return items;
}

