import { describe, expect, it } from "vitest";
import type {
  BrowserBackendDescriptor,
  BrowserCommand,
  BrowserCommandResult,
  BrowserControlPort,
} from "@zcode/contracts";
import { buildZcodeHostBrowserTools } from "../src/antigravity/zcode-host-browser-tools.js";
import {
  ZCODE_HOST_BROWSER_MUTATION_TOOL_NAMES,
  ZCODE_HOST_BROWSER_READ_TOOL_NAMES,
  ZCODE_HOST_BROWSER_TOOL_NAMES,
  ZCODE_HOST_SAFE_TOOL_NAMES,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "../src/antigravity/zcode-host-mcp-shared.js";
import {
  classifyAntigravityZcodeHostPermission,
  isVerifiedSafeZcodeHostPermission,
  shouldAutoAllowZcodeHostPermission,
} from "../src/antigravity/zcode-host-permission-policy.js";
import { buildAntigravitySessionParams } from "../src/antigravity/acp-turn-executor-zcode-host.js";
import { renderAntigravitySystemPromptAppend } from "../src/antigravity/system-prompt-append.js";

const RETIRED_NAMES = [
  "zcode_browser_get_state",
  "zcode_browser_snapshot",
  "zcode_browser_navigate",
  "zcode_browser_click",
  "zcode_browser_fill",
  "zcode_browser_type",
  "zcode_browser_press",
  "zcode_browser_scroll",
  "zcode_browser_evaluate",
];

function descriptor(
  id: string,
  type: BrowserBackendDescriptor["type"],
  metadata?: Record<string, string>,
): BrowserBackendDescriptor {
  return {
    capabilities: {},
    generation: 3,
    id,
    name: id,
    type,
    ...(metadata ? { metadata } : {}),
  };
}

function axResult(url: string, title = "Demo", extra: Record<string, unknown> = {}) {
  return {
    ax: {
      loading: false,
      nodeIds: [11, 12],
      omitted: 0,
      text: `Page: ${title}\nurl=${url}\n[11] button "Submit"\n[12] textbox "Name"`,
      title,
      unverified: 0,
      url,
    },
    elapsedMs: 5,
    ok: true,
    ...extra,
  } as BrowserCommandResult;
}

function createFakePort(options?: {
  browsers?: BrowserBackendDescriptor[];
  onCommand?: (command: BrowserCommand, browserId: string) => BrowserCommandResult | undefined;
}) {
  const browsers = options?.browsers ?? [descriptor("iab:1", "iab")];
  const calls: Array<{ browserId: string; command: BrowserCommand }> = [];
  const tabsByBrowser = new Map<string, Array<{ tabId: string; url: string; title: string }>>();
  let counter = 1;

  const port: BrowserControlPort = {
    list: async () => browsers,
    execute: async ({ browserId, command }) => {
      calls.push({ browserId, command });
      const custom = options?.onCommand?.(command, browserId);
      if (custom) return custom;
      const tabs = tabsByBrowser.get(browserId) ?? [];
      tabsByBrowser.set(browserId, tabs);
      if (command.method === "list") {
        return { elapsedMs: 1, ok: true, tabs: [...tabs] };
      }
      if (command.method === "listUserTabs") {
        return {
          elapsedMs: 1,
          ok: true,
          userTabs: [{ id: "user-tab-9", title: "User page", url: "https://user.example" }],
        };
      }
      if (command.method === "newTab") {
        const summary = {
          tabId: `tab-${counter++}`,
          title: "New tab",
          url: "about:blank",
          viewport: { width: 1280, height: 720 },
        };
        tabs.push(summary);
        return { elapsedMs: 1, ok: true, tab: summary };
      }
      if (command.method === "activateTab") {
        const found = tabs.find((t) => t.tabId === command.tabId);
        if (!found)
          return {
            elapsedMs: 1,
            ok: false,
            error: { code: "backend_unavailable", message: "missing tab" },
          };
        return { elapsedMs: 1, ok: true, tab: found };
      }
      if (command.method === "claimTab") {
        return {
          elapsedMs: 1,
          ok: true,
          tab: {
            tabId: command.tabId,
            title: "Claimed",
            url: "https://user.example",
            viewport: { width: 1280, height: 720 },
          },
        };
      }
      if (command.method === "close") {
        const next = tabs.filter((t) => t.tabId !== command.tabId);
        tabsByBrowser.set(browserId, next);
        return { elapsedMs: 1, ok: true, tabId: command.tabId } as unknown as BrowserCommandResult;
      }
      if (command.method === "navigate") {
        const found = tabs.find((t) => t.tabId === command.tabId);
        if (found) found.url = command.url;
        return {
          elapsedMs: 10,
          ok: true,
          tab: found ?? {
            tabId: command.tabId,
            title: command.url,
            url: command.url,
            viewport: { width: 1280, height: 720 },
          },
        };
      }
      if (command.method === "screenshot") {
        return {
          elapsedMs: 4,
          image: {
            base64: Buffer.from("fake-png-bytes").toString("base64"),
            mimeType: "image/png",
          },
          ok: true,
          state: {
            canGoBack: false,
            canGoForward: false,
            title: "Shot",
            url: "https://example.com",
          },
        };
      }
      if (command.method === "evaluate") {
        return { elapsedMs: 2, ok: true, value: 42 };
      }
      if (command.method === "ax") {
        if (command.action === "batch") {
          return axResult("https://example.com/next", "Next", {
            axAction: {
              kind: "batch",
              completed: 2,
              total: 2,
              steps: [],
              aborted: false,
              navigated: false,
              settled: true,
              elapsedMs: 40,
            },
          });
        }
        return axResult(
          tabs.find((t) => "tabId" in command && t.tabId === command.tabId)?.url ??
            "http://localhost:5173/",
        );
      }
      return { elapsedMs: 1, ok: true };
    },
  };
  return { calls, port };
}

function context(port: BrowserControlPort): ZcodeHostRuntimeContext {
  return {
    sessionId: "sess-browser-test",
    ensureHandoffIndexLoaded: async () => undefined,
    browserControlPort: port,
    handoffStore: {} as never,
  };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((item) => item.name === name);
  if (!found) throw new Error(`Tool ${name} not found`);
  return found;
}

describe("zcode-host 6 compact browser tools (Ticket 05 §2.2)", () => {
  it("exposes exactly the 6 new tool names and zero retired single-step names", () => {
    const { port } = createFakePort();
    const tools = buildZcodeHostBrowserTools(context(port), port);
    const names = tools.map((item) => item.name);
    expect(names).toHaveLength(6);
    expect(new Set(names)).toEqual(
      new Set([
        "zcode_browser_list",
        "zcode_browser_open",
        "zcode_browser_tabs",
        "zcode_browser_ax",
        "zcode_browser_screenshot",
        "zcode_browser_escape",
      ]),
    );
    for (const retired of RETIRED_NAMES) {
      expect(names).not.toContain(retired);
      expect(ZCODE_HOST_BROWSER_TOOL_NAMES).not.toContain(retired);
      expect(ZCODE_HOST_SAFE_TOOL_NAMES).not.toContain(retired);
    }
    expect(ZCODE_HOST_BROWSER_READ_TOOL_NAMES).toEqual([
      "zcode_browser_list",
      "zcode_browser_screenshot",
    ]);
    expect([...ZCODE_HOST_BROWSER_TOOL_NAMES].sort()).toEqual([...names].sort());
    expect(ZCODE_HOST_BROWSER_MUTATION_TOOL_NAMES).toEqual([
      "zcode_browser_open",
      "zcode_browser_tabs",
      "zcode_browser_ax",
      "zcode_browser_escape",
    ]);
    for (const name of ["zcode_browser_list", "zcode_browser_screenshot"]) {
      expect(toolByName(tools, name).annotations).toMatchObject({ readOnlyHint: true });
      expect(ZCODE_HOST_SAFE_TOOL_NAMES).toContain(name);
    }
  });

  it("classifies list/screenshot as safe read-only and mutating tools for approval", () => {
    const permissionFor = (tool: string) => ({
      toolCall: { title: `Run mcp_zcode-host_${tool}?`, rawInput: {} },
    });
    expect(isVerifiedSafeZcodeHostPermission(permissionFor("zcode_browser_list"))).toBe(true);
    expect(isVerifiedSafeZcodeHostPermission(permissionFor("zcode_browser_screenshot"))).toBe(true);
    expect(shouldAutoAllowZcodeHostPermission(permissionFor("zcode_browser_list"), "auto")).toBe(
      true,
    );
    for (const mutating of [
      "zcode_browser_open",
      "zcode_browser_tabs",
      "zcode_browser_ax",
      "zcode_browser_escape",
    ]) {
      const result = classifyAntigravityZcodeHostPermission(permissionFor(mutating));
      expect(result.verified).toBe(true);
      expect(result.safe).toBe(false);
      expect(shouldAutoAllowZcodeHostPermission(permissionFor(mutating), "auto")).toBe(false);
    }
    // 已退役旧工具即使伪造调用也不再算 safe
    expect(isVerifiedSafeZcodeHostPermission(permissionFor("zcode_browser_snapshot"))).toBe(false);
  });

  it("routes localhost open to IAB, auto-reveals side pane, reuses same-domain tab, and returns initial AX", async () => {
    const { calls, port } = createFakePort({
      browsers: [
        descriptor("iab:1", "iab"),
        descriptor("ext:1", "extension", { browserName: "Google Chrome" }),
      ],
    });
    const tools = buildZcodeHostBrowserTools(context(port), port);
    const open = toolByName(tools, "zcode_browser_open");

    const first = await open.execute({ url: "http://localhost:5173/home" });
    expect(first.isError).toBeUndefined();
    const firstPayload = first.payload as Record<string, unknown>;
    expect(firstPayload).toMatchObject({
      browserId: "iab:1",
      reused: false,
      url: "http://localhost:5173/home",
    });
    expect(firstPayload.ax).toBeDefined();
    expect(
      calls.some((c) => c.command.method === "browserVisibilitySet" && c.command.visible === true),
    ).toBe(true);

    const second = await open.execute({ url: "http://localhost:5173/other-path" });
    const secondPayload = second.payload as Record<string, unknown>;
    expect(secondPayload.reused).toBe(true);
    expect(secondPayload.tabId).toBe(firstPayload.tabId);
    // 只创建了一个 tab（第二个走了 activateTab + navigate）
    expect(calls.filter((c) => c.command.method === "newTab")).toHaveLength(1);
    expect(calls.some((c) => c.command.method === "activateTab")).toBe(true);
  });

  it("errors explicitly when preferred Chrome/Edge default browser is disconnected (never falls back to IAB)", async () => {
    const { calls, port } = createFakePort({
      browsers: [
        descriptor("iab:1", "iab"),
        descriptor("ext:edge-other", "extension", {
          browserName: "Microsoft Edge",
          defaultBrowserName: "Google Chrome",
        }),
      ],
    });
    const tools = buildZcodeHostBrowserTools(context(port), port);
    const open = toolByName(tools, "zcode_browser_open");
    const result = await open.execute({ url: "https://example.com" });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.payload)).toContain("Google Chrome");
    expect(JSON.stringify(result.payload)).toContain("not connected");
    // 未发出任何 navigate / newTab 命令
    expect(calls.filter((c) => ["navigate", "newTab"].includes(c.command.method))).toHaveLength(0);

    // list 报告 defaultBrowserConnected=false
    const listed = await toolByName(tools, "zcode_browser_list").execute({});
    expect(listed.payload).toMatchObject({
      defaultBrowser: "Google Chrome",
      defaultBrowserConnected: false,
    });
  });

  it("honors explicit browserId and errors when unknown without silent fallback", async () => {
    const { calls, port } = createFakePort({
      browsers: [descriptor("iab:1", "iab"), descriptor("cdp:9", "cdp")],
    });
    const tools = buildZcodeHostBrowserTools(context(port), port);
    const open = toolByName(tools, "zcode_browser_open");
    const okResult = await open.execute({ url: "http://localhost:5173", browserId: "cdp:9" });
    expect(okResult.isError).toBeUndefined();
    expect(okResult.payload).toMatchObject({ browserId: "cdp:9" });
    // CDP 不需要侧边栏 visibility 展开
    expect(calls.some((c) => c.command.method === "browserVisibilitySet")).toBe(false);

    const missing = await open.execute({ url: "http://localhost:5173", browserId: "nope" });
    expect(missing.isError).toBe(true);
  });

  it("drives tabs actions by stable tabId, ax state/batch/dialog abort, screenshot images channel and escape forwarding", async () => {
    const { calls, port } = createFakePort();
    const tools = buildZcodeHostBrowserTools(context(port), port);

    const tabs = toolByName(tools, "zcode_browser_tabs");
    const listed = await tabs.execute({ action: "list" });
    expect(listed.payload).toMatchObject({ userTabs: [{ tabId: "user-tab-9" }] });
    const claimed = await tabs.execute({ action: "claim", tabId: "user-tab-9" });
    expect(claimed.isError).toBeUndefined();
    expect(calls.at(-1)?.command).toEqual({ method: "claimTab", tabId: "user-tab-9" });

    const ax = toolByName(tools, "zcode_browser_ax");
    const state = await ax.execute({ action: "state" });
    expect(state.isError).toBeUndefined();
    expect(calls.at(-1)?.command).toMatchObject({ method: "ax", action: "state" });

    const batch = await ax.execute({
      action: "batch",
      steps: [
        { kind: "type", nodeId: 12, text: "hello" },
        { kind: "click", nodeId: 11 },
      ],
    });
    expect(batch.isError).toBeUndefined();
    const sent = calls.at(-1)?.command as Extract<
      BrowserCommand,
      { method: "ax"; action: "batch" }
    >;
    expect(sent.steps).toHaveLength(2);
    expect(sent.returnState).toBe(true);
    expect((batch.payload as Record<string, unknown>).action).toMatchObject({
      kind: "batch",
      completed: 2,
    });

    // JS 弹窗中止：backend 返回 dialog + aborted，原样透出给模型处理
    const dialogPort = createFakePort({
      onCommand: (command) =>
        command.method === "ax"
          ? axResult("https://example.com", "Dialog", {
              ax: {
                ...axResult("https://example.com").ax!,
                dialog: { type: "confirm", message: "Leave?" },
                action: {
                  kind: "click",
                  nodeId: 11,
                  navigated: false,
                  settled: true,
                  elapsedMs: 5,
                  aborted: true,
                  abortReason: "dialog",
                  dialog: { type: "confirm", message: "Leave?" },
                },
              },
            })
          : undefined,
    });
    const dialogAx = toolByName(
      buildZcodeHostBrowserTools(context(dialogPort.port), dialogPort.port),
      "zcode_browser_ax",
    );
    const aborted = await dialogAx.execute({ action: "click", nodeId: 11 });
    expect(JSON.stringify(aborted.payload)).toContain("dialog");
    expect(JSON.stringify(aborted.payload)).toContain("Leave?");

    // 非法 batch 步数（>20）直接拒绝且不发出 port 命令
    const beforeCount = calls.length;
    const tooMany = await ax.execute({
      action: "batch",
      steps: Array.from({ length: 21 }, (_, i) => ({ kind: "click", nodeId: i + 1 })),
    });
    expect(tooMany.isError).toBe(true);
    expect(calls.length).toBe(beforeCount);

    // screenshot 图片走 outcome.images，不进文本 payload
    const shot = await toolByName(tools, "zcode_browser_screenshot").execute({ fullPage: true });
    expect(shot.images?.[0]?.mimeType).toBe("image/png");
    expect(JSON.stringify(shot.payload)).not.toContain("base64");

    // escape 转发 click 坐标、handle_dialog 和 evaluate
    await toolByName(tools, "zcode_browser_escape").execute({
      kind: "click",
      x: 10,
      y: 20,
      button: "right",
    });
    expect(calls.at(-1)?.command).toMatchObject({ method: "click", x: 10, y: 20, button: "right" });
    await toolByName(tools, "zcode_browser_escape").execute({
      kind: "handle_dialog",
      accept: true,
    });
    expect(calls.at(-1)?.command).toEqual({ method: "handleDialog", accept: true });
    const evaluated = await toolByName(tools, "zcode_browser_escape").execute({
      kind: "evaluate",
      expression: "1+1",
    });
    expect(evaluated.payload).toMatchObject({ ok: true, value: 42 });
  });
});

