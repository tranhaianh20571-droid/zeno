import { z } from "zod";

export const WEB_SEARCH_MODES = ["native", "external"] as const;
export const WEB_SEARCH_PROVIDERS = ["tavily", "deepseek", "firecrawl", "anysearch"] as const;
export const WEB_SEARCH_ROUTING_KEYS = [
  "textSearch",
  "imageSearch",
  "webFetch",
  "webCrawl",
] as const;
export const WEB_SEARCH_QUERY_MODES = ["text", "text_to_image", "image_to_image"] as const;
export const WEB_CRAWL_ACTIONS = ["map", "batch_extract", "crawl"] as const;

export const WEB_SEARCH_TAVILY_BASE_URL = "https://api.tavily.com";
export const WEB_SEARCH_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const WEB_SEARCH_FIRECRAWL_BASE_URL = "https://api.firecrawl.dev";
export const WEB_SEARCH_ANYSEARCH_BASE_URL = "https://api.anysearch.com";
export const WEB_SEARCH_ANYSEARCH_CONSOLE_URL = "https://www.anysearch.com/console";

export const WEB_SEARCH_USAGE_CACHE_TTL_MS = 10 * 60_000;
export const WEB_SEARCH_MAX_CHANNELS = 24;
export const WEB_SEARCH_DEFAULT_MAX_RESULTS = 8;
export const WEB_SEARCH_MAX_RESULTS = 10;
export const WEB_SEARCH_SNIPPET_CHAR_OPTIONS = [600, 1200, 2400] as const;
export const WEB_SEARCH_DEFAULT_SNIPPET_CHARS = 1200;

export const WEB_CRAWL_DEFAULT_LIMIT = 10;
export const WEB_CRAWL_MAX_LIMIT = 25;
export const WEB_CRAWL_MAP_DEFAULT_LIMIT = 50;
export const WEB_CRAWL_MAP_MAX_LIMIT = 100;
export const WEB_CRAWL_DEFAULT_MAX_DEPTH = 1;
export const WEB_CRAWL_MAX_DEPTH = 2;
export const WEB_CRAWL_DEFAULT_MAX_BREADTH = 10;
export const WEB_CRAWL_MAX_BREADTH = 25;
export const WEB_CRAWL_BATCH_MAX_URLS = 10;
export const WEB_CRAWL_PAGE_PREVIEW_CHARS = 1_200;
export const WEB_CRAWL_SUMMARY_MAX_BYTES = 24_000;
export const WEB_CRAWL_ARTIFACT_RETENTION_MS = 7 * 24 * 3_600_000;
export const WEB_FETCH_DIRECT_RETURN_MAX_BYTES = 24_000;
export const WEB_FETCH_SUMMARY_TIMEOUT_MS = 20_000;

export const webSearchModeSchema = z.enum(WEB_SEARCH_MODES);
export const webSearchProviderSchema = z.enum(WEB_SEARCH_PROVIDERS);
export const webSearchRoutingKeySchema = z.enum(WEB_SEARCH_ROUTING_KEYS);
export const webSearchQueryModeSchema = z.enum(WEB_SEARCH_QUERY_MODES);
export const webCrawlActionSchema = z.enum(WEB_CRAWL_ACTIONS);

export type WebSearchMode = z.infer<typeof webSearchModeSchema>;
export type WebSearchProvider = z.infer<typeof webSearchProviderSchema>;
export type WebSearchRoutingKey = z.infer<typeof webSearchRoutingKeySchema>;
export type WebSearchQueryMode = z.infer<typeof webSearchQueryModeSchema>;
export type WebCrawlAction = z.infer<typeof webCrawlActionSchema>;

/** 各能力支持的供应商集合（单一真相，供路由解析与设置页过滤共用）。
 * webCrawl 卡片最多显示 2 行（Firecrawl / Tavily，支持 map 与 crawl）；batch_extract 在服务层仍可兜底 DeepSeek / AnySearch。 */
