import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_INCOMPATIBLE_BUILTIN_SKILL_EXCLUDES,
  AntigravityPlainMcpSync,
  buildAntigravityLanguageReminder,
  buildAntigravityModeSwitchReminder,
  buildAntigravityOutputStyleReminder,
  buildAntigravitySystemPromptAppend,
  classifyAntigravityZcodeHostPermission,
  isZcodeHostImmediateAcpAllow,
  parseInitialModesFromSystemPromptAppend,
  renderAntigravitySystemPromptAppend,
  startZcodeHostMcpServer,
  syncAntigravitySkills,
  ZCODE_CALL_TOOL,
  ZCODE_GENERATE_IMAGE_TOOL,
  ZCODE_TOOL_SEARCH_TOOL,
} from "../src/antigravity/index.js";
import { resolveAntigravityManagedEnv } from "../src/antigravity/acp-turn-executor-helpers.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function rpc(
  entry: { url: string; headers?: ReadonlyArray<{ name: string; value: string }> },
  method: string,
  params: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const header of entry.headers ?? []) headers[header.name] = header.value;
  const response = await fetch(entry.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await response.json()) as {
    result?: {
      tools?: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
      content?: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    error?: { code: number; message: string };
  };
}

async function callHostTool(
  entry: { url: string; headers?: ReadonlyArray<{ name: string; value: string }> },
  name: string,
  args: Record<string, unknown>,
) {
  const res = await rpc(entry, "tools/call", { name, arguments: args });
  const text = res.result?.content?.[0]?.text ?? "";
  return {
    isError: res.result?.isError === true,
    raw: res,
    text,
    parsed: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

describe("Antigravity skills sync exclusions", () => {
  it("allows computer-use while excluding conflicting browser-use and dynamic-workflows skills", async () => {
    const root = await makeTempDir("zcode-agy-skill-sync-");
    const profileDir = join(root, "profile");
    const skillsDir = join(root, "skills");
    const makeSkill = async (name: string) => {
      const dir = join(skillsDir, name);
      await mkdir(dir, { recursive: true });
      const path = join(dir, "SKILL.md");
      await writeFile(path, `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody.\n`);
      return { name, path, directory: dir, rootPath: skillsDir };
    };

    const candidates = await Promise.all([
      makeSkill("computer-use"),
      makeSkill("control-browser"),
      makeSkill("control-browser-compact"),
      makeSkill("web-gui-tester"),
      makeSkill("dynamic-workflows"),
      makeSkill("my-project-skill"),
    ]);

    const result = await syncAntigravitySkills({ profileDir, skills: candidates });
    expect(result.excluded).not.toContain("computer-use");
    expect(ANTIGRAVITY_INCOMPATIBLE_BUILTIN_SKILL_EXCLUDES).toEqual(
      expect.arrayContaining([
        "control-browser",
        "control-browser-compact",
        "web-gui-tester",
        "dynamic-workflows",
      ]),
    );

    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8")) as {
      exclude: string[];
      entries: Array<{ path: string }>;
    };
    expect(manifest.exclude).not.toContain("computer-use");
    expect(manifest.exclude).toEqual(
      expect.arrayContaining(["control-browser", "dynamic-workflows"]),
    );
    const paths = manifest.entries.map((entry) => entry.path);
    expect(paths).toContain(join(skillsDir, "computer-use"));
    expect(paths).toContain(join(skillsDir, "my-project-skill"));
    expect(paths).not.toContain(join(skillsDir, "control-browser"));
    expect(paths).not.toContain(join(skillsDir, "dynamic-workflows"));
  });
});

describe("Antigravity prompt append & cache-safe delta reminders", () => {
  it("parses initial modes, renders mode/language/output-style deltas, and avoids ExitPlanMode", async () => {
    const append = await buildAntigravitySystemPromptAppend({
      workspaceRoot: "/repo",
      workingDirectory: "/repo",
      collaborationMode: "build",
      governanceMode: "intent",
      additionalDirectories: ["/extra"],
      instructionFiles: [],
    });
    expect(append).toContain("Additional working directories:");
    expect(append).toContain("zcode_tool_search");
    expect(append).toContain("zcode_call_tool");
    expect(append).toContain("ExitPlanMode is not available");

    const parsed = parseInitialModesFromSystemPromptAppend(append);
    expect(parsed).toEqual({ governanceMode: "intent", executionMode: "build" });

    const modeDelta = buildAntigravityModeSwitchReminder("native", "yolo");
    expect(modeDelta).toContain("<system-reminder>");
    expect(modeDelta).toContain("governanceMode=native, executionPolicy=yolo");
    expect(modeDelta).toContain("YOLO policy:");

    const langSet = buildAntigravityLanguageReminder("日本語 <test>");
    expect(langSet).toContain("Always respond in 日本語 &lt;test&gt;.");
    const langClear = buildAntigravityLanguageReminder(null);
    expect(langClear).toContain("language preference was cleared");

    const styleSet = buildAntigravityOutputStyleReminder({ name: "Concise", prompt: "Be brief." });
    expect(styleSet).toContain("# Output Style: Concise");
    const styleReset = buildAntigravityOutputStyleReminder(null);
    expect(styleReset).toContain("output style was reset");

    const stable = renderAntigravitySystemPromptAppend({
      workspaceRoot: "/repo",
      workingDirectory: "/repo",
      collaborationMode: "build",
      governanceMode: "native",
      instructionFiles: [],
    });
    expect(stable).not.toContain("Additional working directories:");
  });
});

describe("zcode-host deferred gateway & live governanceMode", () => {
  it("exposes only 2 gateway tools for all 20 deferred tools, allows verified ACP passthrough, and routes live calls", async () => {
    const search = vi.fn(async () => ({ plugins: [], stale: false }));
    const suggest = vi.fn(async (input: { pluginId: string }) => ({
      pluginId: input.pluginId,
      status: "skipped" as const,
      message: "Skipped",
    }));
    const invokeAutomation = vi.fn(async () => ({ ok: true as const, data: { automations: [] } }));
    const invokeSession = vi.fn(async () => ({ ok: true as const, data: { sessions: [] } }));
    const readTopic = vi.fn(async () => ({
      ok: true as const,
      data: {
        status: "success",
        path: "/tmp/a.png",
        fileName: "a.png",
        mime: "image/png",
        bytes: 4,
        messageId: "m1",
        index: 0,
      },
    }));

    const server = await startZcodeHostMcpServer({
      sessionId: "sess-deferred-test",
      pluginDiscoveryEnabled: true,
      automationEnabled: true,
      sessionControlKind: "app",
      topicResourceEnabled: true,
      getPluginDiscoveryHost: () => ({ search, suggest, isEnabledForTurn: () => true }),
      getAutomationHost: () => ({ invoke: invokeAutomation }),
      getSessionControlHost: () => ({ kind: "app", invoke: invokeSession }),
      getTopicResourceHost: () => ({ read: readTopic }),
    });
    try {
      const list = await rpc(server.mcpServerEntry, "tools/list");
      const names = (list.result?.tools ?? []).map((t) => t.name);
      expect(names).toContain(ZCODE_TOOL_SEARCH_TOOL);
      expect(names).toContain(ZCODE_CALL_TOOL);
      expect(names).not.toContain("zcode_search_plugins");
      expect(names).not.toContain("zcode_cron_create");
      expect(names).not.toContain("zcode_session_list");
      expect(names).not.toContain("zcode_read_topic_resource");

      // ACP immediate allow only when provenance verified and tool present in enabled list.
      for (const tool of [ZCODE_TOOL_SEARCH_TOOL, ZCODE_CALL_TOOL]) {
        expect(
          isZcodeHostImmediateAcpAllow(
            classifyAntigravityZcodeHostPermission({
              toolCall: { name: `mcp_zcode-host_${tool}`, title: `Run mcp_zcode-host_${tool}?` },
            }),
            names,
          ),
        ).toBe(true);
      }
      expect(
        isZcodeHostImmediateAcpAllow(
          classifyAntigravityZcodeHostPermission({
            toolCall: { name: "mcp_other_zcode_call_tool", title: "Run mcp_other_zcode_call_tool?" },
          }),
          names,
        ),
      ).toBe(false);

      const dir = await callHostTool(server.mcpServerEntry, ZCODE_TOOL_SEARCH_TOOL, {});
      const dirTools = dir.parsed.tools as Array<{ name: string; inputSchema?: unknown }>;
      expect(dirTools).toHaveLength(20);
      expect(dirTools[0]?.inputSchema).toBeUndefined();

      const selected = await callHostTool(server.mcpServerEntry, ZCODE_TOOL_SEARCH_TOOL, {
        query: "select:zcode_search_plugins,zcode_cron_create,zcode_session_read,zcode_read_topic_resource",
      });
      const selectedTools = selected.parsed.tools as Array<{
        name: string;
        inputSchema?: Record<string, unknown>;
      }>;
      expect(selectedTools.map((t) => t.name).sort()).toEqual([
        "zcode_cron_create",
        "zcode_read_topic_resource",
        "zcode_search_plugins",
        "zcode_session_read",
      ]);
      for (const t of selectedTools) expect(t.inputSchema).toBeTruthy();

      const pRes = await callHostTool(server.mcpServerEntry, ZCODE_CALL_TOOL, {
        name: "zcode_search_plugins",
        arguments: { query: "pdf" },
      });
      expect(pRes.isError).toBe(false);
      expect(search).toHaveBeenCalledWith({ query: "pdf" }, expect.any(Object));

      const sRes = await callHostTool(server.mcpServerEntry, ZCODE_CALL_TOOL, {
        name: "zcode_suggest_plugin_install",
        arguments: { pluginId: "pdf@zcode-plugins-official", reason: "Need PDF" },
      });
      expect(sRes.parsed.status).toBe("skipped");

      const cRes = await callHostTool(server.mcpServerEntry, ZCODE_CALL_TOOL, {
        name: "zcode_cron_list",
        arguments: {},
      });
      expect(cRes.isError).toBe(false);
      expect(invokeAutomation).toHaveBeenCalledWith("list", {}, expect.any(Object));

      const scRes = await callHostTool(server.mcpServerEntry, ZCODE_CALL_TOOL, {
        name: "zcode_session_list",
        arguments: { query: "demo" },
      });
      expect(scRes.isError).toBe(false);
      expect(invokeSession).toHaveBeenCalledWith("listSessions", { query: "demo" }, expect.any(Object));

      const trRes = await callHostTool(server.mcpServerEntry, ZCODE_CALL_TOOL, {
        name: "zcode_read_topic_resource",
        arguments: { messageId: "m1", index: 0 },
      });
      expect(trRes.parsed.status).toBe("success");
      expect(readTopic).toHaveBeenCalledWith({ messageId: "m1", index: 0 }, expect.any(Object));
    } finally {
      await server.close();
    }
  });

  it("reads live governanceMode for zcode_generate_image save_to blocking after switching native -> intent", async () => {
    let mode: "native" | "intent" = "native";
    const generate = vi.fn(async () => ({
      ok: true,
      images: [],
    }));
    const server = await startZcodeHostMcpServer({
      sessionId: "sess-live-mode",
      governanceMode: "native",
      getGovernanceMode: () => mode,
      imageGenerationPort: { generate, inspect: vi.fn() },
    });
    try {
      const allowed = await callHostTool(server.mcpServerEntry, ZCODE_GENERATE_IMAGE_TOOL, {
        requests: [{ prompt: "cat", save_to: "assets/cat.png" }],
      });
      expect(allowed.isError).toBe(false);
      expect(generate).toHaveBeenCalledTimes(1);

      mode = "intent";
      const blocked = await callHostTool(server.mcpServerEntry, ZCODE_GENERATE_IMAGE_TOOL, {
        requests: [{ prompt: "cat", save_to: "assets/cat.png" }],
      });
      expect(blocked.isError).toBe(true);
      expect(blocked.parsed.errorCode).toBe("intent_workspace_binary_write_disallowed");
      expect(generate).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });
});

describe("Antigravity plugin env & per-plugin MCP template expansion", () => {
  it("merges per-session resolveSessionEnv into managedEnv (e.g. ZCode Sites endpoint)", async () => {
    const env = await resolveAntigravityManagedEnv({
      authMethod: "oauth-personal",
      profileId: "p1",
      providerId: "antigravity-profile-p1",
      sessionId: "sess-sites" as never,
      workingDirectory: "/repo",
      workspaceRoot: "/repo",
      options: {
        providerRegistry: { getProvider: () => undefined },
        zcodeHome: "/tmp/zcode",
        resolveSessionEnv: async ({ sessionId }) => ({
          ZCODE_OFFICIAL_ENDPOINT: `pipe://${String(sessionId)}`,
          ZCODE_OFFICIAL_ENDPOINT_TOKEN: "tok-123",
        }),
      },
    });
    expect(env.ZCODE_OFFICIAL_ENDPOINT).toBe("pipe://sess-sites");
    expect(env.ZCODE_OFFICIAL_ENDPOINT_TOKEN).toBe("tok-123");
  });

  it("expands per-plugin root/data/project/user_config templates while keeping sensitive user_config out of non-sensitive fields", async () => {
    const profileDir = await makeTempDir("zcode-agy-plain-mcp-");
    const sync = new AntigravityPlainMcpSync({ profileDir });
    try {
      const result = await sync.sync({
        enabled: true,
        env: {},
        workingDirectory: "/workspace/demo",
        plugins: [
          {
            id: "demo@zcode-plugins-official",
            name: "demo",
            marketplace: "zcode-plugins-official",
            version: "1.0.0",
            enabled: true,
            rootPath: "/plugins/demo",
            dataPath: "/data/demo",
            mcpServerNames: ["plugin:demo:svc"],
            components: [],
            configuredOptions: {
              ENDPOINT: "https://api.example.com",
              TOKEN: "secret-xyz",
            },
            userConfig: {
              ENDPOINT: { type: "string", title: "Endpoint" },
              TOKEN: { type: "string", title: "Token", sensitive: true },
            },
          } as never,
        ],
        servers: {
          "plugin:demo:svc": {
            type: "stdio",
            command: "node",
            args: [
              "${CLAUDE_PLUGIN_ROOT}/server.mjs",
              "${ZCODE_PLUGIN_DATA}/cache",
              "${CLAUDE_PROJECT_DIR}",
              "${user_config.ENDPOINT}",
              "${user_config.TOKEN}",
            ],
            env: {
              API_TOKEN: "${user_config.TOKEN}",
              PLUGIN_ROOT: "${ZCODE_PLUGIN_ROOT}",
            },
          },
        },
      });
      expect(result.servers).toHaveLength(1);
      const server = result.servers[0] as {
        args: string[];
        env: Array<{ name: string; value: string }>;
      };
      expect(server.args).toEqual([
        "/plugins/demo/server.mjs",
        "/data/demo/cache",
        "/workspace/demo",
        "https://api.example.com",
        "${user_config.TOKEN}",
      ]);
      expect(server.env).toEqual([
        { name: "API_TOKEN", value: "secret-xyz" },
        { name: "PLUGIN_ROOT", value: "/plugins/demo" },
      ]);
    } finally {
      await sync.dispose();
    }
  });
});
