// ============================================================
// WebSearch Tool
// ============================================================

import {
  CoreErrorType,
  WEBSEARCH_PROVIDER_NATIVE_SPEC,
  WEBSEARCH_TOOL_CONTRACT,
  WEB_SEARCH_BUDGET_EXHAUSTED_ERROR_CODE,
  WebSearchInputJsonSchema,
  WebSearchInputSchema,
  WebSearchOutputJsonSchema,
  WebSearchOutputSchema,
  createCoreError,
  runWithModelInvocationContext,
  toWebSearchProviderNativeArgs,
  type ModelStreamEvent,
  type ModelTextResult,
  type ModelToolCall,
  type ModelUsage,
  type ModelToolContract,
  type WebSearchInput,
  type WebSearchOutput,
} from "@zcode/contracts";
import type {
  ToolEntry,
  ToolHandler,
  ToolHandlerFailure,
  ToolInputValidationResult,
} from "../types.js";
import { auxiliaryModelOptions } from "../../model/auxiliary-model-options.js";
import { buildWebSearchOutput, formatWebSearchModelContent } from "./websearch-results.js";
import { webSearchTraceFromContext } from "./websearch-support.js";

const WEBSEARCH_TOOL_NAME = "WebSearch";
const PROVIDER_WEBSEARCH_TOOL_NAME = "web_search";
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_USES = 8;
const WEBSEARCH_DOMAIN_FILTER_CONFLICT_ERROR_CODE = 2;

// 静态短句描述（逐字节稳定保缓存，不拼入动态密钥/冷却状态）：
const WEBSEARCH_PROVIDER_DESCRIPTION = [
  "Search the web for text or images. Returns result blocks with titles, URLs, and relevant snippets. Supports `mode`: `text` (default), `text_to_image`, or `image_to_image` (with `image.url` or `image.filePath` and optional normalized `region`).",
  "",
  "- The current month is (provided in the conversation below) — use this when searching for recent information.",
  "- `allowed_domains` / `blocked_domains` filter results (mutually exclusive).",
  "- `search_depth`: `basic` (default) or `advanced` (skips providers without depth support and fetches deeper content; higher cost).",
  "- For full-page content or multiple pages, use `WebFetch` / `WebCrawl` instead of repeating `advanced` searches.",
  "- For `image_to_image`, if the response returns `suggestedFallback: vision_then_text_search`, inspect the image yourself, retry with `text_to_image` or `text`, and state that it is a semantic match rather than exact reverse-image search.",
  "- Prefer `imageUrl` and `sourceUrl` over temporary preview URLs when citing images.",
  '- After answering from results, end with a "Sources:" list of the URLs you used as markdown links.',
].join("\n");