describe("Antigravity browser system-prompt contract & prompt cache (Ticket 05 §2.3)", () => {
  it("documents real zcode_browser_* tools, AX Fast Path priority, and non-technical reporting without agent.browsers", () => {
    const append = renderAntigravitySystemPromptAppend({
      workspaceRoot: "/workspace/demo",
      workingDirectory: "/workspace/demo",
      instructionFiles: [],
    });
    expect(append).toContain("### Browser control");
    expect(append).toContain(
      "close that temporary tab after verification; keep it open only when the user explicitly asks to leave it for viewing",
    );
    for (const name of [
      "`zcode_browser_list`",
      "`zcode_browser_open`",
      "`zcode_browser_ax`",
      "`zcode_browser_tabs`",
      "`zcode_browser_screenshot`",
      "`zcode_browser_escape`",
    ]) {
      expect(append).toContain(name);
    }
    expect(append).toContain("You do not have the native `agent.browsers` JavaScript API");
    expect(append).toContain(
      "do not mention `zcode_browser_*`, tool names, MCP, CDP, or cua-driver",
    );
    expect(append).toContain(
      "Antigravity built-in browser and computer-use (CUA) tools. Those surfaces do not exist inside Zeno",
    );
  });

  it("reuses session/new systemPromptAppend byte-identically on session/resume via systemPromptAppendOverride", async () => {
    const request = {
      mode: "build",
      governanceMode: "native",
      selection: { providerId: "p", modelId: "m" },
      sessionId: "sess_browser_resume",
      workingDirectory: "/tmp/browser-resume",
      workspaceRoot: "/tmp/browser-resume",
    } as never;
    const initialize = {
      capabilities: {},
      raw: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
    } as never;

    const newParams = await buildAntigravitySessionParams({
      hookMcpServers: [],
      initialize,
      options: { hooks: { buildSystemPromptAppend: () => "custom-override-untouched" } } as never,
      platform: "win32",
      request,
    });
    const stored = ((newParams._meta as Record<string, any>).antigravity.systemPrompt.append ??
      "") as string;
    expect(stored).toContain("### Browser control");

    const resumeParams = await buildAntigravitySessionParams({
      hookMcpServers: [],
      initialize,
      options: { hooks: { buildSystemPromptAppend: () => "MUST-NOT-BE-APPENDED" } } as never,
      platform: "win32",
      request,
      systemPromptAppendOverride: stored,
    });
    const resumed = ((resumeParams._meta as Record<string, any>).antigravity.systemPrompt.append ??
      "") as string;
    expect(resumed).toBe(stored);
    expect(resumed).not.toContain("MUST-NOT-BE-APPENDED");
  });
});