export const WEB_SEARCH_CAPABILITY_PROVIDERS: Readonly<
  Record<WebSearchRoutingKey, readonly WebSearchProvider[]>
> = {
  textSearch: ["tavily", "deepseek", "firecrawl", "anysearch"],
  imageSearch: ["tavily", "deepseek", "firecrawl"],
  webFetch: ["firecrawl", "tavily", "deepseek", "anysearch"],
  webCrawl: ["firecrawl", "tavily"],
};

export function providerSupportsRoutingKey(
  provider: WebSearchProvider,
  key: WebSearchRoutingKey,
): boolean {
  return WEB_SEARCH_CAPABILITY_PROVIDERS[key].includes(provider);
}

export function providerSupportsCrawlAction(
  provider: WebSearchProvider,
  action: WebCrawlAction,
): boolean {
  if (action === "batch_extract") return true;
  return provider === "firecrawl" || provider === "tavily";
}

export const webSearchChannelSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    provider: webSearchProviderSchema,
    label: z.string().trim().min(1).max(120),
    /** AnySearch 选填（留空走匿名 IP 免费额度）；其余必填。绝不写 localStorage / 日志。 */
    apiKey: z.string().max(4096).default(""),
    enabled: z.boolean().default(true),
  })
  .strict();
export type WebSearchChannel = z.infer<typeof webSearchChannelSchema>;

export const webSearchRouteEntrySchema = z
  .object({
    channelId: z.string().trim().min(1).max(128),
    enabled: z.boolean().default(true),
  })
  .strict();
export type WebSearchRouteEntry = z.infer<typeof webSearchRouteEntrySchema>;

export const webSearchRoutingSchema = z
  .object({
    textSearch: z.array(webSearchRouteEntrySchema).max(WEB_SEARCH_MAX_CHANNELS).optional(),
    imageSearch: z.array(webSearchRouteEntrySchema).max(WEB_SEARCH_MAX_CHANNELS).optional(),
    webFetch: z.array(webSearchRouteEntrySchema).max(WEB_SEARCH_MAX_CHANNELS).optional(),
    webCrawl: z.array(webSearchRouteEntrySchema).max(WEB_SEARCH_MAX_CHANNELS).optional(),
  })
  .strict();
export type WebSearchRouting = z.infer<typeof webSearchRoutingSchema>;

export const webSearchProviderRouteEntrySchema = z
  .object({
    provider: webSearchProviderSchema,
    enabled: z.boolean().default(true),
  })
  .strict();
export type WebSearchProviderRouteEntry = z.infer<typeof webSearchProviderRouteEntrySchema>;

export const webSearchProviderRoutingSchema = z
  .object({
    textSearch: z.array(webSearchProviderRouteEntrySchema).max(4).optional(),
    imageSearch: z.array(webSearchProviderRouteEntrySchema).max(3).optional(),
    webFetch: z.array(webSearchProviderRouteEntrySchema).max(4).optional(),
    webCrawl: z.array(webSearchProviderRouteEntrySchema).max(2).optional(),
  })
  .strict();
export type WebSearchProviderRouting = z.infer<typeof webSearchProviderRoutingSchema>;

export const webSearchDefaultsSchema = z
  .object({
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(WEB_SEARCH_MAX_RESULTS)
      .default(WEB_SEARCH_DEFAULT_MAX_RESULTS),
    searchDepth: z.enum(["basic", "advanced"]).default("basic"),
    snippetChars: z
      .number()
      .int()
      .refine((v): v is (typeof WEB_SEARCH_SNIPPET_CHAR_OPTIONS)[number] =>
        (WEB_SEARCH_SNIPPET_CHAR_OPTIONS as readonly number[]).includes(v),
      )
      .default(WEB_SEARCH_DEFAULT_SNIPPET_CHARS),
  })
  .strict();
