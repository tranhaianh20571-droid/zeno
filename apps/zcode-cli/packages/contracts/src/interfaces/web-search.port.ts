import type {
  WebCrawlCancelParams,
  WebCrawlParams,
  WebCrawlResult,
  WebFetchFallbackParams,
  WebFetchFallbackResult,
  WebFetchSummarizeParams,
  WebFetchSummarizeResult,
  WebSearchParams,
  WebSearchResult,
} from "@zcode/shared";

/**
 * 独立托管联网搜索 / 单页抓取兜底 / 多页爬虫端口。
 * CLI Core 与 Antigravity zcode-host 均通过此窄契约访问 Host IWebSearchService。
 */
export interface WebSearchPort {
  search(input: WebSearchParams, options?: { signal?: AbortSignal }): Promise<WebSearchResult>;
  fetchFallback?(
    input: WebFetchFallbackParams,
    options?: { signal?: AbortSignal },
  ): Promise<WebFetchFallbackResult>;
  summarizeWebFetch?(
    input: WebFetchSummarizeParams,
    options?: { signal?: AbortSignal },
  ): Promise<WebFetchSummarizeResult>;
  crawl?(input: WebCrawlParams, options?: { signal?: AbortSignal }): Promise<WebCrawlResult>;
  cancelCrawl?(input: WebCrawlCancelParams): Promise<{ cancelled: boolean }>;
}
