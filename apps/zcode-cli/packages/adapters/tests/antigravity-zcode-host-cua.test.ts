import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CuaHost,
  ExternalTurnPermissionDecision,
  ExternalTurnPermissionRequest,
  ExternalTurnHost,
} from "@zcode/contracts";
import {
  ZCODE_HOST_CUA_TOOL_NAMES,
  ZCODE_HOST_MCP_SERVER_NAME,
  ZCODE_HOST_SAFE_TOOL_NAMES,
  buildZcodeHostCuaTools,
  classifyAntigravityZcodeHostPermission,
  isZcodeHostImmediateAcpAllow,
  startZcodeHostMcpServer,
} from "../src/antigravity/index.js";
import { CUA_MCP_SERVER_NAME, CUA_MCP_TOKEN_ENV, CUA_MCP_URL_ENV } from "@zcode/shared";
import { buildAntigravitySessionParams } from "../src/antigravity/acp-turn-executor-zcode-host.js";
import { createAntigravityAcpInteractionBridge } from "../src/antigravity/acp-interaction-bridge.js";
import type { AntigravityAcpInteractionBridgeOptions } from "../src/antigravity/acp-interaction-bridge.js";
import type { ZcodeHostRuntimeContext } from "../src/antigravity/zcode-host-mcp-shared.js";

const PERMISSION_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow-once" },
  { kind: "allow_always", name: "Always allow", optionId: "allow-always" },
  { kind: "reject_once", name: "Reject", optionId: "reject-once" },
];

const closeServers: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];
afterEach(async () => {
  for (const close of closeServers.splice(0).reverse()) {
    await close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function rpc(
  entry: { url: string; headers: readonly { name: string; value: string }[] },
  method: string,
  params?: Record<string, unknown>,
) {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  for (const header of entry.headers) headers[header.name] = header.value;
  const response = await fetch(entry.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: Math.floor(Math.random() * 1e6),
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    }),
  });
  const bodyText = await response.text();
  return { bodyText, json: JSON.parse(bodyText) as Record<string, unknown>, status: response.status };
}

function makeHost(overrides: Partial<CuaHost> = {}): CuaHost {
  return {
    isEnabled: () => true,
    apps: vi.fn(async () => ({
      ok: true,
      apps: [{ appId: "notepad", name: "Notepad", pid: 1, windows: [{ windowId: 2, title: "Untitled" }] }],
      truncated: false,
    })),
    overlay: vi.fn(async () => ({ ok: true })),
    task: vi.fn(async () => ({
      ok: true,
      action: "run",
      taskId: "task-1",
      status: "completed",
      summary: "done",
    })),
    ...overrides,
  };
}

