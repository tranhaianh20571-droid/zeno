import { EventEmitter } from "node:events";
import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CUA_MCP_TOKEN_ENV, CUA_MCP_URL_ENV } from "@zcode/shared";
import type { CuaDriverTransport } from "../src/cua-driver/contracts.js";
import { createCuaDriverService } from "../src/cua-driver/cuaDriverService.js";
import { runLegacyCuaEnabledMigration } from "../src/cua-driver/legacyCuaMigration.js";
import {
  PipeCuaDriverTransport,
  type UpstreamDaemonRequest,
} from "../src/cua-driver/pipeTransport.js";

function makeTransport(overrides: Partial<CuaDriverTransport> = {}) {
  const transport: CuaDriverTransport = {
    doctor: vi.fn(async () => ({
      available: true,
      version: "1.2.3",
      platform: "win32",
      agplPerceptionLoaded: false as const,
      authority: "desktop-local" as const,
      checks: { com: true, uia: true, wgc: true },
    })),
    listApps: vi.fn(async () => ({ ok: true, apps: [] })),
    getWindowState: vi.fn(async () => ({
      ok: true,
      pid: 100,
      windowId: 200,
      treeMarkdown: "[1] Button OK\n[2] Edit Name",
      stateId: "s1",
    })),
    runSteps: vi.fn(async () => ({ ok: true, results: [] })),
    captureWindow: vi.fn(async () => ({ ok: true, imageBase64: "abc", mediaType: "image/png" })),
    valueReadback: vi.fn(async () => ({
      ok: true,
      actionResult: {
        status: "confirmed" as const,
        deliveryMode: "background" as const,
        path: "uia" as const,
        possiblySent: false,
      },
    })),
    getZOrder: vi.fn(async () => ({
      windows: [
        { hwnd: 1, bounds: { left: 0, top: 0, right: 100, bottom: 100 }, role: "overlay" as const },
        { hwnd: 2, bounds: { left: 0, top: 0, right: 100, bottom: 100 }, role: "normal" as const },
      ],
    })),
    ...overrides,
  };
  return transport;
}

