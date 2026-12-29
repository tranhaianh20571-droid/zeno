import {
  WEB_SEARCH_ANYSEARCH_BASE_URL,
  WEB_SEARCH_TAVILY_BASE_URL,
  type WebSearchChannel,
  type WebSearchChannelQuota,
  type WebSearchCooldownReason,
  type WebSearchParams,
  type WebSearchResultItem,
} from "@zcode/shared";

export const WEB_SEARCH_REQUEST_TIMEOUT_MS = 25_000;
export const WEB_SEARCH_USAGE_TIMEOUT_MS = 12_000;

export interface ProviderSearchSuccess {
  ok: true;
  results: WebSearchResultItem[];
  summary?: string;
  creditsUsed?: number;
}

export interface ProviderSearchFailure {
  ok: false;
  statusCode?: number;
  error: string;
  errorCode: string;
  cooldownReason?: WebSearchCooldownReason;
  retryAfterMs?: number;
  /** 超时/中止不触发自动冷却或静默重发下一个渠道。 */
  abortOrTimeout?: boolean;
}

export type ProviderSearchOutcome = ProviderSearchSuccess | ProviderSearchFailure;

function nextUtcMidnightMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

export function resolveCooldownUntil(
  reason: WebSearchCooldownReason,
  provider: WebSearchChannel["provider"],
  nowMs: number,
  retryAfterMs?: number,
): number {
  if (reason === "rate_limited") {
    return nowMs + Math.max(5_000, Math.min(30 * 60_000, retryAfterMs ?? 60_000));
  }
  if (reason === "auth_invalid") {
    return nowMs + 24 * 3_600_000;
  }
  // quota_exhausted: AnySearch 每日 UTC 00:00 重置；Tavily 冷却 6 小时（或手动恢复/刷新有余额即解）。
  if (provider === "anysearch") return nextUtcMidnightMs(nowMs);
  return nowMs + 6 * 3_600_000;
}

function parseRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs) && dateMs > Date.now()) return dateMs - Date.now();
  return undefined;
}

function classifyHttpError(
  status: number,
  message: string,
  provider: WebSearchChannel["provider"],
  response: Response,
): Pick<ProviderSearchFailure, "cooldownReason" | "retryAfterMs" | "errorCode"> {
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
  void provider;
  return { errorCode: `web_search_http_${status}` };
}

async function readErrorMessage(response: Response): Promise<string> {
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

function combinedSignal(caller: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timer]) : timer;
}

export function sanitizeSecret(text: string, secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed || trimmed.length < 6) return text;
  return text.replaceAll(trimmed, "[REDACTED]");
}

export async function runTavilySearch(
  channel: WebSearchChannel,
  params: WebSearchParams,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderSearchOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "Tavily API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const combined = combinedSignal(signal, WEB_SEARCH_REQUEST_TIMEOUT_MS);
  const body: Record<string, unknown> = {
    query: params.query,
    search_depth: params.searchDepth ?? "basic",
    max_results: Math.min(20, Math.max(1, params.maxResults ?? 8)),
    include_answer: false,
    include_raw_content: false,
  };
  if (params.allowedDomains?.length) body.include_domains = params.allowedDomains;
  if (params.blockedDomains?.length) body.exclude_domains = params.blockedDomains;

  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_TAVILY_BASE_URL}/search`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (error) {
    if (signal?.aborted) {
      return { ok: false, error: "Search cancelled", errorCode: "web_search_aborted", abortOrTimeout: true };
    }
    if (combined.aborted) {
      return { ok: false, error: "Tavily search timed out", errorCode: "web_search_timeout", abortOrTimeout: true };
    }
    return {
      ok: false,
      error: sanitizeSecret(error instanceof Error ? error.message : String(error), apiKey),
      errorCode: "web_search_network_error",
    };
  }

  if (!response.ok) {
    const message = sanitizeSecret(await readErrorMessage(response), apiKey);
    const classified = classifyHttpError(response.status, message, "tavily", response);
    return {
      ok: false,
      statusCode: response.status,
      error: `HTTP ${response.status}: ${message}`,
      ...classified,
    };
  }

  const data = (await response.json()) as {
    answer?: string;
    results?: Array<{
      title?: string;
      url?: string;
      content?: string;
      score?: number;
      published_date?: string;
    }>;
    usage?: { credits?: number };
  };
  const results: WebSearchResultItem[] = [];
  for (const item of Array.isArray(data.results) ? data.results : []) {
    if (!item?.url) continue;
    const content = typeof item.content === "string" ? item.content : "";
    results.push({
      title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : item.url,
      url: item.url,
      snippet: content.slice(0, 600),
      ...(content ? { content } : {}),
      ...(typeof item.score === "number" && Number.isFinite(item.score) ? { score: item.score } : {}),
      ...(typeof item.published_date === "string" && item.published_date
        ? { publishedDate: item.published_date }
        : {}),
    });
  }
  const creditsUsed =
    typeof data.usage?.credits === "number" && Number.isFinite(data.usage.credits)
      ? Math.max(0, data.usage.credits)
      : params.searchDepth === "advanced"
        ? 2
        : 1;
  return {
    ok: true,
    results,
    ...(typeof data.answer === "string" && data.answer.trim() ? { summary: data.answer.trim() } : {}),
    creditsUsed,
  };
}

export async function fetchTavilyUsage(
  apiKeyRaw: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<{ ok: true; quota: WebSearchChannelQuota } | { ok: false; statusCode?: number; error: string }> {
  const apiKey = apiKeyRaw.trim();
  if (!apiKey) return { ok: false, error: "API Key is empty" };
  const signal = AbortSignal.timeout(WEB_SEARCH_USAGE_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${WEB_SEARCH_TAVILY_BASE_URL}/usage`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        statusCode: response.status,
        error: `HTTP ${response.status}: ${sanitizeSecret(await readErrorMessage(response), apiKey)}`,
      };
    }
    const payload = (await response.json()) as {
      key?: { usage?: number; limit?: number | null };
      account?: {
        current_plan?: string;
        plan_usage?: number;
        plan_limit?: number | null;
        paygo_usage?: number;
        paygo_limit?: number | null;
      };
    };
    const keyUsage = typeof payload.key?.usage === "number" ? payload.key.usage : undefined;
    const keyLimit = typeof payload.key?.limit === "number" ? payload.key.limit : null;
    const planUsage = typeof payload.account?.plan_usage === "number" ? payload.account.plan_usage : undefined;
    const planLimit = typeof payload.account?.plan_limit === "number" ? payload.account.plan_limit : null;
    const paygoUsage = typeof payload.account?.paygo_usage === "number" ? payload.account.paygo_usage : 0;
    const paygoLimit = typeof payload.account?.paygo_limit === "number" ? payload.account.paygo_limit : 0;

    let used: number | null = null;
    let limit: number | null = null;
    if (keyLimit !== null && keyUsage !== undefined) {
      used = keyUsage;
      limit = keyLimit;
    } else if (planLimit !== null && planUsage !== undefined) {
      used = planUsage + (paygoLimit > 0 ? paygoUsage : 0);
      limit = planLimit + (paygoLimit > 0 ? paygoLimit : 0);
    } else if (planUsage !== undefined) {
      used = planUsage;
      limit = null;
    } else if (keyUsage !== undefined) {
      used = keyUsage;
      limit = null;
    }
    const remaining = limit !== null && used !== null ? Math.max(0, limit - used) : null;
    return {
      ok: true,
      quota: {
        remaining,
        limit,
        used,
        plan: typeof payload.account?.current_plan === "string" ? payload.account.current_plan : null,
        fetchedAt: nowMs,
        source: "remote",
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: sanitizeSecret(error instanceof Error ? error.message : String(error), apiKey),
    };
  }
}

