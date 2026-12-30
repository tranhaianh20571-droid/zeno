import {
  WEB_SEARCH_ANYSEARCH_BASE_URL,
  WEB_SEARCH_TAVILY_BASE_URL,
  type WebCrawlParams,
  type WebSearchChannel,
  type WebSearchChannelQuota,
  type WebSearchParams,
  type WebSearchResultItem,
} from "@zcode/shared";
import type { RawCrawlPage } from "./crawlArtifacts.js";
import {
  WEB_CRAWL_TIMEOUT_MS,
  WEB_FETCH_FALLBACK_TIMEOUT_MS,
  WEB_SEARCH_REQUEST_TIMEOUT_MS,
  WEB_SEARCH_USAGE_TIMEOUT_MS,
  abortFailure,
  clampCrawlLimit,
  clampMaxBreadth,
  clampMaxDepth,
  classifyHttpError,
  combinedSignal,
  normalizeTavilyImages,
  readErrorMessage,
  sanitizeSecret,
  type ProviderCrawlOutcome,
  type ProviderFetchOutcome,
  type ProviderMapOutcome,
  type ProviderSearchOutcome,
} from "./providerShared.js";

export * from "./providerShared.js";
export * from "./deepseekFirecrawlProviders.js";

// ── Tavily ──────────────────────────────────────────────────────────────────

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
  const wantImages = params.mode === "text_to_image" || params.includeImages === true;
  const combined = combinedSignal(signal, WEB_SEARCH_REQUEST_TIMEOUT_MS);
  const body: Record<string, unknown> = {
    query: params.query ?? "",
    search_depth: params.searchDepth ?? "basic",
    max_results: Math.min(20, Math.max(1, params.maxResults ?? 8)),
    include_answer: false,
    include_raw_content: false,
    include_usage: true,
    ...(wantImages ? { include_images: true, include_image_descriptions: true } : {}),
  };
  if (params.allowedDomains?.length) body.include_domains = params.allowedDomains;
  if (params.blockedDomains?.length) body.exclude_domains = params.blockedDomains;

  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_TAVILY_BASE_URL}/search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("Tavily", signal, combined, error, apiKey);
  }

  if (!response.ok) {
    const message = sanitizeSecret(await readErrorMessage(response), apiKey);
    return {
      ok: false,
      statusCode: response.status,
      error: `HTTP ${response.status}: ${message}`,
      ...classifyHttpError(response.status, message, response),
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
    images?: unknown;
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
  const images = wantImages ? normalizeTavilyImages(data.images) : undefined;
  const creditsUsed =
    typeof data.usage?.credits === "number" && Number.isFinite(data.usage.credits)
      ? Math.max(0, data.usage.credits)
      : params.searchDepth === "advanced"
        ? 2
        : 1;
  return {
    ok: true,
    results,
    ...(images && images.length > 0 ? { images } : {}),
    matchMode: params.mode === "text_to_image" ? "text_to_image" : "text",
    ...(typeof data.answer === "string" && data.answer.trim() ? { summary: data.answer.trim() } : {}),
    creditsUsed,
  };
}

export async function runTavilyExtract(
  channel: WebSearchChannel,
  urls: readonly string[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderCrawlOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "Tavily API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const combined = combinedSignal(signal, WEB_FETCH_FALLBACK_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_TAVILY_BASE_URL}/extract`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        urls: urls.slice(0, 20),
        extract_depth: "basic",
        format: "markdown",
        include_usage: true,
      }),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("Tavily extract", signal, combined, error, apiKey);
  }
  if (!response.ok) {
    const message = sanitizeSecret(await readErrorMessage(response), apiKey);
    return {
      ok: false,
      statusCode: response.status,
      error: `HTTP ${response.status}: ${message}`,
      ...classifyHttpError(response.status, message, response),
    };
  }
  const data = (await response.json()) as {
    results?: Array<{ url?: string; title?: string; raw_content?: string }>;
    failed_results?: Array<{ url?: string; error?: string }>;
    usage?: { credits?: number };
  };
  const pages: RawCrawlPage[] = [];
  for (const item of Array.isArray(data.results) ? data.results : []) {
    if (!item?.url || typeof item.raw_content !== "string") continue;
    pages.push({
      url: item.url,
      ...(typeof item.title === "string" && item.title.trim() ? { title: item.title.trim() } : {}),
      markdown: item.raw_content,
    });
  }
  return {
    ok: true,
    pages,
    failedCount: Array.isArray(data.failed_results) ? data.failed_results.length : 0,
    ...(typeof data.usage?.credits === "number" && Number.isFinite(data.usage.credits)
      ? { creditsUsed: Math.max(0, data.usage.credits) }
      : {}),
  };
}