const webSearchHandler: ToolHandler<WebSearchInput, WebSearchOutput | ToolHandlerFailure> = async (
  input,
  context,
) => {
  const invalid = validateWebSearchInput(input);
  if (!invalid.result) return invalid;
  const startedAt = Date.now();
  const model = context.model;
  const queryLabel = input.query?.trim() || (input.mode === "image_to_image" ? "[image search]" : "");

  // 独立托管联网搜索（Tavily / DeepSeek / Firecrawl / AnySearch 共享密钥池 + 四组优先级 + 冷却熔断）。
  if (context.webSearchPort) {
    const budgetCheck = context.webSearchBudget?.charge();
    if (budgetCheck?.kind === "exhausted") {
      return {
        result: false,
        errorCode: WEB_SEARCH_BUDGET_EXHAUSTED_ERROR_CODE,
        message: budgetCheck.message,
      } satisfies ToolHandlerFailure;
    }
    const managed = await context.webSearchPort.search(
      {
        sessionId: context.sessionId,
        ...(input.query?.trim() ? { query: input.query.trim() } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.image ? { image: input.image } : {}),
        ...(input.region ? { region: input.region } : {}),
        ...(input.include_images !== undefined ? { includeImages: input.include_images } : {}),
        ...(input.search_depth ? { searchDepth: input.search_depth } : {}),
        ...(input.allowed_domains?.length ? { allowedDomains: input.allowed_domains } : {}),
        ...(input.blocked_domains?.length ? { blockedDomains: input.blocked_domains } : {}),
      },
      { signal: context.abortSignal },
    );
    if (managed.suggestedFallback) {
      return {
        query: queryLabel,
        results: [],
        sources: [],
        suggestedFallback: managed.suggestedFallback,
        summary: managed.error,
        durationMs: Date.now() - startedAt,
        webSearchRequests: 0,
      };
    }
    if (managed.handled) {
      if (managed.error && managed.results.length === 0 && !managed.images?.length) {
        throw createCoreError(CoreErrorType.ModelError, managed.error, {
          context: { toolCallId: context.toolCallId, toolName: WEBSEARCH_TOOL_NAME },
          recoverable: true,
        });
      }
      const snippetLines = managed.results.map((item, idx) => {
        const meta = [
          item.publishedDate ? item.publishedDate : null,
          item.score !== undefined ? `score=${item.score.toFixed(2)}` : null,
        ]
          .filter(Boolean)
          .join(", ");
        const header = `${idx + 1}. ${item.title}${meta ? ` (${meta})` : ""}`;
        const body = (item.content || item.snippet || "").trim().slice(0, managed.snippetChars ?? 1200);
        return body ? `${header}\n   ${item.url}\n   ${body}` : `${header}\n   ${item.url}`;
      });
      const depthFallbackNote =
        input.search_depth === "advanced" && managed.searchDepthApplied === "basic"
          ? "(Note: no depth-capable provider was available; fell back to standard depth.)"
          : null;
      const summary = [managed.summary?.trim(), depthFallbackNote, ...snippetLines]
        .filter(Boolean)
        .join("\n\n");
      return {
        query: queryLabel,
        results: managed.results.map((item) => ({
          url: item.url,
          title: item.title,
          ...(item.publishedDate ? { pageAge: item.publishedDate } : {}),
        })),
        sources: managed.results.map((item) => ({
          url: item.url,
          title: item.title,
        })),
        ...(managed.images?.length ? { images: managed.images } : {}),
        ...(managed.matchMode ? { matchMode: managed.matchMode } : {}),
        ...(summary ? { summary } : {}),
        durationMs: Date.now() - startedAt,
        webSearchRequests: 1,
      };
    }
  }

  if (input.mode === "image_to_image") {
    return {
      query: queryLabel,
      results: [],
      sources: [],
      suggestedFallback: "vision_then_text_search",
      summary:
        "No available DeepSeek visual reverse-image search channel is configured. Inspect the image directly and retry with mode='text_to_image' or 'text', noting it is a semantic match rather than exact reverse-image search.",
      durationMs: Date.now() - startedAt,
      webSearchRequests: 0,
    };
  }

  if (!model) {
    throw createCoreError(CoreErrorType.ConfigurationError, "Model is required for WebSearch", {
      context: { toolCallId: context.toolCallId, toolName: WEBSEARCH_TOOL_NAME },
      recoverable: false,
    });
  }

  if (!model.properties.supportsNativeWebSearch) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Current model does not support native WebSearch",
      {
        context: { toolCallId: context.toolCallId, toolName: WEBSEARCH_TOOL_NAME },
        recoverable: true,
      },
    );
  }

  if (!context.webSearchPort) {
    const charge = context.webSearchBudget?.charge();
    if (charge?.kind === "exhausted") {
      return {
        result: false,
        errorCode: WEB_SEARCH_BUDGET_EXHAUSTED_ERROR_CODE,
        message: charge.message,
      } satisfies ToolHandlerFailure;
    }
  }

  const request: Parameters<typeof model.streamText>[0] = {
    messages: [
      {
        role: "system",
        content: "You are an assistant for performing a web search tool use.",
      },
      {
        role: "user",
        content: `Perform a web search for the query: ${queryLabel}`,
      },
    ],
    tools: [createProviderNativeWebSearchContract(input)],
    options: {
      ...auxiliaryModelOptions(model),
      maxOutputTokens: Math.min(4096, model.optionSpecs.maxOutputTokens.max),
    },
    abortSignal: context.abortSignal,
  };

  const result = await collectWebSearchStreamResult({
    events: runWithModelInvocationContext(
      {
        metadata: {
          traceId: context.traceId,
          sessionId: context.sessionId,
          turnId: context.turnId,
          toolCallId: context.toolCallId,
          toolName: WEBSEARCH_TOOL_NAME,
          querySource: "web_search_tool",
        },
        modelCall: { operation: "web_search" },
        traceContext: webSearchTraceFromContext(context),
      },
      () => model.streamText(request),
    ),
  });

  return buildWebSearchOutput(input, result, startedAt);
};

