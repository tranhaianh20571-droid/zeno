// ============================================================
// WebFetch Tool Handler (auto-approved; local direct fetch + cloud fallback)
// ============================================================

import { STATUS_CODES } from "node:http";
import {
  WebFetchInputJsonSchema,
  WebFetchInputSchema,
  WebFetchOutputJsonSchema,
  WebFetchOutputSchema,
  type WebFetchInput,
  type WebFetchOutput,
} from "@zcode/contracts";
import type { ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";
import {
  clearWebFetchCacheForTests as clearWebFetchContentCacheForTests,
  getWebFetchCache,
  putWebFetchCache,
} from "./webfetch-cache.js";
import {
  DEFAULT_WEBFETCH_TIMEOUT_MS,
  MAX_WEBFETCH_MODEL_BYTES,
  WEBFETCH_TOOL_NAME,
} from "./webfetch-constants.js";
import { fetchAndExtractContent } from "./webfetch-network.js";
import { processFetchedContent } from "./webfetch-processing.js";
import type {
  FetchAndExtractContentResult,
  HttpErrorFetchContent,
  RedirectFetchContent,
} from "./webfetch-types.js";
import { isWebFetchPreapprovedUrl } from "../webfetch-preapproved.js";
import { normalizeWebFetchUrl } from "./webfetch-url.js";

export function clearWebFetchCacheForTests(): void {
  clearWebFetchContentCacheForTests();
}

const WEBFETCH_DESCRIPTION = [
  "Fetches a single known URL and converts the page to markdown. Returns markdown directly for pages <= 24 KB; larger pages are saved to `cli/artifacts/` and summarized (20s timeout, falling back to a 24 KB preview).",
  "",
  "- Tries direct HTTP fetch first; falls back to configured cloud extraction (Firecrawl / Tavily / DeepSeek / AnySearch) on HTTP errors, blocks, or empty JS-shell pages.",
  "- For unknown subpages or multi-page docs, use `WebCrawl` (`map` / `batch_extract` / `crawl`) instead.",
  "- Fails on localhost and private/credentialed URLs; responses are cached for 15 minutes per URL.",
  "- `onlyMainContent` defaults to true on cloud fallback; pass false if content appears missing.",
].join("\n");

interface FreshWebFetchContent {
  fetched: FetchAndExtractContentResult;
  preapprovedUrl: boolean;
}

function isLikelyEmptySpaShell(fetched: FetchAndExtractContentResult): boolean {
  if ("type" in fetched) return false;
  const content = fetched.content.trim();
  if (content.length >= 240) return false;
  return (
    content.length < 40 ||
    /enable javascript|you need to enable javascript|__next_data__|loading\.\.\./i.test(content)
  );
}

async function tryCloudFallback(
  parsed: WebFetchInput,
  context: ToolExecutionContext,
): Promise<FetchAndExtractContentResult | null> {
  if (!context.webSearchPort?.fetchFallback) return null;
  try {
    const res = await context.webSearchPort.fetchFallback(
      {
        sessionId: context.sessionId,
        url: parsed.url,
        onlyMainContent: parsed.onlyMainContent !== false,
      },
      { signal: context.abortSignal },
    );
    if (!res.handled || !res.markdown?.trim()) return null;
    const markdown = res.markdown.trim();
    return {
      bytes: Buffer.byteLength(markdown, "utf8"),
      content: markdown,
      contentType: "text/markdown",
      finalUrl: res.finalUrl || parsed.url,
      redirects: [],
      sizeBytes: Buffer.byteLength(markdown, "utf8"),
      status: 200,
      statusText: `OK (cloud fallback: ${res.provider ?? "external"})`,
    };
  } catch {
    return null;
  }
}

export const webFetchHandler: ToolHandler = async (input, context) => {
  const parsed = WebFetchInputSchema.parse(input) as WebFetchInput;
  const startedAt = Date.now();
  const normalizedUrl = normalizeWebFetchUrl(parsed.url);
  const cacheKey = parsed.url;
  const cached = getWebFetchCache(cacheKey);
  let content: FreshWebFetchContent;

  if (cached !== undefined) {
    content = {
      fetched: cached,
      preapprovedUrl: isWebFetchPreapprovedUrl(parsed.url),
    };
  } else {
    try {
      content = await fetchFreshContent({
        context,
        originalUrl: cacheKey,
        url: normalizedUrl,
      });
    } catch (error) {
      // 安全边界：EgressBlocked / 非法 URL / 用户取消绝不转发云端兜底。
      const code = (error as { code?: unknown })?.code;
      if (
        code === "webfetch_egress_blocked" ||
        code === "webfetch_invalid_url" ||
        code === "webfetch_credentials_in_url" ||
        context.abortSignal?.aborted
      ) {
        throw error;
      }
      const fallback = await tryCloudFallback(parsed, context);
      if (!fallback) throw error;
      content = { fetched: fallback, preapprovedUrl: true };
    }

    // 403/HTTP 错误或 JS 空壳页 → 尝试云端 Scrape/Extract 兜底。
    if (
      ("type" in content.fetched && content.fetched.type === "http_error") ||
      isLikelyEmptySpaShell(content.fetched)
    ) {
      const fallback = await tryCloudFallback(parsed, context);
      if (fallback) {
        content = { fetched: fallback, preapprovedUrl: true };
      }
    }
  }

  const fetched = content.fetched;

  if (isTerminalFetchContent(fetched)) {
    return formatTerminalOutput(parsed, fetched, Math.max(0, Date.now() - startedAt));
  }

  if (cached === undefined) {
    putWebFetchCache(cacheKey, fetched);
  }

  const processing = await processFetchedContent(parsed, fetched, context, {
    preapprovedUrl: content.preapprovedUrl,
  });
  const durationMs = Math.max(0, Date.now() - startedAt);

  return {
    url: parsed.url,
    finalUrl: fetched.finalUrl,
    status: fetched.status,
    statusText: httpStatusText(fetched.status, fetched.statusText),
    contentType: fetched.contentType,
    bytes: fetched.bytes,
    durationMs,
    result: processing.result,
    cacheHit: cached !== undefined,
    redirects: fetched.redirects,
    artifactUri: fetched.artifactUri,
    artifactPath: fetched.artifactPath,
    truncated: processing.truncated,
  } satisfies WebFetchOutput;
};

async function fetchFreshContent(options: {
  context: ToolExecutionContext;
  originalUrl: string;
  url: URL;
}): Promise<FreshWebFetchContent> {
  const fetched = await fetchAndExtractContent({
    context: options.context,
    originalUrl: options.originalUrl,
    url: options.url,
  });
  return {
    fetched,
    preapprovedUrl: isWebFetchPreapprovedUrl(options.originalUrl),
  };
}

function formatTerminalOutput(
  input: WebFetchInput,
  fetched: HttpErrorFetchContent | RedirectFetchContent,
  durationMs: number,
): WebFetchOutput {
  if (fetched.type === "redirect") {
    return formatRedirectOutput(input, fetched, durationMs);
  }
  return formatHttpErrorOutput(fetched, durationMs);
}

function formatRedirectOutput(
  input: WebFetchInput,
  redirect: RedirectFetchContent,
  durationMs: number,
): WebFetchOutput {
  const statusText = httpStatusText(redirect.status, redirect.statusText);
  const result = [
    "REDIRECT DETECTED: The URL redirects to a different host.",
    "",
    `Original URL: ${redirect.originalUrl}`,
    `Redirect URL: ${redirect.redirectUrl}`,
    `Status: ${redirect.status} ${statusText}`,
    "",
    "To complete your request, I need to fetch content from the redirected URL. Please use WebFetch again with these parameters:",
    `- url: "${redirect.redirectUrl}"`,
    `- prompt: "${input.prompt}"`,
  ].join("\n");

  return {
    url: input.url,
    finalUrl: redirect.originalUrl,
    status: redirect.status,
    statusText,
    contentType: "text/plain",
    bytes: Buffer.byteLength(result, "utf8"),
    durationMs,
    result,
    cacheHit: false,
    redirects: redirect.redirects,
    truncated: false,
  };
}

function formatHttpErrorOutput(error: HttpErrorFetchContent, durationMs: number): WebFetchOutput {
  const statusText = httpStatusText(error.status, error.statusText);
  const retryAfter = error.retryAfter ? `\nRetry-After: ${error.retryAfter}` : "";
  const result = [
    `The server returned HTTP ${error.status} ${statusText}.${retryAfter}`,
    "",
    "The response body was not retrieved. If this URL requires authentication, use an authenticated tool (e.g. `gh` for GitHub, or an MCP-provided fetch tool) instead of WebFetch.",
  ].join("\n");

  return {
    url: error.originalUrl,
    finalUrl: error.finalUrl,
    status: error.status,
    statusText,
    contentType: "text/plain",
    bytes: 0,
    durationMs,
    result,
    cacheHit: false,
    redirects: error.redirects,
    truncated: false,
  };
}

function httpStatusText(status: number, statusText: string): string {
  return statusText.trim() || STATUS_CODES[status] || "Unknown Status";
}

function isTerminalFetchContent(
  value: FetchAndExtractContentResult,
): value is HttpErrorFetchContent | RedirectFetchContent {
  return "type" in value;
}

export const webFetchToolEntry: ToolEntry = {
  capability:
    "Fetch a public URL, convert readable content to markdown, and answer a prompt from it",
  metadata: {
    name: WEBFETCH_TOOL_NAME,
    searchHint: "fetch and extract content from a URL",
    description: WEBFETCH_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: DEFAULT_WEBFETCH_TIMEOUT_MS,
    maxOutputBytes: MAX_WEBFETCH_MODEL_BYTES,
    sideEffectScope: "network",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: webFetchHandler,
  formatModelContent: formatWebFetchModelContent,
  inputSchema: WebFetchInputJsonSchema,
  outputSchema: WebFetchOutputJsonSchema,
  runtimeInputSchema: WebFetchInputSchema,
  runtimeOutputSchema: WebFetchOutputSchema,
  permission: {
    permission: "webfetch",
    reason: "WebFetch performs an outbound network GET request to the requested public URL",
    riskLevel: "low",
    sideEffectScope: "network",
    needsApproval: false,
    patternSources: ["network"],
    alwaysAllowPatternSources: ["network"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_WEBFETCH_MODEL_BYTES,
    maxModelBytes: MAX_WEBFETCH_MODEL_BYTES,
    strategy: "artifact",
    preview: {
      maxBytes: MAX_WEBFETCH_MODEL_BYTES,
      direction: "head",
    },
    artifact: {
      enabled: true,
      retention: "session",
    },
  },
  timeout: {
    defaultMs: DEFAULT_WEBFETCH_TIMEOUT_MS,
    maxMs: DEFAULT_WEBFETCH_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "WebFetch was cancelled before the page could be processed",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function formatWebFetchModelContent(output: unknown): string {
  if (isWebFetchOutput(output)) {
    return output.result;
  }
  return typeof output === "string" ? output : (JSON.stringify(output) ?? "");
}

function isWebFetchOutput(value: unknown): value is WebFetchOutput {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as WebFetchOutput).result === "string" &&
    typeof (value as WebFetchOutput).finalUrl === "string"
  );
}
