import {
  formatWebCrawlModelText,
  type WebCrawlAction,
  type WebSearchImageRegion,
  type WebSearchQueryMode,
} from "@zcode/shared";
import {
  asRecord,
  clampInteger,
  readTrimmedString,
  ZCODE_IMAGE_SEARCH_TOOL,
  ZCODE_WEB_CRAWL_TOOL,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";

function readStringArray(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim())
    .slice(0, max);
  return out.length > 0 ? out : undefined;
}

function readRegion(value: unknown): WebSearchImageRegion | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const { x_min, y_min, x_max, y_max } = rec;
  if (
    typeof x_min === "number" &&
    typeof y_min === "number" &&
    typeof x_max === "number" &&
    typeof y_max === "number" &&
    x_min >= 0 &&
    y_min >= 0 &&
    x_max <= 1 &&
    y_max <= 1 &&
    x_max > x_min &&
    y_max > y_min
  ) {
    return { x_min, y_min, x_max, y_max };
  }
  return undefined;
}

export function buildZcodeHostWebCrawlTool(context: ZcodeHostRuntimeContext): ToolDefinition {
  return {
    name: ZCODE_WEB_CRAWL_TOOL,
    description: [
      "Discover site URLs or extract multiple web pages via configured cloud providers (Firecrawl / Tavily; `batch_extract` also falls back to DeepSeek / AnySearch).",
      "Does not replace native `read_url_content` for a single known URL.",
      "Prefer `action: 'map'` first, then `batch_extract` (<=10 URLs) or bounded `crawl` (`limit` default 10/cap 25, `maxDepth` default 1/cap 2, `onlyMainContent` default true).",
      "Full markdown pages are saved under the app data directory (`cli/artifacts/`); returns a bounded summary (<=24 KB). Use Read/Grep for full details.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["map", "batch_extract", "crawl"] },
        url: { type: "string", description: "Starting URL for map/crawl" },
        urls: {
          type: "array",
          items: { type: "string" },
          maxItems: 10,
          description: "Explicit URLs for batch_extract (max 10)",
        },
        instructions: { type: "string" },
        includePaths: { type: "array", items: { type: "string" } },
        excludePaths: { type: "array", items: { type: "string" } },
        limit: { type: "number" },
        maxDepth: { type: "number" },
        maxBreadth: { type: "number" },
        onlyMainContent: { type: "boolean" },
      },
      required: ["action"],
    },
    maxResponseBytes: 26_000,
    async execute(args, callContext) {
      const crawl = context.webSearchPort?.crawl;
      if (!crawl) {
        return {
          text: "WebCrawl is unavailable because the host web search/crawl port is not configured.",
          isError: true,
        };
      }
      const actionRaw = readTrimmedString(args.action);
      if (actionRaw !== "map" && actionRaw !== "batch_extract" && actionRaw !== "crawl") {
        return { text: "action must be one of map, batch_extract, or crawl.", isError: true };
      }
      const action: WebCrawlAction = actionRaw;
      const url = readTrimmedString(args.url);
      const urls = readStringArray(args.urls, 10);
      if (action === "batch_extract" ? !urls?.length : !url) {
        return {
          text:
            action === "batch_extract"
              ? "urls is required for batch_extract."
              : "url is required for map/crawl.",
          isError: true,
        };
      }
      const res = await crawl(
        {
          sessionId: context.sessionId,
          action,
          ...(url ? { url } : {}),
          ...(urls ? { urls } : {}),
          ...(readTrimmedString(args.instructions)
            ? { instructions: readTrimmedString(args.instructions) }
            : {}),
          ...(readStringArray(args.includePaths, 20)
            ? { includePaths: readStringArray(args.includePaths, 20) }
            : {}),
          ...(readStringArray(args.excludePaths, 20)
            ? { excludePaths: readStringArray(args.excludePaths, 20) }
            : {}),
          ...(args.limit !== undefined
            ? {
                limit: clampInteger(
                  args.limit,
                  1,
                  action === "map" ? 100 : 25,
                  action === "map" ? 50 : 10,
                ),
              }
            : {}),
          ...(args.maxDepth !== undefined
            ? { maxDepth: clampInteger(args.maxDepth, 0, 2, 1) }
            : {}),
          ...(args.maxBreadth !== undefined
            ? { maxBreadth: clampInteger(args.maxBreadth, 1, 25, 10) }
            : {}),
          onlyMainContent: args.onlyMainContent !== false,
        },
        { signal: callContext?.signal },
      );
      return {
        text: formatWebCrawlModelText(res),
        payload: res,
        isError: Boolean(res.error && !res.pages?.length && !res.links?.length),
        maxResponseBytes: 26_000,
      };
    },
  };
}

