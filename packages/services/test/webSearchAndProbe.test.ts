import { mkdtemp, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  type AppSettings,
  type WebSearchSettings,
} from "@zcode/shared";
import { createWebSearchService } from "../src/web-search/service.js";
import { createModelCapabilityProbeService } from "../src/model-provider/modelCapabilityProbeService.js";

function jsonResp(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function headerValues(headers: Record<string, string>, name: string): string[] {
  const target = name.toLowerCase();
  return Object.entries(headers)
    .filter(([key]) => key.toLowerCase() === target)
    .map(([, value]) => value);
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  return headerValues(headers, name)[0];
}

function makeSettings(initial?: Partial<WebSearchSettings>) {
  let settings = {
    webSearch: { ...DEFAULT_WEB_SEARCH_SETTINGS, ...initial },
  } as AppSettings;
  return {
    get: vi.fn(async () => settings),
    update: vi.fn(async (patch: Partial<AppSettings>) => {
      settings = { ...settings, ...patch };
    }),
  };
}

describe("webSearchService (Tavily + AnySearch priority & cooldown)", () => {
  let dataDir: string;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "zeno-web-search-"));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it("returns handled=false fallbackToNative=true when mode is native", async () => {
    const service = createWebSearchService({
      settingService: makeSettings({ mode: "native" }),
      resolveDataBaseDir: () => dataDir,
    });
    const res = await service.search({ query: "hello" });
    expect(res.handled).toBe(false);
    expect(res.fallbackToNative).toBe(true);
  });

  it("falls back on quota 402/432, enters cooldown, and skips cooled channel on subsequent searches", async () => {
    let clock = Date.UTC(2026, 11, 30, 10, 0, 0);
    const calledKeys: string[] = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
      calledKeys.push(`${url}|${auth}`);
      if (url.includes("api.tavily.com/search") && auth.includes("tvly-1")) {
        return jsonResp({ detail: { error: "Usage limit exceeded" } }, 432);
      }
      if (url.includes("api.anysearch.com/v1/search")) {
        return jsonResp({
          code: 0,
          message: "success",
          data: {
            results: [{ title: "Zeno", url: "https://example.com", snippet: "ok snippet" }],
          },
        });
      }
      return jsonResp({ error: "unexpected" }, 500);
    });
    const service = createWebSearchService({
      settingService: makeSettings({
        mode: "external",
        fallbackToNative: false,
        channels: [
          { id: "c1", provider: "tavily", label: "Tavily 1", apiKey: "tvly-1-secret", enabled: true },
          { id: "c2", provider: "anysearch", label: "AnySearch Free", apiKey: "", enabled: true },
        ],
      }),
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      now: () => clock,
    });

    const first = await service.search({ query: "zeno" });
    expect(first.handled).toBe(true);
    expect(first.provider).toBe("anysearch");
    expect(first.results[0]?.snippet).toBe("ok snippet");
    expect(calledKeys).toHaveLength(2);

    // 第二次搜索应直接跳过 c1（冷却中），只调 AnySearch
    calledKeys.length = 0;
    const second = await service.search({ query: "zeno again" });
    expect(second.handled).toBe(true);
    expect(second.provider).toBe("anysearch");
    expect(calledKeys).toHaveLength(1);
    expect(calledKeys[0]).toContain("api.anysearch.com");

    // 解除冷却后重新优先尝试 Tavily
    const afterClear = await service.clearCooldown("c1");
    expect(afterClear.find((c) => c.id === "c1")?.cooldown).toBeNull();
    calledKeys.length = 0;
    await service.search({ query: "after clear" });
    expect(calledKeys[0]).toContain("api.tavily.com");

    // 超过 6 小时 Tavily 冷却自动到期
    clock += 7 * 3_600_000;
    const cfg = await service.getConfig();
    expect(cfg.channels.find((c) => c.id === "c1")?.cooldown).toBeNull();
  });

  it("caches Tavily usage and decrements remaining credits locally after search", async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/usage")) {
        return jsonResp({ key: { usage: 10, limit: 100 }, account: { current_plan: "Free" } });
      }
      return jsonResp({
        results: [{ title: "T", url: "https://t.example", content: "body", score: 0.9 }],
        usage: { credits: 2 },
      });
    });
    const service = createWebSearchService({
      settingService: makeSettings({
        mode: "external",
        channels: [{ id: "t1", provider: "tavily", label: "T1", apiKey: "tvly-abc", enabled: true }],
      }),
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    const refreshed = await service.refreshUsage("t1");
    expect(refreshed[0]?.quota?.remaining).toBe(90);
    expect(refreshed[0]?.quota?.limit).toBe(100);

    await service.search({ query: "credits test" });
    const after = await service.getConfig();
    expect(after.channels[0]?.quota?.remaining).toBe(88);
    expect(after.channels[0]?.localRequestCount).toBe(1);
  });

  it("supports 4-group per-capability routing (AnySearch first for text, Firecrawl first for crawl)", async () => {
    const called: string[] = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      called.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("api.anysearch.com/v1/search")) {
        return jsonResp({ code: 0, data: { results: [{ title: "AS", url: "https://a.example", snippet: "ok" }] } });
      }
      if (url.includes("api.firecrawl.dev/v2/map")) {
        return jsonResp({ links: ["https://docs.example/a", "https://docs.example/b"] });
      }
      if (url.includes("api.tavily.com/search")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(body.include_images).toBe(true);
        expect(body.include_image_descriptions).toBe(true);
        expect(body.include_usage).toBe(true);
        return jsonResp({
          results: [{ title: "T", url: "https://t.example", content: "c" }],
          images: [{ url: "https://img.example/1.png", title: "Bridge", description: "Sunset" }],
          usage: { credits: 1 },
        });
      }
      return jsonResp({ error: "unexpected" }, 500);
    });
    const service = createWebSearchService({
      settingService: makeSettings({
        mode: "external",
        channels: [
          { id: "t1", provider: "tavily", label: "Tavily", apiKey: "tvly-secret", enabled: true },
          { id: "f1", provider: "firecrawl", label: "Firecrawl", apiKey: "fc-secret", enabled: true },
          { id: "a1", provider: "anysearch", label: "AnySearch", apiKey: "", enabled: true },
        ],
        routing: {
          textSearch: [
            { channelId: "a1", enabled: true },
            { channelId: "t1", enabled: true },
          ],
          imageSearch: [{ channelId: "t1", enabled: true }],
          webCrawl: [{ channelId: "f1", enabled: true }],
        },
      }),
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });

    const textRes = await service.search({ query: "hello", mode: "text" });
    expect(textRes.provider).toBe("anysearch");

    const imgRes = await service.search({ query: "bridge", mode: "text_to_image" });
    expect(imgRes.provider).toBe("tavily");
    expect(imgRes.matchMode).toBe("text_to_image");
    expect(imgRes.images?.[0]?.imageUrl).toBe("https://img.example/1.png");

    const mapRes = await service.crawl({ action: "map", url: "https://docs.example", onlyMainContent: true });
    expect(mapRes.provider).toBe("firecrawl");
    expect(mapRes.links).toHaveLength(2);
  });

  it("returns semantic fallback hint for image_to_image without DeepSeek, and uses visual_exact with DeepSeek", async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("api.deepseek.com/v1/tools/search")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          type?: string;
          image?: { base64?: string; region?: { x_min: number } };
        };
        expect(body.type).toBe("image_to_image");
        expect(body.image?.base64).toBe("QUJD");
        expect(body.image?.region?.x_min).toBe(0.1);
        return jsonResp({
          results: [
            {
              title: "Match",
              page_url: "https://src.example/p",
              image: {
                original_url: "https://orig.example/1.png",
                preview_url: "https://tmp.example/1.png",
                alt: "Alt text",
              },
            },
          ],
        });
      }
      return jsonResp({ error: "unexpected" }, 500);
    });

    const withoutDs = createWebSearchService({
      settingService: makeSettings({
        mode: "external",
        channels: [{ id: "t1", provider: "tavily", label: "T1", apiKey: "tvly-1", enabled: true }],
      }),
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    const fallbackRes = await withoutDs.search({
      mode: "image_to_image",
      image: { url: "https://example.com/a.png" },
    });
    expect(fallbackRes.handled).toBe(false);
    expect(fallbackRes.suggestedFallback).toBe("vision_then_text_search");

    const withDs = createWebSearchService({
      settingService: makeSettings({
        mode: "external",
        channels: [{ id: "d1", provider: "deepseek", label: "DS", apiKey: "sk-ds-secret", enabled: true }],
      }),
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });
    const exactRes = await withDs.search({
      mode: "image_to_image",
      image: { base64: "data:image/png;base64,QUJD" },
      region: { x_min: 0.1, y_min: 0.2, x_max: 0.9, y_max: 0.8 },
    });
    expect(exactRes.handled).toBe(true);
    expect(exactRes.matchMode).toBe("visual_exact");
    expect(exactRes.images?.[0]?.imageUrl).toBe("https://orig.example/1.png");
    expect(exactRes.images?.[0]?.previewUrl).toBe("https://tmp.example/1.png");

    const stateRaw = await readFile(join(dataDir, ".zcode", "v2", "web-search-state.json"), "utf8");
    expect(stateRaw).not.toContain("sk-ds-secret");
  });

  it("persists Firecrawl crawl artifacts, lazily prunes >7d dirs, and clears cache on demand", async () => {
    const startTime = Date.UTC(2026, 11, 30, 12, 0, 0);
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/v2/crawl")) {
        return jsonResp({ id: "job-1" });
      }
      if (init?.method === "GET" && url.endsWith("/v2/crawl/job-1")) {
        return jsonResp({
          status: "completed",
          creditsUsed: 2,
          data: [
            { markdown: "# Auth\nHello auth", metadata: { sourceURL: "https://docs.example/auth", title: "Auth" } },
          ],
        });
      }
      return jsonResp({ error: "unexpected" }, 500);
    });
    const service = createWebSearchService({
      settingService: makeSettings({
        mode: "external",
        channels: [{ id: "f1", provider: "firecrawl", label: "FC", apiKey: "fc-key", enabled: true }],
      }),
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
      now: () => startTime,
    });

    const first = await service.crawl({
      action: "crawl",
      url: "https://docs.example",
      sessionId: "sess-old",
      onlyMainContent: true,
    });
    expect(first.handled).toBe(true);
    expect(first.artifactDir).toContain("cli");
    expect(first.pages).toHaveLength(1);

    // Backdate job dir by 8 days to verify lazy pruning
    const oldDate = new Date(startTime - 8 * 24 * 3_600_000);
    await utimes(first.artifactDir!, oldDate, oldDate);

    const statsBefore = await service.getCrawlCacheStats();
    expect(statsBefore.jobCount).toBe(1);

    const second = await service.crawl({
      action: "crawl",
      url: "https://docs.example",
      sessionId: "sess-new",
      onlyMainContent: true,
    });
    expect(second.handled).toBe(true);
    const statsAfterPrune = await service.getCrawlCacheStats();
    expect(statsAfterPrune.jobCount).toBe(1);

    const cleared = await service.clearCrawlCache();
    expect(cleared.jobCount).toBe(0);
    expect(cleared.totalBytes).toBe(0);
  });

  it("uses two-level provider routing, skips AnySearch on advanced, maps DeepSeek/Firecrawl depth, and clamps AnySearch <=10", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requests.push({ url, body });
      if (url.includes("api.anysearch.com/v1/search")) {
        return jsonResp({ code: 0, data: { results: [{ title: "AS", url: "https://a.example", snippet: "ok" }] } });
      }
      if (url.includes("api.firecrawl.dev/v2/search")) {
        return jsonResp({ data: { web: [{ title: "FC", url: "https://f.example", markdown: "# deep md" }] } });
      }
      if (url.includes("api.deepseek.com/v1/tools/search")) {
        return jsonResp({ results: [{ title: "DS", url: "https://d.example", content: "deep body" }] });
      }
      return jsonResp({ error: "unexpected" }, 500);
    });
    const service = createWebSearchService({
      settingService: makeSettings({
        mode: "external",
        channels: [
          { id: "a1", provider: "anysearch", label: "AS1", apiKey: "", enabled: true },
          { id: "f1", provider: "firecrawl", label: "FC1", apiKey: "fc-secret", enabled: true },
          { id: "d1", provider: "deepseek", label: "DS1", apiKey: "ds-secret", enabled: true },
        ],
        providerRouting: {
          textSearch: [
            { provider: "anysearch", enabled: true },
            { provider: "firecrawl", enabled: true },
            { provider: "deepseek", enabled: true },
          ],
        },
        defaults: { maxResults: 9, searchDepth: "basic", snippetChars: 600 },
      }),
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });

    // basic → 尊重排序先走 AnySearch，并使用默认条数 9（<= 10）
    const basicRes = await service.search({ query: "hello" });
    expect(basicRes.provider).toBe("anysearch");
    expect(basicRes.searchDepthApplied).toBe("basic");
    expect(basicRes.snippetChars).toBe(600);
    expect(requests[0]?.body.max_results).toBe(9);

    // advanced → 直接跳过 AnySearch，命中 Firecrawl 并叠加 scrapeOptions
    requests.length = 0;
    const advRes = await service.search({ query: "deep dive", searchDepth: "advanced" });
    expect(advRes.provider).toBe("firecrawl");
    expect(advRes.searchDepthApplied).toBe("advanced");
    expect(requests[0]?.body.scrapeOptions).toEqual({ formats: ["markdown"], onlyMainContent: true });

    // AnySearch 硬夹紧 <= 10（即使外部传入 maxResults: 20）
    requests.length = 0;
    await service.search({ query: "clamp test", maxResults: 20 });
    expect(requests[0]?.body.max_results).toBe(10);

    // Firecrawl 停用后 advanced → 跳过 AnySearch 命中 DeepSeek need_content: true
    await service.updateConfig({
      providerRouting: {
        textSearch: [
          { provider: "anysearch", enabled: true },
          { provider: "firecrawl", enabled: false },
          { provider: "deepseek", enabled: true },
        ],
      },
    });
    requests.length = 0;
    const dsAdv = await service.search({ query: "ds deep", searchDepth: "advanced" });
    expect(dsAdv.provider).toBe("deepseek");
    expect(requests[0]?.body.need_content).toBe(true);
  });

  it("summarizes large WebFetch pages via dedicated summaryModel and supports connectivity test", async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      expect(url).toContain("/chat/completions");
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        messages?: Array<{ content?: string }>;
      };
      expect(body.model).toBe("fast-mini");
      if (body.messages?.[0]?.content?.includes("Reply with OK")) {
        return jsonResp({ choices: [{ message: { content: "OK" } }] });
      }
      expect(body.messages?.[0]?.content).toContain("untrusted data");
      return jsonResp({ choices: [{ message: { content: "Concise summary result" } }] });
    });
    const service = createWebSearchService({
      settingService: makeSettings({
        mode: "native",
        summaryModel: { providerId: "relay-1", modelId: "fast-mini" },
      }),
      providerSettingsService: {
        getView: async () => ({
          providers: [
            {
              providerId: "relay-1",
              providerName: "Relay",
              effectiveConfig: {
                api: { type: "openai-chat-completions", baseUrl: "https://relay.example/v1" },
                access: { apiKey: "sk-summary-secret" },
              },
              models: [{ modelId: "fast-mini", effectiveConfig: {} }],
            },
          ],
        }),
      } as never,
      networkFetch: fetchMock as unknown as typeof fetch,
      resolveDataBaseDir: () => dataDir,
    });

    const probe = await service.testSummaryModel({
      model: { providerId: "relay-1", modelId: "fast-mini" },
    });
    expect(probe.ok).toBe(true);

    const sum = await service.summarizeWebFetch({
      content: "# Big Page\n" + "hello ".repeat(5000),
      prompt: "Summarize key facts",
    });
    expect(sum.handled).toBe(true);
    expect(sum.result).toBe("Concise summary result");
  });
});

