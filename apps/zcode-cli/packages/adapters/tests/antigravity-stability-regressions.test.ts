import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAntigravityGuardrailHookCommand } from "../src/antigravity/builtin-guardrail-hook.js";
import { buildAntigravityHookShimCommand } from "../src/antigravity/hook-shim-deployer.js";
import { renderAntigravitySystemPromptAppend } from "../src/antigravity/system-prompt-append.js";
import { normalizeAntigravityBuiltinTool } from "../src/antigravity/acp-event-translator-utils.js";
import { createAntigravityAcpEventTranslator } from "../src/antigravity/acp-event-translator.js";
import { buildBudgetedHandoff, HandoffHistoryStore, readBudgetedHandoffImages } from "../src/antigravity/handoff-builder.js";
import { startZcodeHostMcpServer } from "../src/antigravity/zcode-host-mcp-server.js";
import type { MessageWithParts } from "@zcode/contracts";
import { AntigravityChildWorkWatcher } from "../src/antigravity/child-work-watcher.js";
import { AntigravityChildWorkProjector } from "../src/antigravity/child-work-projector.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { force: true, recursive: true });
  }
});

describe("Antigravity hook commands inject ELECTRON_RUN_AS_NODE=1", () => {
  it("sets ELECTRON_RUN_AS_NODE=1 for guardrail hook on win32 and posix", () => {
    const winCmd = buildAntigravityGuardrailHookCommand({
      platform: "win32",
      execPath: String.raw`D:\Zeno\Zeno.exe`,
      scriptPath: String.raw`D:\Zeno\data\guardrail-pretool.mjs`,
    });
    expect(winCmd).toContain("ELECTRON_RUN_AS_NODE=1");
    expect(winCmd).toContain("cmd.exe /d /s /c");

    const posixCmd = buildAntigravityGuardrailHookCommand({
      platform: "linux",
      execPath: "/Applications/Zeno.app/Contents/MacOS/Zeno",
      scriptPath: "/tmp/guardrail-pretool.mjs",
    });
    expect(posixCmd.startsWith("ELECTRON_RUN_AS_NODE=1 ")).toBe(true);
  });

  it("sets ELECTRON_RUN_AS_NODE=1 for hook shim on win32 and posix", () => {
    const winCmd = buildAntigravityHookShimCommand({
      platform: "win32",
      execPath: String.raw`D:\Zeno\Zeno.exe`,
      scriptPath: String.raw`D:\Zeno\data\hook-shim.mjs`,
      eventName: "PreToolUse",
    });
    expect(winCmd).toContain("ELECTRON_RUN_AS_NODE=1");
    expect(winCmd).toContain("PreToolUse");

    const posixCmd = buildAntigravityHookShimCommand({
      platform: "darwin",
      execPath: "/Applications/Zeno.app/Contents/MacOS/Zeno",
      scriptPath: "/tmp/hook-shim.mjs",
      eventName: "PreToolUse",
    });
    expect(posixCmd.startsWith("ELECTRON_RUN_AS_NODE=1 ")).toBe(true);
  });
});

describe("Antigravity system prompt convergence & pre-execution summary", () => {
  it("includes convergence, batching, and pre-execution summary in Intent mode", () => {
    const prompt = renderAntigravitySystemPromptAppend({
      workspaceRoot: "/repo",
      workingDirectory: "/repo",
      governanceMode: "intent",
      collaborationMode: "build",
    });
    expect(prompt).toContain("When you have enough information to act, act.");
    expect(prompt).toContain("Batch independent tool calls in parallel");
    expect(prompt).toContain("do NOT mix read-only queries with write or side-effecting operations");
    expect(prompt).toContain("report the root cause, scope, key changes, and verification plan");
    expect(prompt).toContain("Wait for explicit user confirmation");
    expect(prompt).toContain("unless the user's current message explicitly authorizes");
  });

  it("includes convergence, batching, and Q&A vs edit guidance in Native mode", () => {
    const prompt = renderAntigravitySystemPromptAppend({
      workspaceRoot: "/repo",
      workingDirectory: "/repo",
      governanceMode: "native",
      collaborationMode: "yolo",
    });
    expect(prompt).toContain("When you have enough information to act, act.");
    expect(prompt).toContain("For Q&A and diagnosis requests, answer directly");
    expect(prompt).toContain("Batch independent tool calls in parallel");
  });
});

