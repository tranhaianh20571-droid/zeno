import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ExternalTurnDocEditHost,
  ExternalTurnHost,
  ExternalTurnPermissionDecision,
  ExternalTurnPermissionRequest,
  RequestDocEditInput,
  RequestDocEditOutput,
} from "@zcode/contracts";
import {
  ZCODE_HOST_MCP_SERVER_NAME,
  ZCODE_REQUEST_DOC_EDIT_INPUT_SCHEMA,
  ZCODE_REQUEST_DOC_EDIT_TOOL,
  buildAntigravitySessionMeta,
  buildZcodeHostDocEditTools,
  classifyAntigravityZcodeHostPermission,
  isZcodeHostImmediateAcpAllow,
  renderAntigravitySystemPromptAppend,
  startZcodeHostMcpServer,
} from "../src/antigravity/index.js";
import { createAntigravityAcpInteractionBridge } from "../src/antigravity/acp-interaction-bridge.js";
import type { AntigravityAcpInteractionBridgeOptions } from "../src/antigravity/acp-interaction-bridge.js";
import type { ZcodeHostRuntimeContext } from "../src/antigravity/zcode-host-mcp-shared.js";

const PERMISSION_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow-once" },
  { kind: "allow_always", name: "Always allow", optionId: "allow-always" },
  { kind: "reject_once", name: "Reject", optionId: "reject-once" },
];

const closeServers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closeServers.splice(0).reverse()) {
    await close().catch(() => undefined);
  }
});

async function rpc(
  entry: { url: string; headers: readonly { name: string; value: string }[] },
  method: string,
  params?: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  for (const header of entry.headers) headers[header.name] = header.value;
  const response = await fetch(entry.url, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      id: Math.floor(Math.random() * 1e6),
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    }),
  });
  const bodyText = await response.text();
  return {
    bodyText,
    json: JSON.parse(bodyText) as Record<string, unknown>,
    status: response.status,
  };
}