export type WebSearchDefaults = z.infer<typeof webSearchDefaultsSchema>;

export const DEFAULT_WEB_SEARCH_DEFAULTS: WebSearchDefaults = {
  maxResults: WEB_SEARCH_DEFAULT_MAX_RESULTS,
  searchDepth: "basic",
  snippetChars: WEB_SEARCH_DEFAULT_SNIPPET_CHARS,
};

export const webFetchSummaryModelSchema = z
  .object({
    providerId: z.string().trim().min(1).max(128),
    modelId: z.string().trim().min(1).max(256),
  })
  .strict();
export type WebFetchSummaryModel = z.infer<typeof webFetchSummaryModelSchema>;

export const webSearchSettingsSchema = z.object({
  mode: webSearchModeSchema.default("native"),
  fallbackToNative: z.boolean().default(true),
  channels: z.array(webSearchChannelSchema).max(WEB_SEARCH_MAX_CHANNELS).default([]),
  routing: webSearchRoutingSchema.optional(),
  providerRouting: webSearchProviderRoutingSchema.optional(),
  defaults: webSearchDefaultsSchema.optional(),
  summaryModel: webFetchSummaryModelSchema.nullable().optional(),
});
export type WebSearchSettings = z.infer<typeof webSearchSettingsSchema>;

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  mode: "native",
  fallbackToNative: true,
  channels: [],
  defaults: DEFAULT_WEB_SEARCH_DEFAULTS,
};

/**
 * 归一化某能力的供应商级优先级列表（两层调度上层：供应商排序；下层：展开某供应商内多把 Key 的顺序）。
 * 若缺失 providerRouting，自动从旧版 v4.4.0 的 per-channel routing / channels 顺序迁移，不丢任何配置。
 */
export function resolveNormalizedProviderRoute(
  channels: readonly Pick<WebSearchChannel, "id" | "provider">[],
  providerRouting: WebSearchProviderRouting | undefined,
  key: WebSearchRoutingKey,
  legacyRouting?: WebSearchRouting,
): WebSearchProviderRouteEntry[] {
  const supported = WEB_SEARCH_CAPABILITY_PROVIDERS[key];
  const configuredProviders = new Set(
    channels.map((ch) => ch.provider).filter((p) => supported.includes(p)),
  );
  const seen = new Set<WebSearchProvider>();
  const result: WebSearchProviderRouteEntry[] = [];

  const raw = providerRouting?.[key];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || seen.has(entry.provider) || !configuredProviders.has(entry.provider)) continue;
      seen.add(entry.provider);
      result.push({ provider: entry.provider, enabled: entry.enabled !== false });
    }
  } else if (Array.isArray(legacyRouting?.[key])) {
    const byId = new Map(channels.map((ch) => [ch.id, ch]));
    for (const entry of legacyRouting[key]!) {
      const ch = byId.get(entry.channelId);
      if (!ch || seen.has(ch.provider) || !configuredProviders.has(ch.provider)) continue;
      seen.add(ch.provider);
      result.push({ provider: ch.provider, enabled: entry.enabled !== false });
    }
  }

  for (const provider of supported) {
    if (!configuredProviders.has(provider) || seen.has(provider)) continue;
    seen.add(provider);
    result.push({ provider, enabled: true });
  }
  return result;
}

/**
 * 归一化某个能力的有效路由序列（兼容 v4.3.0 旧配置缺失 routing 字段，也自动补齐新增渠道）。
 * 返回的每条 entry 都保证 channelId 存在且供应商支持该能力。
 */
