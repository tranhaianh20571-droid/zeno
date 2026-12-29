import { mkdtemp, rm } from "node:fs/promises";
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
  });
});
