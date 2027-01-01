import { describe, expect, it, vi } from "vitest";
import { builtInTools } from "../src/tool/handlers/index.js";
import {
  CUA_APPS_INPUT_SCHEMA,
  CUA_APPS_TOOL_NAME,
  CUA_OVERLAY_TOOL_NAME,
  CUA_TASK_TOOL_NAME,
  cuaAppsToolHandler,
  cuaAppsToolEntry,
  cuaOverlayToolEntry,
  cuaTaskToolEntry,
  cuaTaskToolHandler,
} from "../src/tool/handlers/cua.js";
import {
  PermissionService,
  ReadOnlySubagentPermissionService,
  defaultPermissionConfig,
} from "../src/permission/service.js";
import { isCuaDriverToolName, isCuaTaskToolName } from "../src/permission/decision-helpers.js";
import { createOfficialCuaPolicy, isNativeCuaToolName } from "../src/subagent/computer-use-policy.js";
import { evaluateExternalPermission } from "../src/runtime/helpers/external-permission.js";
import {
  buildDesktopContextContent,
  buildDesktopContextSection,
  DESKTOP_CUA_CONTRACT_TEXT,
} from "../src/context/sections/desktop.js";
import { buildSubagentCuaNotes } from "../src/subagent/system-prompt.js";
import { EXPLORE_AGENT_ALLOWED_TOOLS } from "../src/subagent/explore-tools.js";

const CUA_NAMES = [CUA_APPS_TOOL_NAME, CUA_OVERLAY_TOOL_NAME, CUA_TASK_TOOL_NAME];

describe("原生 CUA 旧壳工具退役", () => {
  it("builtInTools 不再注册 CuaApps / CuaOverlay / CuaTask（保留 handlers/cua.ts 兼容导出）", () => {
    const names = builtInTools.map((entry) => entry.metadata.name);
    for (const name of CUA_NAMES) {
      expect(names).not.toContain(name);
    }
  });

  it("isNativeCuaToolName 与 createOfficialCuaPolicy 放行 cua_driver HTTP MCP 工具", () => {
    expect(isNativeCuaToolName("cua_driver")).toBe(true);
    expect(isNativeCuaToolName("mcp__cua_driver__apps")).toBe(true);
    expect(isNativeCuaToolName("mcp__cua_driver__computer")).toBe(true);
    expect(isNativeCuaToolName("mcp_cua_driver_apps")).toBe(true);
    expect(isNativeCuaToolName("mcp_cua_driver_computer")).toBe(true);
    const policy = createOfficialCuaPolicy(
      new Set(["computer-use"]),
      [
        {
          serverName: "computer-use",
          toolName: "left_click",
          description: "legacy",
          inputSchema: { type: "object" },
        },
      ],
      undefined,
    );
    expect(policy.isOfficialToolRequest("mcp__cua_driver__apps")).toBe(false);
    expect(policy.isOfficialToolRequest("mcp__cua_driver__computer")).toBe(false);
    expect(policy.isOfficialServerSelector("mcp__cua_driver__*")).toBe(false);
  });

  it("元数据按 Spec §2.8：CuaApps/CuaOverlay 只读，CuaTask 高破坏性且需审批", () => {
    expect(cuaAppsToolEntry.metadata).toMatchObject({
      name: "CuaApps",
      readOnly: true,
      destructive: false,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
      concurrentSafe: true,
    });
    expect(cuaOverlayToolEntry.metadata).toMatchObject({
      name: "CuaOverlay",
      readOnly: true,
      destructive: false,
      sideEffectScope: "system",
      riskLevel: "low",
      needsApproval: false,
    });
    expect(cuaTaskToolEntry.metadata).toMatchObject({
      name: "CuaTask",
      readOnly: false,
      destructive: true,
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: false,
      allowedInPlanMode: false,
    });
    expect(cuaAppsToolEntry.inputSchema).toEqual(CUA_APPS_INPUT_SCHEMA);
  });

  it("子代理 Explore 工具面直接包含 3 工具（无 capability/cuaGrant 限制）", () => {
    for (const name of CUA_NAMES) {
      expect(EXPLORE_AGENT_ALLOWED_TOOLS).toContain(name);
    }
  });

  it("旧兼容 CuaOverlay 描述对齐统一悬浮画笔对话条，不含已退役的 standalone screen pen", () => {
    expect(cuaOverlayToolEntry.metadata.description).toContain(
      "unified floating screen ink & conversation bar",
    );
    expect(cuaOverlayToolEntry.metadata.description).not.toContain("standalone screen pen");
  });
});

