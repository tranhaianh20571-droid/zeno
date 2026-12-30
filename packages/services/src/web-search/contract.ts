import type {
  WebCrawlCacheStats,
  WebCrawlCancelParams,
  WebCrawlParams,
  WebCrawlResult,
  WebFetchFallbackParams,
  WebFetchFallbackResult,
  WebFetchSummarizeParams,
  WebFetchSummarizeResult,
  WebFetchSummaryTestParams,
  WebFetchSummaryTestResult,
  WebSearchChannelStatus,
  WebSearchConfigPatch,
  WebSearchParams,
  WebSearchPublicConfig,
  WebSearchResult,
  WebSearchTestParams,
  WebSearchTestResult,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * 独立托管联网搜索与爬虫 Host 服务的唯一接口：
 * Tavily + DeepSeek + Firecrawl + AnySearch 共享密钥池、四组独立优先级路由与冷却熔断。
 * 零新常驻进程、零后台轮询；所有 HTTP 请求复用 Host 统一代理优先级。
 */
export interface IWebSearchService {
  getConfig(): Promise<WebSearchPublicConfig>;
  updateConfig(patch: WebSearchConfigPatch): Promise<WebSearchPublicConfig>;
  search(input: WebSearchParams, options?: { signal?: AbortSignal }): Promise<WebSearchResult>;
  fetchFallback(
    input: WebFetchFallbackParams,
    options?: { signal?: AbortSignal },
  ): Promise<WebFetchFallbackResult>;
  summarizeWebFetch(
    input: WebFetchSummarizeParams,
    options?: { signal?: AbortSignal },
  ): Promise<WebFetchSummarizeResult>;
  testSummaryModel(input: WebFetchSummaryTestParams): Promise<WebFetchSummaryTestResult>;
  crawl(input: WebCrawlParams, options?: { signal?: AbortSignal }): Promise<WebCrawlResult>;
  cancelCrawl(input: WebCrawlCancelParams): Promise<{ cancelled: boolean }>;
  testChannel(input: WebSearchTestParams): Promise<WebSearchTestResult>;
  refreshUsage(channelId?: string): Promise<WebSearchChannelStatus[]>;
  clearCooldown(channelId: string): Promise<WebSearchChannelStatus[]>;
  getCrawlCacheStats(): Promise<WebCrawlCacheStats>;
  clearCrawlCache(): Promise<WebCrawlCacheStats>;
}

export const IWebSearchService = createServiceDescriptor<IWebSearchService>(
  ServiceChannels.WebSearch,
);
