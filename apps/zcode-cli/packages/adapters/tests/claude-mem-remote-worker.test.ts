import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_MEM_WORKER_TOKEN_ENV_KEY,
  CLAUDE_MEM_WORKER_URL_ENV_KEY,
} from "@zcode/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeMemRuntimeClient, resolveClaudeMemRuntimeState } from "../src/claude-mem/index.js";

const tempRoots: string[] = [];

async function makeTempHome(): Promise<{ homeDir: string; zcodeHome: string }> {
  const homeDir = await mkdtemp(join(tmpdir(), "zcode-claude-mem-remote-"));
  tempRoots.push(homeDir);
  return { homeDir, zcodeHome: join(homeDir, ".zcode", "v2") };
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("claude-mem remote worker URL and token", () => {
  it("enables remote worker without local settings.json and normalizes URL", async () => {
    const { homeDir, zcodeHome } = await makeTempHome();
    const state = await resolveClaudeMemRuntimeState({
      homeDir,
      zcodeHome,
      env: {
        [CLAUDE_MEM_WORKER_URL_ENV_KEY]: "http://127.0.0.1:41234///",
        [CLAUDE_MEM_WORKER_TOKEN_ENV_KEY]: "  tok_abc123  ",
      },
    });
    expect(state.enabled).toBe(true);
    expect(state.workerPort).toBe(41234);
    expect(state.workerUrl).toBe("http://127.0.0.1:41234");
    expect(state.workerToken).toBe("tok_abc123");
  });

  it("uses default ports for http and https remote URLs and drops malformed tokens", async () => {
    const { homeDir, zcodeHome } = await makeTempHome();
    const httpsState = await resolveClaudeMemRuntimeState({
      homeDir,
      zcodeHome,
      env: {
        [CLAUDE_MEM_WORKER_URL_ENV_KEY]: "https://memory.example.internal/",
        [CLAUDE_MEM_WORKER_TOKEN_ENV_KEY]: "bad\ntoken",
      },
    });
    expect(httpsState.workerPort).toBe(443);
    expect(httpsState.workerUrl).toBe("https://memory.example.internal");
    expect(httpsState.workerToken).toBeUndefined();

    const httpState = await resolveClaudeMemRuntimeState({
      homeDir,
      zcodeHome,
      env: {
        [CLAUDE_MEM_WORKER_URL_ENV_KEY]: "http://host.docker.internal/",
      },
    });
    expect(httpState.workerPort).toBe(80);
    expect(httpState.workerUrl).toBe("http://host.docker.internal");
  });

  it("respects explicit enabled: false in local settings.json", async () => {
    const { homeDir, zcodeHome } = await makeTempHome();
    const dataDir = join(zcodeHome, "claude-mem");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "settings.json"), JSON.stringify({ enabled: false }), "utf8");

    const state = await resolveClaudeMemRuntimeState({
      homeDir,
      zcodeHome,
      env: {
        [CLAUDE_MEM_WORKER_URL_ENV_KEY]: "http://127.0.0.1:41234",
      },
    });
    expect(state.enabled).toBe(false);
    expect(state.workerUrl).toBe("http://127.0.0.1:41234");
  });

  it("rejects non-http(s) and userinfo URLs and falls back to local settings probe", async () => {
    const { homeDir, zcodeHome } = await makeTempHome();
    for (const invalidUrl of [
      "ftp://127.0.0.1:41234",
      "file:///tmp/worker",
      "http://user:pass@127.0.0.1:41234",
      "not a url",
    ]) {
      const state = await resolveClaudeMemRuntimeState({
        homeDir,
        zcodeHome,
        env: { [CLAUDE_MEM_WORKER_URL_ENV_KEY]: invalidUrl },
      });
      expect(state.enabled).toBe(false);
      expect(state.workerUrl).toBeUndefined();
    }
  });

  it("routes all client requests to remote worker URL with optional Bearer token", async () => {
    const { homeDir, zcodeHome } = await makeTempHome();
    const dataDir = join(zcodeHome, "claude-mem");
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, "settings.json"),
      JSON.stringify({
        rulesInjectMode: "smart",
        semanticInjectEnabled: true,
      }),
      "utf8",
    );

    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      const url = String(input);
      if (url.includes("/api/context/inject")) {
        return new Response("mem-ctx", { status: 200 });
      }
      if (url.includes("/api/context/rules")) {
        return new Response(JSON.stringify({ rules: [{ id: 1, text: "rule-1" }] }), {
          status: 200,
        });
      }
      if (url.includes("/api/context/semantic")) {
        return new Response(JSON.stringify({ context: "sem-1", hits: [{ id: 7 }] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const client = new ClaudeMemRuntimeClient({
      homeDir,
      zcodeHome,
      env: {
        [CLAUDE_MEM_WORKER_URL_ENV_KEY]: "http://127.0.0.1:49999/",
        [CLAUDE_MEM_WORKER_TOKEN_ENV_KEY]: "secret-tok",
      },
      fetchImpl,
    });

    expect(await client.getContextInject({ project: "demo" })).toBe("mem-ctx");
    expect(await client.getSmartRules({ sessionId: "s1", prompt: "check auth" })).toBe("rule-1");
    expect(
      await client.getSemanticContext({
        sessionId: "s1",
        prompt: "find remote worker authentication flow",
      }),
    ).toBe("sem-1");
    client.captureObservation({
      sessionId: "s1",
      toolName: "read_file",
      toolInput: { path: "a.ts" },
    });
    await client.flushPendingCaptures();
    expect(await client.memorySearch({ query: "remote" })).toContain("ok");

    expect(calls.length).toBe(5);
    for (const call of calls) {
      expect(call.url.startsWith("http://127.0.0.1:49999/api/")).toBe(true);
      expect(call.headers.authorization).toBe("Bearer secret-tok");
    }

    const noTokenCalls: Array<Record<string, string>> = [];
    const noTokenClient = new ClaudeMemRuntimeClient({
      homeDir,
      zcodeHome,
      env: { [CLAUDE_MEM_WORKER_URL_ENV_KEY]: "http://127.0.0.1:49999" },
      fetchImpl: vi.fn<typeof fetch>(async (_input, init) => {
        noTokenCalls.push((init?.headers ?? {}) as Record<string, string>);
        return new Response("ok", { status: 200 });
      }),
    });
    await noTokenClient.getContextInject({ project: "demo" });
    expect(noTokenCalls[0]?.authorization).toBeUndefined();
  });
});
