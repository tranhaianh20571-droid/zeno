import { randomUUID } from "node:crypto";
import type { WebSearchPort } from "@zcode/contracts";
import {
  zcodeProtocolMethods,
  zcodeWebSearchResultSchema,
  type WebSearchParams,
} from "@zcode/shared";
import type { ZCodeProtocolAgentServerContext } from "./server-types.js";

const WEB_SEARCH_TIMEOUT_MS = 35_000;

/**
 * 托管联网搜索反向 RPC broker：把原生 WebSearch 优先转发到 Host `interaction/webSearch`；
 * Host 返回 `handled: false, fallbackToNative: true` 时回退到模型供应商原生 web_search。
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
  };
}
