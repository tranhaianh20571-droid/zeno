import { readFile } from "node:fs/promises";
import {
  WEB_SEARCH_DEEPSEEK_BASE_URL,
  WEB_SEARCH_FIRECRAWL_BASE_URL,
  type WebCrawlParams,
  type WebSearchChannel,
  type WebSearchChannelQuota,
  type WebSearchImageResultItem,
  type WebSearchParams,
  type WebSearchResultItem,
} from "@zcode/shared";
import type { RawCrawlPage } from "./crawlArtifacts.js";
import {
  DEEPSEEK_MAX_IMAGE_BYTES,
  FIRECRAWL_POLL_INTERVAL_MS,
  WEB_CRAWL_TIMEOUT_MS,
  WEB_FETCH_FALLBACK_TIMEOUT_MS,
  WEB_SEARCH_REQUEST_TIMEOUT_MS,
  WEB_SEARCH_USAGE_TIMEOUT_MS,
  abortFailure,
  clampCrawlLimit,
  clampMaxDepth,
  classifyHttpError,
  combinedSignal,
  delay,
  readErrorMessage,
  sanitizeSecret,
  stripDataUriPrefix,
  type ProviderCrawlOutcome,
  type ProviderFetchOutcome,
  type ProviderMapOutcome,
  type ProviderSearchOutcome,
} from "./providerShared.js";

// ── DeepSeek ────────────────────────────────────────────────────────────────

