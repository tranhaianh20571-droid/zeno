import { z } from "zod";

export const WEB_SEARCH_MODES = ["native", "external"] as const;
export const WEB_SEARCH_PROVIDERS = ["tavily", "anysearch"] as const;
export const WEB_SEARCH_TAVILY_BASE_URL = "https://api.tavily.com";
export const WEB_SEARCH_ANYSEARCH_BASE_URL = "https://api.anysearch.com";
export const WEB_SEARCH_ANYSEARCH_CONSOLE_URL = "https://www.anysearch.com/console";
export const WEB_SEARCH_USAGE_CACHE_TTL_MS = 10 * 60_000;
export const WEB_SEARCH_MAX_CHANNELS = 16;

export const webSearchModeSchema = z.enum(WEB_SEARCH_MODES);
export const webSearchProviderSchema = z.enum(WEB_SEARCH_PROVIDERS);
export type WebSearchMode = z.infer<typeof webSearchModeSchema>;
export type WebSearchProvider = z.infer<typeof webSearchProviderSchema>;

export const webSearchChannelSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    provider: webSearchProviderSchema,
    label: z.string().trim().min(1).max(120),
    /** Tavily 必填；AnySearch 选填（留空走匿名 IP 免费额度）。绝不写 localStorage / 日志。 */
    apiKey: z.string().max(4096).default(""),
    enabled: z.boolean().default(true),
  })
  .strict();
export type WebSearchChannel = z.infer<typeof webSearchChannelSchema>;

export const webSearchSettingsSchema = z.object({
  mode: webSearchModeSchema.default("native"),
  fallbackToNative: z.boolean().default(true),
  channels: z.array(webSearchChannelSchema).max(WEB_SEARCH_MAX_CHANNELS).default([]),
});
export type WebSearchSettings = z.infer<typeof webSearchSettingsSchema>;

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  mode: "native",
  fallbackToNative: true,
  channels: [],
};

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

export const webSearchPublicConfigSchema = z
  .object({
    mode: webSearchModeSchema,
    fallbackToNative: z.boolean(),
    channels: z.array(webSearchChannelStatusSchema),
  })
  .strict();
export type WebSearchPublicConfig = z.infer<typeof webSearchPublicConfigSchema>;

export const webSearchConfigPatchSchema = z
  .object({
    mode: webSearchModeSchema.optional(),
    fallbackToNative: z.boolean().optional(),
    channels: z.array(webSearchChannelSchema).max(WEB_SEARCH_MAX_CHANNELS).optional(),
  })
  .strict();
export type WebSearchConfigPatch = z.infer<typeof webSearchConfigPatchSchema>;

export const webSearchParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(512).optional(),
    query: z.string().trim().min(1).max(2000),
    allowedDomains: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
    blockedDomains: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
    maxResults: z.number().int().min(1).max(20).optional(),
    searchDepth: z.enum(["basic", "advanced"]).optional(),
  })
  .strict();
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

export const webSearchResultSchema = z
  .object({
    handled: z.boolean(),
    fallbackToNative: z.boolean().optional(),
    provider: webSearchProviderSchema.optional(),
    channelId: z.string().optional(),
    channelLabel: z.string().optional(),
    results: z.array(webSearchResultItemSchema),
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