describe("原生 CUA 3 工具执行与 cuaEnabled 门控", () => {
  const baseContext = (overrides: Record<string, unknown> = {}) =>
    ({
      sessionId: "sess-1",
      traceContext: { turnId: "turn-1" },
      workspaceRoot: "C:/proj",
      ...overrides,
    }) as never;

  it("cuaEnabled=false 或缺 cuaPort 时返回结构化 CUA_DISABLED", async () => {
    const port = { apps: vi.fn(), overlay: vi.fn(), task: vi.fn() };
    for (const context of [
      baseContext({ cuaEnabled: false, cuaPort: port }),
      baseContext({ cuaEnabled: true }),
      baseContext(),
    ]) {
      const apps = (await cuaAppsToolHandler({}, context)) as { ok: boolean; error: { code: string } };
      expect(apps.ok).toBe(false);
      expect(apps.error.code).toBe("CUA_DISABLED");
      const task = (await cuaTaskToolHandler({ action: "run", goal: "x" }, context)) as {
        ok: boolean;
        error: { code: string };
      };
      expect(task.ok).toBe(false);
      expect(task.error.code).toBe("CUA_DISABLED");
    }
    expect(port.apps).not.toHaveBeenCalled();
    expect(port.task).not.toHaveBeenCalled();
  });

  it("CuaTask 忽略模型输入 origin 并由运行时注入归因；结果格式化为摘要不塞 base64", async () => {
    const task = vi.fn(async (request: Record<string, unknown>) => ({
      ok: true,
      action: "run",
      taskId: "task-1",
      status: "completed",
      summary: "done",
      finalImagePath: "C:/tmp/final.png",
      userCorrections: [{ source: "text", text: "fix", at: 1 }],
    }));
    const context = baseContext({
      cuaEnabled: true,
      cuaPort: { apps: vi.fn(), overlay: vi.fn(), task },
    });
    const result = await cuaTaskToolHandler(
      {
        action: "run",
        goal: "click save",
        origin: { sessionId: "forged", childSessionId: "forged-child", subagentRole: "evil" },
      },
      context,
    );
    expect(task).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "run",
        goal: "click save",
        origin: { sessionId: "sess-1", turnId: "turn-1", workspaceKey: "C:/proj" },
      }),
    );
    expect((task.mock.calls[0]![0] as { origin: Record<string, unknown> }).origin).not.toHaveProperty(
      "childSessionId",
    );
    const formatted = cuaTaskToolEntry.formatModelContent?.(result) ?? "";
    expect(formatted).toContain("taskId: task-1");
    expect(formatted).toContain("finalImagePath: C:/tmp/final.png");
    expect(formatted).not.toMatch(/base64|data:image/iu);
  });

  it("CuaApps/CuaOverlay 只读直通返回结果", async () => {
    const apps = vi.fn(async () => ({ ok: true, apps: [{ appId: "a", name: "Notepad", pid: 1, windows: [] }] }));
    const overlay = vi.fn(async (command: unknown) => ({ ok: true, command }));
    const context = baseContext({
      cuaEnabled: true,
      cuaPort: { apps, overlay, task: vi.fn() },
    });
    const appsResult = (await cuaAppsToolHandler({ query: "note" }, context)) as { ok: boolean };
    expect(appsResult.ok).toBe(true);
    expect(apps).toHaveBeenCalledWith(expect.objectContaining({ query: "note" }));
    const overlayResult = await cuaOverlayToolEntry.handler(
      { type: "circle", x: 1, y: 2, radius: 3 },
      context,
    );
    expect(overlayResult).toMatchObject({ ok: true });
    expect(overlay).toHaveBeenCalledWith(expect.objectContaining({ type: "circle", x: 1, y: 2, radius: 3 }));
  });
});