export function buildZcodeHostImageSearchTool(context: ZcodeHostRuntimeContext): ToolDefinition {
  return {
    name: ZCODE_IMAGE_SEARCH_TOOL,
    description: [
      "Search for images (`text_to_image`) or perform reverse image search (`image_to_image` with `image.url` or `image.filePath` and optional normalized `region`).",
      "Keep using native `search_web` for standard text web search.",
      "If `image_to_image` returns `suggestedFallback: vision_then_text_search`, inspect the image directly, retry with `text_to_image` or `search_web`, and state that it is a semantic match rather than exact reverse-image search.",
      "Prefer `imageUrl` and `sourceUrl` over temporary preview URLs.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        mode: {
          type: "string",
          enum: ["text_to_image", "image_to_image"],
          description: "text_to_image (default) or image_to_image",
        },
        query: { type: "string" },
        image: {
          type: "object",
          additionalProperties: false,
          properties: {
            url: { type: "string" },
            filePath: { type: "string" },
          },
        },
        region: {
          type: "object",
          additionalProperties: false,
          properties: {
            x_min: { type: "number" },
            y_min: { type: "number" },
            x_max: { type: "number" },
            y_max: { type: "number" },
          },
          required: ["x_min", "y_min", "x_max", "y_max"],
        },
        maxResults: { type: "number" },
      },
    },
    maxResponseBytes: 22_000,
    async execute(args, callContext) {
      const search = context.webSearchPort?.search;
      if (!search) {
        return {
          text: "Image search is unavailable because the host web search port is not configured.",
          isError: true,
        };
      }
      const modeRaw = readTrimmedString(args.mode);
      const mode: WebSearchQueryMode =
        modeRaw === "image_to_image" ? "image_to_image" : "text_to_image";
      const query = readTrimmedString(args.query);
      const imgRec = asRecord(args.image);
      const imgUrl = readTrimmedString(imgRec?.url);
      const imgFilePath = readTrimmedString(imgRec?.filePath);
      const region = readRegion(args.region);
      if (mode === "image_to_image" && !imgUrl && !imgFilePath) {
        return { text: "image.url or image.filePath is required for image_to_image.", isError: true };
      }
      if (mode === "text_to_image" && !query) {
        return { text: "query is required for text_to_image.", isError: true };
      }
      const res = await search(
        {
          sessionId: context.sessionId,
          mode,
          ...(query ? { query } : {}),
          ...(imgUrl || imgFilePath
            ? {
                image: {
                  ...(imgUrl ? { url: imgUrl } : {}),
                  ...(imgFilePath ? { filePath: imgFilePath } : {}),
                },
              }
            : {}),
          ...(region ? { region } : {}),
          maxResults: clampInteger(args.maxResults, 1, 20, 8),
        },
        { signal: callContext?.signal },
      );
      if (res.suggestedFallback) {
        return {
          text: res.error || "No exact reverse-image provider configured; inspect image and retry with text_to_image or search_web.",
          payload: res,
          maxResponseBytes: 22_000,
        };
      }
      if (res.error && !res.images?.length && !res.results.length) {
        return { text: res.error, isError: true, payload: res };
      }
      const lines: string[] = [];
      if (res.images?.length) {
        lines.push(`Found ${res.images.length} image(s) via ${res.provider ?? "external"} (${res.matchMode ?? mode}):`);
        for (const img of res.images.slice(0, 10)) {
          const title = img.title || img.description || img.imageUrl;
          const source = img.sourceUrl ? ` (source: ${img.sourceUrl})` : "";
          lines.push(`- ${title}: ${img.imageUrl}${source}`);
        }
      } else {
        lines.push("No images returned.");
      }
      if (res.results.length > 0) {
        lines.push("", "Sources:");
        for (const item of res.results.slice(0, 8)) {
          lines.push(`- [${item.title}](${item.url})`);
        }
      }
      return {
        text: lines.join("\n"),
        payload: res,
        maxResponseBytes: 22_000,
      };
    },
  };
}

export function buildZcodeHostWebTools(context: ZcodeHostRuntimeContext): ToolDefinition[] {
  return [buildZcodeHostWebCrawlTool(context), buildZcodeHostImageSearchTool(context)];
}
