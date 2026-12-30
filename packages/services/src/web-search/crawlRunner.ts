import { randomUUID } from "node:crypto";
import {
  providerSupportsCrawlAction,
  webCrawlParamsSchema,
  type WebCrawlParams,
  type WebCrawlResult,
  type WebSearchChannel,
  type WebSearchProvider,
  type WebSearchRoutingKey,
  type WebSearchSettings,
} from "@zcode/shared";
import { persistCrawlPages, type RawCrawlPage } from "./crawlArtifacts.js";
import {
  runFirecrawlCrawl,
  runFirecrawlMap,
  runTavilyCrawl,
  runTavilyExtract,
  runTavilyMap,
  type ProviderFailure,
  type ProviderFetchOutcome,
} from "./providers.js";

export interface ExecuteCrawlDeps {
  fetchImpl: typeof fetch;
  now: () => number;
  resolveBase: () => string;
  activeCrawls: Map<string, AbortController>;
  readSettings: () => Promise<WebSearchSettings>;
  resolveCandidates: (
    settings: WebSearchSettings,
    key: WebSearchRoutingKey,
    options?: {
      predicate?: (ch: WebSearchChannel) => boolean;
      extraProviders?: readonly WebSearchProvider[];
    },
  ) => WebSearchChannel[];
  executeSingleFetch: (
    channel: WebSearchChannel,
    url: string,
    onlyMainContent: boolean,
    signal?: AbortSignal,
  ) => Promise<ProviderFetchOutcome>;
  recordSuccess: (channel: WebSearchChannel, creditsUsed?: number) => void;
  recordFailure: (channel: WebSearchChannel, failure: ProviderFailure) => string;
  persistState: () => Promise<void>;
}

export async function executeCrawlOperation(
  deps: ExecuteCrawlDeps,
  rawParams: WebCrawlParams,
  callOptions?: { signal?: AbortSignal },
): Promise<WebCrawlResult> {
  const parsed = webCrawlParamsSchema.safeParse(rawParams);
  if (!parsed.success) {
    return {
      handled: true,
      action: rawParams.action,
      error: "Invalid WebCrawl request",
      errorCode: "web_crawl_invalid_request",
    };
  }
  const settings = await deps.readSettings();
  if (settings.mode !== "external") {
    return {
      handled: true,
      action: parsed.data.action,
      error:
        "WebCrawl requires External search mode (Settings → Agent Capabilities → Web Search) with a Firecrawl or Tavily channel.",
      errorCode: "web_crawl_external_disabled",
    };
  }

  const candidates = deps.resolveCandidates(settings, "webCrawl", {
    predicate: (ch) => providerSupportsCrawlAction(ch.provider, parsed.data.action),
    extraProviders: parsed.data.action === "batch_extract" ? ["deepseek", "anysearch"] : undefined,
  });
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
  deps.activeCrawls.set(requestId, controller);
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
            ? await runFirecrawlMap(channel, parsed.data, deps.fetchImpl, signal)
            : await runTavilyMap(channel, parsed.data, deps.fetchImpl, signal);
        if (outcome.ok) {
          deps.recordSuccess(channel, outcome.creditsUsed);
          await deps.persistState();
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
        const safeError = deps.recordFailure(channel, outcome);
        await deps.persistState();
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
          const ext = await runTavilyExtract(channel, urls, deps.fetchImpl, signal);
          if (!ext.ok) batchError = ext;
          else {
            pages = ext.pages;
            failedCount = ext.failedCount ?? 0;
            creditsUsed = ext.creditsUsed ?? 0;
          }
        } else {
          const settled = await Promise.all(
            urls.map((u) =>
              deps.executeSingleFetch(channel, u, parsed.data.onlyMainContent, signal),
            ),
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
          deps.recordSuccess(channel, creditsUsed || undefined);
          await deps.persistState();
          const persisted = await persistCrawlPages({
            dataBaseDir: deps.resolveBase(),
            sessionId: parsed.data.sessionId,
            jobId: requestId,
            pages,
            nowMs: deps.now(),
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
          const safeError = deps.recordFailure(channel, batchError);
          await deps.persistState();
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

      const outcome =
        channel.provider === "firecrawl"
          ? await runFirecrawlCrawl(channel, parsed.data, deps.fetchImpl, signal)
          : await runTavilyCrawl(channel, parsed.data, deps.fetchImpl, signal);
      if (outcome.ok) {
        deps.recordSuccess(channel, outcome.creditsUsed);
        await deps.persistState();
        const persisted = await persistCrawlPages({
          dataBaseDir: deps.resolveBase(),
          sessionId: parsed.data.sessionId,
          jobId: requestId,
          pages: outcome.pages,
          nowMs: deps.now(),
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
      const safeError = deps.recordFailure(channel, outcome);
      await deps.persistState();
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
    deps.activeCrawls.delete(requestId);
  }

  return {
    handled: true,
    action: parsed.data.action,
    error: errors.join(" | ") || "WebCrawl failed on all channels",
    errorCode: "web_crawl_all_failed",
  };
}
