import type {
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
 * 独立托管联网搜索 Host 服务的唯一接口（Tavily + AnySearch 多 Key 优先级与冷却熔断）。
 * 零新常驻进程、零后台轮询；所有 HTTP 请求复用 Host 统一代理优先级。
 */
export interface IWebSearchService {
  getConfig(): Promise<WebSearchPublicConfig>;
  updateConfig(patch: WebSearchConfigPatch): Promise<WebSearchPublicConfig>;
  search(input: WebSearchParams, options?: { signal?: AbortSignal }): Promise<WebSearchResult>;
  testChannel(input: WebSearchTestParams): Promise<WebSearchTestResult>;
  refreshUsage(channelId?: string): Promise<WebSearchChannelStatus[]>;
  clearCooldown(channelId: string): Promise<WebSearchChannelStatus[]>;
}

export const IWebSearchService = createServiceDescriptor<IWebSearchService>(
  ServiceChannels.WebSearch,
);
