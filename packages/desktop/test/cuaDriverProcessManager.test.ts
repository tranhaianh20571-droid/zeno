import { EventEmitter } from "node:events";
import { delimiter, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@zcode/services/node", () => ({
  terminateProcessTreeAndWait: vi.fn(async () => ({ remainingPids: [] })),
}));

import { terminateProcessTreeAndWait } from "@zcode/services/node";
import {
  CUA_DRIVER_PATH_ENV,
  CUA_DRIVER_UPSTREAM_EMBEDDED_ENV,
  CUA_DRIVER_UPSTREAM_PERCEPTION_BIN_ENV,
  CuaDriverProcessManager,
  parseUpstreamDoctorJson,
  resolveCuaDriverExecutable,
} from "../src/main/cuaDriverProcessManager.js";

const terminateMock = vi.mocked(terminateProcessTreeAndWait);
const RESOURCES_EXE = join("C:/app/resources", "tools", "cua-driver", "cua-driver.exe");

beforeEach(() => {
  terminateMock.mockClear();
});

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
  stdout: EventEmitter;
  stderr: EventEmitter;
}

function makeFakeChild(pid: number): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.exitCode = null;
  child.killed = false;
  child.kill = vi.fn();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

function makeFakeFs() {
  const files = new Map<string, string>();
  const removed: string[] = [];
  return {
    files,
    removed,
    existsSync: (path: string) => files.has(path),
    readFileSync: (path: string) => {
      const value = files.get(path);
      if (value === undefined) throw new Error("ENOENT");
      return value;
    },
    writeFileSync: (path: string, data: string) => {
      files.set(path, data);
    },
    rmSync: (path: string) => {
      files.delete(path);
      removed.push(path);
    },
    mkdirSync: () => undefined,
  };
}

function makeFakeTimers() {
  let now = 100_000;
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
      for (const [id, timer] of Array.from(timers)) {
        if (timer.fireAt <= now) {
          timers.delete(id);
          timer.callback();
        }
      }
    },
    pendingCount: () => timers.size,
  };
}

function createManager(overrides: Partial<Parameters<typeof CuaDriverProcessManager>[0]> = {}) {
  const fs = makeFakeFs();
  const timers = makeFakeTimers();
  const spawned: Array<{ command: string; args: string[] }> = [];
  const children: FakeChild[] = [];
  const spawn = vi.fn((command: string, args: string[]) => {
    spawned.push({ command, args });
    const child = makeFakeChild(4_000 + children.length);
    children.push(child);
    return child as never;
  });
  const terminateSpy = vi.fn(async () => undefined);
  const manager = new CuaDriverProcessManager({
    platform: "win32",
    env: { PATH: "" },
    resourcesPath: "C:/app/resources",
    serviceAuthorityMode: "desktop-local",
    pipePath: "\\\\.\\pipe\\zcode-cua-driver-test",
    username: "tester",
    tmpDir: "C:/tmp",
    spawn: spawn as never,
    existsSync: fs.existsSync,
    readFileSync: fs.readFileSync,
    writeFileSync: fs.writeFileSync,
    rmSync: fs.rmSync,
    mkdirSync: fs.mkdirSync,
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    isPidAlive: () => false,
    killPid: vi.fn(),
    terminateProcessTree: terminateSpy,
    probeDoctor: vi.fn(async () => ({
      available: true,
      version: "0.9.1",
      checks: { com: true, uia: true, wgc: true, postMessage: true, dpiAwareness: true },
    })),
    ...overrides,
  });
  return { manager, fs, timers, spawned, children, spawn, terminateSpy };
}