function validateWebSearchInput(input: unknown): ToolInputValidationResult {
  const data = (input ?? {}) as {
    query?: unknown;
    mode?: unknown;
    image?: { url?: unknown; filePath?: unknown };
    allowed_domains?: unknown;
    blocked_domains?: unknown;
  };
  if (
    Array.isArray(data.allowed_domains) &&
    Array.isArray(data.blocked_domains) &&
    data.allowed_domains.length > 0 &&
    data.blocked_domains.length > 0
  ) {
    return {
      result: false,
      errorCode: WEBSEARCH_DOMAIN_FILTER_CONFLICT_ERROR_CODE,
      message: "Error: Cannot specify both allowed_domains and blocked_domains in the same request",
    };
  }
  if (data.mode === "image_to_image") {
    const hasImg = Boolean(
      (typeof data.image?.url === "string" && data.image.url.trim()) ||
        (typeof data.image?.filePath === "string" && data.image.filePath.trim()),
    );
    if (!hasImg) {
      return {
        result: false,
        errorCode: 3,
        message: "Error: mode='image_to_image' requires image.url or image.filePath",
      };
    }
  } else if (typeof data.query !== "string" || !data.query.trim()) {
    return {
      result: false,
      errorCode: 3,
      message: "Error: query is required for text and text_to_image modes",
    };
  }
  return { result: true };
}

export const webSearchToolEntry: ToolEntry = {
  ...WEBSEARCH_TOOL_CONTRACT,
  providerNative: undefined,
  metadata: {
    name: WEBSEARCH_TOOL_NAME,
    searchHint: "search the web for text or images",
    description: WEBSEARCH_PROVIDER_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxOutputBytes: 32_000,
    sideEffectScope: "network",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: webSearchHandler as ToolHandler,
  validateInput: validateWebSearchInput,
  formatModelContent: formatWebSearchModelContent,
  inputSchema: WebSearchInputJsonSchema,
  outputSchema: WebSearchOutputJsonSchema,
  runtimeInputSchema: WebSearchInputSchema,
  runtimeOutputSchema: WebSearchOutputSchema,
};

function createProviderNativeWebSearchContract(input: WebSearchInput): ModelToolContract {
  return {
    name: PROVIDER_WEBSEARCH_TOOL_NAME,
    capability: "web_search",
    description: "Provider-native web search used internally by the WebSearch tool",
    executionMode: "providerNative",
    providerNative: {
      ...WEBSEARCH_PROVIDER_NATIVE_SPEC,
      args: toWebSearchProviderNativeArgs(input, {
        maxUses: DEFAULT_MAX_USES,
      }),
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
      },
      required: ["query"],
    },
    outputSchema: { type: "object" },
  };
}

async function collectWebSearchStreamResult(input: {
  events: AsyncIterable<ModelStreamEvent>;
}): Promise<ModelTextResult> {
  let text = "";
  let finishReason = "unknown";
  let providerMetadata: Record<string, unknown> | undefined;
  let usage: ModelUsage = {};
  const toolCalls: ModelToolCall[] = [];

  for await (const event of input.events) {
    switch (event.type) {
      case "text_delta":
        text += event.text;
        break;
      case "tool_call":
        toolCalls.push(event.toolCall);
        break;
      case "finish":
        finishReason = event.finishReason;
        usage = event.usage;
        providerMetadata = event.providerMetadata;
        break;
      case "error":
        throw normalizeStreamError(event.error);
    }
  }

  return {
    finishReason,
    providerMetadata,
    text,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    usage,
  };
}

function normalizeStreamError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return createCoreError(CoreErrorType.ModelError, "WebSearch stream failed", {
    context: { error },
    recoverable: true,
  });
}
