import { randomUUID } from "node:crypto";
import type { WebSearchPort } from "@zcode/contracts";
import {
  zcodeProtocolMethods,
  zcodeWebCrawlResultSchema,
  zcodeWebFetchFallbackResultSchema,
  zcodeWebFetchSummarizeResultSchema,
  zcodeWebSearchResultSchema,
  type WebCrawlParams,
  type WebFetchFallbackParams,
  type WebFetchSummarizeParams,
  type WebSearchParams,
} from "@zcode/shared";
import { z } from "zod";
import type { ZCodeProtocolAgentServerContext } from "./server-types.js";

const WEB_SEARCH_TIMEOUT_MS = 35_000;
const WEB_FETCH_FALLBACK_TIMEOUT_MS = 45_000;
const WEB_FETCH_SUMMARIZE_TIMEOUT_MS = 25_000;
const WEB_CRAWL_TIMEOUT_MS = 115_000;
const CANCEL_RESULT_SCHEMA = z.object({ cancelled: z.boolean() }).strict();

/**
 * 托管联网搜索 / 单页抓取兜底 / 多页爬虫反向 RPC broker。
 * 统一经由 Host `IWebSearchService` 执行，CLI 不持有任何 API Key。
 */
export function createProtocolWebSearchBroker(
  context: ZCodeProtocolAgentServerContext,
): WebSearchPort {
  return {
    async search(input, options) {
      const params: WebSearchParams = {
        ...input,
        requestId: input.requestId ?? randomUUID(),
      };
      return await context.requestClient(
        zcodeProtocolMethods.interactionWebSearch,
        params,
        zcodeWebSearchResultSchema,
        {
          ...(options?.signal ? { signal: options.signal } : {}),
          timeoutMs: WEB_SEARCH_TIMEOUT_MS,
        },
      );
    },

    async fetchFallback(input, options) {
      const params: WebFetchFallbackParams = {
        ...input,
        requestId: input.requestId ?? randomUUID(),
      };
      return await context.requestClient(
        zcodeProtocolMethods.interactionWebFetchFallback,
        params,
        zcodeWebFetchFallbackResultSchema,
        {
          ...(options?.signal ? { signal: options.signal } : {}),
          timeoutMs: WEB_FETCH_FALLBACK_TIMEOUT_MS,
        },
      );
    },

    async summarizeWebFetch(input, options) {
      const params: WebFetchSummarizeParams = {
        ...input,
        requestId: input.requestId ?? randomUUID(),
      };
      return await context.requestClient(
        zcodeProtocolMethods.interactionWebFetchSummarize,
        params,
        zcodeWebFetchSummarizeResultSchema,
        {
          ...(options?.signal ? { signal: options.signal } : {}),
          timeoutMs: WEB_FETCH_SUMMARIZE_TIMEOUT_MS,
        },
      );
    },

    async crawl(input, options) {
      const requestId = input.requestId ?? randomUUID();
      const params: WebCrawlParams = {
        ...input,
        requestId,
      };
      const onAbort = () => {
        // 中止时通知 Host 取消 Firecrawl 云端任务，避免后台继续消耗 credits。
        void context
          .requestClient(
            zcodeProtocolMethods.interactionWebCrawlCancel,
            { requestId },
            CANCEL_RESULT_SCHEMA,
            { timeoutMs: 5_000 },
          )
          .catch(() => undefined);
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await context.requestClient(
          zcodeProtocolMethods.interactionWebCrawl,
          params,
          zcodeWebCrawlResultSchema,
          {
            ...(options?.signal ? { signal: options.signal } : {}),
            timeoutMs: WEB_CRAWL_TIMEOUT_MS,
          },
        );
      } finally {
        options?.signal?.removeEventListener("abort", onAbort);
      }
    },

    async cancelCrawl(input) {
      return await context.requestClient(
        zcodeProtocolMethods.interactionWebCrawlCancel,
        input,
        CANCEL_RESULT_SCHEMA,
        { timeoutMs: 5_000 },
      );
    },
  };
}