export function resolveNormalizedRouteEntries(
  channels: readonly Pick<WebSearchChannel, "id" | "provider">[],
  routing: WebSearchRouting | undefined,
  key: WebSearchRoutingKey,
): WebSearchRouteEntry[] {
  const supported = channels.filter((ch) => providerSupportsRoutingKey(ch.provider, key));
  const supportedById = new Map(supported.map((ch) => [ch.id, ch]));
  const raw = routing?.[key];
  const seen = new Set<string>();
  const result: WebSearchRouteEntry[] = [];

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || seen.has(entry.channelId) || !supportedById.has(entry.channelId)) continue;
      seen.add(entry.channelId);
      result.push({ channelId: entry.channelId, enabled: entry.enabled !== false });
    }
  }

  // 缺失 routing 或新加入的渠道，按默认偏好顺次追加（爬虫/抓取默认 Firecrawl → Tavily → DeepSeek → AnySearch）。
  const remaining = supported.filter((ch) => !seen.has(ch.id));
  if (key === "webFetch" || key === "webCrawl") {
    const rank = new Map<WebSearchProvider, number>([
      ["firecrawl", 0],
      ["tavily", 1],
      ["deepseek", 2],
      ["anysearch", 3],
    ]);
    remaining.sort((a, b) => (rank.get(a.provider) ?? 9) - (rank.get(b.provider) ?? 9));
  }
  for (const ch of remaining) {
    result.push({ channelId: ch.id, enabled: true });
  }
  return result;
}

export const webSearchCooldownReasonSchema = z.enum([
  "quota_exhausted",
  "rate_limited",
  "auth_invalid",
]);
export type WebSearchCooldownReason = z.infer<typeof webSearchCooldownReasonSchema>;

export const webSearchChannelCooldownSchema = z
  .object({
    until: z.number().int().nonnegative(),
    reason: webSearchCooldownReasonSchema,
    message: z.string().max(400).optional(),
    statusCode: z.number().int().optional(),
  })
  .strict();
export type WebSearchChannelCooldown = z.infer<typeof webSearchChannelCooldownSchema>;

export const webSearchChannelQuotaSchema = z
  .object({
    remaining: z.number().nullable().optional(),
    limit: z.number().nullable().optional(),
    used: z.number().nullable().optional(),
    currency: z.string().max(16).nullable().optional(),
    plan: z.string().max(120).nullable().optional(),
    fetchedAt: z.number().int().nonnegative().optional(),
    source: z.enum(["remote", "local", "none"]),
  })
  .strict();
export type WebSearchChannelQuota = z.infer<typeof webSearchChannelQuotaSchema>;

export const webSearchChannelStatusSchema = z
  .object({
    id: z.string(),
    provider: webSearchProviderSchema,
    label: z.string(),
    apiKey: z.string(),
    enabled: z.boolean(),
    cooldown: webSearchChannelCooldownSchema.nullable().optional(),
    quota: webSearchChannelQuotaSchema.optional(),
    localRequestCount: z.number().int().nonnegative(),
    lastError: z.string().max(400).nullable().optional(),
  })
  .strict();
export type WebSearchChannelStatus = z.infer<typeof webSearchChannelStatusSchema>;

export const webCrawlCacheStatsSchema = z
  .object({
    jobCount: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
  })
  .strict();
export type WebCrawlCacheStats = z.infer<typeof webCrawlCacheStatsSchema>;

export const webSearchPublicConfigSchema = z
  .object({
    mode: webSearchModeSchema,
    fallbackToNative: z.boolean(),
    channels: z.array(webSearchChannelStatusSchema),
    routing: webSearchRoutingSchema.optional(),
    providerRouting: webSearchProviderRoutingSchema.optional(),
    defaults: webSearchDefaultsSchema.optional(),
    summaryModel: webFetchSummaryModelSchema.nullable().optional(),
    crawlCache: webCrawlCacheStatsSchema.optional(),
  })
  .strict();
export type WebSearchPublicConfig = z.infer<typeof webSearchPublicConfigSchema>;