describe("CuaTask 权限治理", () => {
  const taskCapability = {
    readOnly: false,
    destructive: true,
    sideEffectScope: "system" as const,
    riskLevel: "high" as const,
    needsApproval: false,
    permission: cuaTaskToolEntry.permission,
  };
  const appsCapability = {
    readOnly: true,
    destructive: false,
    sideEffectScope: "none" as const,
    riskLevel: "low" as const,
    needsApproval: false,
    permission: cuaAppsToolEntry.permission,
  };

  it("isCuaTaskToolName 与 isCuaDriverToolName 统一识别全部 cua_driver 与历史 CuaTask（不拆只读/变更）", () => {
    expect(isCuaTaskToolName("CuaTask")).toBe(true);
    expect(isCuaTaskToolName("mcp__zcode-host__zcode_cua_task")).toBe(true);
    expect(isCuaTaskToolName("Run mcp_zcode-host_zcode_cua_task")).toBe(true);
    expect(isCuaTaskToolName("zcode_cua_task")).toBe(true);
    expect(isCuaTaskToolName("CuaApps")).toBe(false);
    expect(isCuaTaskToolName("zcode_cua_apps")).toBe(false);

    for (const name of [
      "mcp__cua_driver__apps",
      "mcp__cua_driver__computer",
      "mcp_cua_driver_apps",
      "mcp_cua_driver_computer",
      "Run mcp_cua_driver_apps?",
      "Run mcp_cua_driver_computer?",
      "mcp__cua_driver__list_windows",
      "mcp__cua_driver__clipboard_write",
      "mcp__cua_driver__set_window_frame",
      "mcp__cua_driver__run_steps",
    ]) {
      expect(isCuaDriverToolName(name), name).toBe(true);
      expect(isCuaTaskToolName(name), name).toBe(true);
    }
    expect(isCuaDriverToolName("mcp__cua_driver__kill_app")).toBe(false);
    expect(isCuaDriverToolName("mcp__cua_driver__browser")).toBe(false);
    expect(isCuaDriverToolName("apps")).toBe(false);
    expect(isCuaDriverToolName("computer")).toBe(false);
  });

  it("Intent 主会话拒绝 apps / computer / CuaTask；可写 Worker 放行；只读 Worker 被拒绝", () => {
    const service = new PermissionService(defaultPermissionConfig);
    const readOnlyWorkerService = new ReadOnlySubagentPermissionService(service);
    const cuaDriverCap = {
      readOnly: false,
      destructive: false,
      sideEffectScope: "system" as const,
      riskLevel: "medium" as const,
      needsApproval: false,
    };

    for (const toolName of ["mcp__cua_driver__apps", "mcp__cua_driver__computer", "CuaTask"]) {
      const main = service.checkPermission(
        {
          toolName,
          input: {},
          riskLevel: "medium",
          mode: "build",
          governanceMode: "intent",
          runtimeScope: "main",
        },
        toolName === "CuaTask" ? taskCapability : cuaDriverCap,
      );
      expect(main, toolName).toMatchObject({
        decision: "deny",
        ruleId: "mode.intent.cuaRequiresWorkerDispatch",
        reasonCode: "intentCuaRequiresWorkerDispatch",
      });
      expect(main.reason).toContain("zcode_worker_dispatch");

      const worker = service.checkPermission(
        {
          toolName,
          input: {},
          riskLevel: "medium",
          mode: "build",
          governanceMode: "intent",
          runtimeScope: "subagent",
        },
        toolName === "CuaTask" ? taskCapability : cuaDriverCap,
      );
      expect(worker, toolName).toMatchObject({
        decision: "allow",
        ruleId: "mode.intent.cuaTaskWorker",
      });

      const roWorker = readOnlyWorkerService.checkPermission(
        {
          toolName,
          input: {},
          riskLevel: "medium",
          mode: "build",
          governanceMode: "intent",
          runtimeScope: "subagent",
        },
        toolName === "CuaTask" ? taskCapability : cuaDriverCap,
      );
      expect(roWorker, toolName).toMatchObject({
        decision: "deny",
        ruleId: "rule.readOnlySubagent",
      });
    }

    const apps = service.checkPermission(
      {
        toolName: "CuaApps",
        input: {},
        riskLevel: "low",
        mode: "build",
        governanceMode: "intent",
        runtimeScope: "main",
      },
      appsCapability,
    );
    expect(apps).toMatchObject({ decision: "allow" });
  });

  it("Native 执行策略：cua_driver 在 Build/Edit/Guarded/YOLO 预批放行且项目 deny/ask 优先；旧 CuaTask 保持原语义", () => {
    const service = new PermissionService(defaultPermissionConfig);
    const cuaDriverCap = {
      readOnly: false,
      destructive: false,
      sideEffectScope: "system" as const,
      riskLevel: "medium" as const,
      needsApproval: false,
    };
    for (const mode of ["build", "edit", "guarded", "yolo"] as const) {
      for (const toolName of ["mcp__cua_driver__apps", "mcp__cua_driver__computer"]) {
        expect(
          service.checkPermission(
            { toolName, input: {}, riskLevel: "medium", mode, governanceMode: "native", runtimeScope: "main" },
            cuaDriverCap,
          ),
          `${mode}:${toolName}`,
        ).toMatchObject({ decision: "allow", ruleId: "tool.cuaDriver.preapproved" });
      }
    }
    expect(
      service.checkPermission(
        {
          toolName: "mcp__cua_driver__computer",
          input: {},
          riskLevel: "medium",
          mode: "build",
          governanceMode: "native",
          runtimeScope: "main",
        },
        cuaDriverCap,
        { version: 1, deny: [{ toolName: "mcp__cua_driver__computer" }] },
      ),
    ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
    expect(
      service.checkPermission(
        {
          toolName: "mcp__cua_driver__apps",
          input: {},
          riskLevel: "medium",
          mode: "build",
          governanceMode: "native",
          runtimeScope: "main",
        },
        cuaDriverCap,
        { version: 1, ask: [{ toolName: "mcp__cua_driver__apps" }] },
      ),
    ).toMatchObject({ decision: "ask", ruleId: "rule.project.ask" });

    const check = (mode: "build" | "guarded" | "yolo") =>
      service.checkPermission(
        {
          toolName: "CuaTask",
          input: { action: "run", goal: "x" },
          riskLevel: "high",
          mode,
          governanceMode: "native",
          runtimeScope: "main",
        },
        taskCapability,
      );
    expect(check("build")).toMatchObject({ decision: "ask" });
    expect(check("guarded")).toMatchObject({ decision: "allow" });
    expect(check("yolo")).toMatchObject({ decision: "allow" });
    expect(
      service.checkPermission(
        {
          toolName: "CuaApps",
          input: {},
          riskLevel: "low",
          mode: "build",
          governanceMode: "native",
          runtimeScope: "main",
        },
        appsCapability,
      ),
    ).toMatchObject({ decision: "allow" });
  });

  it("external-permission：Antigravity cua_driver（含无参 apps/computer）在 Intent 主会话全拒绝、Native 全预批", () => {
    for (const toolName of ["mcp_cua_driver_apps", "mcp_cua_driver_computer", "Run mcp_cua_driver_apps?"]) {
      const intentMain = evaluateExternalPermission({
        mode: "build",
        governanceMode: "intent",
        toolName,
        input: {},
        kind: "read",
        runtimeScope: "main",
      });
      expect(intentMain, toolName).toMatchObject({
        outcome: "deny",
        ruleId: "mode.intent.cuaRequiresWorkerDispatch",
      });

      const intentWorker = evaluateExternalPermission({
        mode: "build",
        governanceMode: "intent",
        toolName,
        input: {},
        kind: "mcp",
        runtimeScope: "subagent",
      });
      expect(intentWorker, toolName).toMatchObject({
        outcome: "allow",
        ruleId: "mode.intent.cuaTaskWorker",
      });

      for (const mode of ["build", "edit", "guarded", "yolo"] as const) {
        const nativeRes = evaluateExternalPermission({
          mode,
          governanceMode: "native",
          toolName,
          input: {},
          kind: "mcp",
          runtimeScope: "main",
        });
        expect(nativeRes, `${mode}:${toolName}`).toMatchObject({
          outcome: "allow",
          ruleId: "tool.cuaDriver.preapproved",
        });
      }
    }
  });

  it("external-permission：zcode_cua_task 映射 CuaTask 并应用 Intent/Native 策略", () => {
    const intentMain = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "mcp_zcode-host_zcode_cua_task",
      zcodeHostToolName: "zcode_cua_task",
      input: { action: "run", goal: "x" },
      kind: "mcp",
      runtimeScope: "main",
    });
    expect(intentMain).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.cuaRequiresWorkerDispatch",
      reasonCode: "intentCuaRequiresWorkerDispatch",
    });
    expect(intentMain.reason).toContain("zcode_worker_dispatch");

    const intentChild = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "Run mcp_zcode-host_zcode_cua_task",
      zcodeHostToolName: "zcode_cua_task",
      input: { action: "run", goal: "x" },
      kind: "mcp",
      runtimeScope: "subagent",
    });
    expect(intentChild).toMatchObject({ outcome: "allow", ruleId: "mode.intent.cuaTaskWorker" });

    // 无 zcodeHostToolName 时也能从 agy 实机 toolName/title 识别
    const intentByRawName = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "Run mcp_zcode-host_zcode_cua_task",
      input: { action: "run", goal: "x" },
      kind: "mcp",
      runtimeScope: "main",
    });
    expect(intentByRawName).toMatchObject({ outcome: "deny", ruleId: "mode.intent.cuaRequiresWorkerDispatch" });

    const nativeBuild = evaluateExternalPermission({
      mode: "build",
      governanceMode: "native",
      toolName: "mcp_zcode-host_zcode_cua_task",
      zcodeHostToolName: "zcode_cua_task",
      input: { action: "run", goal: "x" },
      kind: "mcp",
      runtimeScope: "main",
    });
    expect(nativeBuild.outcome).toBe("ask");
    const nativeGuarded = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "native",
      toolName: "mcp_zcode-host_zcode_cua_task",
      zcodeHostToolName: "zcode_cua_task",
      input: { action: "run", goal: "x" },
      kind: "mcp",
      runtimeScope: "main",
    });
    expect(nativeGuarded.outcome).toBe("allow");
    const nativeYolo = evaluateExternalPermission({
      mode: "yolo",
      governanceMode: "native",
      toolName: "mcp_zcode-host_zcode_cua_task",
      zcodeHostToolName: "zcode_cua_task",
      input: { action: "run", goal: "x" },
      kind: "mcp",
      runtimeScope: "main",
    });
    expect(nativeYolo.outcome).toBe("allow");
  });

  it("CuaApps/CuaOverlay 外部只读直通（Intent/Native 均放行）", () => {
    for (const tool of ["zcode_cua_apps", "zcode_cua_overlay"]) {
      const result = evaluateExternalPermission({
        mode: "build",
        governanceMode: "intent",
        toolName: `mcp_zcode-host_${tool}`,
        zcodeHostToolName: tool,
        input: {},
        kind: "mcp",
        runtimeScope: "main",
      });
      expect(result.outcome).toBe("allow");
    }
  });
});

describe("cuaEnabled 提示词门控", () => {
  it("cuaEnabled=false 时主会话 Desktop 段与子代理 Notes 省略 CUA 契约文本，字节稳定", () => {
    const disabled = buildDesktopContextContent(false, undefined, false);
    expect(disabled).not.toContain(DESKTOP_CUA_CONTRACT_TEXT);
    expect(buildDesktopContextContent(false, undefined, false)).toBe(disabled);
    expect(buildDesktopContextContent(true, undefined, true)).toContain(DESKTOP_CUA_CONTRACT_TEXT);
    const sectionDisabled = buildDesktopContextSection(false, undefined, false);
    const sectionEnabled = buildDesktopContextSection(false, undefined, true);
    expect(sectionDisabled.content).not.toContain(DESKTOP_CUA_CONTRACT_TEXT);
    expect(sectionEnabled.content).toContain(DESKTOP_CUA_CONTRACT_TEXT);
    expect(buildSubagentCuaNotes(false)).toBe("");
    expect(buildSubagentCuaNotes(true)).toBe(DESKTOP_CUA_CONTRACT_TEXT);
  });
});

