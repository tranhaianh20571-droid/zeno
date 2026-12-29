import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureCuaManagedCapabilityFiles } from "../src/main/cuaCapabilityManifest.js";
import { CUA_COMPACT_MAX_SCHEMA_BYTES, CUA_COMPACT_MCP_TOOLS } from "../src/main/cuaCompactFacade.js";
import { CuaMcpBridge } from "../src/main/cuaMcpBridge.js";

const tempDirs: string[] = [];
const bridges: CuaMcpBridge[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-cua-mcp-bridge-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (bridges.length > 0) {
    await bridges.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface FakeChildRecord {
  child: EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: Writable;
    kill: ReturnType<typeof vi.fn>;
  };
  args: string[];
  env: NodeJS.ProcessEnv;
  received: Array<Record<string, unknown>>;
  sendJson: (payload: Record<string, unknown>) => void;
  crash: (code?: number) => void;
}

function createFakeSpawn(options: {
  onMessage?: (record: FakeChildRecord, msg: Record<string, unknown>) => void;
  failInitOnce?: boolean;
  closeStdinBeforeCall?: boolean;
} = {}) {
  const records: FakeChildRecord[] = [];
  let nextPid = 9_000;
  let initFailed = false;
  let closedOnce = false;

  const spawn = vi.fn((_command: string, args: string[], spawnOpts: { env: NodeJS.ProcessEnv }) => {
    const child = new EventEmitter() as FakeChildRecord["child"];
    child.pid = nextPid++;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.signalCode = "SIGKILL";
        child.emit("exit", null, "SIGKILL");
      }
      return true;
    });
    const received: Array<Record<string, unknown>> = [];
    const sendJson = (payload: Record<string, unknown>) => {
      child.stdout.emit("data", `${JSON.stringify(payload)}\n`);
    };
    const crash = (code = 1) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.exitCode = code;
      child.emit("exit", code, null);
    };
    const record: FakeChildRecord = {
      child,
      args,
      env: spawnOpts.env,
      received,
      sendJson,
      crash,
    };
    records.push(record);

    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const lines = chunk.toString("utf8").split("\n").filter(Boolean);
        for (const line of lines) {
          const msg = JSON.parse(line) as Record<string, unknown>;
          received.push(msg);
          if (msg.method === "initialize") {
            if (options.failInitOnce && !initFailed) {
              initFailed = true;
              queueMicrotask(() => crash(1));
              continue;
            }
            queueMicrotask(() => {
              sendJson({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-06-18",
                  serverInfo: { name: "cua-driver", version: "0.88.0" },
                },
              });
            });
            continue;
          }
          if (msg.method === "notifications/initialized" && options.closeStdinBeforeCall && !closedOnce) {
            closedOnce = true;
            queueMicrotask(() => {
              child.stdin.destroy();
            });
            continue;
          }
          if (options.onMessage) {
            options.onMessage(record, msg);
          } else if (msg.method === "tools/call") {
            queueMicrotask(() => {
              sendJson({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [
                    { type: "text", text: JSON.stringify({ ok: true, pid: child.pid, params: msg.params }) },
                  ],
                },
              });
            });
          }
        }
        callback();
      },
    });
    return child as never;
  });

  return { spawn, records };
}

function makeFakeTimers() {
  let now = 1_000;
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; fireAt: number }>();
  return {
    now: () => now,
    setTimer: (callback: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { callback, fireAt: now + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer: ReturnType<typeof setTimeout>) => {
      timers.delete(timer as unknown as number);
    },
    advance: (ms: number) => {
      now += ms;
      for (const [id, entry] of Array.from(timers)) {
        if (entry.fireAt <= now) {
          timers.delete(id);
          entry.callback();
        }
      }
    },
  };
}