export const webSearchConfigPatchSchema = z
  .object({
    mode: webSearchModeSchema.optional(),
    fallbackToNative: z.boolean().optional(),
    channels: z.array(webSearchChannelSchema).max(WEB_SEARCH_MAX_CHANNELS).optional(),
    routing: webSearchRoutingSchema.optional(),
    providerRouting: webSearchProviderRoutingSchema.optional(),
    defaults: webSearchDefaultsSchema.optional(),
    summaryModel: webFetchSummaryModelSchema.nullable().optional(),
  })
  .strict();
export type WebSearchConfigPatch = z.infer<typeof webSearchConfigPatchSchema>;

export const webSearchImageRegionSchema = z
  .object({
    x_min: z.number().min(0).max(1),
    y_min: z.number().min(0).max(1),
    x_max: z.number().min(0).max(1),
    y_max: z.number().min(0).max(1),
  })
  .strict()
  .refine((r) => r.x_max > r.x_min && r.y_max > r.y_min, {
    message: "region requires x_max > x_min and y_max > y_min",
  });
export type WebSearchImageRegion = z.infer<typeof webSearchImageRegionSchema>;

export const webSearchImageInputSchema = z
  .object({
    url: z.string().trim().min(1).max(8192).optional(),
    base64: z.string().min(1).max(48 * 1024 * 1024).optional(),
    filePath: z.string().trim().min(1).max(4096).optional(),
  })
  .strict()
  .refine((img) => Boolean(img.url || img.base64 || img.filePath), {
    message: "image requires one of url, base64, or filePath",
  });
export type WebSearchImageInput = z.infer<typeof webSearchImageInputSchema>;

export const webSearchParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(512).optional(),
    query: z.string().trim().max(4000).optional(),
    mode: webSearchQueryModeSchema.optional(),
    image: webSearchImageInputSchema.optional(),
    region: webSearchImageRegionSchema.optional(),
    includeImages: z.boolean().optional(),
    allowedDomains: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
    blockedDomains: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
    maxResults: z.number().int().min(1).max(20).optional(),
    searchDepth: z.enum(["basic", "advanced"]).optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.mode === "image_to_image"
        ? Boolean(input.image)
        : Boolean(input.query && input.query.trim().length > 0),
    {
      message: "query is required for text/text_to_image; image is required for image_to_image",
    },
  );
export type WebSearchParams = z.infer<typeof webSearchParamsSchema>;

export const webSearchResultItemSchema = z
  .object({
    title: z.string(),
    url: z.string(),
    snippet: z.string(),
    content: z.string().optional(),
    score: z.number().optional(),
    publishedDate: z.string().optional(),
  })
  .strict();
export type WebSearchResultItem = z.infer<typeof webSearchResultItemSchema>;

export const webSearchImageResultItemSchema = z
  .object({
    imageUrl: z.string(),
    previewUrl: z.string().optional(),
    sourceUrl: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    provider: webSearchProviderSchema.optional(),
  })
  .strict();
export type WebSearchImageResultItem = z.infer<typeof webSearchImageResultItemSchema>;

export const webSearchResultSchema = z
  .object({
    handled: z.boolean(),
    fallbackToNative: z.boolean().optional(),
    provider: webSearchProviderSchema.optional(),
    channelId: z.string().optional(),
    channelLabel: z.string().optional(),
    matchMode: z.enum(["text", "text_to_image", "visual_exact"]).optional(),
    searchDepthApplied: z.enum(["basic", "advanced"]).optional(),
    snippetChars: z.number().int().positive().optional(),
    suggestedFallback: z.enum(["vision_then_text_search"]).optional(),
    results: z.array(webSearchResultItemSchema),
    images: z.array(webSearchImageResultItemSchema).optional(),
    summary: z.string().optional(),
    creditsUsed: z.number().nonnegative().optional(),
    error: z.string().max(1000).optional(),
    errorCode: z.string().max(128).optional(),
  })
  .strict();
export type WebSearchResult = z.infer<typeof webSearchResultSchema>;

export const webSearchTestParamsSchema = z
  .object({
    channelId: z.string().trim().min(1).max(128),
    draftChannel: webSearchChannelSchema.optional(),
  })
  .strict();