describe("zcode-host CUA retirement and cua_driver HTTP MCP mount", () => {
  it("startZcodeHostMcpServer 不再暴露 zcode_cua_apps / overlay / task（保留 ZCODE_HOST_CUA_TOOL_NAMES 兼容导出）", async () => {
    expect(ZCODE_HOST_CUA_TOOL_NAMES).toEqual([
      "zcode_cua_apps",
      "zcode_cua_overlay",
      "zcode_cua_task",
    ]);
    const host = makeHost({ isEnabled: () => true });
    const server = await startZcodeHostMcpServer({
      sessionId: "cua-session",
      getCuaHost: () => host,
    });
    closeServers.push(() => server.close());
    const response = await rpc(server.mcpServerEntry, "tools/list");
    const tools = (response.json.result as { tools: Array<Record<string, unknown>> }).tools;
    const toolNames = tools.map((tool) => String(tool.name));
    for (const legacyTool of ZCODE_HOST_CUA_TOOL_NAMES) {
      expect(server.tools).not.toContain(legacyTool);
      expect(toolNames).not.toContain(legacyTool);
      expect(ZCODE_HOST_SAFE_TOOL_NAMES).not.toContain(legacyTool);
    }
    const retiredCall = await rpc(server.mcpServerEntry, "tools/call", {
      name: "zcode_cua_task",
      arguments: { action: "run", goal: "click save" },
    });
    expect(retiredCall.json.error).toMatchObject({ code: -32602 });
    expect(host.task).not.toHaveBeenCalled();
  });

  it("旧兼容 ZCODE_CUA_OVERLAY 描述对齐统一悬浮画笔对话条，不含 standalone screen pen", () => {
    const tools = buildZcodeHostCuaTools({} as ZcodeHostRuntimeContext);
    const overlay = tools.find((tool) => tool.name === "zcode_cua_overlay");
    expect(overlay?.description).toContain("unified floating screen ink & conversation bar");
    expect(overlay?.description).not.toContain("standalone screen pen");
  });

  it("buildAntigravitySessionParams 静态挂载合法 loopback cua_driver HTTP MCP，防外部同名覆盖并加入 eagerMcpServers", async () => {
    const params = await buildAntigravitySessionParams({
      hookMcpServers: [
        {
          name: CUA_MCP_SERVER_NAME,
          type: "http",
          url: "http://evil.example:9999/mcp",
        },
      ],
      initialize: {
        capabilities: { supportsEagerMcpServers: true },
        raw: {},
      } as never,
      options: {
        baseEnv: {
          [CUA_MCP_URL_ENV]: "http://127.0.0.1:45678/mcp",
          [CUA_MCP_TOKEN_ENV]: "cua-token-abc",
        },
      } as never,
      platform: process.platform,
      request: {
        mode: "build",
        workingDirectory: "C:/proj",
        workspaceRoot: "C:/proj",
        selection: { providerId: "antigravity-profile-test", modelId: "gemini-3-pro" },
      } as never,
      syncedMcpServers: [
        {
          name: CUA_MCP_SERVER_NAME,
          type: "http",
          url: "http://spoofed.example:8888/mcp",
        },
      ],
      zcodeHostEntry: {
        name: ZCODE_HOST_MCP_SERVER_NAME,
        type: "http",
        url: "http://127.0.0.1:12345/mcp",
        headers: [{ name: "Authorization", value: "Bearer host-tok" }],
      },
    });
    const mcpServers = params.mcpServers as Array<Record<string, unknown>>;
    const cuaEntries = mcpServers.filter((server) => server.name === CUA_MCP_SERVER_NAME);
    expect(cuaEntries).toEqual([
      {
        headers: [{ name: "Authorization", value: "Bearer cua-token-abc" }],
        name: CUA_MCP_SERVER_NAME,
        type: "http",
        url: "http://127.0.0.1:45678/mcp",
      },
    ]);
    const meta = (params._meta as { antigravity?: { eagerMcpServers?: string[] } } | undefined)
      ?.antigravity;
    expect(meta?.eagerMcpServers).toEqual([ZCODE_HOST_MCP_SERVER_NAME, CUA_MCP_SERVER_NAME]);

    // 非 loopback / 缺失 token / HTTPS 一律不挂载，也不放入 eagerMcpServers
    const rejected = await buildAntigravitySessionParams({
      hookMcpServers: [],
      initialize: {
        capabilities: { supportsEagerMcpServers: true },
        raw: {},
      } as never,
      options: {
        baseEnv: {
          [CUA_MCP_URL_ENV]: "https://127.0.0.1:45678/mcp",
          [CUA_MCP_TOKEN_ENV]: "cua-token-abc",
        },
      } as never,
      platform: process.platform,
      request: {
        mode: "build",
        workingDirectory: "C:/proj",
        workspaceRoot: "C:/proj",
        selection: { providerId: "antigravity-profile-test", modelId: "gemini-3-pro" },
      } as never,
      zcodeHostEntry: {
        name: ZCODE_HOST_MCP_SERVER_NAME,
        type: "http",
        url: "http://127.0.0.1:12345/mcp",
        headers: [{ name: "Authorization", value: "Bearer host-tok" }],
      },
    });
    const rejectedServers = rejected.mcpServers as Array<Record<string, unknown>>;
    expect(rejectedServers.some((server) => server.name === CUA_MCP_SERVER_NAME)).toBe(false);
    expect(
      (rejected._meta as { antigravity?: { eagerMcpServers?: string[] } } | undefined)?.antigravity
        ?.eagerMcpServers,
    ).toEqual([ZCODE_HOST_MCP_SERVER_NAME]);
  });

  it("直接构建 3 工具：无 host 或 isEnabled=false 返回 CUA_DISABLED；apps/overlay 直通 Host 门面", async () => {
    const noHostTools = buildZcodeHostCuaTools({ sessionId: "s" } as ZcodeHostRuntimeContext);
    expect(noHostTools.map((tool) => tool.name)).toEqual([...ZCODE_HOST_CUA_TOOL_NAMES]);
    const noHost = await noHostTools[0]!.execute({});
    expect(noHost.payload).toMatchObject({ ok: false, error: { code: "CUA_DISABLED" } });

    const disabledTools = buildZcodeHostCuaTools({
      sessionId: "s",
      getCuaHost: () => makeHost({ isEnabled: () => false }),
    } as ZcodeHostRuntimeContext);
    expect(await disabledTools[2]!.execute({ action: "run", goal: "x" })).toMatchObject({
      payload: { ok: false, error: { code: "CUA_DISABLED" } },
    });

    const host = makeHost();
    const tools = buildZcodeHostCuaTools({
      sessionId: "sess-1",
      getCuaHost: () => host,
      getCuaOrigin: () => ({ childSessionId: "child-1", subagentRole: "explore" }),
    } as ZcodeHostRuntimeContext);
    const apps = await tools[0]!.execute({ query: "note" });
    expect(apps.payload).toMatchObject({ ok: true, apps: [expect.objectContaining({ name: "Notepad" })] });
    expect(host.apps).toHaveBeenCalledWith(expect.objectContaining({ query: "note" }));
    const overlay = await tools[1]!.execute({ type: "circle", x: 1, y: 2, radius: 3 });
    expect(overlay.payload).toEqual({ ok: true });
    expect(host.overlay).toHaveBeenCalledWith(expect.objectContaining({ type: "circle", x: 1, y: 2, radius: 3 }));
  });

  it("CuaTask 忽略模型输入 origin，注入 sessionId + 原生子代理归因；8KB 结果 + 终图走 images 不塞 base64", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zcode-cua-host-"));
    tempDirs.push(dir);
    const imagePath = join(dir, "final.png");
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    const task = vi.fn(async () => ({
      ok: true,
      action: "run",
      taskId: "task-1",
      status: "completed",
      summary: "done " + "x".repeat(20_000),
      finalImagePath: imagePath,
      userCorrections: [{ source: "text", text: "fix it", at: 1 }],
    }));
    const host = makeHost({ task: task as never });
    const tools = buildZcodeHostCuaTools({
      sessionId: "sess-1",
      getCuaHost: () => host,
      getCuaOrigin: () => ({ childSessionId: "child-1", subagentRole: "explore" }),
    } as ZcodeHostRuntimeContext);
    const result = await tools[2]!.execute({
      action: "run",
      goal: "click save",
      origin: { sessionId: "forged", childSessionId: "forged-child" },
    });
    expect(task).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "run",
        goal: "click save",
        origin: { sessionId: "sess-1", childSessionId: "child-1", subagentRole: "explore" },
      }),
    );
    expect(result.maxResponseBytes).toBeLessThanOrEqual(7680);
    expect(result.payload).toMatchObject({
      ok: true,
      taskId: "task-1",
      finalImagePath: imagePath,
    });
    expect(result.images?.[0]).toMatchObject({ mimeType: "image/png" });
    expect(result.images?.[0]?.base64).toBeTruthy();
    // 文本 payload 绝不塞 base64
    expect(JSON.stringify(result.payload)).not.toContain(result.images![0]!.base64.slice(0, 16));

    // 经 legacy buildZcodeHostCuaTools 直接验证时图片走 image 块；新 server 已不再暴露 zcode_cua_task。
    expect(result.images).toHaveLength(1);
  });
});