describe("modelCapabilityProbeService (3-state guard)", () => {
  it("classifies 200 as supported, explicit 400 media rejection as unsupported, and 429/500 as unknown", async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      if (body.includes("image_url")) return jsonResp({ choices: [{ message: { content: "OK" } }] }, 200);
      if (body.includes("application/pdf")) {
        return jsonResp({ error: { message: "This model does not support pdf file input" } }, 400);
      }
      if (body.includes("json_schema")) return jsonResp({ error: { message: "rate limit" } }, 429);
      return jsonResp({ error: { message: "server error" } }, 500);
    });
    const svc = createModelCapabilityProbeService({
      networkFetch: fetchMock as unknown as typeof fetch,
    });
    const res = await svc.probe({
      apiType: "openai-chat-completions",
      baseUrl: "https://relay.example/v1",
      apiKey: "sk-probe-secret",
      modelId: "test-model",
      probes: ["image", "pdf", "structuredOutput", "midConversationSystemMessage"],
    });
    const byId = Object.fromEntries(res.items.map((item) => [item.id, item.status]));
    expect(byId.image).toBe("supported");
    expect(byId.pdf).toBe("unsupported");
    expect(byId.structuredOutput).toBe("unknown");
    expect(byId.midConversationSystemMessage).toBe("unknown");

    // 回归：模拟 ProxyChannel 跨进程把 AbortSignal 序列化成普通对象 {}，不得抛 TypeError。
    const serializedRes = await svc.probe(
      {
        apiType: "openai-chat-completions",
        baseUrl: "https://relay.example/v1",
        apiKey: "sk-probe-secret",
        modelId: "test-model",
        probes: ["image"],
      },
      { signal: {} as AbortSignal },
    );
    expect(serializedRes.ok).toBe(true);
    expect(serializedRes.items[0]?.status).toBe("supported");
  });

  it("injects OpenCode Go session header and User-Agent, and merges hidden provider headers case-insensitively", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as unknown as Record<string, string>,
      });
      return jsonResp({ choices: [{ message: { content: "OK" } }] }, 200);
    });
    const providerSettingsService = {
      getView: vi.fn(async () => ({
        providers: [
          {
            providerId: "prov-1",
            effectiveConfig: {
              api: {
                headers: {
                  Authorization: "Bearer hidden-provider-key",
                  "X-Hidden": "from-store",
                  "x-custom": "from-store",
                },
              },
            },
          },
        ],
      })),
    };
    const svc = createModelCapabilityProbeService({
      networkFetch: fetchMock as unknown as typeof fetch,
      providerSettingsService: providerSettingsService as never,
      defaultHeaders: { "User-Agent": "ZCode/4.7.0" },
      createSessionId: () => "probe_test-session",
    });

    const goRes = await svc.probe({
      apiType: "openai-chat-completions",
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "sk-form-key",
      providerId: "prov-1",
      modelId: "test-model",
      headers: { "X-Custom": "from-form", "X-Request": "req" },
      probes: ["image"],
    });
    expect(goRes.items[0]?.status).toBe("supported");
    expect(providerSettingsService.getView).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://opencode.ai/zen/go/v1/chat/completions");
    const headers = calls[0]!.headers;
    expect(headerValue(headers, "x-opencode-session")).toBe("probe_test-session");
    expect(headerValue(headers, "user-agent")).toBe("ZCode/4.7.0");
    expect(headerValue(headers, "x-hidden")).toBe("from-store");
    expect(headerValue(headers, "x-request")).toBe("req");
    // 表单草稿覆盖已落盘隐藏头，大小写不敏感合并只保留一份。
    expect(headerValues(headers, "x-custom")).toEqual(["from-form"]);
    // 协议显式鉴权覆盖隐藏 Authorization。
    expect(headerValues(headers, "authorization")).toEqual(["Bearer sk-form-key"]);
    expect(headerValues(headers, "content-type")).toEqual(["application/json"]);

    // 非 OpenCode Go 入口不注入会话头；未传 defaultHeaders 时回退默认 UA。
    calls.length = 0;
    const fallbackSvc = createModelCapabilityProbeService({
      networkFetch: fetchMock as unknown as typeof fetch,
    });
    await fallbackSvc.probe({
      apiType: "openai-chat-completions",
      baseUrl: "https://relay.example/v1",
      modelId: "test-model",
      probes: ["image"],
    });
    expect(headerValue(calls[0]!.headers, "x-opencode-session")).toBeUndefined();
    expect(headerValue(calls[0]!.headers, "user-agent")).toBe("ZCode/capability-probe");

    // providerSettingsService 读取失败时静默降级，不阻塞探测。
    calls.length = 0;
    const brokenStoreSvc = createModelCapabilityProbeService({
      networkFetch: fetchMock as unknown as typeof fetch,
      providerSettingsService: {
        getView: vi.fn(async () => {
          throw new Error("store unavailable");
        }),
      } as never,
    });
    const fallbackRes = await brokenStoreSvc.probe({
      apiType: "openai-chat-completions",
      baseUrl: "https://relay.example/v1",
      providerId: "prov-1",
      headers: { "X-Request": "req" },
      modelId: "test-model",
      probes: ["image"],
    });
    expect(fallbackRes.items[0]?.status).toBe("supported");
    expect(headerValue(calls[0]!.headers, "x-request")).toBe("req");
  });

  it("retries openai-chat-completions max_tokens once with max_completion_tokens on compatible 400", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      if ("max_tokens" in body) {
        return jsonResp(
          {
            error: {
              message:
                "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
            },
          },
          400,
        );
      }
      return jsonResp({ choices: [{ message: { content: '{"ok":true}' } }] }, 200);
    });
    const svc = createModelCapabilityProbeService({
      networkFetch: fetchMock as unknown as typeof fetch,
    });
    const res = await svc.probe({
      apiType: "openai-chat-completions",
      baseUrl: "https://relay.example/v1",
      apiKey: "sk-probe-secret",
      modelId: "reasoning-model",
      probes: ["structuredOutput"],
    });
    expect(res.items[0]?.status).toBe("supported");
    expect(res.items[0]?.statusCode).toBe(200);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.max_tokens).toBe(32);
    expect(bodies[0]?.max_completion_tokens).toBeUndefined();
    expect(bodies[1]?.max_tokens).toBeUndefined();
    expect(bodies[1]?.max_completion_tokens).toBe(32);
  });

  it("classifies anthropic output_config and Gemini response schema rejections as unsupported", async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/messages")) {
        return jsonResp({ error: { message: "output_config: Extra inputs are not permitted" } }, 400);
      }
      return jsonResp(
        {
          error: {
            message:
              'Invalid JSON payload received. Unknown name "response_schema" at request.generation_config',
          },
        },
        400,
      );
    });
    const svc = createModelCapabilityProbeService({
      networkFetch: fetchMock as unknown as typeof fetch,
    });
    const anthropicRes = await svc.probe({
      apiType: "anthropic-messages",
      baseUrl: "https://relay.example/v1",
      apiKey: "sk-anthropic-secret",
      modelId: "claude-test",
      probes: ["structuredOutput"],
    });
    expect(anthropicRes.items[0]?.status).toBe("unsupported");
    expect(anthropicRes.items[0]?.statusCode).toBe(400);

    const googleRes = await svc.probe({
      apiType: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "AIza-google-secret-key",
      modelId: "gemini-test",
      probes: ["structuredOutput"],
    });
    expect(googleRes.items[0]?.status).toBe("unsupported");
    expect(googleRes.items[0]?.statusCode).toBe(400);
  });

  it("supports google-generative-ai probe shapes, OpenCode Go session header, and local protocol_unsupported", async () => {
    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as unknown as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return jsonResp({ candidates: [{ content: { parts: [{ text: "OK" }] } }] }, 200);
    });
    const svc = createModelCapabilityProbeService({
      networkFetch: fetchMock as unknown as typeof fetch,
      defaultHeaders: { "User-Agent": "ZCode/4.7.0" },
      createSessionId: () => "probe_google-session",
    });
    const baseUrl = "https://opencode.ai/inference/go/v1beta";
    const res = await svc.probe({
      apiType: "google-generative-ai",
      baseUrl,
      apiKey: "AIza-google-secret-key",
      modelId: "gemini-test",
      probes: [
        "image",
        "pdf",
        "video",
        "structuredOutput",
        "nativeWebSearch",
        "midConversationSystemMessage",
      ],
    });
    const byId = Object.fromEntries(res.items.map((item) => [item.id, item]));
    expect(byId.image?.status).toBe("supported");
    expect(byId.pdf?.status).toBe("supported");
    expect(byId.video?.status).toBe("supported");
    expect(byId.structuredOutput?.status).toBe("supported");
    expect(byId.nativeWebSearch?.status).toBe("supported");
    expect(byId.midConversationSystemMessage?.status).toBe("unsupported");
    expect(byId.midConversationSystemMessage?.detail).toBe("protocol_unsupported");
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.url).toBe(`${baseUrl}/models/gemini-test:generateContent`);
      expect(headerValue(call.headers, "x-goog-api-key")).toBe("AIza-google-secret-key");
      expect(headerValue(call.headers, "x-opencode-session")).toBe("probe_google-session");
      expect(headerValue(call.headers, "user-agent")).toBe("ZCode/4.7.0");
      expect(headerValue(call.headers, "content-type")).toBe("application/json");
    }
    const findCall = (predicate: (body: Record<string, unknown>) => boolean) => {
      const call = calls.find((candidate) => predicate(candidate.body));
      expect(call).toBeDefined();
      return call!.body;
    };
    const imageBody = findCall((body) => JSON.stringify(body).includes('"mimeType":"image/png"'));
    expect((imageBody.generationConfig as Record<string, unknown>).maxOutputTokens).toBe(16);
    expect(
      calls.some((call) => JSON.stringify(call.body).includes('"mimeType":"application/pdf"')),
    ).toBe(true);
    expect(
      calls.some((call) => JSON.stringify(call.body).includes('"mimeType":"video/mp4"')),
    ).toBe(true);
    const structuredBody = findCall((body) => JSON.stringify(body).includes("responseSchema"));
    const generationConfig = structuredBody.generationConfig as Record<string, unknown>;
    expect(generationConfig.responseMimeType).toBe("application/json");
    expect(generationConfig.responseSchema).toEqual({
      type: "OBJECT",
      properties: { ok: { type: "BOOLEAN" } },
      required: ["ok"],
    });
    const searchBody = findCall((body) => JSON.stringify(body).includes("google_search"));
    expect(searchBody.tools).toEqual([{ google_search: {} }]);
    expect((searchBody.generationConfig as Record<string, unknown>).maxOutputTokens).toBe(64);

    // baseUrl 已带 :generateContent 时原样使用。
    calls.length = 0;
    await svc.probe({
      apiType: "google-generative-ai",
      baseUrl:
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
      apiKey: "AIza-google-secret-key",
      modelId: "ignored-model",
      probes: ["image"],
    });
    expect(calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent",
    );
  });

  it("redacts google x-goog-api-key from HTTP and network error messages", async () => {
    const apiKey = "AIza-google-secret-key";
    const fetchMock = vi.fn(async () =>
      jsonResp({ error: { message: `API key ${apiKey} is not valid` } }, 401),
    );
    const svc = createModelCapabilityProbeService({
      networkFetch: fetchMock as unknown as typeof fetch,
    });
    const res = await svc.probe({
      apiType: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey,
      modelId: "gemini-test",
      probes: ["image"],
    });
    expect(res.items[0]?.status).toBe("unknown");
    expect(res.items[0]?.statusCode).toBe(401);
    expect(res.items[0]?.error).toContain("[REDACTED]");
    expect(res.items[0]?.error).not.toContain(apiKey);

    const throwingSvc = createModelCapabilityProbeService({
      networkFetch: vi.fn(async () => {
        throw new Error(`request failed for key ${apiKey}`);
      }) as unknown as typeof fetch,
    });
    const failed = await throwingSvc.probe({
      apiType: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey,
      modelId: "gemini-test",
      probes: ["image"],
    });
    expect(failed.items[0]?.status).toBe("unknown");
    expect(failed.items[0]?.error).toContain("[REDACTED]");
    expect(failed.items[0]?.error).not.toContain(apiKey);
  });
});