export type WebSearchTestParams = z.infer<typeof webSearchTestParamsSchema>;

export const webSearchTestResultSchema = z
  .object({
    ok: z.boolean(),
    latencyMs: z.number().int().nonnegative(),
    resultCount: z.number().int().nonnegative(),
    statusCode: z.number().int().nullable().optional(),
    error: z.string().max(500).nullable().optional(),
    quota: webSearchChannelQuotaSchema.optional(),
  })
  .strict();
export type WebSearchTestResult = z.infer<typeof webSearchTestResultSchema>;

// ── WebFetch 云端兜底 ──

export const webFetchFallbackParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(512).optional(),
    url: z.string().trim().url().max(2048),
    onlyMainContent: z.boolean().default(true),
  })
  .strict();
export type WebFetchFallbackParams = z.infer<typeof webFetchFallbackParamsSchema>;

export const webFetchFallbackResultSchema = z
  .object({
    handled: z.boolean(),
    provider: webSearchProviderSchema.optional(),
    channelId: z.string().optional(),
    channelLabel: z.string().optional(),
    finalUrl: z.string().optional(),
    title: z.string().optional(),
    markdown: z.string().optional(),
    creditsUsed: z.number().nonnegative().optional(),
    error: z.string().max(1000).optional(),
    errorCode: z.string().max(128).optional(),
  })
  .strict();
export type WebFetchFallbackResult = z.infer<typeof webFetchFallbackResultSchema>;

// ── WebFetch 独立摘要模型 ──

export const webFetchSummarizeParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128).optional(),
    content: z.string().min(1).max(200_000),
    prompt: z.string().min(1).max(4000),
  })
  .strict();
export type WebFetchSummarizeParams = z.infer<typeof webFetchSummarizeParamsSchema>;

export const webFetchSummarizeResultSchema = z
  .object({
    handled: z.boolean(),
    result: z.string().optional(),
    modelLabel: z.string().optional(),
    error: z.string().max(500).optional(),
  })
  .strict();
export type WebFetchSummarizeResult = z.infer<typeof webFetchSummarizeResultSchema>;

export const webFetchSummaryTestParamsSchema = z
  .object({
    model: webFetchSummaryModelSchema,
  })
  .strict();
export type WebFetchSummaryTestParams = z.infer<typeof webFetchSummaryTestParamsSchema>;

export const webFetchSummaryTestResultSchema = z
  .object({
    ok: z.boolean(),
    latencyMs: z.number().int().nonnegative(),
    error: z.string().max(500).nullable().optional(),
  })
  .strict();
export type WebFetchSummaryTestResult = z.infer<typeof webFetchSummaryTestResultSchema>;

// ── WebCrawl（map / batch_extract / crawl） ──

export const webCrawlParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(512).optional(),
    action: webCrawlActionSchema,
    url: z.string().trim().url().max(2048).optional(),
    urls: z.array(z.string().trim().url().max(2048)).max(WEB_CRAWL_BATCH_MAX_URLS).optional(),
    instructions: z.string().trim().max(1000).optional(),
    includePaths: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    excludePaths: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    limit: z.number().int().min(1).max(WEB_CRAWL_MAP_MAX_LIMIT).optional(),
    maxDepth: z.number().int().min(0).max(WEB_CRAWL_MAX_DEPTH).optional(),
    maxBreadth: z.number().int().min(1).max(WEB_CRAWL_MAX_BREADTH).optional(),
    onlyMainContent: z.boolean().default(true),
  })
  .strict()
  .refine(
    (input) =>
      input.action === "batch_extract"
        ? Boolean(input.urls && input.urls.length > 0)
        : Boolean(input.url),
    {
      message: "url is required for map/crawl; urls is required for batch_extract",
    },
  );
export type WebCrawlParams = z.infer<typeof webCrawlParamsSchema>;