describe("Antigravity ACP reasoning chunks", () => {
  it("keeps reasoning open across whitespace before text, and preserves whitespace within text", async () => {
    const kinds: string[] = [];
    const translator = createAntigravityAcpEventTranslator({
      modelId: "gemini",
      host: {
        ensureAssistantMessage: async () => "msg-1",
        upsertPart: async () => undefined,
        emitEvent: async (_type: string, payload: { kind: string }) => {
          kinds.push(payload.kind);
        },
      } as never,
    });
    const chunk = (sessionUpdate: string, text: string) =>
      translator.handleNotification("session/update", {
        update: { sessionUpdate, content: { type: "text", text } },
      });
    await chunk("agent_thought_chunk", "Thought A");
    await chunk("agent_message_chunk", "\n");
    await chunk("agent_thought_chunk", "Thought B");
    await chunk("agent_message_chunk", "Answer");
    await chunk("agent_message_chunk", "\n");
    await expect(translator.finalize()).resolves.toMatchObject({ response: "Answer\n" });
    expect(kinds).toEqual([
      "reasoning_start", "reasoning_delta", "reasoning_delta", "reasoning_end",
      "text_start", "text_delta", "text_delta", "text_end",
    ]);
  });
});

describe("Antigravity handoff image readback", () => {
  it("retains mixed and inline attachments without persisting the payload", () => {
    const store = new HandoffHistoryStore();
    const result = buildBudgetedHandoff([{
      info: { id: "mixed", role: "user", time: { created: 1 } },
      parts: [
        { type: "text", text: "See attachments" },
        { type: "file", id: "inline-part", url: "data:image/png;base64,YQ==", mime: "image/png" },
        { type: "file", url: "notes.txt", mime: "text/plain", filename: "notes.txt" },
      ],
    }] as unknown as MessageWithParts[], { sessionId: "test", store });
    expect(result.text).toContain("See attachments");
    expect(result.text).toContain("[File attachment: notes.txt (text/plain), entry=mixed]");
    expect(result.imageCandidates).toEqual([{ entryId: "mixed", mime: "image/png", ref: "inline:inline-part" }]);
    expect(JSON.stringify(store.get("test", "mixed"))).not.toContain("YQ==");
  });

  it("selects newest usable images within the byte and count caps, then preserves order", async () => {
    const mib = 1024 * 1024;
    const attachments = ["oldest", "old", "middle", "too-large", "broken", "newest"].map((ref) => ({
      mime: "image/png", ref,
    }));
    const reads: string[] = [];
    const result = await readBudgetedHandoffImages(attachments, async (ref) => {
      reads.push(ref);
      if (ref === "broken") throw new Error("unavailable");
      const bytes = ref === "newest" ? 6 * mib : ref === "too-large" ? 3 * mib : mib;
      return { dataBase64: ref, mimeType: "image/png", bytes };
    });
    expect(reads).toEqual(["newest", "broken", "too-large", "middle", "old"]);
    expect(result.images.map(({ dataBase64 }) => dataBase64)).toEqual(["old", "middle", "newest"]);
    expect(result.totalBytes).toBe(8 * mib);
  });

  it("keeps MCP text paginated and returns standard image blocks only on demand", async () => {
    const store = new HandoffHistoryStore();
    const attachments = [{ mime: "image/png", ref: "zcode-artifact://history/image", fileName: "shot.png" }];
    const entry = { attachments, id: "entry", kind: "dialogue" as const, text: "你好".repeat(5_000), timestamp: 1, sequence: 0 };
    store.register("history", [entry]);
    store.register("foreign", [{ ...entry, id: "foreign-entry" }]);
    const reads: string[] = [];
    const server = await startZcodeHostMcpServer({
      sessionId: "history",
      handoffStore: store,
      readImageAttachment: async (ref) => {
        reads.push(ref);
        return { dataBase64: "YQ==", mimeType: "image/png", bytes: 1 };
      },
    });
    try {
      const call = async (entryId: string, includeImages?: boolean) => {
        const response = await fetch(server.url, {
          method: "POST",
          headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
          body: JSON.stringify({
            id: 1, jsonrpc: "2.0", method: "tools/call",
            params: { name: "zcode_handoff_read_history", arguments: { entryId, includeImages } },
          }),
        });
        expect(response.ok).toBe(true);
        const { result } = await response.json() as {
          result: { content: [{ text: string }, ...unknown[]]; isError?: boolean };
        };
        return result;
      };
      const metadata = await call("entry");
      expect(metadata.content).toHaveLength(1);
      expect(reads).toEqual([]);
      expect(Buffer.byteLength(metadata.content[0].text)).toBeLessThanOrEqual(8 * 1024);
      expect(JSON.parse(metadata.content[0].text)).toMatchObject({ attachments, hasMore: true });
      const withImage = await call("entry", true);
      expect(withImage.content).toEqual([
        metadata.content[0], { type: "image", data: "YQ==", mimeType: "image/png" },
      ]);
      expect(await call("foreign-entry", true)).toMatchObject({ isError: true });
      expect(reads).toEqual([attachments[0]?.ref]);
    } finally {
      await server.close();
    }
  });
});