// 隔离宿主桌面进程可能注入的 CUA MCP 环境变量，避免 doctor() 旁路直接访问运行中桌面端的 /doctor 端点。
beforeEach(() => {
  vi.stubEnv(CUA_MCP_URL_ENV, "");
  vi.stubEnv(CUA_MCP_TOKEN_ENV, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("ICuaDriverService fail-closed 守卫", () => {
  it("非 desktop-local（远端 / standalone）恒 fail-closed 且不访问传输层", async () => {
    const transport = makeTransport();
    const service = createCuaDriverService({
      getSettings: async () => ({ cuaEnabled: true }),
      serviceAuthorityMode: "desktop-attached-remote",
      transport,
    });
    await expect(service.doctor()).resolves.toMatchObject({
      available: false,
      status: "remote_blocked",
      authority: "remote-fail-closed",
      agplPerceptionLoaded: false,
    });
    await expect(
      service.runSteps({ pid: 1, windowId: 2, steps: [{ kind: "click", x: 1, y: 1 }] }),
    ).resolves.toMatchObject({
      ok: false,
      results: [],
      error: { code: "CUA_DISABLED" },
    });
    await expect(service.captureWindow({ pid: 1, windowId: 2 })).resolves.toMatchObject({
      ok: false,
      error: { code: "CUA_DISABLED" },
    });
    await expect(service.getWindowState({ pid: 1, windowId: 2 })).resolves.toMatchObject({
      ok: false,
      error: { code: "CUA_DISABLED" },
    });
    await expect(
      service.valueReadback({ pid: 1, windowId: 2, action: "set_value", requested: "x" }),
    ).resolves.toMatchObject({
      ok: false,
      actionResult: { status: "refused", error: { code: "CUA_DISABLED" } },
    });
    await expect(service.listApps({})).resolves.toMatchObject({
      ok: false,
      apps: [],
      error: { code: "CUA_DISABLED" },
    });
    await expect(
      service.checkOcclusion({ targetHwnd: 2, screenX: 10, screenY: 10 }),
    ).resolves.toMatchObject({
      visible: false,
      reason: "uncertain",
    });
    expect(transport.doctor).not.toHaveBeenCalled();
    expect(transport.runSteps).not.toHaveBeenCalled();
    expect(transport.getZOrder).not.toHaveBeenCalled();
  });

  it("cuaEnabled=false 时返回结构化 disabled（doctor authority=disabled）", async () => {
    const transport = makeTransport();
    const service = createCuaDriverService({
      getSettings: async () => ({ cuaEnabled: false }),
      serviceAuthorityMode: "desktop-local",
      transport,
    });
    await expect(service.doctor()).resolves.toMatchObject({
      available: false,
      status: "disabled",
      authority: "disabled",
      agplPerceptionLoaded: false,
    });
    await expect(service.listApps({})).resolves.toMatchObject({
      ok: false,
      error: { code: "CUA_DISABLED" },
    });
    expect(transport.listApps).not.toHaveBeenCalled();
  });

  it("desktop-local 且启用但无 pipe/transport 时返回不可用且不崩溃", async () => {
    const service = createCuaDriverService({
      getSettings: async () => ({ cuaEnabled: true }),
      serviceAuthorityMode: "desktop-local",
      pipePath: "",
    });
    const doctor = await service.doctor();
    expect(doctor).toMatchObject({
      available: false,
      status: "not_installed",
      authority: "desktop-local",
    });
    expect(doctor.reason).toContain("ZCODE_CUA_DRIVER_CONTROL_PIPE");
  });
});

describe("ICuaDriverService 正常路径", () => {
  const enabledOptions = {
    getSettings: async () => ({ cuaEnabled: true }),
    serviceAuthorityMode: "desktop-local",
  };

  it("doctor 合并版本与检查项", async () => {
    const transport = makeTransport();
    const service = createCuaDriverService({ ...enabledOptions, transport });
    await expect(service.doctor()).resolves.toMatchObject({
      available: true,
      status: "ready",
      version: "1.2.3",
      authority: "desktop-local",
      agplPerceptionLoaded: false,
    });
  });

  it("get_window_state：since=latest 计算真实 delta；query 未命中回退完整树", async () => {
    const transport = makeTransport();
    const getWindowState = vi.mocked(transport.getWindowState);
    getWindowState
      .mockResolvedValueOnce({
        ok: true,
        pid: 100,
        windowId: 200,
        treeMarkdown: "[1] Button OK\n[2] Edit Name",
        stateId: "s1",
      })
      .mockResolvedValueOnce({
        ok: true,
        pid: 100,
        windowId: 200,
        treeMarkdown: "[1] Button OK\n[3] Text World",
        stateId: "s2",
      })
      .mockResolvedValueOnce({
        ok: true,
        pid: 100,
        windowId: 200,
        treeMarkdown: "[1] Button OK\n[2] Edit Name",
        stateId: "s3",
      });
    const service = createCuaDriverService({ ...enabledOptions, transport });
    const first = await service.getWindowState({ pid: 100, windowId: 200, since: "latest" });
    expect(first.delta).toMatchObject({ isDelta: false });
    const second = await service.getWindowState({ pid: 100, windowId: 200, since: "latest" });
    expect(second.delta).toMatchObject({
      stateId: "s2",
      isDelta: true,
      added: ["[3] Text World"],
      removed: ["[2] Edit Name"],
    });
    const miss = await service.getWindowState({ pid: 100, windowId: 200, query: "not-found" });
    expect(miss.queryMatched).toBe(false);
    expect(miss.fallbackFullTree).toBe(true);
    expect(miss.treeMarkdown).toContain("[1] Button OK");
  });

  it("最小化窗口截图显式返回 minimized 错误且不自动还原", async () => {
    const transport = makeTransport({
      captureWindow: vi.fn(async () => ({ ok: true, minimized: true })),
    });
    const service = createCuaDriverService({ ...enabledOptions, transport });
    const result = await service.captureWindow({ pid: 100, windowId: 200 });
    expect(result).toMatchObject({
      ok: false,
      minimized: true,
      error: { code: "minimized" },
    });
  });

  it("显式 foreground 步骤必须携带绑定 taskId + 动作/步骤 的 foregroundGrantId", async () => {
    const transport = makeTransport();
    const service = createCuaDriverService({ ...enabledOptions, transport });
    const step = {
      kind: "click" as const,
      x: 10,
      y: 10,
      deliveryMode: "foreground" as const,
      actionKey: "click-submit",
    };
    const rejected = await service.runSteps({
      pid: 100,
      windowId: 200,
      taskId: "task-1",
      steps: [step],
    });
    expect(rejected).toMatchObject({
      ok: false,
      stoppedEarly: true,
      results: [
        {
          index: 0,
          actionResult: { status: "refused", error: { code: "foreground_grant_required" } },
          skippedRemaining: 0,
        },
      ],
    });
    expect(transport.runSteps).not.toHaveBeenCalled();

    const grant = service.requestForegroundGrant({
      taskId: "task-1",
      actionKey: "click-submit",
      stepIndex: 0,
      reason: "action_confirm",
    });
    // 复用给其他任务被拒绝。
    const otherTask = await service.runSteps({
      pid: 100,
      windowId: 200,
      taskId: "task-2",
      steps: [{ ...step, foregroundGrantId: grant.grantId }],
    });
    expect(otherTask.ok).toBe(false);
    expect(transport.runSteps).not.toHaveBeenCalled();

    vi.mocked(transport.runSteps).mockResolvedValueOnce({
      ok: true,
      results: [
        {
          index: 0,
          actionResult: {
            status: "pending",
            deliveryMode: "foreground",
            path: "foreground_send_input",
            possiblySent: true,
          },
        },
      ],
    });
    const accepted = await service.runSteps({
      pid: 100,
      windowId: 200,
      taskId: "task-1",
      steps: [{ ...step, foregroundGrantId: grant.grantId }],
    });
    expect(transport.runSteps).toHaveBeenCalledTimes(1);
    expect(accepted).toMatchObject({ ok: true, stoppedEarly: true, stopReason: "possibly_sent" });
  });

  it("遮挡查询排除自身 overlay 并缓存到 endAction", async () => {
    const transport = makeTransport();
    const service = createCuaDriverService({ ...enabledOptions, transport });
    const visible = await service.checkOcclusion({
      targetHwnd: 2,
      screenX: 10,
      screenY: 10,
      excludeRoles: ["overlay"],
    });
    expect(visible).toMatchObject({ visible: true, reason: "visible" });
    await service.checkOcclusion({
      targetHwnd: 2,
      screenX: 10,
      screenY: 10,
      excludeRoles: ["overlay"],
    });
    expect(transport.getZOrder).toHaveBeenCalledTimes(1);
    await service.endAction();
    await service.checkOcclusion({
      targetHwnd: 2,
      screenX: 10,
      screenY: 10,
      excludeRoles: ["overlay"],
    });
    expect(transport.getZOrder).toHaveBeenCalledTimes(2);
  });
});

describe("cuaEnabled 旧插件开关一次性迁移", () => {
  it("旧官方插件启用 → 首次写入 cuaEnabled=true 与迁移标记；已初始化后跳过", async () => {
    let state = { cuaEnabled: false, cuaEnabledMigrationInitialized: false };
    const updates: unknown[] = [];
    const settingService = {
      get: async () => state,
      update: async (patch: { cuaEnabled?: boolean; cuaEnabledMigrationInitialized?: boolean }) => {
        updates.push(patch);
        state = { ...state, ...patch };
      },
    };
    const first = await runLegacyCuaEnabledMigration(settingService, {
      readLegacyPluginEnabled: async () => true,
    });
    expect(first).toMatchObject({ migrated: true, cuaEnabled: true, legacyPluginEnabled: true });
    expect(updates).toEqual([{ cuaEnabled: true, cuaEnabledMigrationInitialized: true }]);
    const second = await runLegacyCuaEnabledMigration(settingService, {
      readLegacyPluginEnabled: async () => true,
    });
    expect(second.migrated).toBe(false);
    expect(updates).toHaveLength(1);
  });

  it("旧插件未启用 → 只写一次标记且保持 cuaEnabled=false；显式值已初始化则完全不覆盖", async () => {
    let state = { cuaEnabled: false, cuaEnabledMigrationInitialized: false };
    const settingService = {
      get: async () => state,
      update: async (patch: { cuaEnabled?: boolean; cuaEnabledMigrationInitialized?: boolean }) => {
        state = { ...state, ...patch };
      },
    };
    await runLegacyCuaEnabledMigration(settingService, {
      readLegacyPluginEnabled: async () => false,
    });
    expect(state).toEqual({ cuaEnabled: false, cuaEnabledMigrationInitialized: true });

    const explicit = { cuaEnabled: false, cuaEnabledMigrationInitialized: true };
    const update = vi.fn(async () => undefined);
    const result = await runLegacyCuaEnabledMigration(
      { get: async () => explicit, update },
      { readLegacyPluginEnabled: async () => true },
    );
    expect(result.migrated).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });
});

// ============================================================================
// PipeCuaDriverTransport 上游 trycua/cua（cua-driver-rs-v0.87.0）协议 fixture 测试
// ============================================================================

class FakePipeSocket extends EventEmitter {
  destroyed = false;
  readonly received: UpstreamDaemonRequest[] = [];
  private readBuffer = "";

  constructor(private readonly handler: (req: UpstreamDaemonRequest) => unknown) {
    super();
    queueMicrotask(() => this.emit("connect"));
  }

  setEncoding(_encoding: BufferEncoding): this {
    return this;
  }

  write(data: string, cb?: (err?: Error | null) => void): boolean {
    this.readBuffer += data;
    let newlineIndex = this.readBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.readBuffer.slice(0, newlineIndex).trim();
      this.readBuffer = this.readBuffer.slice(newlineIndex + 1);
      if (line) {
        const req = JSON.parse(line) as UpstreamDaemonRequest;
        this.received.push(req);
        const reply = this.handler(req);
        if (reply !== undefined) {
          queueMicrotask(() => {
            if (!this.destroyed) {
              this.emit("data", `${JSON.stringify(reply)}\n`);
            }
          });
        }
      }
      newlineIndex = this.readBuffer.indexOf("\n");
    }
    cb?.(null);
    return true;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => this.emit("close"));
    return this;
  }
}

describe("PipeCuaDriverTransport 上游 v0.87.0 DaemonRequest/ToolResult 协议对齐", () => {
  it("doctor 走 metadata 握手并返回 status=ready；拒绝 AGPL 声明", async () => {
    let socketRef: FakePipeSocket | undefined;
    const transport = new PipeCuaDriverTransport({
      pipePath: "\\\\.\\pipe\\zcode-cua-driver-fixture",
      createConnection: () => {
        socketRef = new FakePipeSocket((req) => {
          expect(req).toEqual({ method: "metadata" });
          return {
            ok: true,
            result: {
              driver_version: "0.87.0",
              contract_version: "1",
              tools_list_schema_version: "1",
              capability_version: "1",
              mcp_protocol_version: "2025-06-18",
              pid: 4321,
              embedded: true,
              permissions_pending: false,
            },
          };
        });
        return socketRef as unknown as net.Socket;
      },
    });
    const doctor = await transport.doctor();
    expect(doctor).toMatchObject({
      available: true,
      status: "ready",
      version: "0.87.0",
      agplPerceptionLoaded: false,
      authority: "desktop-local",
    });
    await transport.close();

    const agplTransport = new PipeCuaDriverTransport({
      pipePath: "\\\\.\\pipe\\zcode-cua-driver-agpl",
      createConnection: () =>
        new FakePipeSocket(() => ({
          ok: true,
          result: {
            driver_version: "0.87.0",
            pid: 1,
            agpl_perception_loaded: true,
          },
        })) as unknown as net.Socket,
    });
    await expect(agplTransport.doctor()).resolves.toMatchObject({
      available: false,
      status: "agpl_rejected",
      agplPerceptionLoaded: false,
    });
    await agplTransport.close();
  });

  it("listApps 合并 list_apps + list_windows，过滤 pid=0 并转换 bounds 为物理矩形", async () => {
    const transport = new PipeCuaDriverTransport({
      pipePath: "\\\\.\\pipe\\zcode-cua-driver-apps",
      createConnection: () =>
        new FakePipeSocket((req) => {
          if (req.method === "call" && req.name === "list_apps") {
            return {
              ok: true,
              result: {
                content: [{ type: "text", text: "Found 2 app(s)" }],
                structuredContent: {
                  apps: [
                    { pid: 0, name: "Unlaunched", running: false, active: false, bundle_id: null },
                    {
                      pid: 888,
                      name: "Notepad",
                      running: true,
                      active: true,
                      bundle_id: "notepad.exe",
                      launch_path: "C:\\Windows\\notepad.exe",
                    },
                  ],
                  processes: [{ pid: 888, name: "Notepad" }],
                },
              },
            };
          }
          if (req.method === "call" && req.name === "list_windows") {
            return {
              ok: true,
              result: {
                content: [{ type: "text", text: "Found 2 window(s)" }],
                structuredContent: {
                  windows: [
                    {
                      window_id: 2002,
                      pid: 888,
                      app_name: "Notepad",
                      title: "Notes.txt",
                      bounds: { x: 100, y: 50, width: 640, height: 480 },
                      z_index: 2,
                      is_on_screen: true,
                      minimized: false,
                    },
                    {
                      window_id: 1001,
                      pid: 999,
                      app_name: "Other",
                      title: "Back",
                      bounds: { x: 0, y: 0, width: 800, height: 600 },
                      z_index: 0,
                      is_on_screen: true,
                      minimized: false,
                    },
                  ],
                },
              },
            };
          }
          return { ok: false, error: "unexpected call", exit_code: 64 };
        }) as unknown as net.Socket,
    });

    const apps = await transport.listApps({ includeWindows: true, includeDoctor: false });
    expect(apps.ok).toBe(true);
    expect(apps.apps).toEqual([
      {
        appId: "notepad.exe",
        pid: 888,
        name: "Notepad",
        executable: "C:\\Windows\\notepad.exe",
        windows: [
          {
            windowId: 2002,
            title: "Notes.txt",
            bounds: { left: 100, top: 50, right: 740, bottom: 530 },
            visible: true,
            minimized: false,
            zIndex: 2,
          },
        ],
      },
    ]);

    const zOrder = await transport.getZOrder();
    expect(zOrder.windows.map((w) => w.hwnd)).toEqual([2002, 1001]);
    expect(zOrder.windows[0]?.bounds).toEqual({ left: 100, top: 50, right: 740, bottom: 530 });

    await expect(transport.getForegroundWindow()).resolves.toBe(2002);
    await expect(transport.getCursorPosition()).resolves.toBeNull();
    await transport.close();
  });

  it("getWindowState 解析 tree_markdown/snapshot_id/since_status diff 与截图；captureWindow 走无树截图", async () => {
    const requests: UpstreamDaemonRequest[] = [];
    const transport = new PipeCuaDriverTransport({
      pipePath: "\\\\.\\pipe\\zcode-cua-driver-state",
      createConnection: () =>
        new FakePipeSocket((req) => {
          requests.push(req);
          if (req.name === "get_window_state" && req.args?.include_accessibility_tree === false) {
            return {
              ok: true,
              result: {
                content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
                structuredContent: { capture_id: "cap_1", width: 800, height: 600 },
              },
            };
          }
          if (req.name === "get_window_state" && req.args?.since === "latest") {
            return {
              ok: true,
              result: {
                content: [
                  { type: "text", text: "diff" },
                  { type: "image", data: "c2NyZWVu", mimeType: "image/png" },
                ],
                structuredContent: {
                  snapshot_id: "s00000002",
                  since_status: "diff",
                  tree_markdown: "+ [3] Button Save\n~ [1] Edit Title\n- Old Row",
                },
              },
            };
          }
          return {
            ok: true,
            result: {
              content: [],
              structuredContent: {
                elements: [{ element_token: "s00000002:1", value: "hello world" }],
              },
            },
          };
        }) as unknown as net.Socket,
    });

    const state = await transport.getWindowState({ pid: 888, windowId: 2002, since: "latest" });
    expect(state).toMatchObject({
      ok: true,
      pid: 888,
      windowId: 2002,
      stateId: "s00000002",
      screenshotBase64: "c2NyZWVu",
      screenshotMediaType: "image/png",
      delta: {
        stateId: "s00000002",
        isDelta: true,
        added: ["[3] Button Save"],
        changed: ["[1] Edit Title"],
        removed: ["Old Row"],
      },
    });

    const capture = await transport.captureWindow({ pid: 888, windowId: 2002 });
    expect(capture).toMatchObject({
      ok: true,
      imageBase64: "iVBORw0KGgo=",
      mediaType: "image/png",
      width: 800,
      height: 600,
      frameId: "cap_1",
    });

    const readback = await transport.valueReadback({
      pid: 888,
      windowId: 2002,
      elementToken: "s00000002:1",
      action: "set_value",
      requested: "hello world",
    });
    expect(readback).toMatchObject({
      ok: true,
      actionResult: {
        status: "confirmed",
        valueReadback: { verified: true, match: "replaced", after: "hello world" },
      },
    });
    expect(requests.map((r) => r.args?.include_accessibility_tree)).toEqual([
      undefined,
      false,
      undefined,
    ]);
    await transport.close();
  });

  it("runSteps 映射批量动作到上游 { tool, args } 并正确处理 background_unavailable 与 launch_app", async () => {
    const sentCalls: UpstreamDaemonRequest[] = [];
    const transport = new PipeCuaDriverTransport({
      pipePath: "\\\\.\\pipe\\zcode-cua-driver-steps",
      createConnection: () =>
        new FakePipeSocket((req) => {
          sentCalls.push(req);
          if (req.name === "run_steps") {
            return {
              ok: true,
              result: {
                content: [{ type: "text", text: "run_steps: 1/2 steps ok" }],
                structuredContent: {
                  ok: false,
                  total: 2,
                  executed: 2,
                  failed_step: 1,
                  steps: [
                    { index: 0, tool: "set_value", ok: true, message: "ok" },
                    {
                      index: 1,
                      tool: "click",
                      ok: false,
                      phase: "action",
                      code: "background_unavailable",
                      reason: "occluded",
                      hint: "Use element_token or authorize foreground",
                    },
                  ],
                },
              },
            };
          }
          if (req.name === "launch_app") {
            return { ok: true, result: { content: [{ type: "text", text: "launched" }] } };
          }
          return { ok: false, error: "unexpected", exit_code: 1 };
        }) as unknown as net.Socket,
    });

    const batch = await transport.runSteps({
      pid: 888,
      windowId: 2002,
      deliveryMode: "background",
      observe: true,
      steps: [
        { kind: "set_value", elementToken: "s1:3", text: "Lima" },
        { kind: "double_click", x: 12, y: 24 },
        { kind: "hotkey", keys: ["ctrl", "s"] },
        { kind: "scroll", deltaY: -5 },
      ],
    });
    expect(sentCalls[0]).toEqual({
      method: "call",
      name: "run_steps",
      args: {
        pid: 888,
        window_id: 2002,
        delivery_mode: "background",
        observe: {},
        steps: [
          {
            tool: "set_value",
            args: { delivery_mode: "background", element_token: "s1:3", value: "Lima" },
          },
          { tool: "click", args: { delivery_mode: "background", x: 12, y: 24, count: 2 } },
          {
            tool: "press_key",
            args: { delivery_mode: "background", key: "s", modifiers: ["ctrl"] },
          },
          { tool: "scroll", args: { delivery_mode: "background", direction: "up", amount: 5 } },
        ],
      },
    });
    expect(batch.stoppedEarly).toBe(true);
    expect(batch.results[0]?.actionResult.status).toBe("confirmed");
    expect(batch.results[1]?.actionResult).toMatchObject({
      status: "refused",
      backgroundUnavailable: { reason: "occluded", canRequestForeground: true },
      error: { code: "background_unavailable" },
    });
    expect(batch.results[1]?.skippedRemaining).toBe(2);

    const launchRes = await transport.runSteps({
      pid: 888,
      windowId: 2002,
      steps: [{ kind: "launch_app", app: "notepad" }, { kind: "noop" }],
    });
    expect(launchRes.ok).toBe(true);
    expect(launchRes.results).toHaveLength(2);
    expect(sentCalls[1]).toEqual({
      method: "call",
      name: "launch_app",
      args: { name: "notepad" },
    });
    await transport.close();
  });

  it("断开连接时让在途请求 fail-closed 拒绝（无自动重放）", async () => {
    let socketRef: FakePipeSocket | undefined;
    const transport = new PipeCuaDriverTransport({
      pipePath: "\\\\.\\pipe\\zcode-cua-driver-drop",
      createConnection: () => {
        socketRef = new FakePipeSocket(() => undefined);
        return socketRef as unknown as net.Socket;
      },
    });
    const pending = transport.doctor();
    await new Promise((r) => setTimeout(r, 10));
    socketRef?.destroy();
    await expect(pending).rejects.toThrow(/disconnected|closed/i);
  });
});
