// ============================================================
// WebSearch Tool - provider-visible wrapper and internal provider-native schema definitions
// ============================================================

import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";
import type { ProviderNativeToolSpec, ToolContractDeclaration } from "./contract.js";

const DEFAULT_MAX_USES = 8;
const MAX_USES = 8;

const WebSearchImageRegionSchema = z
  .object({
    x_min: z.number().min(0).max(1),
    y_min: z.number().min(0).max(1),
    x_max: z.number().min(0).max(1),
    y_max: z.number().min(0).max(1),
  })
  .strict();

const WebSearchImageInputSchema = z
  .object({
    url: z.string().optional().describe("Public HTTP/HTTPS image URL for image_to_image search"),
    filePath: z
      .string()
      .optional()
      .describe("Local image file path (read transiently by Host; never logged)"),
  })
  .strict();

const WebSearchProviderInputSchema = z
  .object({
    query: z
      .string()
      .min(1)
      .optional()
      .describe("Search query (required for text/text_to_image; optional hint for image_to_image)"),
    mode: z
      .enum(["text", "text_to_image", "image_to_image"])
      .optional()
      .describe("Search mode: text (default), text_to_image, or image_to_image"),
    image: WebSearchImageInputSchema.optional().describe(
      "Query image for mode='image_to_image' (requires url or filePath)",
    ),
    region: WebSearchImageRegionSchema.optional().describe(
      "Optional normalized 0..1 bounding box to crop the query image",
    ),
    include_images: z
      .boolean()
      .optional()
      .describe("When true in text mode, also return matching images when the provider supports it"),
    search_depth: z
      .enum(["basic", "advanced"])
      .optional()
      .describe("Search depth for providers that support it: basic (default, cheaper) or advanced (deeper snippets)"),
    allowed_domains: z
      .array(z.string())
      .optional()
      .describe("Only include search results from these domains"),
    blocked_domains: z
      .array(z.string())
      .optional()
      .describe("Never include search results from these domains"),
  })
  .strict();

// 两种域名不能同时给出：由 WebSearch validateInput 检查（13-websearch.md），不写成 refine。
export const WebSearchInputSchema = WebSearchProviderInputSchema.extend({
  maxUses: z
    .number()
    .int()
    .min(1)
    .max(MAX_USES)
    .optional()
    .describe(
      `Maximum provider-native searches in the internal web_search request, default ${DEFAULT_MAX_USES}`,
    ),
}).strict();

export type WebSearchInput = z.infer<typeof WebSearchInputSchema>;

export const WebSearchInputJsonSchema = toToolJsonSchema(WebSearchProviderInputSchema);

export interface WebSearchProviderNativeArgs extends Record<string, unknown> {
  allowedDomains?: string[];
  blockedDomains?: string[];
  maxUses?: number;
}

export function toWebSearchProviderNativeArgs(
  input: WebSearchInput,
  defaults: { maxUses: number },
): WebSearchProviderNativeArgs {
  return {
    allowedDomains: input.allowed_domains,
    blockedDomains: input.blocked_domains,
    maxUses: input.maxUses ?? defaults.maxUses,
  };
}

export const WebSearchSourceSchema = z
  .object({
    title: z.string().optional(),
    url: z.string().min(1),
  })
  .strict();

export type WebSearchSource = z.infer<typeof WebSearchSourceSchema>;

export const WebSearchResultItemSchema = z
  .object({
    title: z.string().optional(),
    url: z.string().min(1),
    pageAge: z.string().optional(),
  })
  .strict();

export type WebSearchResultItem = z.infer<typeof WebSearchResultItemSchema>;

export const WebSearchImageItemSchema = z
  .object({
    imageUrl: z.string().min(1),
    previewUrl: z.string().optional(),
    sourceUrl: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    provider: z.string().optional(),
  })
  .strict();

export type WebSearchImageItem = z.infer<typeof WebSearchImageItemSchema>;

const WebSearchModelUsageSchema = z
  .object({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    totalTokens: z.number().optional(),
    cacheReadTokens: z.number().optional(),
    cacheWriteTokens: z.number().optional(),
    reasoningTokens: z.number().optional(),
    serverToolUse: z
      .object({
        webSearchRequests: z.number().optional(),
        webFetchRequests: z.number().optional(),
      })
      .optional(),
  })
  .strict();

export const WebSearchOutputSchema = z
  .object({
    query: z.string(),
    results: z.array(WebSearchResultItemSchema),
    sources: z.array(WebSearchSourceSchema),
    images: z.array(WebSearchImageItemSchema).optional(),
    matchMode: z.enum(["text", "text_to_image", "visual_exact"]).optional(),
    suggestedFallback: z.enum(["vision_then_text_search"]).optional(),
    summary: z.string().optional(),
    durationMs: z.number().nonnegative(),
    webSearchRequests: z.number().int().nonnegative().optional(),
    modelUsage: WebSearchModelUsageSchema.optional(),
  })
  .strict();

export type WebSearchOutput = z.infer<typeof WebSearchOutputSchema>;

export const WebSearchOutputJsonSchema = toToolJsonSchema(WebSearchOutputSchema);

export const WEBSEARCH_PROVIDER_NATIVE_SPEC: ProviderNativeToolSpec = {
  kind: "provider_native",
  logicalName: "WebSearch",
  providerToolName: "web_search",
  fallback: "disabled",
};

export const WEBSEARCH_TOOL_CONTRACT: ToolContractDeclaration = {
  capability: "web_search",
  executionMode: "client",
  inputSchema: WebSearchInputJsonSchema,
  outputSchema: WebSearchOutputJsonSchema,
  permission: {
    permission: "websearch",
    reason: "WebSearch performs read-only web or image searches",
    riskLevel: "low",
    sideEffectScope: "network",
    needsApproval: false,
    patternSources: ["toolName", "input", "network"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 24_000,
    maxModelBytes: 32_000,
    strategy: "truncate",
    preview: {
      maxLines: 80,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 60_000,
    maxMs: 120_000,
    allowCallOverride: true,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "WebSearch was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "full",
    recordOutput: "summary",
  },
};