describe("cua-driver 路径解析", () => {
  it("按 ZCODE_CUA_DRIVER_PATH → 托管目录 → resources/tools/cua-driver → PATH 顺序解析", () => {
    const dataBaseDir = "C:/data";
    const managedManifest = join(dataBaseDir, ".zcode", "tools", "cua-driver", "installed.json");
    const managedExe = join(
      dataBaseDir,
      ".zcode",
      "tools",
      "cua-driver",
      "versions",
      "0.87.0",
      "cua-driver.exe",
    );
    const files = new Map<string, string>([
      [
        managedManifest,
        JSON.stringify({ toolId: "cua-driver", version: "0.87.0", executablePath: managedExe }),
      ],
      [managedExe, ""],
      [RESOURCES_EXE, ""],
    ]);
    const readFileSync = (p: string) => {
      const value = files.get(p);
      if (value === undefined) throw new Error("ENOENT");
      return value;
    };

    expect(
      resolveCuaDriverExecutable({
        platform: "win32",
        dataBaseDir,
        env: { [CUA_DRIVER_PATH_ENV]: "D:/custom/cua-driver.exe", PATH: "C:/bin" },
        resourcesPath: "C:/app/resources",
        existsSync: () => true,
        readFileSync,
      }),
    ).toEqual({ path: "D:/custom/cua-driver.exe", source: "env" });

    expect(
      resolveCuaDriverExecutable({
        platform: "win32",
        dataBaseDir,
        env: { PATH: "C:/bin" },
        resourcesPath: "C:/app/resources",
        existsSync: (p) => files.has(p),
        readFileSync,
      }),
    ).toEqual({ path: managedExe, source: "managed" });

    // installed.json 指向托管目录外部时必须拒绝（防路径穿越），回退到 resources。
    files.set(
      managedManifest,
      JSON.stringify({
        toolId: "cua-driver",
        version: "0.87.0",
        executablePath: "C:/outside/evil.exe",
      }),
    );
    files.set("C:/outside/evil.exe", "");
    expect(
      resolveCuaDriverExecutable({
        platform: "win32",
        dataBaseDir,
        env: { PATH: "C:/bin" },
        resourcesPath: "C:/app/resources",
        existsSync: (p) => files.has(p),
        readFileSync,
      }).source,
    ).toBe("resources");

    expect(
      resolveCuaDriverExecutable({
        platform: "win32",
        env: { PATH: "C:/bin" },
        resourcesPath: "C:/app/resources",
        existsSync: (p) => p === RESOURCES_EXE,
      }).source,
    ).toBe("resources");

    const pathResolved = resolveCuaDriverExecutable({
      platform: "linux",
      env: { PATH: ["/usr/local/bin", "/opt/zcode/bin"].join(delimiter) },
      existsSync: (p) => p === join("/opt/zcode/bin", "cua-driver"),
    });
    expect(pathResolved).toEqual({ path: join("/opt/zcode/bin", "cua-driver"), source: "path" });
    expect(
      resolveCuaDriverExecutable({ platform: "linux", env: { PATH: "" }, existsSync: () => false }),
    ).toEqual({ source: "none" });
  });
});

describe("parseUpstreamDoctorJson", () => {
  it("解析上游 trycua/cua v0.87.0 doctor --json 输出格式", () => {
    const fixture = JSON.stringify({
      ok: true,
      probes: [
        {
          label: "binary",
          status: "ok",
          message: "cua-driver 0.87.0 (x86_64-windows)",
          detail: "git: abcdef123456\nsha256: 0000",
        },
        {
          label: "interactive session",
          status: "ok",
          message: "session 1 has an attached interactive desktop",
        },
        {
          label: "UI Automation",
          status: "ok",
          message: "CoCreateInstance(CUIAutomation) succeeded",
        },
        { label: "EnumWindows visible", status: "ok", message: "12 windows" },
      ],
      build: { git_sha: "abcdef123456", exe_sha256: "0000" },
    });
    expect(parseUpstreamDoctorJson(fixture)).toEqual({
      available: true,
      status: "ready",
      version: "0.87.0",
      checks: { com: true, uia: true },
    });
  });

  it("解析上游失败探针并拒绝 AGPL 声明", () => {
    const errFixture = JSON.stringify({
      ok: false,
      probes: [{ label: "UI Automation", status: "err", message: "COM init failed" }],
    });
    expect(parseUpstreamDoctorJson(errFixture)).toMatchObject({
      available: false,
      status: "pipe_error",
      checks: { com: false, uia: false },
      reason: "UI Automation: COM init failed",
    });

    const agplFixture = JSON.stringify({
      ok: true,
      agplPerceptionLoaded: true,
    });
    expect(parseUpstreamDoctorJson(agplFixture)).toMatchObject({
      available: false,
      status: "agpl_rejected",
      agplPerceptionLoaded: false,
    });
  });
});

