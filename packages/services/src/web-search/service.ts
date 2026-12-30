import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  WEB_SEARCH_ROUTING_KEYS,
  WEB_SEARCH_USAGE_CACHE_TTL_MS,
  providerSupportsCrawlAction,
  resolveNormalizedRouteEntries,
  webCrawlCancelParamsSchema,
  webCrawlParamsSchema,
  webFetchFallbackParamsSchema,
  webSearchConfigPatchSchema,
  webSearchParamsSchema,
  webSearchSettingsSchema,
  webSearchTestParamsSchema,
  type WebCrawlCacheStats,
  type WebCrawlCancelParams,
  type WebCrawlParams,
  type WebCrawlResult,
  type WebFetchFallbackParams,
  type WebFetchFallbackResult,
  type WebSearchChannel,
  type WebSearchChannelCooldown,
  type WebSearchChannelQuota,
  type WebSearchChannelStatus,
  type WebSearchConfigPatch,
  type WebSearchParams,
  type WebSearchPublicConfig,
  type WebSearchResult,
  type WebSearchRouting,
  type WebSearchRoutingKey,
  type WebSearchSettings,
  type WebSearchTestParams,
  type WebSearchTestResult,
} from "@zcode/shared";
import type { ISettingService } from "../setting/setting.js";
import { getDataBaseDir } from "../paths.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { IWebSearchService } from "./contract.js";
import {
  clearAllCrawlArtifacts,
  getCrawlArtifactStats,
  persistCrawlPages,
  type RawCrawlPage,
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
  runFirecrawlCrawl,
  runFirecrawlMap,
  runFirecrawlScrape,
  runFirecrawlSearch,
  runTavilyCrawl,
  runTavilyExtract,
  runTavilyMap,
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
    return parsed.success ? parsed.data : { ...DEFAULT_WEB_SEARCH_SETTINGS, channels: [] };
  }

  function buildNormalizedRouting(settings: WebSearchSettings): WebSearchRouting {
    const routing: WebSearchRouting = {};
    for (const key of WEB_SEARCH_ROUTING_KEYS) {
      routing[key] = resolveNormalizedRouteEntries(settings.channels, settings.routing, key);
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

  function resolveCandidates(
    settings: WebSearchSettings,
    key: WebSearchRoutingKey,
    predicate?: (ch: WebSearchChannel) => boolean,
  ): WebSearchChannel[] {
    const byId = new Map(settings.channels.map((ch) => [ch.id, ch]));
    const entries = resolveNormalizedRouteEntries(settings.channels, settings.routing, key);
    const out: WebSearchChannel[] = [];
    for (const entry of entries) {
      if (!entry.enabled) continue;
      const ch = byId.get(entry.channelId);
      if (!ch || !ch.enabled) continue;
      if (predicate && !predicate(ch)) continue;
      const cs = getChannelState(ch.id);
      if (cs.cooldown && cs.cooldown.until > now()) continue;
      out.push(ch);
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
        routing: buildNormalizedRouting(settings),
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
        routing: parsed.routing ?? current.routing,
      };
      next.routing = buildNormalizedRouting(next);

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
        routing: next.routing,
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

      const mode = parsed.data.mode ?? "text";
      const routingKey: WebSearchRoutingKey =
        mode === "text" ? "textSearch" : "imageSearch";
      const candidates = resolveCandidates(
        settings,
        routingKey,
        mode === "image_to_image" ? (ch) => ch.provider === "deepseek" : undefined,
      );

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
        const outcome = await executeChannelSearch(channel, parsed.data, callOptions?.signal);
        if (outcome.ok) {
          recordSuccess(channel, outcome.creditsUsed);
          await persistState();
          return {
            handled: true,
            provider: channel.provider,
            channelId: channel.id,
            channelLabel: channel.label,
            matchMode: outcome.matchMode,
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
      const parsed = webCrawlParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        return {
          handled: true,
          action: rawParams.action,
          error: "Invalid WebCrawl request",
          errorCode: "web_crawl_invalid_request",
        };
      }
      const settings = await readSettings();
      if (settings.mode !== "external") {
        return {
          handled: true,
          action: parsed.data.action,
          error: "WebCrawl requires External search mode (Settings → Agent Capabilities → Web Search) with a Firecrawl or Tavily channel.",
          errorCode: "web_crawl_external_disabled",
        };
      }

      const candidates = resolveCandidates(settings, "webCrawl", (ch) =>
        providerSupportsCrawlAction(ch.provider, parsed.data.action),
      );
      if (candidates.length === 0) {
        return {
          handled: true,
          action: parsed.data.action,
          error:
            parsed.data.action === "batch_extract"
              ? "No available extraction channels configured for WebCrawl."
              : "WebCrawl map/crawl requires an enabled Firecrawl or Tavily channel in Settings → Web Search.",
          errorCode: "web_crawl_no_channel",
        };
      }

      const requestId = parsed.data.requestId ?? randomUUID();
      const controller = new AbortController();
      activeCrawls.set(requestId, controller);
      const signal = callOptions?.signal
        ? AbortSignal.any([callOptions.signal, controller.signal])
        : controller.signal;

      const errors: string[] = [];
      try {
        for (const channel of candidates) {
          if (signal.aborted) {
            return {
              handled: true,
              action: parsed.data.action,
              cancelled: true,
              error: "WebCrawl cancelled",
              errorCode: "web_search_aborted",
            };
          }

          if (parsed.data.action === "map") {
            const outcome =
              channel.provider === "firecrawl"
                ? await runFirecrawlMap(channel, parsed.data, fetchImpl, signal)
                : await runTavilyMap(channel, parsed.data, fetchImpl, signal);
            if (outcome.ok) {
              recordSuccess(channel, outcome.creditsUsed);
              await persistState();
              return {
                handled: true,
                action: "map",
                provider: channel.provider,
                channelId: channel.id,
                channelLabel: channel.label,
                links: outcome.links,
                ...(outcome.creditsUsed !== undefined ? { creditsUsed: outcome.creditsUsed } : {}),
              };
            }
            const safeError = recordFailure(channel, outcome);
            await persistState();
            if (outcome.abortOrTimeout) {
              return {
                handled: true,
                action: "map",
                cancelled: signal.aborted,
                error: safeError,
                errorCode: outcome.errorCode,
              };
            }
            errors.push(`${channel.label}: ${safeError}`);
            continue;
          }

          if (parsed.data.action === "batch_extract") {
            const urls = parsed.data.urls ?? [];
            let pages: RawCrawlPage[] = [];
            let failedCount = 0;
            let creditsUsed = 0;
            let batchError: ProviderFailure | undefined;

            if (channel.provider === "tavily") {
              const ext = await runTavilyExtract(channel, urls, fetchImpl, signal);
              if (!ext.ok) batchError = ext;
              else {
                pages = ext.pages;
                failedCount = ext.failedCount ?? 0;
                creditsUsed = ext.creditsUsed ?? 0;
              }
            } else {
              const settled = await Promise.all(
                urls.map((u) => executeSingleFetch(channel, u, parsed.data.onlyMainContent, signal)),
              );
              for (const item of settled) {
                if (item.ok) {
                  pages.push({
                    url: item.finalUrl,
                    ...(item.title ? { title: item.title } : {}),
                    markdown: item.markdown,
                  });
                  creditsUsed += item.creditsUsed ?? 0;
                } else {
                  failedCount += 1;
                  batchError = item;
                }
              }
            }

            if (pages.length > 0) {
              recordSuccess(channel, creditsUsed || undefined);
              await persistState();
              const persisted = await persistCrawlPages({
                dataBaseDir: resolveBase(),
                sessionId: parsed.data.sessionId,
                jobId: requestId,
                pages,
                nowMs: now(),
              });
              return {
                handled: true,
                action: "batch_extract",
                provider: channel.provider,
                channelId: channel.id,
                channelLabel: channel.label,
                artifactDir: persisted.artifactDir,
                pages: persisted.pages,
                ...(failedCount > 0 ? { failedCount } : {}),
                ...(creditsUsed > 0 ? { creditsUsed } : {}),
              };
            }
            if (batchError) {
              const safeError = recordFailure(channel, batchError);
              await persistState();
              if (batchError.abortOrTimeout) {
                return {
                  handled: true,
                  action: "batch_extract",
                  cancelled: signal.aborted,
                  error: safeError,
                  errorCode: batchError.errorCode,
                };
              }
              errors.push(`${channel.label}: ${safeError}`);
            }
            continue;
          }

          // action === "crawl"
          const outcome =
            channel.provider === "firecrawl"
              ? await runFirecrawlCrawl(channel, parsed.data, fetchImpl, signal)
              : await runTavilyCrawl(channel, parsed.data, fetchImpl, signal);
          if (outcome.ok) {
            recordSuccess(channel, outcome.creditsUsed);
            await persistState();
            const persisted = await persistCrawlPages({
              dataBaseDir: resolveBase(),
              sessionId: parsed.data.sessionId,
              jobId: requestId,
              pages: outcome.pages,
              nowMs: now(),
            });
            return {
              handled: true,
              action: "crawl",
              provider: channel.provider,
              channelId: channel.id,
              channelLabel: channel.label,
              artifactDir: persisted.artifactDir,
              pages: persisted.pages,
              ...(outcome.failedCount ? { failedCount: outcome.failedCount } : {}),
              ...(outcome.partial ? { partial: true } : {}),
              ...(outcome.cancelled ? { cancelled: true } : {}),
              ...(outcome.creditsUsed !== undefined ? { creditsUsed: outcome.creditsUsed } : {}),
            };
          }
          const safeError = recordFailure(channel, outcome);
          await persistState();
          if (outcome.abortOrTimeout) {
            return {
              handled: true,
              action: "crawl",
              cancelled: signal.aborted,
              error: safeError,
              errorCode: outcome.errorCode,
            };
          }
          errors.push(`${channel.label}: ${safeError}`);
        }
      } finally {
        activeCrawls.delete(requestId);
      }

      return {
        handled: true,
        action: parsed.data.action,
        error: errors.join(" | ") || "WebCrawl failed on all channels",
        errorCode: "web_crawl_all_failed",
      };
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
  };
}
