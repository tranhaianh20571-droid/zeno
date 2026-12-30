import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_WEB_SEARCH_DEFAULTS,
  DEFAULT_WEB_SEARCH_SETTINGS,
  WEB_SEARCH_MAX_RESULTS,
  WEB_SEARCH_ROUTING_KEYS,
  WEB_SEARCH_USAGE_CACHE_TTL_MS,
  resolveNormalizedProviderRoute,
  webCrawlCancelParamsSchema,
  webFetchFallbackParamsSchema,
  webFetchSummarizeParamsSchema,
  webFetchSummaryTestParamsSchema,
  webSearchConfigPatchSchema,
  webSearchDefaultsSchema,
  webSearchParamsSchema,
  webSearchSettingsSchema,
  webSearchTestParamsSchema,
  type WebCrawlCacheStats,
  type WebCrawlCancelParams,
  type WebCrawlParams,
  type WebCrawlResult,
  type WebFetchFallbackParams,
  type WebFetchFallbackResult,
  type WebFetchSummarizeParams,
  type WebFetchSummarizeResult,
  type WebFetchSummaryTestParams,
  type WebFetchSummaryTestResult,
  type WebSearchChannel,
  type WebSearchChannelCooldown,
  type WebSearchChannelQuota,
  type WebSearchChannelStatus,
  type WebSearchConfigPatch,
  type WebSearchDefaults,
  type WebSearchParams,
  type WebSearchProvider,
  type WebSearchProviderRouting,
  type WebSearchPublicConfig,
  type WebSearchResult,
  type WebSearchRoutingKey,
  type WebSearchSettings,
  type WebSearchTestParams,
  type WebSearchTestResult,
} from "@zcode/shared";
import type { ICredentialService } from "../credential/credential.js";
import type { IProviderSettingsService } from "../model-provider/providerFacadeServices.js";
import type { ISettingService } from "../setting/setting.js";
import { getDataBaseDir } from "../paths.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { executeCrawlOperation } from "./crawlRunner.js";
import type { IWebSearchService } from "./contract.js";
import { runWebFetchSummarize, testWebFetchSummaryModel } from "./summaryModel.js";
import {
  clearAllCrawlArtifacts,
  getCrawlArtifactStats,
} from "./crawlArtifacts.js";
import {
  fetchDeepSeekBalance,
  fetchFirecrawlCreditUsage,
  fetchTavilyUsage,
  resolveCooldownUntil,
  runAnySearch,
  runAnySearchExtract,
  runDeepSeekFetch,
  runDeepSeekSearch,
  runFirecrawlScrape,
  runFirecrawlSearch,
  runTavilyExtract,
  runTavilySearch,
  sanitizeSecret,
  type ProviderFailure,
} from "./providers.js";

const log = createServiceLogger("web-search");

interface PersistedChannelState {
  cooldown?: WebSearchChannelCooldown | null;
  quota?: WebSearchChannelQuota;
  localRequestCount: number;
  lastError?: string | null;
}

interface PersistedStateFile {
  channels: Record<string, PersistedChannelState>;
}

export interface CreateWebSearchServiceOptions {
  settingService: Pick<ISettingService, "get" | "update">;
  providerSettingsService?: IProviderSettingsService;
  credentialService?: ICredentialService;
  networkFetch?: typeof fetch;
  resolveDataBaseDir?: () => string;
  now?: () => number;
}