describe("Antigravity built-in tool normalization for summary group folding", () => {
  it("normalizes read/write/edit/grep/find/list built-in tools", () => {
    expect(
      normalizeAntigravityBuiltinTool(
        { name: "read_file" },
        { Path: "/repo/a.ts" },
        "read_file",
      ),
    ).toMatchObject({ toolName: "Read", kind: "read", input: { file_path: "/repo/a.ts" } });
    expect(
      normalizeAntigravityBuiltinTool(
        { name: "edit_file" },
        { Path: "/repo/a.ts" },
        "edit_file",
      ),
    ).toMatchObject({ toolName: "Edit", kind: "edit", input: { file_path: "/repo/a.ts" } });
    expect(
      normalizeAntigravityBuiltinTool(
        { name: "write_file" },
        { Path: "/repo/b.ts" },
        "write_file",
      ),
    ).toMatchObject({ toolName: "Write", kind: "edit", input: { file_path: "/repo/b.ts" } });
    expect(
      normalizeAntigravityBuiltinTool(
        { name: "grep_search" },
        { Query: "foo", SearchPath: "/repo" },
        "grep_search",
      ),
    ).toMatchObject({
      toolName: "Grep",
      kind: "search",
      input: { pattern: "foo", path: "/repo" },
    });
    expect(
      normalizeAntigravityBuiltinTool(
        { name: "find_by_name" },
        { Pattern: "*.ts", SearchDirectory: "/repo" },
        "find_by_name",
      ),
    ).toMatchObject({
      toolName: "Glob",
      kind: "search",
      input: { pattern: "*.ts", path: "/repo" },
    });
    expect(
      normalizeAntigravityBuiltinTool({ name: "list_dir" }, { DirectoryPath: "/repo" }, "list_dir"),
    ).toMatchObject({ toolName: "list_dir", kind: "search", input: { path: "/repo" } });
  });
});

