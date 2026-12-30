// ============================================================
// WebCrawl Tool - bounded site map, batch extract, and multi-page crawl
// ============================================================

import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";
import type { ToolContractDeclaration } from "./contract.js";

export const WEBCRAWL_TOOL_NAME = "WebCrawl";

export const WebCrawlInputSchema = z
  .object({
    action: z
      .enum(["map", "batch_extract", "crawl"])
      .describe("map: discover URLs only; batch_extract: extract 1-10 known URLs; crawl: bounded multi-page crawl"),
    url: z.string().url().optional().describe("Starting URL (required for map/crawl)"),
    urls: z.array(z.string().url()).min(1).max(10).optional().describe("Explicit URLs for batch_extract (max 10)"),
    instructions: z.string().max(1000).optional().describe("Optional focus filter / chunk guidance"),
    includePaths: z.array(z.string()).max(20).optional().describe("Optional path patterns to include"),
    excludePaths: z.array(z.string()).max(20).optional().describe("Optional path patterns to exclude"),
    limit: z.number().int().min(1).max(100).optional().describe("Max pages (default 10/cap 25 for crawl; default 50/cap 100 for map)"),
    maxDepth: z.number().int().min(0).max(2).optional().describe("Link depth for crawl/map (default 1, max 2)"),
    maxBreadth: z.number().int().min(1).max(25).optional().describe("Max links per page for Tavily (default 10, max 25)"),
    onlyMainContent: z.boolean().optional().describe("Strip nav/sidebar/footer (default true; pass false if content looks missing)"),
  })
  .strict();

export type WebCrawlInput = z.infer<typeof WebCrawlInputSchema>;

export const WebCrawlInputJsonSchema = toToolJsonSchema(WebCrawlInputSchema);

export const WebCrawlPageSchema = z
  .object({
    url: z.string(),
    title: z.string().optional(),
    chars: z.number().int().nonnegative(),
    preview: z.string(),
    filePath: z.string().optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const WebCrawlOutputSchema = z
  .object({
    handled: z.boolean(),
    action: z.enum(["map", "batch_extract", "crawl"]),
    provider: z.string().optional(),
    artifactDir: z.string().optional(),
    links: z.array(z.string()).optional(),
    pages: z.array(WebCrawlPageSchema).optional(),
    failedCount: z.number().int().nonnegative().optional(),
    cancelled: z.boolean().optional(),
    partial: z.boolean().optional(),
    summary: z.string(),
    durationMs: z.number().nonnegative(),
    error: z.string().optional(),
  })
  .strict();

export type WebCrawlOutput = z.infer<typeof WebCrawlOutputSchema>;

export const WebCrawlOutputJsonSchema = toToolJsonSchema(WebCrawlOutputSchema);

export const WEBCRAWL_TOOL_CONTRACT: ToolContractDeclaration = {
  capability: "web_crawl",
  executionMode: "client",
  inputSchema: WebCrawlInputJsonSchema,
  outputSchema: WebCrawlOutputJsonSchema,
  permission: {
    permission: "webcrawl",
    reason: "WebCrawl performs bounded multi-page web discovery or extraction through configured cloud providers",
    riskLevel: "low",
    sideEffectScope: "network",
    needsApproval: false,
    patternSources: ["toolName", "input", "network"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 24_000,
    maxModelBytes: 24_000,
    strategy: "truncate",
    preview: {
      maxLines: 120,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 120_000,
    maxMs: 150_000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "WebCrawl was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
