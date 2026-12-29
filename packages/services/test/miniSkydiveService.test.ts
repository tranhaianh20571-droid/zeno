import { describe, expect, it, vi, afterEach } from "vitest";
import { createMiniSkydiveService } from "../src/miniskydive/index.js";

describe("MiniSkydiveService (decoupled from CuaTask)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("miniSkydiveEnabled=false 时拒绝同步与提交且不启动子进程", async () => {
    const ensureStarted = vi.fn();
    const service = createMiniSkydiveService({
      isAllowedAuthority: () => true,
      ensureStarted,
      resolveModelConfig: vi.fn(async () => null),
      getSettings: async () => ({ miniSkydiveEnabled: false }),
    });
    await expect(service.syncConfig()).rejects.toThrow("miniSkydiveEnabled=false");
    const submitRes = await service.submitPrompt("open chrome");
    expect(submitRes.ok).toBe(false);
    expect(submitRes.error).toContain("miniSkydiveEnabled=false");
    expect(ensureStarted).not.toHaveBeenCalled();
  });

  it("非 desktop-local 权限模式时 fail-closed", async () => {
    const ensureStarted = vi.fn();
    const service = createMiniSkydiveService({
      isAllowedAuthority: () => false,
      ensureStarted,
      resolveModelConfig: vi.fn(async () => null),
      getSettings: async () => ({ miniSkydiveEnabled: true }),
    });
    await expect(service.syncConfig()).rejects.toThrow("desktop-local");
    expect(ensureStarted).not.toHaveBeenCalled();
  });

  it("syncConfig 与 submitPrompt 通过 Bearer Token 注入配置并转发指令到独立 HTTP 接口", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body?: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          method: init?.method ?? "GET",
          auth: headers.get("Authorization"),
          ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );

    const service = createMiniSkydiveService({
      isAllowedAuthority: () => true,
      ensureStarted: async () => ({ url: "http://127.0.0.1:18790", token: "tok-123" }),
      resolveModelConfig: async () => ({
        dialect: "openai_responses",
        baseUrl: "https://example.test/v1",
        model: "gpt-test",
        apiKey: "sk-secret",
      }),
      getSettings: async () => ({
        miniSkydiveEnabled: true,
        miniSkydiveProactiveScreenWatch: false,
      }),
    });

    await service.syncConfig();
    const submitRes = await service.submitPrompt("打开 B站");
    const stopRes = await service.stopTask();

    expect(submitRes).toEqual({ ok: true });
    expect(stopRes).toEqual({ ok: true });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST http://127.0.0.1:18790/v1/config",
      "POST http://127.0.0.1:18790/v1/config",
      "POST http://127.0.0.1:18790/v1/input/text",
      "POST http://127.0.0.1:18790/v1/control/stop",
    ]);
    expect(calls[0]!.auth).toBe("Bearer tok-123");
    expect(calls[0]!.body).toMatchObject({
      proactive_screen_watch: false,
      early_action_on_partial: true,
      allow_slow_bash: true,
      prefill_on_rollover: true,
      persistent_desktop_memory: true,
      virtual_cursor: true,
      tts: { enabled: false, mode: "native" },
      vad: { backend: "energy", hangover_ms: 450 },
      llm: {
        dialect: "openai_responses",
        model: "gpt-test",
      },
    });
  });
});