export async function runTavilyMap(
  channel: WebSearchChannel,
  params: WebCrawlParams,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderMapOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "Tavily API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const combined = combinedSignal(signal, WEB_CRAWL_TIMEOUT_MS);
  const body: Record<string, unknown> = {
    url: params.url,
    max_depth: Math.max(1, clampMaxDepth(params.maxDepth)),
    max_breadth: clampMaxBreadth(params.maxBreadth),
    limit: clampCrawlLimit("map", params.limit),
    include_usage: true,
  };
  if (params.instructions) body.instructions = params.instructions;
  if (params.includePaths?.length) body.select_paths = params.includePaths;
  if (params.excludePaths?.length) body.exclude_paths = params.excludePaths;

  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_TAVILY_BASE_URL}/map`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("Tavily map", signal, combined, error, apiKey);
  }
  if (!response.ok) {
    const message = sanitizeSecret(await readErrorMessage(response), apiKey);
    return {
      ok: false,
      statusCode: response.status,
      error: `HTTP ${response.status}: ${message}`,
      ...classifyHttpError(response.status, message, response),
    };
  }
  const data = (await response.json()) as { results?: unknown; usage?: { credits?: number } };
  const links = Array.isArray(data.results)
    ? data.results.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
    : [];
  return {
    ok: true,
    links,
    ...(typeof data.usage?.credits === "number" && Number.isFinite(data.usage.credits)
      ? { creditsUsed: Math.max(0, data.usage.credits) }
      : {}),
  };
}

export async function runTavilyCrawl(
  channel: WebSearchChannel,
  params: WebCrawlParams,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderCrawlOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "Tavily API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const combined = combinedSignal(signal, WEB_CRAWL_TIMEOUT_MS);
  const body: Record<string, unknown> = {
    url: params.url,
    max_depth: Math.max(1, clampMaxDepth(params.maxDepth)),
    max_breadth: clampMaxBreadth(params.maxBreadth),
    limit: clampCrawlLimit("crawl", params.limit),
    format: "markdown",
    extract_depth: "basic",
    timeout: 80,
    include_usage: true,
  };
  if (params.instructions) {
    body.instructions = params.instructions;
    body.chunks_per_source = 2;
  }
  if (params.includePaths?.length) body.select_paths = params.includePaths;
  if (params.excludePaths?.length) body.exclude_paths = params.excludePaths;

  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_TAVILY_BASE_URL}/crawl`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("Tavily crawl", signal, combined, error, apiKey);
  }
  if (!response.ok) {
    const message = sanitizeSecret(await readErrorMessage(response), apiKey);
    return {
      ok: false,
      statusCode: response.status,
      error: `HTTP ${response.status}: ${message}`,
      ...classifyHttpError(response.status, message, response),
    };
  }
  const data = (await response.json()) as {
    results?: Array<{ url?: string; title?: string; raw_content?: string }>;
    usage?: { credits?: number };
  };
  const pages: RawCrawlPage[] = [];
  for (const item of Array.isArray(data.results) ? data.results : []) {
    if (!item?.url || typeof item.raw_content !== "string") continue;
    pages.push({
      url: item.url,
      ...(typeof item.title === "string" && item.title.trim() ? { title: item.title.trim() } : {}),
      markdown: item.raw_content,
    });
  }
  return {
    ok: true,
    pages,
    ...(typeof data.usage?.credits === "number" && Number.isFinite(data.usage.credits)
      ? { creditsUsed: Math.max(0, data.usage.credits) }
      : {}),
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
    } else if (keyUsage !== undefined) {
      used = keyUsage;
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


// ── AnySearch ───────────────────────────────────────────────────────────────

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

  let query = params.query ?? "";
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
        // AnySearch 官方上限 1–10，适配器层硬夹紧防止 400。
        max_results: Math.min(10, Math.max(1, params.maxResults ?? 8)),
      }),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("AnySearch", signal, combined, error, apiKey);
  }

  if (!response.ok) {
    const message = sanitizeSecret(await readErrorMessage(response), apiKey);
    return {
      ok: false,
      statusCode: response.status,
      error: `HTTP ${response.status}: ${message}`,
      ...classifyHttpError(response.status, message, response),
    };
  }

  const payload = (await response.json()) as {
    code?: number;
    message?: string;
    data?: {
      results?: Array<{ title?: string; url?: string; snippet?: string; content?: string }>;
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
  return { ok: true, results, matchMode: "text" };
}

export async function runAnySearchExtract(
  channel: WebSearchChannel,
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderFetchOutcome> {
  const apiKey = channel.apiKey.trim();
  const combined = combinedSignal(signal, WEB_FETCH_FALLBACK_TIMEOUT_MS);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_ANYSEARCH_BASE_URL}/v1/extract`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url }),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("AnySearch extract", signal, combined, error, apiKey);
  }
  if (!response.ok) {
    const message = sanitizeSecret(await readErrorMessage(response), apiKey);
    return {
      ok: false,
      statusCode: response.status,
      error: `HTTP ${response.status}: ${message}`,
      ...classifyHttpError(response.status, message, response),
    };
  }
  const payload = (await response.json()) as {
    code?: number;
    message?: string;
    data?: { title?: string; content?: string; markdown?: string; url?: string };
  };
  if (typeof payload.code === "number" && payload.code !== 0) {
    return {
      ok: false,
      error: sanitizeSecret(payload.message ?? `AnySearch extract error ${payload.code}`, apiKey),
      errorCode: `anysearch_${payload.code}`,
    };
  }
  const markdown = payload.data?.markdown || payload.data?.content || "";
  if (!markdown.trim()) {
    return { ok: false, error: "AnySearch extract returned empty content", errorCode: "web_fetch_empty" };
  }
  return {
    ok: true,
    finalUrl: payload.data?.url || url,
    ...(payload.data?.title?.trim() ? { title: payload.data.title.trim() } : {}),
    markdown,
  };
}