describe("CuaDriverProcessManager 单例复用与守卫", () => {
  it("非 desktop-local / 远端恒 fail-closed，不启动任何子进程", async () => {
    for (const options of [
      { serviceAuthorityMode: "desktop-attached-remote" },
      { serviceAuthorityMode: "standalone-server" },
      { serviceAuthorityMode: "desktop-local", isRemote: true },
    ]) {
      const { manager, spawn, fs } = createManager(options);
      fs.files.set(RESOURCES_EXE, "");
      manager.setSettings({ cuaEnabled: true });
      expect(manager.attach("window-1")).toBe(false);
      expect(manager.ensureStarted()).toBeNull();
      expect(spawn).not.toHaveBeenCalled();
      expect(manager.getState().running).toBe(false);
      const doctor = await manager.doctor();
      expect(doctor).toMatchObject({
        available: false,
        status: "remote_blocked",
        authority: "remote-fail-closed",
        agplPerceptionLoaded: false,
      });
    }
  });

  it("cuaEnabled=false 时 attach/ensureStarted 不启动且 doctor 返回 disabled", async () => {
    const { manager, spawn, fs } = createManager();
    fs.files.set(RESOURCES_EXE, "");
    manager.setSettings({ cuaEnabled: false });
    expect(manager.attach("window-1")).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    const doctor = await manager.doctor();
    expect(doctor).toMatchObject({
      available: false,
      status: "disabled",
      authority: "disabled",
      agplPerceptionLoaded: false,
    });
  });

  it("多窗口 / 多 attachment 复用同一守护进程，注入 CUA_DRIVER_EMBEDDED=1 并剥离 CUA_PERCEPTION_BIN", () => {
    const { manager, fs, spawn, timers } = createManager({
      env: { PATH: "", [CUA_DRIVER_UPSTREAM_PERCEPTION_BIN_ENV]: "C:/agpl/cua-perception.exe" },
    });
    fs.files.set(RESOURCES_EXE, "");
    manager.setSettings({ cuaEnabled: true, cuaKeepAliveMinutes: 3 });
    expect(manager.attach("window-1")).toBe(true);
    expect(manager.attach("window-2")).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]![1]).toEqual([
      "serve",
      "--embedded",
      "--socket",
      "\\\\.\\pipe\\zcode-cua-driver-test",
    ]);
    const spawnEnv = (spawn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env;
    expect(spawnEnv[CUA_DRIVER_UPSTREAM_EMBEDDED_ENV]).toBe("1");
    expect(spawnEnv[CUA_DRIVER_UPSTREAM_PERCEPTION_BIN_ENV]).toBeUndefined();
    expect(manager.getState()).toMatchObject({ running: true, attachmentCount: 2, pid: 4000 });
    manager.detach("window-1");
    expect(timers.pendingCount()).toBe(0);
    manager.detach("window-2");
    expect(timers.pendingCount()).toBe(1);
    expect(manager.getState().keepAliveUntil).toBe(100_000 + 3 * 60_000);
  });

  it("保活虚拟时钟：保活期内复用、超期彻底终止进程树并清理 stale 文件", async () => {
    const { manager, fs, spawn, timers, children, terminateSpy } = createManager();
    fs.files.set(RESOURCES_EXE, "");
    manager.setSettings({ cuaEnabled: true, cuaKeepAliveMinutes: 3 });
    manager.attach("window-1");
    manager.detach("window-1");
    expect(spawn).toHaveBeenCalledTimes(1);
    timers.advance(2 * 60_000);
    expect(manager.getState().running).toBe(true);
    // 保活期内重新 attach 复用同一进程并取消超期计时。
    expect(manager.attach("window-2")).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(timers.pendingCount()).toBe(0);
    manager.detach("window-2");
    timers.advance(3 * 60_000);
    await Promise.resolve();
    expect(terminateSpy).toHaveBeenCalledTimes(1);
    expect(terminateSpy).toHaveBeenCalledWith(children[0]);
    expect(manager.getState().running).toBe(false);
    expect(manager.getState().keepAliveUntil).toBeNull();
    expect([...fs.files.keys()].filter((key) => !key.endsWith(".exe") && !key.endsWith(".yaml"))).toEqual([]);
    expect(fs.removed.some((path) => path.endsWith(".pid"))).toBe(true);
    expect(fs.removed.some((path) => path.endsWith(".lock"))).toBe(true);
  });

  it("keepAlive=0 时最后一个 detach 立即终止；关闭总开关也立即终止", async () => {
    const { manager, fs, timers, terminateSpy } = createManager();
    fs.files.set(RESOURCES_EXE, "");
    manager.setSettings({ cuaEnabled: true, cuaKeepAliveMinutes: 0 });
    manager.attach("window-1");
    manager.detach("window-1");
    await Promise.resolve();
    expect(terminateSpy).toHaveBeenCalledTimes(1);
    expect(timers.pendingCount()).toBe(0);

    manager.attach("window-2");
    manager.setSettings({ cuaEnabled: false });
    await vi.waitFor(() => expect(terminateSpy).toHaveBeenCalledTimes(2));
    expect(manager.getState().running).toBe(false);
  });

  it("启动前清理死进程 stale pid/lock/socket；存活 pid 复用机器级单例", () => {
    const { manager, fs, spawn } = createManager({
      platform: "linux",
      pipePath: "/tmp/zcode-cua-driver-test.sock",
      env: { PATH: "/opt/bin" },
    });
    fs.files.set(join("/opt/bin", "cua-driver"), "");
    // 构造与 pipePath 对应的 stale 状态文件：先启动一次拿到实际路径。
    manager.setSettings({ cuaEnabled: true });
    manager.attach("w1");
    const pidFile = [...fs.files.keys()].find((key) => key.endsWith(".pid"))!;
    const lockFile = [...fs.files.keys()].find((key) => key.endsWith(".lock"))!;
    expect(pidFile).toBeDefined();
    expect(lockFile).toBeDefined();
    const child = manager.getState().pid!;
    // 模拟进程已退出但 pid 文件残留（死 pid）。
    const deadManager = createManager({
      platform: "linux",
      pipePath: "/tmp/zcode-cua-driver-test.sock",
      env: { PATH: "/opt/bin" },
      isPidAlive: () => false,
    });
    deadManager.fs.files.set(join("/opt/bin", "cua-driver"), "");
    deadManager.fs.files.set(pidFile, String(child));
    deadManager.fs.files.set(lockFile, "1");
    deadManager.fs.files.set("/tmp/zcode-cua-driver-test.sock", "");
    deadManager.manager.setSettings({ cuaEnabled: true });
    expect(deadManager.manager.attach("w1")).toBe(true);
    expect(deadManager.spawn).toHaveBeenCalledTimes(1);
    expect(deadManager.fs.removed).toContain(pidFile);
    expect(deadManager.fs.removed).toContain(lockFile);
    expect(deadManager.fs.removed).toContain("/tmp/zcode-cua-driver-test.sock");

    // 存活 pid：复用已有守护进程，不重复 spawn。
    const liveManager = createManager({
      platform: "linux",
      pipePath: "/tmp/zcode-cua-driver-test.sock",
      env: { PATH: "/opt/bin" },
      isPidAlive: (pid) => pid === 7777,
    });
    liveManager.fs.files.set(join("/opt/bin", "cua-driver"), "");
    liveManager.fs.files.set(pidFile, "7777");
    liveManager.manager.setSettings({ cuaEnabled: true });
    expect(liveManager.manager.attach("w1")).toBe(true);
    expect(liveManager.spawn).not.toHaveBeenCalled();
    expect(liveManager.manager.getState()).toMatchObject({ running: true, pid: 7777, reusedPid: true });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("daemon 异常退出时清理状态并允许下次 attach 重新拉起", () => {
    const { manager, fs, spawn, children } = createManager();
    fs.files.set(RESOURCES_EXE, "");
    manager.setSettings({ cuaEnabled: true });
    manager.attach("w1");
    expect(manager.getState().running).toBe(true);
    children[0]!.exitCode = 1;
    children[0]!.emit("exit", 1, null);
    expect(manager.getState().running).toBe(false);
    expect([...fs.files.keys()].filter((key) => !key.endsWith(".exe") && !key.endsWith(".yaml"))).toEqual([]);
    expect(manager.attach("w2")).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("doctor 探活：缺二进制直接返回 status=not_installed（不启动进程也不连 pipe）；强制拒绝 AGPL 声明", async () => {
    const missingProbe = vi.fn();
    const missing = createManager({ probeDoctor: missingProbe });
    missing.manager.setSettings({ cuaEnabled: true });
    const missingDoctor = await missing.manager.doctor();
    expect(missingDoctor).toMatchObject({
      available: false,
      status: "not_installed",
      authority: "desktop-local",
      agplPerceptionLoaded: false,
    });
    expect(missingDoctor.installHint).toBeTruthy();
    expect(missingProbe).not.toHaveBeenCalled();
    expect(missing.spawn).not.toHaveBeenCalled();

    const ok = createManager();
    ok.fs.files.set(RESOURCES_EXE, "");
    ok.manager.setSettings({ cuaEnabled: true });
    await expect(ok.manager.doctor()).resolves.toMatchObject({
      available: true,
      status: "ready",
      version: "0.9.1",
      authority: "desktop-local",
      agplPerceptionLoaded: false,
    });

    const agpl = createManager({
      probeDoctor: vi.fn(async () => ({ available: true, agplPerceptionLoaded: true as never })),
    });
    agpl.fs.files.set(RESOURCES_EXE, "");
    agpl.manager.setSettings({ cuaEnabled: true });
    await expect(agpl.manager.doctor()).resolves.toMatchObject({
      available: false,
      status: "agpl_rejected",
      agplPerceptionLoaded: false,
    });
  });

  it("dispose 彻底终止并清理（应用退出）", async () => {
    const { manager, fs, terminateSpy } = createManager();
    fs.files.set(RESOURCES_EXE, "");
    manager.setSettings({ cuaEnabled: true });
    manager.attach("w1");
    await manager.dispose();
    expect(terminateSpy).toHaveBeenCalled();
    expect(manager.getState().running).toBe(false);
    expect([...fs.files.keys()].filter((key) => !key.endsWith(".exe") && !key.endsWith(".yaml"))).toEqual([]);
  });
});

describe("工单 02：Capability Manifest v3、ensureStarted 代际与活跃调用保活", () => {
  it("ensureStarted 返回 executablePath/socketPath/pipePath/generation，在 standard 模式下仅注入 policy.yaml 并剥离 capabilities.yaml 与 CUA_PERCEPTION_BIN", async () => {
    const { manager, fs, spawn } = createManager({
      env: {
        PATH: "",
        CUA_PERCEPTION_BIN: "C:/agpl/cua-perception.exe",
        CUA_DRIVER_CAPABILITY_MANIFEST_FILE: "C:/stale/capabilities.yaml",
        CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED: "1",
      },
    });
    fs.files.set(RESOURCES_EXE, "");
    manager.setSettings({ cuaEnabled: true, cuaKeepAliveMinutes: 3 });
    expect(manager.getCapabilityManifestPath()).toBeDefined();
    const manifestContent = fs.files.get(manager.getCapabilityManifestPath()!)!;
    expect(manifestContent).toContain("version: 3");
    expect(manifestContent).not.toMatch(/^mode:/mu);
    expect(manifestContent).not.toMatch(/^ask:/mu);
    expect(manifestContent).toContain("allow:");
    expect(manifestContent).not.toMatch(/^\s*-\s*browser/mu);
    expect(manifestContent).not.toContain("parse_visual_regions");
    expect(manifestContent).not.toContain("kill_app");
    expect(manifestContent).toContain("clipboard_write");
    expect(manifestContent).toContain("set_window_frame");
    expect(manifestContent).toContain("end_session");
    const policyPath = manager.getPolicyPath()!;
    const policyContent = fs.files.get(policyPath)!;
    const listedTools = [...policyContent.matchAll(/^\s*-\s*(\S+)\s*$/gmu)].map((m) => m[1]);
    expect(listedTools).toHaveLength(22);
    expect(listedTools).toContain("clipboard_write");
    expect(listedTools).toContain("set_window_frame");
    expect(listedTools).toContain("set_agent_cursor");
    expect(listedTools).toContain("get_agent_cursor_state");
    expect(listedTools).toContain("end_session");

    const started = manager.ensureStarted();
    expect(started).toMatchObject({
      executablePath: RESOURCES_EXE,
      socketPath: "\\\\.\\pipe\\zcode-cua-driver-test",
      pipePath: "\\\\.\\pipe\\zcode-cua-driver-test",
      generation: started!.generation,
    });
    expect(started!.generation).toBeGreaterThan(0);
    expect(manager.ensureStarted()?.generation).toBe(started!.generation);
    const spawnEnv = (spawn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env;
    expect(spawnEnv["CUA_DRIVER_PERMISSION_MODE"]).toBe("standard");
    expect(spawnEnv["CUA_DRIVER_CAPABILITY_MANIFEST_FILE"]).toBeUndefined();
    expect(spawnEnv["CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED"]).toBeUndefined();
    expect(spawnEnv["CUA_DRIVER_POLICY_FILE"]).toContain("policy.yaml");
    expect(spawnEnv["CUA_PERCEPTION_BIN"]).toBeUndefined();
  });

  it("markCallStart 活跃期间禁止空闲回收；最后一次 markCallEnd 后按 keepAlive 计时终止，代际随之递增", async () => {
    const { manager, fs, children, terminateSpy } = createManager();
    fs.files.set(RESOURCES_EXE, "");
    manager.setSettings({ cuaEnabled: true, cuaKeepAliveMinutes: 3 });
    const first = manager.ensureStarted()!;
    expect(manager.markCallStart()).toBe(true);
    expect(manager.markCallStart()).toBe(true);
    manager.detach("unused");
    // 模拟外部直接推进时间但无 timer 触发（或提前触发）
    manager.markCallEnd();
    expect(manager.getState().keepAliveUntil).toBeNull();
    manager.markCallEnd();
    expect(manager.getState().keepAliveUntil).toBe(100_000 + 3 * 60_000);
    await manager.terminate("manual-stop");
    expect(manager.getState().running).toBe(false);
    expect(terminateSpy).toHaveBeenCalledWith(children[0]);

    manager.setSettings({ cuaKeepAliveMinutes: 0 });
    const second = manager.ensureStarted()!;
    expect(second.generation).toBeGreaterThan(first.generation);
    expect(manager.markCallStart()).toBe(true);
    expect(manager.markCallEnd()).toBeUndefined();
    expect(manager.getState().keepAliveUntil).toBeNull();
  });

  it("守护进程异常退出后 isRunning=false 且 generation 更新，下次可重新拉起", () => {
    const { manager, fs, children, spawn } = createManager();
    fs.files.set(RESOURCES_EXE, "");
    manager.setSettings({ cuaEnabled: true });
    const first = manager.ensureStarted()!;
    children[0]!.exitCode = 1;
    children[0]!.emit("exit", 1, null);
    expect(manager.isRunning()).toBe(false);
    expect(manager.getState().generation).not.toBe(first.generation);
    const restarted = manager.ensureStarted()!;
    expect(restarted.generation).toBeGreaterThan(first.generation);
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});