describe("Antigravity zombie subagent settlement and discovery grace guard", () => {
  it("settles stale SUBAGENT_STATE_ALIVE records to stopped after system global stop notice", async () => {
    const profileDir = await mkdtemp(join(tmpdir(), "zcode-agy-zombie-"));
    roots.push(profileDir);
    const rootId = "conv-root";
    const childId = "conv-child-stale";
    const brainRoot = join(profileDir, "antigravity-acp", "brain", rootId, ".system_generated");
    const subagentsDir = join(brainRoot, "subagents");
    const messagesDir = join(brainRoot, "messages");
    await mkdir(subagentsDir, { recursive: true });
    await mkdir(messagesDir, { recursive: true });

    const childFile = join(subagentsDir, `${childId}.json`);
    await writeFile(
      childFile,
      JSON.stringify({ id: childId, role: "Worker", state: "SUBAGENT_STATE_ALIVE" }),
      "utf8",
    );
    const earlier = new Date("2026-12-30T10:00:00.000Z");
    await utimes(childFile, earlier, earlier);

    const stopNoticeFile = join(messagesDir, "stop.json");
    await writeFile(
      stopNoticeFile,
      JSON.stringify({
        sender: "system",
        timestamp: "2026-12-30T10:01:00.000Z",
        content: "All your subagents and background tasks have been stopped due to user force cancellation.",
      }),
      "utf8",
    );

    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: rootId,
    });
    const scan = await watcher.poll(0);
    expect(scan.children).toHaveLength(1);
    expect(scan.children[0]?.status).toBe("stopped");
    expect(scan.hasPendingWork).toBe(false);
    await watcher.close();
  });

  it("does not prematurely finalize unbound running invoke_subagent after discovery grace", async () => {
    const profileDir = await mkdtemp(join(tmpdir(), "zcode-agy-grace-"));
    roots.push(profileDir);
    let clock = 1_000;
    const events: Array<{ type: string; payload: unknown }> = [];
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: "conv-root",
    });
    const projector = new AntigravityChildWorkProjector({
      discoveryGraceMs: 1_000,
      host: {
        emitEvent: async (type, payload) => {
          events.push({ type, payload });
        },
        upsertPart: async () => undefined,
      } as never,
      modelId: "gemini",
      now: () => clock,
      parentSessionId: "sess-1" as never,
      watcher,
    });

    await projector.resolveToolCall({
      toolCallId: "tc-1",
      title: "invoke_subagent",
      rawInput: { Role: "Researcher", Prompt: "Check repo" },
      status: "in_progress",
    });
    clock = 5_000;
    await projector.poll();
    expect(projector.hasPendingBackgroundWork()).toBe(true);
    expect(events.some((event) => event.type === "subagent_stopped")).toBe(false);
    await projector.close();
  });

  it("ignores late transcript steps after finalizeLaunch and persists child report as text part", async () => {
    const profileDir = await mkdtemp(join(tmpdir(), "zcode-agy-finalize-"));
    roots.push(profileDir);
    const rootId = "conv-root";
    const childId = "conv-child-1";
    const subagentsDir = join(
      profileDir,
      "antigravity-acp",
      "brain",
      rootId,
      ".system_generated",
      "subagents",
    );
    const messagesDir = join(
      profileDir,
      "antigravity-acp",
      "brain",
      rootId,
      ".system_generated",
      "messages",
    );
    const childLogsDir = join(
      profileDir,
      "antigravity-acp",
      "brain",
      childId,
      ".system_generated",
      "logs",
    );
    await mkdir(subagentsDir, { recursive: true });
    await mkdir(messagesDir, { recursive: true });
    await mkdir(childLogsDir, { recursive: true });

    const transcriptPath = join(childLogsDir, "transcript.jsonl");
    await writeFile(
      transcriptPath,
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        stepIndex: 0,
        createdAt: "2026-12-30T10:00:01.000Z",
        thinking: "Inspecting workspace",
        toolCalls: [{ name: "read_file", args: { Path: "/repo/a.ts" } }],
      })}\n${JSON.stringify({
        type: "TOOL_RESULT",
        stepIndex: 1,
        createdAt: "2026-12-30T10:00:02.000Z",
        content: "file contents",
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(subagentsDir, `${childId}.json`),
      JSON.stringify({
        id: childId,
        role: "Researcher",
        state: "SUBAGENT_STATE_COMPLETED",
      }),
      "utf8",
    );
    await writeFile(
      join(messagesDir, "report-1.json"),
      JSON.stringify({
        sender: childId,
        timestamp: "2026-12-30T10:00:03.000Z",
        content: "Final findings summary",
      }),
      "utf8",
    );

    const childEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const childParts: Array<Record<string, unknown>> = [];
    const savedMessages: Array<Record<string, unknown>> = [];
    const watcher = new AntigravityChildWorkWatcher({
      profileDir,
      rootConversationId: rootId,
    });
    const projector = new AntigravityChildWorkProjector({
      host: {
        emitEvent: async () => undefined,
        upsertPart: async () => undefined,
        childSessions: {
          ensureSubagentSession: async () => undefined,
          saveMessage: async (input: Record<string, unknown>) => {
            savedMessages.push(input);
          },
          upsertPart: async (input: { part: Record<string, unknown> }) => {
            childParts.push(input.part);
          },
          emitEvent: async (_sessionId: string, type: string, payload: Record<string, unknown>) => {
            childEvents.push({ type, payload });
          },
        },
      } as never,
      modelId: "gemini",
      now: () => 2_000,
      watcher,
    });

    await projector.resolveToolCall({
      toolCallId: "tc-report",
      title: "invoke_subagent",
      rawInput: { Role: "Researcher", Prompt: "Check repo" },
      status: "completed",
    });

    await projector.poll();

    const textParts = childParts.filter(
      (part) => part.type === "text" && part.text === "Final findings summary",
    );
    expect(textParts).toHaveLength(1);
    const modelComplete = childEvents.find((event) => event.type === "model_complete");
    const turnComplete = childEvents.find((event) => event.type === "turn_complete");
    expect(modelComplete?.payload.content).toBe("Final findings summary");
    expect(turnComplete?.payload.response).toBe("Final findings summary");
    expect(savedMessages.at(-1)).toMatchObject({ finish: "stop", completedAt: 2_000 });

    const eventCountAfterFinalize = childEvents.length;
    const partCountAfterFinalize = childParts.length;

    // 模拟 finalize 之后磁盘又冒出迟到 transcript 步骤：不得继续向已闭合子会话追加事件或 running 工具。
    await writeFile(
      transcriptPath,
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        stepIndex: 0,
        createdAt: "2026-12-30T10:00:01.000Z",
        thinking: "Inspecting workspace",
        toolCalls: [{ name: "read_file", args: { Path: "/repo/a.ts" } }],
      })}\n${JSON.stringify({
        type: "TOOL_RESULT",
        stepIndex: 1,
        createdAt: "2026-12-30T10:00:02.000Z",
        content: "file contents",
      })}\n${JSON.stringify({
        type: "PLANNER_RESPONSE",
        stepIndex: 2,
        createdAt: "2026-12-30T10:00:05.000Z",
        toolCalls: [{ name: "run_command", args: { CommandLine: "echo late" } }],
      })}\n`,
      "utf8",
    );
    await projector.poll();

    expect(childEvents.length).toBe(eventCountAfterFinalize);
    expect(childParts.length).toBe(partCountAfterFinalize);
    await projector.close();
  });
});