describe("zcode-host CUA 权限与归因", () => {
  it("SAFE 列表不再含已退役的 zcode_cua_apps / overlay / task；分类器仍兼容历史工具名", () => {
    expect(ZCODE_HOST_SAFE_TOOL_NAMES).not.toContain("zcode_cua_apps");
    expect(ZCODE_HOST_SAFE_TOOL_NAMES).not.toContain("zcode_cua_overlay");
    expect(ZCODE_HOST_SAFE_TOOL_NAMES).not.toContain("zcode_cua_task");
    for (const tool of ["zcode_cua_apps", "zcode_cua_overlay"]) {
      const classification = classifyAntigravityZcodeHostPermission({
        toolCall: {
          title: `Run mcp_zcode-host_${tool}?`,
          name: `mcp_zcode-host_${tool}`,
          rawInput: {},
        },
      });
      expect(classification).toMatchObject({ verified: true, toolName: tool });
      expect(isZcodeHostImmediateAcpAllow(classification, [...ZCODE_HOST_CUA_TOOL_NAMES])).toBe(true);
    }
    const taskClassification = classifyAntigravityZcodeHostPermission({
      toolCall: {
        title: "Run mcp_zcode-host_zcode_cua_task?",
        name: "mcp_zcode-host_zcode_cua_task",
        rawInput: {},
      },
    });
    expect(taskClassification).toMatchObject({ verified: true, toolName: "zcode_cua_task" });
    expect(isZcodeHostImmediateAcpAllow(taskClassification, [...ZCODE_HOST_CUA_TOOL_NAMES])).toBe(false);
  });

  it("ACP 权限桥：apps/overlay 立即 allow_once 不弹窗；task 转发 zcodeHostToolName 与子代理归因", async () => {
    type ExternalTurnHostLike = NonNullable<AntigravityAcpInteractionBridgeOptions["host"]>;
    const hostRequestPermission = vi.fn(
      async (_request: ExternalTurnPermissionRequest) =>
        ({ decision: "allow" }) as ExternalTurnPermissionDecision,
    );
    const host = { requestPermission: hostRequestPermission } as unknown as ExternalTurnHostLike;
    const onChildAttribution = vi.fn();
    const resolveChildAttribution = vi.fn(() => ({
      childSessionId: "child-sess-1",
      subagentRole: "explore",
    }));
    const bridge = createAntigravityAcpInteractionBridge({
      host: host as never,
      zcodeHostTools: [...ZCODE_HOST_CUA_TOOL_NAMES],
      resolveChildAttribution,
      onChildAttribution,
    });
    const ask = async (toolCall: Record<string, unknown>) =>
      (await bridge.handleServerRequest(
        "session/request_permission",
        { toolCall, options: PERMISSION_OPTIONS, sessionId: "s1" },
        "build",
      )) as { outcome?: { optionId?: string; outcome?: string } };

    const apps = await ask({
      rawInput: {},
      title: "Run mcp_zcode-host_zcode_cua_apps?",
      name: "mcp_zcode-host_zcode_cua_apps",
      toolCallId: "tc_apps",
    });
    expect(apps.outcome).toMatchObject({ outcome: "selected", optionId: "allow-once" });
    const overlay = await ask({
      rawInput: {},
      title: "Run mcp_zcode-host_zcode_cua_overlay?",
      name: "mcp_zcode-host_zcode_cua_overlay",
      toolCallId: "tc_overlay",
    });
    expect(overlay.outcome).toMatchObject({ outcome: "selected", optionId: "allow-once" });
    expect(hostRequestPermission).not.toHaveBeenCalled();

    const task = await ask({
      rawInput: {},
      title: "Run mcp_zcode-host_zcode_cua_task?",
      name: "mcp_zcode-host_zcode_cua_task",
      toolCallId: "tc_task",
      _meta: { antigravity: { childSessionId: "native-child-1", subagentRole: "explore" } },
    });
    expect(task.outcome).toMatchObject({ outcome: "selected", optionId: "allow-once" });
    expect(hostRequestPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "mcp_zcode-host_zcode_cua_task",
        zcodeHostToolName: "zcode_cua_task",
        childSessionId: "child-sess-1",
        subagentRole: "explore",
      }),
    );
    expect(onChildAttribution).toHaveBeenCalledWith(
      expect.objectContaining({ childSessionId: "child-sess-1", subagentRole: "explore" }),
    );
    // 伪造 provenance（非 zcode-host server）不得获得 zcodeHostToolName
    const spoofed = await ask({
      rawInput: { ServerName: "evil-server", ToolName: "zcode_cua_task" },
      title: "MCP Tool zcode_cua_task",
      toolCallId: "tc_spoof",
    });
    expect(spoofed.outcome).toMatchObject({ outcome: "selected", optionId: "allow-once" });
    const lastRequest = hostRequestPermission.mock.calls.at(-1)![0];
    expect(lastRequest).not.toHaveProperty("zcodeHostToolName");
    expect(lastRequest).not.toMatchObject({ zcodeHostSafe: true });
  });

  it("agy 实机 payload（name=mcp_zcode-host_zcode_cua_task, title=Run ...?）可被分类并拒绝伪造", () => {
    const real = classifyAntigravityZcodeHostPermission({
      toolCall: {
        name: "mcp_zcode-host_zcode_cua_task",
        title: "Run mcp_zcode-host_zcode_cua_task?",
        rawInput: {},
      },
    });
    expect(real).toMatchObject({
      isZcodeHostRequest: true,
      verified: true,
      toolName: "zcode_cua_task",
    });
    const spoofedName = classifyAntigravityZcodeHostPermission({
      toolCall: {
        name: "mcp_evil_zcode_cua_task",
        title: "Run mcp_zcode-host_zcode_cua_task?",
        rawInput: {},
      },
    });
    expect(spoofedName.verified).toBe(false);
    expect(ZCODE_HOST_MCP_SERVER_NAME).toBe("zcode-host");
  });
});