async function buildDeepSeekImagePayload(
  input: NonNullable<WebSearchParams["image"]>,
): Promise<{ ok: true; value: { url?: string; base64?: string } } | { ok: false; error: string }> {
  if (input.url) return { ok: true, value: { url: input.url.trim() } };
  if (input.base64) {
    const clean = stripDataUriPrefix(input.base64);
    const bytes = Math.floor((clean.length * 3) / 4);
    if (bytes > DEEPSEEK_MAX_IMAGE_BYTES) {
      return { ok: false, error: "Image exceeds DeepSeek 32 MiB limit" };
    }
    return { ok: true, value: { base64: clean } };
  }
  if (input.filePath) {
    try {
      const buf = await readFile(input.filePath);
      if (buf.byteLength > DEEPSEEK_MAX_IMAGE_BYTES) {
        return { ok: false, error: "Image file exceeds DeepSeek 32 MiB limit" };
      }
      return { ok: true, value: { base64: buf.toString("base64") } };
    } catch (error) {
      return {
        ok: false,
        error: `Failed to read image file: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return { ok: false, error: "Image input requires url, base64, or filePath" };
}

export async function runDeepSeekSearch(
  channel: WebSearchChannel,
  params: WebSearchParams,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderSearchOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "DeepSeek API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const mode = params.mode ?? "text";
  const body: Record<string, unknown> = {
    type: mode,
    count: Math.min(20, Math.max(1, params.maxResults ?? 8)),
  };
  let query = params.query?.trim() ?? "";
  if (mode === "text") {
    if (params.allowedDomains?.length) {
      query = `${query} (${params.allowedDomains.map((d) => `site:${d}`).join(" OR ")})`;
    } else if (params.blockedDomains?.length) {
      query = `${query} ${params.blockedDomains.map((d) => `-site:${d}`).join(" ")}`;
    }
    // DeepSeek: basic 仅回摘要更省 token，advanced 开启 need_content: true 拉更深正文。
    body.need_content = params.searchDepth === "advanced";
  }
  if (query) body.query = query;
  if (mode === "image_to_image") {
    if (!params.image) {
      return {
        ok: false,
        error: "image is required for DeepSeek image_to_image search",
        errorCode: "web_search_invalid_request",
      };
    }
    const img = await buildDeepSeekImagePayload(params.image);
    if (!img.ok) {
      return { ok: false, error: img.error, errorCode: "web_search_invalid_image" };
    }
    body.image = params.region ? { ...img.value, region: params.region } : img.value;
  }

  const combined = combinedSignal(signal, WEB_SEARCH_REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_DEEPSEEK_BASE_URL}/v1/tools/search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("DeepSeek search", signal, combined, error, apiKey);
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
    results?: Array<{
      title?: string;
      url?: string;
      page_url?: string;
      snippet?: string;
      summary?: string;
      content?: string;
      date?: string;
      published_date?: string;
      image_url?: string;
      original_url?: string;
      preview_url?: string;
      alt?: string;
      image?: { url?: string; original_url?: string; preview_url?: string; alt?: string; width?: number; height?: number };
    }>;
  };
  const results: WebSearchResultItem[] = [];
  const images: WebSearchImageResultItem[] = [];
  for (const item of Array.isArray(payload.results) ? payload.results : []) {
    const sourceUrl = item.page_url || item.url || "";
    const content = item.content || item.summary || item.snippet || "";
    if (sourceUrl) {
      results.push({
        title: item.title?.trim() || sourceUrl,
        url: sourceUrl,
        snippet: (item.snippet || content).slice(0, 600),
        ...(content ? { content } : {}),
        ...(item.published_date || item.date ? { publishedDate: item.published_date || item.date } : {}),
      });
    }
    if (mode !== "text") {
      const origUrl = item.image?.original_url || item.image?.url || item.original_url || item.image_url || "";
      const previewUrl = item.image?.preview_url || item.preview_url || undefined;
      if (origUrl || previewUrl) {
        images.push({
          imageUrl: origUrl || previewUrl!,
          ...(previewUrl && previewUrl !== origUrl ? { previewUrl } : {}),
          ...(sourceUrl ? { sourceUrl } : {}),
          ...(item.title?.trim() ? { title: item.title.trim() } : {}),
          ...(item.image?.alt || item.alt ? { description: (item.image?.alt || item.alt)?.trim() } : {}),
          ...(typeof item.image?.width === "number" && item.image.width > 0 ? { width: Math.round(item.image.width) } : {}),
          ...(typeof item.image?.height === "number" && item.image.height > 0 ? { height: Math.round(item.image.height) } : {}),
          provider: "deepseek",
        });
      }
    }
  }
  return {
    ok: true,
    results,
    ...(images.length > 0 ? { images } : {}),
    matchMode: mode === "image_to_image" ? "visual_exact" : mode === "text_to_image" ? "text_to_image" : "text",
  };
}

export async function runDeepSeekFetch(
  channel: WebSearchChannel,
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderFetchOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "DeepSeek API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const combined = combinedSignal(signal, WEB_FETCH_FALLBACK_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_DEEPSEEK_BASE_URL}/v1/tools/fetch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("DeepSeek fetch", signal, combined, error, apiKey);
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
  const data = (await response.json()) as { title?: string; content?: string; url?: string };
  if (typeof data.content !== "string" || !data.content.trim()) {
    return { ok: false, error: "DeepSeek fetch returned empty content", errorCode: "web_fetch_empty" };
  }
  return {
    ok: true,
    finalUrl: typeof data.url === "string" && data.url ? data.url : url,
    ...(typeof data.title === "string" && data.title.trim() ? { title: data.title.trim() } : {}),
    markdown: data.content,
  };
}

export async function fetchDeepSeekBalance(
  apiKeyRaw: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<{ ok: true; quota: WebSearchChannelQuota } | { ok: false; statusCode?: number; error: string }> {
  const apiKey = apiKeyRaw.trim();
  if (!apiKey) return { ok: false, error: "API Key is empty" };
  const signal = AbortSignal.timeout(WEB_SEARCH_USAGE_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${WEB_SEARCH_DEEPSEEK_BASE_URL}/user/balance`, {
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
      is_available?: boolean;
      balance_infos?: Array<{ currency?: string; total_balance?: string }>;
    };
    const info =
      payload.balance_infos?.find((b) => b.currency === "CNY") ??
      payload.balance_infos?.find((b) => b.currency === "USD") ??
      payload.balance_infos?.[0];
    const remaining = info?.total_balance !== undefined ? Number(info.total_balance) : null;
    return {
      ok: true,
      quota: {
        remaining: remaining !== null && Number.isFinite(remaining) ? remaining : null,
        currency: info?.currency ?? null,
        plan: payload.is_available === false ? "Depleted" : null,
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

// ── Firecrawl (v2 official) ─────────────────────────────────────────────────

export async function runFirecrawlSearch(
  channel: WebSearchChannel,
  params: WebSearchParams,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderSearchOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "Firecrawl API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const wantImages = params.mode === "text_to_image" || params.includeImages === true;
  const sources =
    params.mode === "text_to_image" ? ["images"] : wantImages ? ["web", "images"] : ["web"];
  let query = params.query?.trim() ?? "";
  if (params.allowedDomains?.length) {
    query = `${query} (${params.allowedDomains.map((d) => `site:${d}`).join(" OR ")})`;
  } else if (params.blockedDomains?.length) {
    query = `${query} ${params.blockedDomains.map((d) => `-site:${d}`).join(" ")}`;
  }
  const limit = Math.min(20, Math.max(1, params.maxResults ?? 8));
  const isAdvanced = params.searchDepth === "advanced" && params.mode !== "text_to_image";
  const reqBody: Record<string, unknown> = { query, sources, limit };
  if (isAdvanced) {
    // Firecrawl advanced: 叠 scrapeOptions 拉主正文 Markdown（每页多 1 credit）；basic 不开以省额度。
    reqBody.scrapeOptions = { formats: ["markdown"], onlyMainContent: true };
  }
  const combined = combinedSignal(signal, WEB_SEARCH_REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_FIRECRAWL_BASE_URL}/v2/search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("Firecrawl search", signal, combined, error, apiKey);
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
    data?:
      | Array<{ url?: string; title?: string; description?: string }>
      | {
          web?: Array<{ url?: string; title?: string; description?: string; markdown?: string }>;
          images?: Array<{
            url?: string;
            imageUrl?: string;
            title?: string;
            imageWidth?: number;
            imageHeight?: number;
          }>;
        };
  };
  const webList = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray(payload.data?.web)
      ? payload.data.web
      : [];
  const rawImages = !Array.isArray(payload.data) && Array.isArray(payload.data?.images)
    ? payload.data.images
    : [];

  const results: WebSearchResultItem[] = [];
  for (const item of webList) {
    if (!item?.url) continue;
    const desc = (item as { description?: string; markdown?: string }).markdown || item.description || "";
    results.push({
      title: item.title?.trim() || item.url,
      url: item.url,
      snippet: desc.slice(0, 600),
      ...(desc ? { content: desc } : {}),
    });
  }
  const images: WebSearchImageResultItem[] = [];
  for (const img of rawImages) {
    const imageUrl = img.imageUrl?.trim() || "";
    if (!imageUrl) continue;
    images.push({
      imageUrl,
      ...(img.url ? { sourceUrl: img.url } : {}),
      ...(img.title?.trim() ? { title: img.title.trim() } : {}),
      ...(typeof img.imageWidth === "number" && img.imageWidth > 0 ? { width: Math.round(img.imageWidth) } : {}),
      ...(typeof img.imageHeight === "number" && img.imageHeight > 0 ? { height: Math.round(img.imageHeight) } : {}),
      provider: "firecrawl",
    });
  }
  return {
    ok: true,
    results,
    ...(images.length > 0 ? { images } : {}),
    matchMode: params.mode === "text_to_image" ? "text_to_image" : "text",
    creditsUsed: Math.ceil(limit / 10) * 2 + (isAdvanced ? webList.length : 0),
  };
}

export async function runFirecrawlScrape(
  channel: WebSearchChannel,
  url: string,
  onlyMainContent: boolean,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderFetchOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "Firecrawl API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const combined = combinedSignal(signal, WEB_FETCH_FALLBACK_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_FIRECRAWL_BASE_URL}/v2/scrape`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url, formats: ["markdown"], onlyMainContent }),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("Firecrawl scrape", signal, combined, error, apiKey);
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
    data?: { markdown?: string; metadata?: { title?: string; sourceURL?: string } };
  };
  const markdown = payload.data?.markdown ?? "";
  if (!markdown.trim()) {
    return { ok: false, error: "Firecrawl scrape returned empty content", errorCode: "web_fetch_empty" };
  }
  return {
    ok: true,
    finalUrl: payload.data?.metadata?.sourceURL || url,
    ...(payload.data?.metadata?.title?.trim() ? { title: payload.data.metadata.title.trim() } : {}),
    markdown,
    creditsUsed: 1,
  };
}

export async function runFirecrawlMap(
  channel: WebSearchChannel,
  params: WebCrawlParams,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderMapOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "Firecrawl API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const combined = combinedSignal(signal, WEB_CRAWL_TIMEOUT_MS);
  const body: Record<string, unknown> = {
    url: params.url,
    limit: clampCrawlLimit("map", params.limit),
  };
  if (params.instructions) body.search = params.instructions;
  let response: Response;
  try {
    response = await fetchImpl(`${WEB_SEARCH_FIRECRAWL_BASE_URL}/v2/map`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("Firecrawl map", signal, combined, error, apiKey);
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
    links?: Array<string | { url?: string }>;
  };
  const links: string[] = [];
  for (const item of Array.isArray(payload.links) ? payload.links : []) {
    if (typeof item === "string" && item.trim()) links.push(item.trim());
    else if (item && typeof item === "object" && typeof item.url === "string" && item.url.trim()) {
      links.push(item.url.trim());
    }
  }
  return { ok: true, links, creditsUsed: 1 };
}

async function cancelFirecrawlJob(
  apiKey: string,
  jobId: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  try {
    await fetchImpl(`${WEB_SEARCH_FIRECRAWL_BASE_URL}/v2/crawl/${encodeURIComponent(jobId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // 取消尽力而为，不覆盖主返回结果
  }
}

function mapFirecrawlPages(
  rawData: Array<{ markdown?: string; metadata?: { title?: string; sourceURL?: string; url?: string } }> | undefined,
): RawCrawlPage[] {
  const pages: RawCrawlPage[] = [];
  for (const item of Array.isArray(rawData) ? rawData : []) {
    const url = item?.metadata?.sourceURL || item?.metadata?.url;
    if (!url || typeof item.markdown !== "string" || !item.markdown.trim()) continue;
    pages.push({
      url,
      ...(item.metadata?.title?.trim() ? { title: item.metadata.title.trim() } : {}),
      markdown: item.markdown,
    });
  }
  return pages;
}

/**
 * Firecrawl /v2/crawl 为异步任务：在 Host 内部轮询（避免模型空转消耗推理 token），
 * 达到 90s 超时或收到 AbortSignal 时立刻 DELETE 取消云端任务并返回已完成页面。
 */
export async function runFirecrawlCrawl(
  channel: WebSearchChannel,
  params: WebCrawlParams,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderCrawlOutcome> {
  const apiKey = channel.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "Firecrawl API Key is empty",
      errorCode: "web_search_auth_invalid",
      cooldownReason: "auth_invalid",
    };
  }
  const combined = combinedSignal(signal, WEB_CRAWL_TIMEOUT_MS);
  const body: Record<string, unknown> = {
    url: params.url,
    limit: clampCrawlLimit("crawl", params.limit),
    maxDiscoveryDepth: clampMaxDepth(params.maxDepth),
    scrapeOptions: {
      formats: ["markdown"],
      onlyMainContent: params.onlyMainContent !== false,
    },
  };
  if (params.instructions) body.prompt = params.instructions;
  if (params.includePaths?.length) body.includePaths = params.includePaths;
  if (params.excludePaths?.length) body.excludePaths = params.excludePaths;

  let startRes: Response;
  try {
    startRes = await fetchImpl(`${WEB_SEARCH_FIRECRAWL_BASE_URL}/v2/crawl`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (error) {
    return abortFailure("Firecrawl crawl", signal, combined, error, apiKey);
  }
  if (!startRes.ok) {
    const message = sanitizeSecret(await readErrorMessage(startRes), apiKey);
    return {
      ok: false,
      statusCode: startRes.status,
      error: `HTTP ${startRes.status}: ${message}`,
      ...classifyHttpError(startRes.status, message, startRes),
    };
  }
  const started = (await startRes.json()) as { id?: string };
  if (!started.id) {
    return { ok: false, error: "Firecrawl crawl missing job id", errorCode: "web_crawl_invalid_response" };
  }
  const jobId = started.id;
  let lastPages: RawCrawlPage[] = [];

  while (!combined.aborted) {
    const okWait = await delay(FIRECRAWL_POLL_INTERVAL_MS, combined);
    if (!okWait) break;
    let pollRes: Response;
    try {
      pollRes = await fetchImpl(`${WEB_SEARCH_FIRECRAWL_BASE_URL}/v2/crawl/${encodeURIComponent(jobId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: combined,
      });
    } catch (error) {
      if (combined.aborted) break;
      return abortFailure("Firecrawl crawl poll", signal, combined, error, apiKey);
    }
    if (!pollRes.ok) {
      const message = sanitizeSecret(await readErrorMessage(pollRes), apiKey);
      return {
        ok: false,
        statusCode: pollRes.status,
        error: `HTTP ${pollRes.status}: ${message}`,
        ...classifyHttpError(pollRes.status, message, pollRes),
      };
    }
    const status = (await pollRes.json()) as {
      status?: string;
      creditsUsed?: number;
      data?: Array<{ markdown?: string; metadata?: { title?: string; sourceURL?: string; url?: string } }>;
    };
    const pages = mapFirecrawlPages(status.data);
    if (pages.length > 0) lastPages = pages;
    if (status.status === "completed") {
      return {
        ok: true,
        pages,
        ...(typeof status.creditsUsed === "number" ? { creditsUsed: status.creditsUsed } : { creditsUsed: pages.length }),
      };
    }
    if (status.status === "failed" || status.status === "cancelled") {
      if (lastPages.length > 0) {
        return {
          ok: true,
          pages: lastPages,
          partial: true,
          cancelled: status.status === "cancelled",
        };
      }
      return {
        ok: false,
        error: `Firecrawl crawl ${status.status}`,
        errorCode: "web_crawl_failed",
      };
    }
  }

  // 超时或用户中止 → 主动取消云端任务并尽量带回已完成页面
  await cancelFirecrawlJob(apiKey, jobId, fetchImpl);
  if (lastPages.length > 0) {
    return {
      ok: true,
      pages: lastPages,
      partial: true,
      cancelled: Boolean(signal?.aborted),
      creditsUsed: lastPages.length,
    };
  }
  return {
    ok: false,
    error: signal?.aborted ? "Firecrawl crawl cancelled" : "Firecrawl crawl timed out",
    errorCode: signal?.aborted ? "web_search_aborted" : "web_search_timeout",
    abortOrTimeout: true,
  };
}

export async function fetchFirecrawlCreditUsage(
  apiKeyRaw: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<{ ok: true; quota: WebSearchChannelQuota } | { ok: false; statusCode?: number; error: string }> {
  const apiKey = apiKeyRaw.trim();
  if (!apiKey) return { ok: false, error: "API Key is empty" };
  const signal = AbortSignal.timeout(WEB_SEARCH_USAGE_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${WEB_SEARCH_FIRECRAWL_BASE_URL}/v2/team/credit-usage`, {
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
      data?: { remainingCredits?: number; planCredits?: number };
    };
    const remaining =
      typeof payload.data?.remainingCredits === "number" ? payload.data.remainingCredits : null;
    const limit = typeof payload.data?.planCredits === "number" ? payload.data.planCredits : null;
    const used = remaining !== null && limit !== null ? Math.max(0, limit - remaining) : null;
    return {
      ok: true,
      quota: {
        remaining,
        limit,
        used,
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