export async function runAnySearch(
  channel: WebSearchChannel,
  params: WebSearchParams,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderSearchOutcome> {
  const apiKey = channel.apiKey.trim();
  const combined = combinedSignal(signal, WEB_SEARCH_REQUEST_TIMEOUT_MS);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let query = params.query;
  if (params.allowedDomains?.length) {
    query = `${query} (${params.allowedDomains.map((d) => `site:${d}`).join(" OR ")})`;
  } else if (params.blockedDomains?.length) {
    query = `${query} ${params.blockedDomains.map((d) => `-site:${d}`).join(" ")}`;
  }

  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_ANYSEARCH_BASE_URL}/v1/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query,
        max_results: Math.min(20, Math.max(1, params.maxResults ?? 8)),
      }),
      signal: combined,
    });
  } catch (error) {
    if (signal?.aborted) {
      return { ok: false, error: "Search cancelled", errorCode: "web_search_aborted", abortOrTimeout: true };
    }
    if (combined.aborted) {
      return { ok: false, error: "AnySearch timed out", errorCode: "web_search_timeout", abortOrTimeout: true };
    }
    return {
      ok: false,
      error: sanitizeSecret(error instanceof Error ? error.message : String(error), apiKey),
      errorCode: "web_search_network_error",
    };
  }

  if (!response.ok) {
    const message = sanitizeSecret(await readErrorMessage(response), apiKey);
    const classified = classifyHttpError(response.status, message, "anysearch", response);
    return {
      ok: false,
      statusCode: response.status,
      error: `HTTP ${response.status}: ${message}`,
      ...classified,
    };
  }

  const payload = (await response.json()) as {
    code?: number;
    message?: string;
    data?: {
      results?: Array<{
        title?: string;
        url?: string;
        snippet?: string;
        content?: string;
      }>;
    };
  };
  if (typeof payload.code === "number" && payload.code !== 0) {
    const msg = sanitizeSecret(payload.message ?? `AnySearch error code ${payload.code}`, apiKey);
    const isQuota = /quota|exhausted|balance|credit/i.test(msg);
    return {
      ok: false,
      error: msg,
      errorCode: isQuota ? "web_search_quota_exhausted" : `anysearch_${payload.code}`,
      ...(isQuota ? { cooldownReason: "quota_exhausted" as const } : {}),
    };
  }

  const rawList = Array.isArray(payload.data?.results) ? payload.data.results : [];
  const results: WebSearchResultItem[] = [];
  for (const item of rawList) {
    if (!item?.url) continue;
    const content = typeof item.content === "string" ? item.content : undefined;
    const snippet =
      typeof item.snippet === "string" && item.snippet.trim()
        ? item.snippet.trim()
        : (content ?? "").slice(0, 600);
    results.push({
      title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : item.url,
      url: item.url,
      snippet,
      ...(content ? { content } : {}),
    });
  }
  return { ok: true, results };
}
