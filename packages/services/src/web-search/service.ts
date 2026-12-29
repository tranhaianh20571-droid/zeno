import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  WEB_SEARCH_USAGE_CACHE_TTL_MS,
  webSearchConfigPatchSchema,
  webSearchParamsSchema,
  webSearchSettingsSchema,
  webSearchTestParamsSchema,
  type WebSearchChannel,
  type WebSearchChannelCooldown,
  type WebSearchChannelQuota,
  type WebSearchChannelStatus,
  type WebSearchConfigPatch,
  type WebSearchParams,
  type WebSearchPublicConfig,
  type WebSearchResult,
  type WebSearchSettings,
  type WebSearchTestParams,
  type WebSearchTestResult,
} from "@zcode/shared";
import type { ISettingService } from "../setting/setting.js";
import { getDataBaseDir } from "../paths.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { IWebSearchService } from "./contract.js";
import {
  fetchTavilyUsage,
  resolveCooldownUntil,
  runAnySearch,
  runTavilySearch,
  sanitizeSecret,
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
  const resolveStatePath = () =>
    join((options.resolveDataBaseDir ?? getDataBaseDir)(), ".zcode", "v2", "web-search-state.json");

  let stateLoaded = false;
  let state: PersistedStateFile = { channels: {} };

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

  async function refreshSingleChannelUsage(channel: WebSearchChannel, force: boolean): Promise<void> {
    const cs = getChannelState(channel.id);
    if (channel.provider !== "tavily") {
      if (!cs.quota) {
        cs.quota = { source: "none", used: cs.localRequestCount };
      }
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
    const res = await fetchTavilyUsage(channel.apiKey, fetchImpl, now());
    if (res.ok) {
      cs.quota = res.quota;
      cs.lastError = null;
      if (typeof res.quota.remaining === "number" && res.quota.remaining <= 0) {
        cs.cooldown = {
          until: resolveCooldownUntil("quota_exhausted", "tavily", now()),
          reason: "quota_exhausted",
          message: "Remaining credits depleted",
        };
      } else if (cs.cooldown?.reason === "quota_exhausted") {
        // 刷新后确认额度已恢复 → 立即解除冷却。
        cs.cooldown = null;
      }
    } else if (res.statusCode === 401 || res.statusCode === 403) {
      cs.cooldown = {
        until: resolveCooldownUntil("auth_invalid", "tavily", now()),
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
    return channel.provider === "tavily"
      ? runTavilySearch(channel, params, fetchImpl, signal)
      : runAnySearch(channel, params, fetchImpl, signal);
  }

  return {
    async getConfig(): Promise<WebSearchPublicConfig> {
      await ensureStateLoaded();
      const settings = await readSettings();
      return {
        mode: settings.mode,
        fallbackToNative: settings.fallbackToNative,
        channels: buildChannelStatuses(settings),
      };
    },

    async updateConfig(rawPatch: WebSearchConfigPatch): Promise<WebSearchPublicConfig> {
      await ensureStateLoaded();
      const parsed = webSearchConfigPatchSchema.parse(rawPatch);
      const current = await readSettings();
      const next: WebSearchSettings = {
        mode: parsed.mode ?? current.mode,
        fallbackToNative: parsed.fallbackToNative ?? current.fallbackToNative,
        channels: parsed.channels ?? current.channels,
      };
      // 修改某渠道 Key 后自动清除 auth_invalid 冷却与缓存额度，避免继续沿用旧 Key 状态。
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
      return {
        mode: next.mode,
        fallbackToNative: next.fallbackToNative,
        channels: buildChannelStatuses(next),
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
      const candidates = settings.channels.filter((ch) => {
        if (!ch.enabled) return false;
        const cs = getChannelState(ch.id);
        return !(cs.cooldown && cs.cooldown.until > now());
      });
      if (candidates.length === 0) {
        return {
          handled: !settings.fallbackToNative,
          fallbackToNative: settings.fallbackToNative,
          results: [],
          error: "All configured web search channels are disabled or cooling down",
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
        const cs = getChannelState(channel.id);
        const outcome = await executeChannelSearch(channel, parsed.data, callOptions?.signal);
        if (outcome.ok) {
          cs.localRequestCount = (cs.localRequestCount ?? 0) + 1;
          cs.lastError = null;
          if (channel.provider === "tavily" && typeof outcome.creditsUsed === "number") {
            if (cs.quota?.source === "remote") {
              const nextUsed = (cs.quota.used ?? 0) + outcome.creditsUsed;
              const nextRemaining =
                typeof cs.quota.remaining === "number"
                  ? Math.max(0, cs.quota.remaining - outcome.creditsUsed)
                  : null;
              cs.quota = { ...cs.quota, used: nextUsed, remaining: nextRemaining };
              if (nextRemaining !== null && nextRemaining <= 0) {
                cs.cooldown = {
                  until: resolveCooldownUntil("quota_exhausted", "tavily", now()),
                  reason: "quota_exhausted",
                  message: "Remaining credits depleted",
                };
              }
            }
          }
          await persistState();
          return {
            handled: true,
            provider: channel.provider,
            channelId: channel.id,
            channelLabel: channel.label,
            results: outcome.results,
            ...(outcome.summary ? { summary: outcome.summary } : {}),
            ...(outcome.creditsUsed !== undefined ? { creditsUsed: outcome.creditsUsed } : {}),
          };
        }

        const safeError = sanitizeSecret(outcome.error, channel.apiKey);
        cs.lastError = safeError;
        if (outcome.cooldownReason) {
          cs.cooldown = {
            until: resolveCooldownUntil(
              outcome.cooldownReason,
              channel.provider,
              now(),
              outcome.retryAfterMs,
            ),
            reason: outcome.cooldownReason,
            message: safeError,
            ...(outcome.statusCode !== undefined ? { statusCode: outcome.statusCode } : {}),
          };
          await persistState();
          log.warn("web search channel entered cooldown", {
            channelId: channel.id,
            provider: channel.provider,
            reason: outcome.cooldownReason,
            statusCode: outcome.statusCode,
          });
        }
        // 用户取消或超时不静默重试下一渠道，避免误消耗额外额度。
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
      if (channel.provider === "tavily") {
        await refreshSingleChannelUsage(channel, true);
      } else {
        cs.localRequestCount = (cs.localRequestCount ?? 0) + 1;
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
  };
}
