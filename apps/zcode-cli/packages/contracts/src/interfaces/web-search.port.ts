import type { WebSearchParams, WebSearchResult } from "@zcode/shared";

/**
 * 独立托管联网搜索端口（CLI Core 通过此窄契约访问 Host IWebSearchService，不依赖 HTTP 细节）。
 * 仅服务原生 ZCode 引擎；Antigravity 继续走自带 search_web。
 */
export interface WebSearchPort {
  search(input: WebSearchParams, options?: { signal?: AbortSignal }): Promise<WebSearchResult>;
}