async function seedInstalledDriver(dataBaseDir: string): Promise<string> {
  const toolRoot = join(dataBaseDir, ".zcode", "tools", "cua-driver");
  const versionDir = join(toolRoot, "versions", "0.88.0");
  await mkdir(versionDir, { recursive: true });
  const exePath = join(versionDir, "cua-driver.exe");
  await writeFile(exePath, "fake-exe", "utf8");
  await writeFile(
    join(toolRoot, "installed.json"),
    JSON.stringify({
      toolId: "cua-driver",
      version: "0.88.0",
      executablePath: exePath,
    }),
    "utf8",
  );
  await ensureCuaManagedCapabilityFiles(dataBaseDir);
  return exePath;
}

async function postMcp(
  url: string,
  token: string | undefined,
  body: unknown,
  options: { method?: string; signal?: AbortSignal } = {},
): Promise<{ status: number; json: unknown; text: string }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    method: options.method ?? "POST",
    headers,
    body: options.method === "GET" ? undefined : JSON.stringify(body),
    signal: options.signal,
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    json: text ? JSON.parse(text) : undefined,
  };
}

describe("CuaMcpBridge 2b 紧凑门面与 Option C 运行时", () => {
  it("鉴权校验 401/404/405 与 initialize/notifications/ping", async () => {
    const dataBaseDir = await makeTempDir();
    const { spawn } = createFakeSpawn();
    const bridge = new CuaMcpBridge({
      dataBaseDir,
      isEnabled: () => true,
      spawn: spawn as never,
      resolveExecutable: () => ({ source: "none" }),
    });
    bridges.push(bridge);
    const { url, token } = await bridge.start();

    expect((await postMcp(url, undefined, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await postMcp(url, "wrong-token", { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await postMcp(url, "wrong-token", undefined, { method: "GET" })).status).toBe(401);
    expect((await postMcp(url, token, undefined, { method: "DELETE" })).status).toBe(405);
    expect((await postMcp(url.replace("/mcp", "/doctor"), token, undefined, { method: "GET" })).status).toBe(405);
    expect((await postMcp(url.replace("/mcp", "/other"), token, {})).status).toBe(404);
    expect((await postMcp(url.replace("/mcp", "/other"), token, undefined, { method: "GET" })).status).toBe(404);

    const initRes = await postMcp(url, token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(initRes.status).toBe(200);
    expect(initRes.json).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "cua_driver" },
      },
    });

    const notifRes = await postMcp(url, token, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notifRes.status).toBe(202);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("tools/list 内存直返 2 工具静态 Schema（≤ 5.8 KB、无 oneOf/anyOf、readOnlyHint:false）；未安装返回 []", async () => {
    const emptyDir = await makeTempDir();
    const emptySpawn = createFakeSpawn();
    const emptyBridge = new CuaMcpBridge({
      dataBaseDir: emptyDir,
      isEnabled: () => true,
      spawn: emptySpawn.spawn as never,
      resolveExecutable: () => ({ source: "none" }),
    });
    bridges.push(emptyBridge);
    const emptyHandle = await emptyBridge.start();
    const emptyList = await postMcp(emptyHandle.url, emptyHandle.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(emptyList.json).toMatchObject({ result: { tools: [] } });
    expect(emptySpawn.spawn).not.toHaveBeenCalled();

    const dataBaseDir = await makeTempDir();
    await seedInstalledDriver(dataBaseDir);
    const { spawn } = createFakeSpawn();
    const bridge = new CuaMcpBridge({
      dataBaseDir,
      isEnabled: () => true,
      spawn: spawn as never,
      env: { CUA_PERCEPTION_BIN: "C:/agpl.exe" },
    });
    bridges.push(bridge);
    const handle = await bridge.start();
    const listRes = await postMcp(handle.url, handle.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const tools = (listRes.json as { result: { tools: Array<Record<string, unknown>> } }).result.tools;
    expect(tools.map((t) => t.name)).toEqual(["apps", "computer"]);
    for (const tool of tools) {
      expect(tool.annotations).toEqual({ readOnlyHint: false });
    }
    const serialized = JSON.stringify(tools);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(CUA_COMPACT_MAX_SCHEMA_BYTES);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(5_500);
    expect(serialized).not.toContain('"oneOf"');
    expect(serialized).not.toContain('"anyOf"');
    expect(tools).toEqual(CUA_COMPACT_MCP_TOOLS);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("cuaEnabled=false 返回 CUA_DISABLED 且不起进程；非 2 工具白名单一律返回 -32602", async () => {
    const dataBaseDir = await makeTempDir();
    const exePath = await seedInstalledDriver(dataBaseDir);
    let enabled = false;
    const { spawn } = createFakeSpawn();
    const bridge = new CuaMcpBridge({
      dataBaseDir,
      isEnabled: () => enabled,
      spawn: spawn as never,
      resolveExecutable: () => ({ source: "env", path: exePath }),
    });
    bridges.push(bridge);
    const { url, token } = await bridge.start();

    const disabledRes = await postMcp(url, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "apps", arguments: {} },
    });
    expect(disabledRes.json).toMatchObject({ result: { isError: true, content: [{ type: "text" }] } });
    const payloadText = (disabledRes.json as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    expect(JSON.parse(payloadText)).toMatchObject({ error: "CUA_DISABLED", code: "CUA_DISABLED" });
    expect(spawn).not.toHaveBeenCalled();

    enabled = true;
    for (const forbidden of ["browser", "kill_app", "parse_visual_regions", "list_apps", "click", "run_steps", "end_session"]) {
      const badRes = await postMcp(url, token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: forbidden, arguments: {} },
      });
      expect(badRes.json, forbidden).toMatchObject({ error: { code: -32602 } });
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it("apps 全部 7 动作路由、include_apps 合并与参数前置校验（非法不启守护进程）", async () => {
    const dataBaseDir = await makeTempDir();
    const exePath = await seedInstalledDriver(dataBaseDir);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const { spawn } = createFakeSpawn({
      onMessage: (record, msg) => {
        if (msg.method !== "tools/call") return;
        const p = msg.params as { name: string; arguments: Record<string, unknown> };
        calls.push({ name: p.name, args: p.arguments });
        queueMicrotask(() => {
          const payload =
            p.name === "list_windows"
              ? { windows: [{ pid: 101, window_id: 202, title: "Notepad" }] }
              : p.name === "list_apps"
                ? { apps: [{ name: "Notepad" }] }
                : { ok: true, tool: p.name };
          record.sendJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
          });
        });
      },
    });
    const bridge = new CuaMcpBridge({
      dataBaseDir,
      isEnabled: () => true,
      spawn: spawn as never,
      createSocketPath: () => "\\\\.\\pipe\\zcode-cua-apps",
      waitForSocketReady: async () => undefined,
      resolveExecutable: () => ({ source: "env", path: exePath }),
      terminateChild: async () => undefined,
    });
    bridges.push(bridge);
    const { url, token } = await bridge.start();

    // 非法 clipboard_write（缺参数 / 多参数）与无标识 launch 前置拒绝，0 子进程
    const badWriteEmpty = await postMcp(url, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apps", arguments: { action: "clipboard_write" } } });
    const badWriteMulti = await postMcp(url, token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "apps", arguments: { action: "clipboard_write", text: "a", file_path: "C:/a.txt" } } });
    const badLaunch = await postMcp(url, token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "apps", arguments: { action: "launch" } } });
    expect(badWriteEmpty.json).toMatchObject({ result: { isError: true } });
    expect(badWriteMulti.json).toMatchObject({ result: { isError: true } });
    expect(badLaunch.json).toMatchObject({ result: { isError: true } });
    expect(spawn).not.toHaveBeenCalled();

    const listMerged = await postMcp(url, token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "apps", arguments: { include_apps: true, on_screen_only: true } },
    });
    const mergedText = (listMerged.json as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    expect(JSON.parse(mergedText)).toEqual({
      windows: [{ pid: 101, window_id: 202, title: "Notepad" }],
      apps: [{ name: "Notepad" }],
    });

    await postMcp(url, token, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "apps", arguments: { action: "launch", name: "Notepad" } } });
    await postMcp(url, token, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "apps", arguments: { action: "focus", pid: 101, window_id: 202 } } });
    await postMcp(url, token, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "apps", arguments: { action: "set_frame", pid: 101, window_id: 202, x: 0, y: 0, width: 1200, height: 800 } } });
    await postMcp(url, token, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "apps", arguments: { action: "permissions", prompt: false } } });
    await postMcp(url, token, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "apps", arguments: { action: "clipboard", include_text: true } } });
    await postMcp(url, token, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "apps", arguments: { action: "clipboard_write", text: "hello" } } });

    expect(calls).toEqual([
      { name: "list_windows", args: { on_screen_only: true } },
      { name: "list_apps", args: {} },
      { name: "launch_app", args: { name: "Notepad" } },
      { name: "bring_to_front", args: { pid: 101, window_id: 202 } },
      { name: "set_window_frame", args: { pid: 101, window_id: 202, x: 0, y: 0, width: 1200, height: 800 } },
      { name: "check_permissions", args: { prompt: false } },
      { name: "clipboard_read", args: { include_text: true } },
      { name: "clipboard_write", args: { text: "hello" } },
    ]);
  });

  it("computer 观察（window/desktop/region/capture_id）、动作默认零图 observe、invoke_menu 分段与前台回退", async () => {
    const dataBaseDir = await makeTempDir();
    const exePath = await seedInstalledDriver(dataBaseDir);
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let failFirstMenuWithBgUnavailable = true;
    const { spawn } = createFakeSpawn({
      onMessage: (record, msg) => {
        if (msg.method !== "tools/call") return;
        const p = msg.params as { name: string; arguments: Record<string, unknown> };
        calls.push({ name: p.name, args: p.arguments });
        queueMicrotask(() => {
          if (p.name === "invoke_menu" && failFirstMenuWithBgUnavailable) {
            failFirstMenuWithBgUnavailable = false;
            record.sendJson({
              jsonrpc: "2.0",
              id: msg.id,
              result: { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "background_unavailable" }) }] },
            });
            return;
          }
          record.sendJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: p.name }) }] },
          });
        });
      },
    });
    const bridge = new CuaMcpBridge({
      dataBaseDir,
      isEnabled: () => true,
      spawn: spawn as never,
      createSocketPath: () => "\\\\.\\pipe\\zcode-cua-computer",
      waitForSocketReady: async () => undefined,
      resolveExecutable: () => ({ source: "env", path: exePath }),
      terminateChild: async () => undefined,
    });
    bridges.push(bridge);
    const { url, token } = await bridge.start();

    await postMcp(url, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "computer",
        arguments: { scope: "desktop", region: { x: 0, y: 0, width: 400, height: 300 }, capture_id: "cap-1" },
      },
    });
    await postMcp(url, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "computer",
        arguments: {
          pid: 10,
          window_id: 20,
          foreground_fallback: true,
          steps: [
            { tool: "click", element_token: "s1:1", hold: "down" },
            { tool: "drag", path: [[10, 10], [50, 60]], capture_id: "cap-1" },
            { tool: "invoke_menu", menu_path: ["File", "Save As..."] },
            { tool: "click", element_token: "s1:2" },
          ],
        },
      },
    });

    expect(calls).toEqual([
      { name: "get_desktop_state", args: { region: { x: 0, y: 0, width: 400, height: 300 }, capture_id: "cap-1" } },
      {
        name: "run_steps",
        args: {
          pid: 10,
          window_id: 20,
          foreground_fallback: true,
          steps: [
            { tool: "click", args: { element_token: "s1:1", hold: "down" } },
            { tool: "drag", args: { path: [[10, 10], [50, 60]], capture_id: "cap-1" } },
          ],
        },
      },
      { name: "invoke_menu", args: { pid: 10, window_id: 20, path: ["File", "Save As..."] } },
      { name: "invoke_menu", args: { pid: 10, window_id: 20, path: ["File", "Save As..."], delivery_mode: "foreground" } },
      {
        name: "run_steps",
        args: {
          pid: 10,
          window_id: 20,
          foreground_fallback: true,
          steps: [{ tool: "click", args: { element_token: "s1:2" } }],
        },
      },
      {
        name: "get_window_state",
        args: { pid: 10, window_id: 20, since: "latest", include_screenshot: false },
      },
    ]);
  });

  it("scroll_until：命中即停带终态图、归一化指纹触底防死循环、max_pages 截断、非尾步前置拒绝与 AbortSignal 即时中断", async () => {
    // 场景 1：非尾步前置拒绝，0 子进程
    const dirBad = await makeTempDir();
    const exeBad = await seedInstalledDriver(dirBad);
    const spawnBad = createFakeSpawn();
    const bridgeBad = new CuaMcpBridge({
      dataBaseDir: dirBad,
      isEnabled: () => true,
      spawn: spawnBad.spawn as never,
      resolveExecutable: () => ({ source: "env", path: exeBad }),
    });
    bridges.push(bridgeBad);
    const hBad = await bridgeBad.start();
    const nonLast = await postMcp(hBad.url, hBad.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "computer",
        arguments: {
          pid: 1,
          window_id: 2,
          steps: [{ tool: "scroll_until", query: "Save" }, { tool: "click", element_token: "s1:1" }],
        },
      },
    });
    expect(nonLast.json).toMatchObject({ result: { isError: true } });
    expect(spawnBad.spawn).not.toHaveBeenCalled();

    // 场景 2：命中即停 + 保留终态 image 内容块 + 归一化指纹触底防死循环 + max_pages
    const dir = await makeTempDir();
    const exe = await seedInstalledDriver(dir);
    let mode: "match" | "end_of_scroll" | "max_pages" | "abort" = "match";
    let pageCounter = 0;
    const called: Array<{ name: string; args: Record<string, unknown> }> = [];
    const fake = createFakeSpawn({
      onMessage: (record, msg) => {
        if (msg.method !== "tools/call") return;
        const p = msg.params as { name: string; arguments: Record<string, unknown> };
        called.push({ name: p.name, args: p.arguments });
        if (p.name === "scroll") {
          pageCounter += 1;
          queueMicrotask(() => {
            record.sendJson({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "scrolled" }] } });
          });
          return;
        }
        if (p.name === "get_window_state") {
          const isFinal = p.arguments.include_screenshot === true;
          const text =
            mode === "match"
              ? pageCounter >= 2
                ? `s0000000${pageCounter}:9 Button "Export PDF"`
                : `s0000000${pageCounter}:1 Row item ${pageCounter}`
              : mode === "end_of_scroll"
                ? `s0000000${pageCounter}:1 Same footer item`
                : `s0000000${pageCounter}:1 Unique page ${pageCounter}`;
          const delay = mode === "abort" ? 80 : 0;
          setTimeout(() => {
            const content: Array<Record<string, unknown>> = [{ type: "text", text }];
            if (isFinal) content.push({ type: "image", data: "aW1hZ2U=", mimeType: "image/png" });
            record.sendJson({ jsonrpc: "2.0", id: msg.id, result: { content } });
          }, delay);
        }
      },
    });
    const bridge = new CuaMcpBridge({
      dataBaseDir: dir,
      isEnabled: () => true,
      spawn: fake.spawn as never,
      createSocketPath: () => "\\\\.\\pipe\\zcode-cua-scroll",
      waitForSocketReady: async () => undefined,
      resolveExecutable: () => ({ source: "env", path: exe }),
      cancelGraceMs: 50,
      terminateChild: async (child) => { child.kill("SIGKILL"); },
    });
    bridges.push(bridge);
    const { url, token } = await bridge.start();

    const matchRes = await postMcp(url, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "computer", arguments: { pid: 10, window_id: 20, steps: [{ tool: "scroll_until", query: "export pdf|missing", max_pages: 8 }] } },
    });
    const matchContent = (matchRes.json as { result: { content: Array<Record<string, unknown>> } }).result.content;
    expect(JSON.parse(String(matchContent[0]!.text)).scroll_until).toMatchObject({
      found: true,
      stop_reason: "matched",
      pages_scrolled: 2,
    });
    expect(matchContent.some((b) => b.type === "image" && b.data === "aW1hZ2U=")).toBe(true);

    mode = "end_of_scroll";
    pageCounter = 0;
    const endRes = await postMcp(url, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "computer", arguments: { pid: 10, window_id: 20, steps: [{ tool: "scroll_until", query: "Nope", max_pages: 8 }] } },
    });
    const endContent = (endRes.json as { result: { content: Array<Record<string, unknown>> } }).result.content;
    expect(JSON.parse(String(endContent[0]!.text)).scroll_until).toMatchObject({
      found: false,
      stop_reason: "end_of_scroll",
      pages_scrolled: 1,
    });

    mode = "max_pages";
    pageCounter = 0;
    const maxRes = await postMcp(url, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "computer", arguments: { pid: 10, window_id: 20, steps: [{ tool: "scroll_until", query: "Nope", max_pages: 2 }] } },
    });
    const maxContent = (maxRes.json as { result: { content: Array<Record<string, unknown>> } }).result.content;
    expect(JSON.parse(String(maxContent[0]!.text)).scroll_until).toMatchObject({
      found: false,
      stop_reason: "max_pages",
      pages_scrolled: 2,
    });

    mode = "abort";
    pageCounter = 0;
    const callsBeforeAbort = called.length;
    await new Promise<void>((resolve) => {
      const parsed = new URL(url);
      const req = httpRequest({
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      });
      req.on("error", () => resolve());
      req.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "computer", arguments: { pid: 10, window_id: 20, steps: [{ tool: "scroll_until", query: "Nope", max_pages: 10 }] } },
      }));
      req.end();
      setTimeout(() => { req.destroy(); resolve(); }, 30);
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(called.length - callsBeforeAbort).toBeLessThanOrEqual(2);
  });

  it("首次 tools/call 懒启单例 serve+mcp，并发串行化且环境剥离 capabilities/perception/embedded", async () => {
    const dataBaseDir = await makeTempDir();
    const exePath = await seedInstalledDriver(dataBaseDir);
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    const { spawn, records } = createFakeSpawn({
      onMessage: (record, msg) => {
        if (msg.method !== "tools/call") return;
        const callName = (msg.params as { name: string }).name;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`start:${callName}`);
        setTimeout(() => {
          inFlight -= 1;
          order.push(`end:${callName}`);
          record.sendJson({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [
                { type: "text", text: `ok:${callName}` },
                { type: "image", data: "YWJj", mimeType: "image/png" },
              ],
            },
          });
        }, 25);
      },
    });
    const bridge = new CuaMcpBridge({
      dataBaseDir,
      isEnabled: () => true,
      env: {
        CUA_PERCEPTION_BIN: "C:/agpl/perception.exe",
        CUA_DRIVER_EMBEDDED: "1",
        CUA_DRIVER_MCP_ENVELOPES: "1",
        CUA_DRIVER_CAPABILITY_MANIFEST_FILE: "C:/stale/capabilities.yaml",
        CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED: "1",
      },
      spawn: spawn as never,
      createSocketPath: () => "\\\\.\\pipe\\zcode-cua-test",
      waitForSocketReady: async () => undefined,
      resolveExecutable: () => ({ source: "env", path: exePath }),
      terminateChild: async () => undefined,
    });
    bridges.push(bridge);
    const { url, token } = await bridge.start();

    const [r1, r2] = await Promise.all([
      postMcp(url, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apps", arguments: {} } }),
      postMcp(url, token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "computer", arguments: { pid: 1, window_id: 2, observe: false, steps: [{ tool: "click", x: 1, y: 2 }] } } }),
    ]);

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(records[0]!.args).toEqual(["serve", "--socket", "\\\\.\\pipe\\zcode-cua-test", "--cursor-reduced-motion", "off", "--idle-hide-ms", "3000"]);
    expect(records[1]!.args).toEqual(["mcp", "--embedded", "--socket", "\\\\.\\pipe\\zcode-cua-test"]);
    expect(records[1]!.env["CUA_DRIVER_PERMISSION_MODE"]).toBe("standard");
    expect(records[1]!.env["CUA_DRIVER_POLICY_FILE"]).toContain("policy.yaml");
    expect(records[1]!.env["CUA_DRIVER_CAPABILITY_MANIFEST_FILE"]).toBeUndefined();
    expect(records[1]!.env["CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED"]).toBeUndefined();
    expect(records[1]!.env["CUA_DRIVER_EMBEDDED"]).toBeUndefined();
    expect(records[1]!.env["CUA_DRIVER_MCP_ENVELOPES"]).toBeUndefined();
    expect(records[1]!.env["CUA_PERCEPTION_BIN"]).toBeUndefined();
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(["start:list_windows", "end:list_windows", "start:click", "end:click"]);
    expect(r1.json).toMatchObject({ result: { content: [{ type: "text", text: "ok:list_windows" }, { type: "image", data: "YWJj", mimeType: "image/png" }] } });
    expect(r2.json).toMatchObject({ result: { content: [{ type: "text", text: "ok:click" }, { type: "image" }] } });
  });

  it("空闲回收到期强杀并在下次调用透明重连；keepAlive=0 调用结束立即停机", async () => {
    const dataBaseDir = await makeTempDir();
    const exePath = await seedInstalledDriver(dataBaseDir);
    const timers = makeFakeTimers();
    let keepAlive = 3;
    const terminated: number[] = [];
    const { spawn, records } = createFakeSpawn();
    const bridge = new CuaMcpBridge({
      dataBaseDir,
      isEnabled: () => true,
      getKeepAliveMinutes: () => keepAlive,
      spawn: spawn as never,
      createSocketPath: () => "\\\\.\\pipe\\zcode-cua-test",
      waitForSocketReady: async () => undefined,
      resolveExecutable: () => ({ source: "env", path: exePath }),
      now: timers.now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      terminateChild: async (child) => {
        terminated.push(child.pid ?? -1);
        child.kill("SIGKILL");
      },
    });
    bridges.push(bridge);
    const { url, token } = await bridge.start();

    await postMcp(url, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apps", arguments: {} } });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(bridge.getState().proxyRunning).toBe(true);
    expect(bridge.getState().idleUntil).toBe(1_000 + 3 * 60_000);

    timers.advance(2 * 60_000);
    await postMcp(url, token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "apps", arguments: {} } });
    expect(spawn).toHaveBeenCalledTimes(2);

    timers.advance(3 * 60_000);
    await vi.waitFor(() => expect(terminated).toHaveLength(2));
    expect(bridge.getState().proxyRunning).toBe(false);

    keepAlive = 0;
    const reconnected = await postMcp(url, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "apps", arguments: {} },
    });
    expect(spawn).toHaveBeenCalledTimes(4);
    expect(reconnected.json).toMatchObject({ result: { content: [{ type: "text" }] } });
    await vi.waitFor(() => expect(terminated).toHaveLength(4));
    expect(terminated.slice(0, 2).sort()).toEqual([records[0]!.child.pid, records[1]!.child.pid].sort());
    expect(terminated.slice(2, 4).sort()).toEqual([records[2]!.child.pid, records[3]!.child.pid].sort());
  });

  it("写前断开/握手失败最多重试 1 次；已写入 stdin 途中崩溃绝不自动重放且同步回收 serve", async () => {
    const dirA = await makeTempDir();
    const exeA = await seedInstalledDriver(dirA);
    const spawnA = createFakeSpawn({ failInitOnce: true });
    const bridgeA = new CuaMcpBridge({
      dataBaseDir: dirA,
      isEnabled: () => true,
      spawn: spawnA.spawn as never,
      createSocketPath: () => "\\\\.\\pipe\\zcode-cua-test-a",
      waitForSocketReady: async () => undefined,
      resolveExecutable: () => ({ source: "env", path: exeA }),
      terminateChild: async (child) => { child.kill("SIGKILL"); },
    });
    bridges.push(bridgeA);
    const hA = await bridgeA.start();
    const resA = await postMcp(hA.url, hA.token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apps", arguments: {} } });
    expect(spawnA.spawn).toHaveBeenCalledTimes(4);
    expect(resA.json).toMatchObject({ result: { content: [{ type: "text" }] } });

    const dirB = await makeTempDir();
    const exeB = await seedInstalledDriver(dirB);
    const terminatedB: Array<{ pid: number | undefined; reason: string }> = [];
    const spawnB = createFakeSpawn({
      onMessage: (record, msg) => {
        if (msg.method === "tools/call") queueMicrotask(() => record.crash(1));
      },
    });
    const bridgeB = new CuaMcpBridge({
      dataBaseDir: dirB,
      isEnabled: () => true,
      spawn: spawnB.spawn as never,
      createSocketPath: () => "\\\\.\\pipe\\zcode-cua-test-b",
      waitForSocketReady: async () => undefined,
      resolveExecutable: () => ({ source: "env", path: exeB }),
      terminateChild: async (child, reason) => {
        terminatedB.push({ pid: child.pid, reason });
        child.kill("SIGKILL");
      },
    });
    bridges.push(bridgeB);
    const hB = await bridgeB.start();
    const resB = await postMcp(hB.url, hB.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "computer", arguments: { pid: 1, window_id: 2, steps: [{ tool: "click", x: 1, y: 2 }] } },
    });
    expect(spawnB.spawn).toHaveBeenCalledTimes(2);
    expect(resB.json).toMatchObject({ result: { isError: true } });
    await vi.waitFor(() => expect(terminatedB).toHaveLength(2));
    expect(terminatedB.map((item) => item.pid).sort()).toEqual([spawnB.records[0]!.child.pid, spawnB.records[1]!.child.pid].sort());
    expect(terminatedB.every((item) => item.reason === "mcp-exited")).toBe(true);
    expect(bridgeB.getState().proxyRunning).toBe(false);
    expect(bridgeB.getState().daemonPid).toBeNull();
  });

  it("GET /mcp SSE 热激活：未安装 [] → 安装开启后广播 list_changed 刷新为 [apps, computer]", async () => {
    const dataBaseDir = await makeTempDir();
    let enabled = false;
    let exePath: string | undefined;
    const { spawn } = createFakeSpawn();
    const bridge = new CuaMcpBridge({
      dataBaseDir,
      isEnabled: () => enabled,
      spawn: spawn as never,
      createSocketPath: () => "\\\\.\\pipe\\zcode-cua-test-sse",
      waitForSocketReady: async () => undefined,
      resolveExecutable: () => (exePath ? { source: "managed", path: exePath } : { source: "none" }),
    });
    bridges.push(bridge);
    const { url, token } = await bridge.start();

    const controller = new AbortController();
    const response = await fetch(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle: string) => {
      while (!buffer.includes(needle)) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      return buffer;
    };
    await readUntil(": ready\n\n");

    const initialList = await postMcp(url, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(initialList.json).toMatchObject({ result: { tools: [] } });
    expect(spawn).not.toHaveBeenCalled();

    exePath = await seedInstalledDriver(dataBaseDir);
    enabled = true;
    expect(bridge.notifyToolsListChanged()).toBe(1);
    expect(await readUntil("notifications/tools/list_changed")).toContain(
      'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
    );

    const refreshedList = await postMcp(url, token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((refreshedList.json as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name)).toEqual([
      "apps",
      "computer",
    ]);
    expect(spawn).not.toHaveBeenCalled();

    const callRes = await postMcp(url, token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "apps", arguments: {} } });
    expect(callRes.json).toMatchObject({ result: { content: [{ type: "text" }] } });
    expect(spawn).toHaveBeenCalledTimes(2);

    controller.abort();
    await bridge.dispose();
  });
});