export const webCrawlCancelParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(128),
  })
  .strict();
export type WebCrawlCancelParams = z.infer<typeof webCrawlCancelParamsSchema>;

export const webCrawlPageItemSchema = z
  .object({
    url: z.string(),
    title: z.string().optional(),
    chars: z.number().int().nonnegative(),
    preview: z.string(),
    filePath: z.string().optional(),
    truncated: z.boolean().optional(),
  })
  .strict();
export type WebCrawlPageItem = z.infer<typeof webCrawlPageItemSchema>;

export const webCrawlResultSchema = z
  .object({
    handled: z.boolean(),
    action: webCrawlActionSchema,
    provider: webSearchProviderSchema.optional(),
    channelId: z.string().optional(),
    channelLabel: z.string().optional(),
    artifactDir: z.string().optional(),
    links: z.array(z.string()).optional(),
    pages: z.array(webCrawlPageItemSchema).optional(),
    failedCount: z.number().int().nonnegative().optional(),
    cancelled: z.boolean().optional(),
    partial: z.boolean().optional(),
    creditsUsed: z.number().nonnegative().optional(),
    error: z.string().max(1000).optional(),
    errorCode: z.string().max(128).optional(),
  })
  .strict();
export type WebCrawlResult = z.infer<typeof webCrawlResultSchema>;

/** 把 WebCrawlResult 渲染为严格封顶 ≤ 24 KB 的模型可读摘要（全文已在 artifactDir）。 */
export function formatWebCrawlModelText(result: WebCrawlResult): string {
  if (!result.handled || (result.error && !result.pages?.length && !result.links?.length)) {
    return result.error || "WebCrawl unavailable or failed.";
  }
  const source = result.provider ? ` via ${result.provider}` : "";
  if (result.action === "map") {
    const links = result.links ?? [];
    const lines = [`Mapped ${links.length} URL(s)${source}:`];
    for (let i = 0; i < links.length; i += 1) {
      lines.push(`${i + 1}. ${links[i]}`);
    }
    if (links.length === 0) lines.push("(no URLs discovered)");
    return truncateUtf8Summary(lines.join("\n"), WEB_CRAWL_SUMMARY_MAX_BYTES);
  }

  const pages = result.pages ?? [];
  const headerParts = [
    `${result.action === "batch_extract" ? "Extracted" : "Crawled"} ${pages.length} page(s)${source}`,
  ];
  if (result.failedCount) headerParts.push(`${result.failedCount} failed`);
  if (result.partial) headerParts.push("partial");
  if (result.cancelled) headerParts.push("cancelled");
  if (result.artifactDir) headerParts.push(`saved to ${result.artifactDir}`);

  const lines = [headerParts.join(" · ")];
  if (result.error) lines.push(`Note: ${result.error}`);
  for (let i = 0; i < pages.length; i += 1) {
    const p = pages[i]!;
    const title = p.title?.trim() || p.url;
    const fileLabel = p.filePath ? ` → ${p.filePath}` : "";
    lines.push("", `${i + 1}. [${title}](${p.url}) — ${p.chars} chars${fileLabel}`);
    if (p.preview.trim()) {
      lines.push(p.preview.trim());
    }
  }
  if (result.artifactDir) {
    lines.push(
      "",
      "Full markdown files are saved in the app data directory above; use Read or Grep for complete details.",
    );
  }
  return truncateUtf8Summary(lines.join("\n"), WEB_CRAWL_SUMMARY_MAX_BYTES);
}

function truncateUtf8Summary(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  const suffix = "\n\n[Summary truncated at 24 KB; read saved markdown files for remaining pages.]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let cut = buf.subarray(0, budget).toString("utf8");
  // Avoid leaving a dangling replacement character at a sliced UTF-8 boundary.
  if (cut.endsWith("\uFFFD")) cut = cut.slice(0, -1);
  return `${cut}${suffix}`;
}
