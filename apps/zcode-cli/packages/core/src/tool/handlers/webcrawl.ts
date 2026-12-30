// ============================================================
// WebCrawl Tool Handler (auto-approved; cloud map / batch_extract / bounded crawl)
// ============================================================

import {
  CoreErrorType,
  WEBCRAWL_TOOL_CONTRACT,
  WEBCRAWL_TOOL_NAME,
  WebCrawlInputJsonSchema,
  WebCrawlInputSchema,
  WebCrawlOutputJsonSchema,
  WebCrawlOutputSchema,
  createCoreError,
  type WebCrawlInput,
  type WebCrawlOutput,
} from "@zcode/contracts";
import { formatWebCrawlModelText } from "@zcode/shared";
import type { ToolEntry, ToolHandler } from "../types.js";

const WEBCRAWL_DESCRIPTION = [
  "Discover site URLs or extract multiple web pages via configured cloud providers (Firecrawl / Tavily; `batch_extract` also falls back to DeepSeek / AnySearch).",
  "",
  "- Prefer `action: 'map'` first to discover URLs without pulling page bodies, then call `batch_extract` (<=10 URLs) or bounded `crawl`.",
  "- `crawl` defaults to `limit=10` (cap 25), `maxDepth=1` (cap 2), `maxBreadth=10` (Tavily, cap 25), `onlyMainContent=true` (pass false if body content looks missing).",
  "- Full markdown pages are saved under the app data directory (`cli/artifacts/`); this response returns a bounded summary (<=24 KB). Use Read/Grep on saved files for full details.",
  "- For a single known URL, use `WebFetch` instead.",
].join("\n");

const webCrawlHandler: ToolHandler<WebCrawlInput, WebCrawlOutput> = async (input, context) => {
  const parsed = WebCrawlInputSchema.parse(input);
  const startedAt = Date.now();
  const port = context.webSearchPort?.crawl;
  if (!port) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "WebCrawl is unavailable because the host web search/crawl port is not configured",
      {
        context: { toolCallId: context.toolCallId, toolName: WEBCRAWL_TOOL_NAME },
        recoverable: true,
      },
    );
  }
  const result = await port(
    {
      sessionId: context.sessionId,
      action: parsed.action,
      ...(parsed.url ? { url: parsed.url } : {}),
      ...(parsed.urls ? { urls: parsed.urls } : {}),
      ...(parsed.instructions ? { instructions: parsed.instructions } : {}),
      ...(parsed.includePaths ? { includePaths: parsed.includePaths } : {}),
      ...(parsed.excludePaths ? { excludePaths: parsed.excludePaths } : {}),
      ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      ...(parsed.maxDepth !== undefined ? { maxDepth: parsed.maxDepth } : {}),
      ...(parsed.maxBreadth !== undefined ? { maxBreadth: parsed.maxBreadth } : {}),
      onlyMainContent: parsed.onlyMainContent !== false,
    },
    { signal: context.abortSignal },
  );
  const summary = formatWebCrawlModelText(result);
  return {
    handled: result.handled,
    action: result.action,
    ...(result.provider ? { provider: result.provider } : {}),
    ...(result.artifactDir ? { artifactDir: result.artifactDir } : {}),
    ...(result.links ? { links: result.links } : {}),
    ...(result.pages ? { pages: result.pages } : {}),
    ...(result.failedCount !== undefined ? { failedCount: result.failedCount } : {}),
    ...(result.cancelled ? { cancelled: true } : {}),
    ...(result.partial ? { partial: true } : {}),
    summary,
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(result.error ? { error: result.error } : {}),
  };
};

export const webCrawlToolEntry: ToolEntry = {
  ...WEBCRAWL_TOOL_CONTRACT,
  metadata: {
    name: WEBCRAWL_TOOL_NAME,
    searchHint: "map a site or crawl/batch-extract multiple URLs",
    description: WEBCRAWL_DESCRIPTION,
    // 修复 v4.4.0 误弹审批：permission/service.ts 仅对 readOnly:true && !destructive && !needsApproval 自动放行；
    // WebCrawl 不改动用户工作区（仅写应用数据目录 cli/artifacts 缓存），严格只读 /side 白名单仍排除 WebCrawl。
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 120_000,
    maxOutputBytes: 24_000,
    sideEffectScope: "network",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: webCrawlHandler as ToolHandler,
  formatModelContent: (output) => {
    if (output && typeof output === "object" && typeof (output as WebCrawlOutput).summary === "string") {
      return (output as WebCrawlOutput).summary;
    }
    return typeof output === "string" ? output : JSON.stringify(output);
  },
  inputSchema: WebCrawlInputJsonSchema,
  outputSchema: WebCrawlOutputJsonSchema,
  runtimeInputSchema: WebCrawlInputSchema,
  runtimeOutputSchema: WebCrawlOutputSchema,
};