export function createWebSearchService(
  options: CreateWebSearchServiceOptions,
): IWebSearchService {
  const fetchImpl: typeof fetch = options.networkFetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const resolveBase = options.resolveDataBaseDir ?? getDataBaseDir;
  const resolveStatePath = () => join(resolveBase(), ".zcode", "v2", "web-search-state.json");

  let stateLoaded = false;
  let state: PersistedStateFile = { channels: {} };
  const activeCrawls = new Map<string, AbortController>();

  async function ensureStateLoaded(): Promise<void> {
    if (stateLoaded) return;
    stateLoaded = true;
    try {
      const raw = await readFile(resolveStatePath(), "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedStateFile>;
      if (parsed && typeof parsed.channels === "object" && parsed.channels) {
        state = { channels: parsed.channels };
      }
    } catch {
      state = { channels: {} };
    }
  }

  async function persistState(): Promise<void> {
    try {
      const path = resolveStatePath();
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(state, null, 2), "utf8");
    } catch (error) {
      log.debug("persist web-search state failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function getChannelState(channelId: string): PersistedChannelState {
    const existing = state.channels[channelId];
    if (existing) {
      if (existing.cooldown && existing.cooldown.until <= now()) {
        existing.cooldown = null;
      }
      return existing;
    }
    const created: PersistedChannelState = { localRequestCount: 0, cooldown: null, lastError: null };
    state.channels[channelId] = created;
    return created;
  }

  async function readSettings(): Promise<WebSearchSettings> {
    const appSettings = await options.settingService.get();
    const parsed = webSearchSettingsSchema.safeParse(appSettings.webSearch ?? {});
    return parsed.success
      ? {
          ...parsed.data,
          defaults: resolveDefaults(parsed.data.defaults),
        }
      : { ...DEFAULT_WEB_SEARCH_SETTINGS, channels: [], defaults: { ...DEFAULT_WEB_SEARCH_DEFAULTS } };
  }

  function resolveDefaults(raw?: Partial<WebSearchDefaults>): WebSearchDefaults {
    const parsed = webSearchDefaultsSchema.safeParse({ ...DEFAULT_WEB_SEARCH_DEFAULTS, ...raw });
    return parsed.success ? parsed.data : { ...DEFAULT_WEB_SEARCH_DEFAULTS };
  }

  function buildNormalizedProviderRouting(settings: WebSearchSettings): WebSearchProviderRouting {
    const routing: WebSearchProviderRouting = {};
    for (const key of WEB_SEARCH_ROUTING_KEYS) {
      routing[key] = resolveNormalizedProviderRoute(
        settings.channels,
        settings.providerRouting,
        key,
        settings.routing,
      );
    }
    return routing;
  }

  function buildChannelStatuses(settings: WebSearchSettings): WebSearchChannelStatus[] {
    return settings.channels.map((channel) => {
      const cs = getChannelState(channel.id);
      return {
        id: channel.id,
        provider: channel.provider,
        label: channel.label,
        apiKey: channel.apiKey,
        enabled: channel.enabled,
        cooldown: cs.cooldown && cs.cooldown.until > now() ? cs.cooldown : null,
        ...(cs.quota ? { quota: cs.quota } : {}),
        localRequestCount: cs.localRequestCount ?? 0,
        lastError: cs.lastError ?? null,
      };
    });
  }

  /**
   * 两层候选展开：按能力供应商优先级顺序 → 展开各供应商内部启用的健康 Key 顺序。
   * 跳过已停用供应商、已关闭 Key 与冷却中 Key。
   */
  function resolveCandidates(
    settings: WebSearchSettings,
    key: WebSearchRoutingKey,
    options?: {
      predicate?: (ch: WebSearchChannel) => boolean;
      extraProviders?: readonly WebSearchProvider[];
    },
  ): WebSearchChannel[] {
    const route = resolveNormalizedProviderRoute(
      settings.channels,
      settings.providerRouting,
      key,
      settings.routing,
    );
    const providerOrder: WebSearchProvider[] = route
      .filter((entry) => entry.enabled)
      .map((entry) => entry.provider);
    if (options?.extraProviders) {
      for (const extra of options.extraProviders) {
        if (!providerOrder.includes(extra)) providerOrder.push(extra);
      }
    }
    const out: WebSearchChannel[] = [];
    for (const provider of providerOrder) {
      for (const ch of settings.channels) {
        if (ch.provider !== provider || !ch.enabled) continue;
        if (options?.predicate && !options.predicate(ch)) continue;
        const cs = getChannelState(ch.id);
        if (cs.cooldown && cs.cooldown.until > now()) continue;
        out.push(ch);
      }
    }
    return out;
  }

  function recordSuccess(channel: WebSearchChannel, creditsUsed?: number): void {
    const cs = getChannelState(channel.id);
    cs.localRequestCount = (cs.localRequestCount ?? 0) + 1;
    cs.lastError = null;
    if (
      (channel.provider === "tavily" || channel.provider === "firecrawl") &&
      typeof creditsUsed === "number" &&
      cs.quota?.source === "remote"
    ) {
      const nextUsed = (cs.quota.used ?? 0) + creditsUsed;
      const nextRemaining =
        typeof cs.quota.remaining === "number"
          ? Math.max(0, cs.quota.remaining - creditsUsed)
          : null;
      cs.quota = { ...cs.quota, used: nextUsed, remaining: nextRemaining };
      if (nextRemaining !== null && nextRemaining <= 0) {
        cs.cooldown = {
          until: resolveCooldownUntil("quota_exhausted", channel.provider, now()),
          reason: "quota_exhausted",
          message: "Remaining credits depleted",
        };
      }
    }
  }

  function recordFailure(channel: WebSearchChannel, failure: ProviderFailure): string {
    const cs = getChannelState(channel.id);
    const safeError = sanitizeSecret(failure.error, channel.apiKey);
    cs.lastError = safeError;
    if (failure.cooldownReason) {
      cs.cooldown = {
        until: resolveCooldownUntil(
          failure.cooldownReason,
          channel.provider,
          now(),
          failure.retryAfterMs,
        ),
        reason: failure.cooldownReason,
        message: safeError,
        ...(failure.statusCode !== undefined ? { statusCode: failure.statusCode } : {}),
      };
      log.warn("web search channel entered cooldown", {
        channelId: channel.id,
        provider: channel.provider,
        reason: failure.cooldownReason,
        statusCode: failure.statusCode,
      });
    }
    return safeError;
  }

  async function refreshSingleChannelUsage(channel: WebSearchChannel, force: boolean): Promise<void> {
    const cs = getChannelState(channel.id);
    if (channel.provider === "anysearch") {
      if (!cs.quota) cs.quota = { source: "none", used: cs.localRequestCount };
      return;
    }
    if (!channel.apiKey.trim()) return;
    if (
      !force &&
      cs.quota?.source === "remote" &&
      cs.quota.fetchedAt &&
      now() - cs.quota.fetchedAt < WEB_SEARCH_USAGE_CACHE_TTL_MS
    ) {
      return;
    }
    const res =
      channel.provider === "tavily"
        ? await fetchTavilyUsage(channel.apiKey, fetchImpl, now())
        : channel.provider === "deepseek"
          ? await fetchDeepSeekBalance(channel.apiKey, fetchImpl, now())
          : await fetchFirecrawlCreditUsage(channel.apiKey, fetchImpl, now());
    if (res.ok) {
      cs.quota = res.quota;
      cs.lastError = null;
      if (typeof res.quota.remaining === "number" && res.quota.remaining <= 0) {
        cs.cooldown = {
          until: resolveCooldownUntil("quota_exhausted", channel.provider, now()),
          reason: "quota_exhausted",
          message: "Remaining credits/balance depleted",
        };
      } else if (cs.cooldown?.reason === "quota_exhausted") {
        cs.cooldown = null;
      }
    } else if (res.statusCode === 401 || res.statusCode === 403) {
      cs.cooldown = {
        until: resolveCooldownUntil("auth_invalid", channel.provider, now()),
        reason: "auth_invalid",
        statusCode: res.statusCode,
        message: res.error,
      };
      cs.lastError = res.error;
    } else {
      cs.lastError = res.error;
    }
  }

  async function executeChannelSearch(
    channel: WebSearchChannel,
    params: WebSearchParams,
    signal?: AbortSignal,
  ) {
    if (channel.provider === "tavily") return runTavilySearch(channel, params, fetchImpl, signal);
    if (channel.provider === "deepseek") return runDeepSeekSearch(channel, params, fetchImpl, signal);
    if (channel.provider === "firecrawl") return runFirecrawlSearch(channel, params, fetchImpl, signal);
    return runAnySearch(channel, params, fetchImpl, signal);
  }

  async function executeSingleFetch(
    channel: WebSearchChannel,
    url: string,
    onlyMainContent: boolean,
    signal?: AbortSignal,
  ) {
    if (channel.provider === "firecrawl") {
      return runFirecrawlScrape(channel, url, onlyMainContent, fetchImpl, signal);
    }
    if (channel.provider === "deepseek") {
      return runDeepSeekFetch(channel, url, fetchImpl, signal);
    }
    if (channel.provider === "anysearch") {
      return runAnySearchExtract(channel, url, fetchImpl, signal);
    }
    const ext = await runTavilyExtract(channel, [url], fetchImpl, signal);
    if (!ext.ok) return ext;
    const first = ext.pages[0];
    if (!first) {
      return { ok: false as const, error: "Tavily extract returned empty content", errorCode: "web_fetch_empty" };
    }
    return {
      ok: true as const,
      finalUrl: first.url,
      ...(first.title ? { title: first.title } : {}),
      markdown: first.markdown,
      creditsUsed: ext.creditsUsed,
    };
  }

  return {
    async getConfig(): Promise<WebSearchPublicConfig> {
      await ensureStateLoaded();
      const settings = await readSettings();
      const crawlCache = await getCrawlArtifactStats(resolveBase());
      return {
        mode: settings.mode,
        fallbackToNative: settings.fallbackToNative,
        channels: buildChannelStatuses(settings),
        providerRouting: buildNormalizedProviderRouting(settings),
        defaults: resolveDefaults(settings.defaults),
        summaryModel: settings.summaryModel ?? null,
        crawlCache,
      };
    },

    async updateConfig(rawPatch: WebSearchConfigPatch): Promise<WebSearchPublicConfig> {
      await ensureStateLoaded();
      const parsed = webSearchConfigPatchSchema.parse(rawPatch);
      const current = await readSettings();
      const nextChannels = parsed.channels ?? current.channels;
      const next: WebSearchSettings = {
        mode: parsed.mode ?? current.mode,
        fallbackToNative: parsed.fallbackToNative ?? current.fallbackToNative,
        channels: nextChannels,
        ...(current.routing ? { routing: current.routing } : {}),
        providerRouting: parsed.providerRouting ?? current.providerRouting,
        defaults: parsed.defaults ? resolveDefaults(parsed.defaults) : resolveDefaults(current.defaults),
        summaryModel:
          parsed.summaryModel !== undefined ? parsed.summaryModel : (current.summaryModel ?? null),
      };
      next.providerRouting = buildNormalizedProviderRouting(next);

      if (parsed.channels) {
        const oldById = new Map(current.channels.map((ch) => [ch.id, ch]));
        const nextIds = new Set(next.channels.map((ch) => ch.id));
        for (const ch of next.channels) {
          const prev = oldById.get(ch.id);
          if (prev && prev.apiKey.trim() !== ch.apiKey.trim()) {
            const cs = getChannelState(ch.id);
            cs.cooldown = null;
            cs.lastError = null;
            delete cs.quota;
          }
        }
        for (const oldId of Object.keys(state.channels)) {
          if (!nextIds.has(oldId)) delete state.channels[oldId];
        }
        await persistState();
      }
      await options.settingService.update({ webSearch: next });
      const crawlCache = await getCrawlArtifactStats(resolveBase());
      return {
        mode: next.mode,
        fallbackToNative: next.fallbackToNative,
        channels: buildChannelStatuses(next),
        providerRouting: next.providerRouting,
        defaults: next.defaults,
        summaryModel: next.summaryModel ?? null,
        crawlCache,
      };
    },

    async search(
      rawParams: WebSearchParams,
      callOptions?: { signal?: AbortSignal },
    ): Promise<WebSearchResult> {
      await ensureStateLoaded();
      const parsed = webSearchParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        return {
          handled: true,
          results: [],
          error: "Invalid web search request",
          errorCode: "web_search_invalid_request",
        };
      }
      const settings = await readSettings();
      if (settings.mode !== "external") {
        return { handled: false, fallbackToNative: true, results: [] };
      }

      const defaults = resolveDefaults(settings.defaults);
      const mode = parsed.data.mode ?? "text";
      const requestedDepth = parsed.data.searchDepth ?? defaults.searchDepth;
      const effectiveParams: WebSearchParams = {
        ...parsed.data,
        maxResults: Math.min(WEB_SEARCH_MAX_RESULTS, Math.max(1, parsed.data.maxResults ?? defaults.maxResults)),
        searchDepth: requestedDepth,
      };

      const routingKey: WebSearchRoutingKey = mode === "text" ? "textSearch" : "imageSearch";
      let candidates: WebSearchChannel[];
      if (mode === "image_to_image") {
        candidates = resolveCandidates(settings, routingKey, {
          predicate: (ch) => ch.provider === "deepseek",
        });
      } else if (mode === "text" && requestedDepth === "advanced") {
        // advanced 能力优先路由：先跳过不支持深度档位的 AnySearch，优先试 Tavily / DeepSeek / Firecrawl；
        // 若三家均未配置或全冷却，再允许兜底健康 AnySearch 并标注 searchDepthApplied: "basic"。
        const deepCandidates = resolveCandidates(settings, routingKey, {
          predicate: (ch) => ch.provider !== "anysearch",
        });
        const anysearchFallback = resolveCandidates(settings, routingKey, {
          predicate: (ch) => ch.provider === "anysearch",
        });
        candidates = [...deepCandidates, ...anysearchFallback];
      } else {
        candidates = resolveCandidates(settings, routingKey);
      }

      if (candidates.length === 0) {
        if (mode === "image_to_image") {
          return {
            handled: false,
            fallbackToNative: false,
            results: [],
            suggestedFallback: "vision_then_text_search",
            errorCode: "no_visual_search_provider",
            error:
              "No available DeepSeek visual reverse-image search channel is configured. If the image is readable, inspect its subject/text/style and retry with mode='text_to_image' or 'text', and disclose that it is a semantic match rather than exact reverse-image search.",
          };
        }
        return {
          handled: !settings.fallbackToNative,
          fallbackToNative: settings.fallbackToNative,
          results: [],
          error: "All configured web search channels for this mode are disabled or cooling down",
          errorCode: "web_search_all_unavailable",
        };
      }

      const errors: string[] = [];
      for (const channel of candidates) {
        if (callOptions?.signal?.aborted) {
          return {
            handled: true,
            results: [],
            error: "Search cancelled",
            errorCode: "web_search_aborted",
          };
        }
        const outcome = await executeChannelSearch(channel, effectiveParams, callOptions?.signal);
        if (outcome.ok) {
          recordSuccess(channel, outcome.creditsUsed);
          await persistState();
          const appliedDepth: "basic" | "advanced" =
            mode === "text" && requestedDepth === "advanced" && channel.provider !== "anysearch"
              ? "advanced"
              : "basic";
          return {
            handled: true,
            provider: channel.provider,
            channelId: channel.id,
            channelLabel: channel.label,
            matchMode: outcome.matchMode,
            searchDepthApplied: appliedDepth,
            snippetChars: defaults.snippetChars,
            results: outcome.results,
            ...(outcome.images ? { images: outcome.images } : {}),
            ...(outcome.summary ? { summary: outcome.summary } : {}),
            ...(outcome.creditsUsed !== undefined ? { creditsUsed: outcome.creditsUsed } : {}),
          };
        }

        const safeError = recordFailure(channel, outcome);
        await persistState();
        if (outcome.abortOrTimeout) {
          return {
            handled: true,
            results: [],
            error: safeError,
            errorCode: outcome.errorCode,
          };
        }
        errors.push(`${channel.label}: ${safeError}`);
      }

      return {
        handled: !settings.fallbackToNative,
        fallbackToNative: settings.fallbackToNative,
        results: [],
        error: errors.join(" | ") || "Web search failed on all channels",
        errorCode: "web_search_all_failed",
      };
    },

    async fetchFallback(
      rawParams: WebFetchFallbackParams,
      callOptions?: { signal?: AbortSignal },
    ): Promise<WebFetchFallbackResult> {
      await ensureStateLoaded();
      const parsed = webFetchFallbackParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        return { handled: false, error: "Invalid web fetch fallback request", errorCode: "web_fetch_invalid_request" };
      }
      const settings = await readSettings();
      if (settings.mode !== "external") {
        return { handled: false };
      }
      const candidates = resolveCandidates(settings, "webFetch");
      if (candidates.length === 0) {
        return {
          handled: false,
          error: "No available webFetch fallback channels",
          errorCode: "web_fetch_no_channel",
        };
      }
      const errors: string[] = [];
      for (const channel of candidates) {
        if (callOptions?.signal?.aborted) {
          return { handled: true, error: "Fetch cancelled", errorCode: "web_search_aborted" };
        }
        const outcome = await executeSingleFetch(
          channel,
          parsed.data.url,
          parsed.data.onlyMainContent,
          callOptions?.signal,
        );
        if (outcome.ok) {
          recordSuccess(channel, outcome.creditsUsed);
          await persistState();
          return {
            handled: true,
            provider: channel.provider,
            channelId: channel.id,
            channelLabel: channel.label,
            finalUrl: outcome.finalUrl,
            ...(outcome.title ? { title: outcome.title } : {}),
            markdown: outcome.markdown,
            ...(outcome.creditsUsed !== undefined ? { creditsUsed: outcome.creditsUsed } : {}),
          };
        }
        const safeError = recordFailure(channel, outcome);
        await persistState();
        if (outcome.abortOrTimeout) {
          return { handled: true, error: safeError, errorCode: outcome.errorCode };
        }
        errors.push(`${channel.label}: ${safeError}`);
      }
      return {
        handled: false,
        error: errors.join(" | ") || "WebFetch fallback failed on all channels",
        errorCode: "web_fetch_all_failed",
      };
    },

    async crawl(
      rawParams: WebCrawlParams,
      callOptions?: { signal?: AbortSignal },
    ): Promise<WebCrawlResult> {
      await ensureStateLoaded();
      return executeCrawlOperation(
        {
          fetchImpl,
          now,
          resolveBase,
          activeCrawls,
          readSettings,
          resolveCandidates,
          executeSingleFetch,
          recordSuccess,
          recordFailure,
          persistState,
        },
        rawParams,
        callOptions,
      );
    },

    async cancelCrawl(rawInput: WebCrawlCancelParams): Promise<{ cancelled: boolean }> {
      const parsed = webCrawlCancelParamsSchema.safeParse(rawInput);
      if (!parsed.success) return { cancelled: false };
      const controller = activeCrawls.get(parsed.data.requestId);
      if (!controller) return { cancelled: false };
      controller.abort();
      activeCrawls.delete(parsed.data.requestId);
      return { cancelled: true };
    },

    async testChannel(rawInput: WebSearchTestParams): Promise<WebSearchTestResult> {
      await ensureStateLoaded();
      const parsed = webSearchTestParamsSchema.parse(rawInput);
      const settings = await readSettings();
      const channel =
        parsed.draftChannel ?? settings.channels.find((item) => item.id === parsed.channelId);
      if (!channel) {
        return { ok: false, latencyMs: 0, resultCount: 0, error: "Channel not found" };
      }
      const startedAt = now();
      const outcome = await executeChannelSearch(channel, {
        query: "Zeno desktop",
        mode: "text",
        maxResults: 1,
        searchDepth: "basic",
      });
      const latencyMs = Math.max(0, now() - startedAt);
      const cs = getChannelState(channel.id);
      if (!outcome.ok) {
        return {
          ok: false,
          latencyMs,
          resultCount: 0,
          statusCode: outcome.statusCode ?? null,
          error: sanitizeSecret(outcome.error, channel.apiKey),
          ...(cs.quota ? { quota: cs.quota } : {}),
        };
      }
      if (channel.provider === "anysearch") {
        cs.localRequestCount = (cs.localRequestCount ?? 0) + 1;
      } else {
        await refreshSingleChannelUsage(channel, true);
      }
      cs.cooldown = null;
      cs.lastError = null;
      await persistState();
      return {
        ok: true,
        latencyMs,
        resultCount: outcome.results.length,
        statusCode: 200,
        error: null,
        ...(cs.quota ? { quota: cs.quota } : {}),
      };
    },

    async refreshUsage(channelId?: string): Promise<WebSearchChannelStatus[]> {
      await ensureStateLoaded();
      const settings = await readSettings();
      const targets = channelId
        ? settings.channels.filter((item) => item.id === channelId)
        : settings.channels;
      await Promise.all(targets.map((channel) => refreshSingleChannelUsage(channel, true)));
      await persistState();
      return buildChannelStatuses(settings);
    },

    async clearCooldown(channelId: string): Promise<WebSearchChannelStatus[]> {
      await ensureStateLoaded();
      const settings = await readSettings();
      const cs = getChannelState(channelId);
      cs.cooldown = null;
      cs.lastError = null;
      await persistState();
      return buildChannelStatuses(settings);
    },

    async getCrawlCacheStats(): Promise<WebCrawlCacheStats> {
      return getCrawlArtifactStats(resolveBase());
    },

    async clearCrawlCache(): Promise<WebCrawlCacheStats> {
      return clearAllCrawlArtifacts(resolveBase());
    },

    async summarizeWebFetch(
      rawParams: WebFetchSummarizeParams,
      callOptions?: { signal?: AbortSignal },
    ): Promise<WebFetchSummarizeResult> {
      const parsed = webFetchSummarizeParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        return { handled: false, error: "Invalid summarize request" };
      }
      const settings = await readSettings();
      return runWebFetchSummarize(
        {
          providerSettingsService: options.providerSettingsService,
          credentialService: options.credentialService,
          networkFetch: fetchImpl,
          now,
        },
        settings.summaryModel,
        parsed.data,
        callOptions?.signal,
      );
    },

    async testSummaryModel(rawParams: WebFetchSummaryTestParams): Promise<WebFetchSummaryTestResult> {
      const parsed = webFetchSummaryTestParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        return { ok: false, latencyMs: 0, error: "Invalid model selection" };
      }
      return testWebFetchSummaryModel(
        {
          providerSettingsService: options.providerSettingsService,
          credentialService: options.credentialService,
          networkFetch: fetchImpl,
          now,
        },
        parsed.data.model,
      );
    },
  };
}