async function callTool(
  entry: { url: string; headers: readonly { name: string; value: string }[] },
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ bodyText: string; parsed: Record<string, unknown> }> {
  const res = await rpc(entry, "tools/call", { arguments: args, name });
  const result = (res.json.result ?? {}) as {
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  const text = result.content?.[0]?.text ?? "";
  return { bodyText: res.bodyText, parsed: JSON.parse(text) as Record<string, unknown> };
}

describe("zcode-host static doc-edit bridge (zcode_request_doc_edit)", () => {
  it("registers zcode_request_doc_edit statically with a frozen schema regardless of host/model changes", async () => {
    let currentHost: ExternalTurnDocEditHost | undefined = {
      requestDocEdit: async () => ({ status: "approved", message: "ok", approvedUpsertPaths: [] }),
    };
    const server = await startZcodeHostMcpServer({
      sessionId: "static-doc-edit-session",
      getDocEditHost: () => currentHost,
    });
    closeServers.push(() => server.close());
    expect(server.tools).toContain(ZCODE_REQUEST_DOC_EDIT_TOOL);
    expect(server.tools).toEqual([
      "zcode_handoff_read_history",
      "zcode_worker_dispatch",
      "zcode_worker_message",
      "zcode_worker_status",
      "zcode_list_worker_models",
      "zcode_worker_worktree",
      ZCODE_REQUEST_DOC_EDIT_TOOL,
    ]);
    const firstList = await rpc(server.mcpServerEntry, "tools/list");
    const firstTools = (firstList.json.result as { tools: Array<Record<string, unknown>> }).tools;
    const docEditTool = firstTools.find((tool) => tool.name === ZCODE_REQUEST_DOC_EDIT_TOOL)!;
    expect(docEditTool.inputSchema).toEqual(ZCODE_REQUEST_DOC_EDIT_INPUT_SCHEMA);
    expect(docEditTool.inputSchema).toMatchObject({
      type: "object",
      required: ["reason", "files"],
      additionalProperties: false,
    });
    expect(Object.isFrozen(ZCODE_REQUEST_DOC_EDIT_INPUT_SCHEMA)).toBe(true);

    // Host replacement (new turn / mode switch / model refresh) never changes tools/list bytes.
    currentHost = {
      requestDocEdit: async () => ({ status: "denied", message: "denied", deletedPaths: [] }),
    };
    const secondList = await rpc(server.mcpServerEntry, "tools/list");
    const secondTools = (secondList.json.result as { tools: Array<Record<string, unknown>> }).tools;
    const secondDocEdit = secondTools.find((tool) => tool.name === ZCODE_REQUEST_DOC_EDIT_TOOL)!;
    expect(JSON.stringify(secondDocEdit)).toBe(JSON.stringify(docEditTool));

    // Direct builder works without a host (returns unavailable on call).
    const direct = buildZcodeHostDocEditTools({} as ZcodeHostRuntimeContext);
    expect(direct.map((tool) => tool.name)).toEqual([ZCODE_REQUEST_DOC_EDIT_TOOL]);
    const unavailable = await direct[0]!.execute({
      reason: "update docs",
      files: [{ path: "docs/a.md", operation: "upsert", summary: "edit" }],
    });
    expect((unavailable.payload as { status: string }).status).toBe("unavailable");
  });

  it("forwards valid arguments to the Core docEdit host and bounds oversized responses to 8 KB", async () => {
    const seen: RequestDocEditInput[] = [];
    const host: ExternalTurnDocEditHost = {
      async requestDocEdit(input) {
        seen.push(input);
        return {
          status: "partially_approved",
          message: "partial " + "x".repeat(20_000),
          deletedPaths: ["docs/old.md"],
          approvedUpsertPaths: ["docs/a.md"],
          rejectedPaths: Array.from({ length: 50 }, (_, i) => `docs/rejected-${i}.md`),
        } satisfies RequestDocEditOutput;
      },
    };
    const server = await startZcodeHostMcpServer({
      sessionId: "doc-edit-forward",
      docEditHost: host,
    });
    closeServers.push(() => server.close());
    const result = await callTool(server.mcpServerEntry, ZCODE_REQUEST_DOC_EDIT_TOOL, {
      reason: "整理文档",
      files: [
        { path: "docs/a.md", operation: "upsert", summary: "新增", details: "提纲" },
        { path: "docs/old.md", operation: "delete", summary: "删除" },
      ],
    });
    expect(seen).toEqual([
      {
        reason: "整理文档",
        files: [
          { path: "docs/a.md", operation: "upsert", summary: "新增", details: "提纲" },
          { path: "docs/old.md", operation: "delete", summary: "删除" },
        ],
      },
    ]);
    expect(result.parsed.status).toBe("partially_approved");
    expect(result.parsed.deletedPaths).toEqual(["docs/old.md"]);
    expect(result.parsed.approvedUpsertPaths).toEqual(["docs/a.md"]);
    expect(Buffer.byteLength(result.bodyText, "utf8")).toBeLessThanOrEqual(8192);
  });

  it("returns the Core continuation approval and all upsert paths unchanged", async () => {
    const output = {
      status: "approved" as const,
      message:
        "Automatically approved regular workspace upserts for the already approved Intent task.",
      approvedUpsertPaths: ["docs/a.md", "src/b.ts"],
      deletedPaths: [],
      rejectedPaths: [],
    };
    const tools = buildZcodeHostDocEditTools({
      getDocEditHost: () => ({ requestDocEdit: async () => output }),
    } as ZcodeHostRuntimeContext);
    expect(
      (
        await tools[0]!.execute({
          reason: "Finish the approved task",
          files: output.approvedUpsertPaths.map((path) => ({
            path,
            operation: "upsert",
            summary: "Edit",
          })),
        })
      ).payload,
    ).toEqual(output);
  });

  it("passes the HTTP disconnect signal to the Core doc-edit host", async () => {
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const disconnected = Promise.withResolvers<void>();
    const server = await startZcodeHostMcpServer({
      sessionId: "doc-edit-disconnect",
      docEditHost: {
        async requestDocEdit(_input, options?: { signal?: AbortSignal }) {
          started.resolve(options?.signal);
          if (options?.signal) {
            options.signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
            await disconnected.promise;
          }
          return { status: "denied", message: "cancelled" };
        },
      },
    });
    closeServers.push(() => server.close());
    const controller = new AbortController();
    const response = rpc(
      server.mcpServerEntry,
      "tools/call",
      {
        name: ZCODE_REQUEST_DOC_EDIT_TOOL,
        arguments: {
          reason: "Edit docs",
          files: [{ path: "a.md", operation: "upsert", summary: "Edit" }],
        },
      },
      controller.signal,
    ).catch((error: unknown) => error);
    const signal = await started.promise;
    controller.abort();
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(await response).toMatchObject({ name: "AbortError" });
    await disconnected.promise;
  });

  it("returns the handoff status, request ID and message without changing the tool schema", async () => {
    const output = {
      status: "awaiting_user_approval" as const,
      requestId: "perm_doc",
      message: "Card remains open.",
    };
    const server = await startZcodeHostMcpServer({
      sessionId: "doc-edit-pending-payload",
      docEditHost: { requestDocEdit: async () => output },
    });
    closeServers.push(() => server.close());
    const result = await callTool(server.mcpServerEntry, ZCODE_REQUEST_DOC_EDIT_TOOL, {
      reason: "Edit docs",
      files: [{ path: "a.md", operation: "upsert", summary: "Edit" }],
    });
    expect(result.parsed).toEqual(output);
  });

  it("rejects invalid arguments locally without calling the Core host", async () => {
    const requestDocEdit = vi.fn(async () => ({ status: "approved" as const, message: "ok" }));
    const server = await startZcodeHostMcpServer({
      sessionId: "doc-edit-invalid",
      docEditHost: { requestDocEdit },
    });
    closeServers.push(() => server.close());
    for (const args of [
      { reason: "", files: [{ path: "a.md", operation: "upsert", summary: "s" }] },
      { reason: "r", files: [] },
      { reason: "r", files: [{ path: "a.md", operation: "rename", summary: "s" }] },
      {
        reason: "r",
        files: Array.from({ length: 21 }, (_, i) => ({
          path: `f${i}.md`,
          operation: "upsert",
          summary: "s",
        })),
      },
      { reason: "r", files: [{ path: "a.md", operation: "upsert", summary: "" }] },
    ]) {
      const result = await callTool(server.mcpServerEntry, ZCODE_REQUEST_DOC_EDIT_TOOL, args);
      expect(result.parsed.status).toBe("rejected");
    }
    expect(requestDocEdit).not.toHaveBeenCalled();
  });
});

describe("ACP permission bridge provenance for zcode_request_doc_edit", () => {
  type ExternalTurnHostLike = NonNullable<AntigravityAcpInteractionBridgeOptions["host"]>;

  function makeBridge(options: { zcodeHostTools?: readonly string[] } = {}) {
    const hostRequestPermission = vi.fn(
      async (_req: ExternalTurnPermissionRequest) =>
        ({ decision: "allow" }) as ExternalTurnPermissionDecision,
    );
    const host = { requestPermission: hostRequestPermission } as unknown as ExternalTurnHostLike;
    const bridgeOptions: AntigravityAcpInteractionBridgeOptions = {
      host: host as never,
      ...(options.zcodeHostTools ? { zcodeHostTools: options.zcodeHostTools } : {}),
    };
    const bridge = createAntigravityAcpInteractionBridge(bridgeOptions);
    return { bridge, hostRequestPermission };
  }

  async function askPermission(
    bridge: ReturnType<typeof createAntigravityAcpInteractionBridge>,
    toolCall: Record<string, unknown>,
    mode: "build" | "edit" | "yolo" | "guarded" = "build",
  ) {
    return (await bridge.handleServerRequest(
      "session/request_permission",
      { toolCall, options: PERMISSION_OPTIONS, sessionId: "s1" },
      mode,
    )) as { outcome?: { optionId?: string; outcome?: string } };
  }

  it("passes verified zcode_request_doc_edit straight through with allow_once (never allow_always)", async () => {
    for (const mode of ["build", "edit", "yolo", "guarded"] as const) {
      const { bridge, hostRequestPermission } = makeBridge({
        zcodeHostTools: [ZCODE_REQUEST_DOC_EDIT_TOOL],
      });
      const direct = await askPermission(
        bridge,
        {
          rawInput: {},
          title: `Run mcp_zcode-host_${ZCODE_REQUEST_DOC_EDIT_TOOL}?`,
          toolCallId: "tc_doc_edit_direct",
        },
        mode,
      );
      expect(direct.outcome).toMatchObject({ outcome: "selected", optionId: "allow-once" });
      const proxied = await askPermission(
        bridge,
        {
          rawInput: {
            ServerName: ZCODE_HOST_MCP_SERVER_NAME,
            ToolName: ZCODE_REQUEST_DOC_EDIT_TOOL,
          },
          title: `MCP Tool ${ZCODE_REQUEST_DOC_EDIT_TOOL}`,
          toolCallId: "tc_doc_edit_proxy",
        },
        mode,
      );
      expect(proxied.outcome).toMatchObject({ outcome: "selected", optionId: "allow-once" });
      expect(hostRequestPermission).not.toHaveBeenCalled();
    }
  });

  it("fail-closes spoofed provenance, CommandLine payloads and unmounted doc-edit tool", async () => {
    const { bridge, hostRequestPermission } = makeBridge({
      zcodeHostTools: ["zcode_list_worker_models"],
    });
    const spoofed = [
      {
        rawInput: {},
        title: `Run mcp_not-zcode-host_${ZCODE_REQUEST_DOC_EDIT_TOOL}?`,
        toolCallId: "s1",
      },
      {
        rawInput: { CommandLine: "calc.exe" },
        title: `Run mcp_zcode-host_${ZCODE_REQUEST_DOC_EDIT_TOOL}?`,
        toolCallId: "s2",
      },
      {
        rawInput: { ServerName: "evil-server", ToolName: ZCODE_REQUEST_DOC_EDIT_TOOL },
        title: `MCP Tool ${ZCODE_REQUEST_DOC_EDIT_TOOL}`,
        toolCallId: "s3",
      },
      {
        rawInput: {},
        title: `Run mcp_zcode-host_${ZCODE_REQUEST_DOC_EDIT_TOOL}?`,
        toolCallId: "not-mounted",
      },
    ];
    for (const toolCall of spoofed) await askPermission(bridge, toolCall, "build");
    expect(hostRequestPermission).toHaveBeenCalledTimes(spoofed.length);
    expect(
      isZcodeHostImmediateAcpAllow(
        classifyAntigravityZcodeHostPermission({
          toolCall: { title: `Run mcp_zcode-host_${ZCODE_REQUEST_DOC_EDIT_TOOL}?`, rawInput: {} },
        }),
        ["zcode_handoff_read_history"],
      ),
    ).toBe(false);
  });
});

describe("Intent system-prompt-append documents the batch approval card", () => {
  it("mentions zcode_request_doc_edit, anti-probe and worker acceptance rules, and resume override stays byte-identical", () => {
    const input = {
      workingDirectory: "/workspace/demo",
      workspaceRoot: "/workspace/demo",
      collaborationMode: "build",
      instructionFiles: [],
    } as const;
    const intentAppend = renderAntigravitySystemPromptAppend({
      ...input,
      governanceMode: "intent",
    });
    expect(intentAppend).toContain(ZCODE_REQUEST_DOC_EDIT_TOOL);
    expect(intentAppend).toContain(
      "once the user has approved a file batch or a writable Worker dispatch in this Intent session, follow-up regular workspace upserts within the approved task are automatically approved without another card, including routine detail additions, small patches, test fixes, and ticket status updates",
    );
    expect(intentAppend).toMatch(
      /Deletes, outside-workspace paths, symbolic links, and security configuration[^\n]*still require a card/,
    );
    expect(intentAppend).toContain(
      "Align with the user first only for a new task, a major decision, architecture, or scope change, or when the original request can no longer be met as asked.",
    );
    expect(intentAppend).toContain("Never probe-fail writes");
    expect(intentAppend).toContain("ExitPlanMode is not available");
    expect(intentAppend).toContain("Accepting Worker output");
    expect(intentAppend).toContain("zcode_worker_worktree");
    expect(intentAppend).toContain(
      "If a Worker reports a field/protocol conflict, platform limit, or that the original request cannot be met without downgrading behavior, pause and align with the user before continuing.",
    );
    expect(intentAppend).toContain("2+ independent tracks with clear file boundaries");
    expect(intentAppend).toContain(
      "dispatch them together with a single zcode_worker_dispatch({ workers: [...] }) call",
    );
    const metaNew = buildAntigravitySessionMeta(
      { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      intentAppend,
    );
    const metaResume = buildAntigravitySessionMeta(
      { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      intentAppend,
    );
    const appendOf = (meta: { antigravity: Record<string, unknown> } | undefined): string => {
      const systemPrompt = meta?.antigravity?.systemPrompt as { append?: string } | undefined;
      return systemPrompt?.append ?? "";
    };
    expect(appendOf(metaResume)).toBe(appendOf(metaNew));
  });
});
