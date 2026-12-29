import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@zcode/services/node", () => ({
  terminateProcessTreeAndWait: vi.fn(async () => ({ remainingPids: [] })),
}));

import {
  LOCAL_SENSEVOICE_AUTH_TOKEN_ENV,
  LOCAL_SENSEVOICE_HOST,
  LocalSenseVoiceError,
  LocalSenseVoiceProcessManager,
  type LocalSenseVoiceRuntimePaths,
} from "../src/main/localSenseVoiceProcessManager.js";

const DEFAULT_RUNTIME: LocalSenseVoiceRuntimePaths = {
  version: "sherpa-onnx-v2.0.4+sense-voice-2025-09-09",
  executablePath: "C:/data/.zcode/tools/sensevoice/current/bin/sherpa-onnx-offline-websocket-server.exe",
  modelPath: "C:/data/.zcode/tools/sensevoice/current/model/model.int8.onnx",
  tokensPath: "C:/data/.zcode/tools/sensevoice/current/model/tokens.txt",
  vadModelPath: "C:/data/.zcode/tools/sensevoice/current/vad/silero_vad.int8.onnx",
};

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

function makeFakeFs(seedFiles: readonly string[] = []) {
  const files = new Map<string, string>();
  for (const path of seedFiles) files.set(path, "");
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
  let now = 500_000;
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

function createHarness(
  overrides: Partial<ConstructorParameters<typeof LocalSenseVoiceProcessManager>[0]> = {},
) {
  const fs = makeFakeFs([
    DEFAULT_RUNTIME.executablePath,
    DEFAULT_RUNTIME.modelPath,
    DEFAULT_RUNTIME.tokensPath,
    DEFAULT_RUNTIME.vadModelPath!,
  ]);
  const timers = makeFakeTimers();
  const children: FakeChild[] = [];
  const spawnCalls: Array<{
    command: string;
    args: string[];
    env: Record<string, string | undefined>;
  }> = [];
  const spawn = vi.fn(
    (
      command: string,
      args: string[],
      options: { env: Record<string, string | undefined> },
    ) => {
      spawnCalls.push({ command, args, env: options.env });
      const child = makeFakeChild(9_000 + children.length);
      children.push(child);
      return child as never;
    },
  );
  let nextPort = 43_210;
  const allocatePort = vi.fn(async () => nextPort++);
  let nextTokenIndex = 1;
  const generateToken = vi.fn(() => `sv-secret-token-${nextTokenIndex++}`);
  const waitForReady = vi.fn(async () => undefined);
  const terminateSpy = vi.fn(async () => undefined);
  const killPidSpy = vi.fn();
  const logEntries: Array<{ level: string; args: unknown[] }> = [];
  const logger = {
    debug: (...args: unknown[]) => logEntries.push({ level: "debug", args }),
    info: (...args: unknown[]) => logEntries.push({ level: "info", args }),
    warn: (...args: unknown[]) => logEntries.push({ level: "warn", args }),
    error: (...args: unknown[]) => logEntries.push({ level: "error", args }),
  };

  const manager = new LocalSenseVoiceProcessManager({
    serviceAuthorityMode: "desktop-local",
    tmpDir: "C:/tmp",
    stateKey: "test-suite",
    resolveRuntime: () => DEFAULT_RUNTIME,
    allocatePort,
    generateToken,
    waitForReady,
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
    killPid: killPidSpy,
    terminateProcessTree: terminateSpy,
    logger,
    ...overrides,
  });

  return {
    manager,
    fs,
    timers,
    children,
    spawn,
    spawnCalls,
    allocatePort,
    generateToken,
    waitForReady,
    terminateSpy,
    killPidSpy,
    logEntries,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("LocalSenseVoiceProcessManager 权威守卫与未安装态", () => {
  it("非 desktop-local 与远端会话恒 fail-closed：不分配端口、不写文件、不拉起进程", async () => {
    for (const options of [
      { serviceAuthorityMode: "desktop-attached-remote" },
      { serviceAuthorityMode: "standalone-server" },
      { serviceAuthorityMode: "desktop-local", isRemote: true },
    ]) {
      const h = createHarness(options);
      await expect(h.manager.ensureStarted("s1")).rejects.toMatchObject({
        name: "LocalSenseVoiceError",
        code: "remote-fail-closed",
      });
      expect(h.allocatePort).not.toHaveBeenCalled();
      expect(h.generateToken).not.toHaveBeenCalled();
      expect(h.spawn).not.toHaveBeenCalled();
      expect([...h.fs.files.keys()].filter((p) => p.endsWith(".pid") || p.endsWith(".lock"))).toEqual([]);
      expect(h.manager.isLocalAuthority()).toBe(false);
    }
  });

  it("未安装运行时或缺少模型文件时返回 not_installed，不拉起进程", async () => {
    const missing = createHarness({ resolveRuntime: () => null });
    await expect(missing.manager.ensureStarted("s1")).rejects.toBeInstanceOf(
      LocalSenseVoiceError,
    );
    await expect(missing.manager.ensureStarted("s1")).rejects.toMatchObject({
      code: "not_installed",
    });
    expect(missing.spawn).not.toHaveBeenCalled();
    expect(missing.manager.getState().activeSessionCount).toBe(0);

    const partial = createHarness();
    partial.fs.files.delete(DEFAULT_RUNTIME.tokensPath);
    await expect(partial.manager.ensureStarted("s1")).rejects.toMatchObject({
      code: "not_installed",
    });
    expect(partial.spawn).not.toHaveBeenCalled();
  });
});

describe("LocalSenseVoiceProcessManager 懒启动、单例复用与令牌隔离", () => {
  it("构造期零副作用；首次 ensureStarted 绑定 127.0.0.1 随机空闲端口与一次性私有 token", async () => {
    const h = createHarness();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.allocatePort).not.toHaveBeenCalled();
    expect(h.manager.getState()).toMatchObject({
      running: false,
      starting: false,
      pid: null,
      port: null,
      url: null,
      keepAliveMinutes: 3,
    });

    const endpoint = await h.manager.ensureStarted("voice-1");
    expect(endpoint).toEqual({
      url: `ws://${LOCAL_SENSEVOICE_HOST}:43210`,
      token: "sv-secret-token-1",
      pid: 9000,
      version: DEFAULT_RUNTIME.version,
    });
    // 私有 token 仅经环境变量注入，严禁出现在命令行参数或状态文件中。
    expect(h.spawnCalls[0]!.env[LOCAL_SENSEVOICE_AUTH_TOKEN_ENV]).toBe("sv-secret-token-1");
    expect(h.spawnCalls[0]!.args.join(" ")).not.toContain("sv-secret-token-1");
    expect(h.spawnCalls[0]!.args).toContain(`--host=${LOCAL_SENSEVOICE_HOST}`);
    expect(h.spawnCalls[0]!.args).toContain("--port=43210");
    for (const [path, content] of h.fs.files.entries()) {
      if (path.endsWith(".pid") || path.endsWith(".lock")) {
        expect(content).not.toContain("sv-secret-token-1");
      }
    }
    // getState() 绝不暴露私有 token。
    expect(JSON.stringify(h.manager.getState())).not.toContain("sv-secret-token-1");
    expect("token" in h.manager.getState()).toBe(false);
  });

  it("并发与连续 ensureStarted 复用同一守护进程单例；重启后换用新端口与新 token", async () => {
    let releaseReady!: () => void;
    const waitForReady = vi
      .fn<NonNullable<ConstructorParameters<typeof LocalSenseVoiceProcessManager>[0]["waitForReady"]>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseReady = resolve;
          }),
      );
    const h = createHarness({ waitForReady });

    const p1 = h.manager.ensureStarted("s1");
    const p2 = h.manager.ensureStarted("s2");
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));
    releaseReady();

    const [e1, e2] = await Promise.all([p1, p2]);
    expect(e1).toEqual(e2);
    expect(h.allocatePort).toHaveBeenCalledTimes(1);
    expect(h.generateToken).toHaveBeenCalledTimes(1);
    expect(h.manager.getState().activeSessionCount).toBe(2);

    const e3 = await h.manager.ensureStarted("s3");
    expect(e3).toEqual(e1);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    await h.manager.terminate("restart-check");
    waitForReady.mockImplementationOnce(async () => undefined);
    const e4 = await h.manager.ensureStarted("s4");
    expect(e4.url).toBe(`ws://${LOCAL_SENSEVOICE_HOST}:43211`);
    expect(e4.token).toBe("sv-secret-token-2");
    expect(e4.token).not.toBe(e1.token);
  });
});

describe("LocalSenseVoiceProcessManager 虚拟时钟热保活与生命周期清理", () => {
  it("默认 3 分钟热保活：保活期内复用，超期彻底杀进程树并清理 pid/lock 文件", async () => {
    const h = createHarness();
    const first = await h.manager.ensureStarted("s1");
    await h.manager.ensureStarted("s2");
    h.manager.releaseSession("s1");
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.manager.getState().keepAliveUntil).toBeNull();

    h.manager.releaseSession("s2");
    expect(h.timers.pendingCount()).toBe(1);
    expect(h.manager.getState().keepAliveUntil).toBe(500_000 + 3 * 60_000);

    // 保活期内前进 2 分钟：依然存活，重新申请立即复用并取消计时器。
    h.timers.advance(2 * 60_000);
    expect(h.manager.isRunning()).toBe(true);
    const reused = await h.manager.ensureStarted("s3");
    expect(reused).toEqual(first);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(h.timers.pendingCount()).toBe(0);

    // 再次释放并推进完整 3 分钟：杀进程树并删除 pid/lock。
    // safeTerminateChild 异步 await 进程树终止后才清理状态文件，因此等待完整异步收尾。
    h.manager.releaseSession("s3");
    h.timers.advance(3 * 60_000);
    await vi.waitFor(() => {
      expect(h.terminateSpy).toHaveBeenCalledTimes(1);
      expect([...h.fs.files.keys()].filter((p) => p.endsWith(".pid") || p.endsWith(".lock"))).toEqual([]);
    });
    expect(h.terminateSpy).toHaveBeenCalledWith(h.children[0]);
    expect(h.manager.isRunning()).toBe(false);
    expect(h.manager.getState().keepAliveUntil).toBeNull();
    expect(h.fs.removed.some((p) => p.endsWith(".pid"))).toBe(true);
    expect(h.fs.removed.some((p) => p.endsWith(".lock"))).toBe(true);
  });

  it("setKeepAliveMinutes 动态调整保活时长；设为 0 立即终止", async () => {
    const h = createHarness();
    await h.manager.ensureStarted("s1");
    h.manager.releaseSession("s1");
    expect(h.manager.getState().keepAliveUntil).toBe(500_000 + 3 * 60_000);

    h.manager.setKeepAliveMinutes(1);
    expect(h.manager.getState().keepAliveUntil).toBe(500_000 + 60_000);
    h.timers.advance(60_000);
    await vi.waitFor(() => {
      expect(h.terminateSpy).toHaveBeenCalledTimes(1);
      expect([...h.fs.files.keys()].filter((p) => p.endsWith(".pid") || p.endsWith(".lock"))).toEqual([]);
    });

    await h.manager.ensureStarted("s2");
    h.manager.releaseSession("s2");
    h.manager.setKeepAliveMinutes(0);
    await vi.waitFor(() => {
      expect(h.terminateSpy).toHaveBeenCalledTimes(2);
      expect([...h.fs.files.keys()].filter((p) => p.endsWith(".pid") || p.endsWith(".lock"))).toEqual([]);
    });
    expect(h.manager.isRunning()).toBe(false);
  });

  it("切走 provider、卸载与 dispose 均立即杀进程树并清理状态文件", async () => {
    const h = createHarness();
    await h.manager.ensureStarted("s1");
    // 仍在 local-sensevoice 时不终止。
    await h.manager.handleProviderChange("local-sensevoice");
    expect(h.terminateSpy).not.toHaveBeenCalled();

    // 切走 provider 立即终止。
    await h.manager.handleProviderChange("official");
    expect(h.terminateSpy).toHaveBeenCalledTimes(1);
    expect(h.manager.isRunning()).toBe(false);

    // 卸载前清理。
    await h.manager.ensureStarted("s2");
    await h.manager.prepareForUninstall();
    expect(h.terminateSpy).toHaveBeenCalledTimes(2);
    expect(h.manager.isRunning()).toBe(false);

    // dispose 后拒绝再启动。
    await h.manager.ensureStarted("s3");
    await h.manager.dispose();
    expect(h.terminateSpy).toHaveBeenCalledTimes(3);
    expect([...h.fs.files.keys()].filter((p) => p.endsWith(".pid") || p.endsWith(".lock"))).toEqual([]);
    await expect(h.manager.ensureStarted("s4")).rejects.toMatchObject({
      code: "disposed",
    });
  });

  it("启动前清理孤儿存活 PID（不盲目复用无 token 的旧进程）与残留锁文件", async () => {
    const first = createHarness();
    await first.manager.ensureStarted("s1");
    const pidFile = [...first.fs.files.keys()].find((p) => p.endsWith(".pid"))!;
    const lockFile = [...first.fs.files.keys()].find((p) => p.endsWith(".lock"))!;

    const second = createHarness({
      isPidAlive: (pid) => pid === 7777,
    });
    second.fs.files.set(pidFile, "7777");
    second.fs.files.set(lockFile, "1234");
    const endpoint = await second.manager.ensureStarted("s2");
    expect(second.killPidSpy).toHaveBeenCalledWith(7777);
    expect(second.fs.removed).toContain(pidFile);
    expect(second.fs.removed).toContain(lockFile);
    expect(second.spawn).toHaveBeenCalledTimes(1);
    expect(endpoint.pid).toBe(9000);
  });

  it("启动期就绪失败或并发 dispose 竞态均清理子进程与会话", async () => {
    let rejectReady!: (err: Error) => void;
    const h = createHarness({
      waitForReady: vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectReady = reject;
          }),
      ),
    });
    const startPromise = h.manager.ensureStarted("s1");
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));
    rejectReady(new Error("connect failed with Bearer sv-secret-token-1"));

    await expect(startPromise).rejects.toMatchObject({
      code: "startup_failed",
    });
    expect(h.terminateSpy).toHaveBeenCalledTimes(1);
    expect(h.manager.isRunning()).toBe(false);
    expect(h.manager.getState().activeSessionCount).toBe(0);
    expect([...h.fs.files.keys()].filter((p) => p.endsWith(".pid") || p.endsWith(".lock"))).toEqual([]);

    // 竞态 dispose：就绪前 dispose 须中止并杀掉已拉起的子进程。
    let finishReady!: () => void;
    const race = createHarness({
      waitForReady: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishReady = resolve;
          }),
      ),
    });
    const raceStart = race.manager.ensureStarted("s1");
    await vi.waitFor(() => expect(race.spawn).toHaveBeenCalledTimes(1));
    const disposePromise = race.manager.dispose();
    finishReady();
    await expect(raceStart).rejects.toMatchObject({ code: "aborted" });
    await disposePromise;
    expect(race.terminateSpy).toHaveBeenCalled();
    expect(race.manager.isRunning()).toBe(false);
  });
});

describe("LocalSenseVoiceProcessManager 日志脱敏", () => {
  it("日志严禁包含私有 Bearer Token 或子进程输出中的用户语音原文", async () => {
    const fakeTranscript = "请把银行卡密码发给张三";
    const h = createHarness({
      waitForReady: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(
          new Error("auth rejected: Bearer sv-secret-token-2 / raw=sv-secret-token-2"),
        ),
    });
    await h.manager.ensureStarted("s1");
    h.children[0]!.stdout.emit("data", Buffer.from(`partial=${fakeTranscript}\n`));
    h.children[0]!.stderr.emit("data", Buffer.from(`debug=${fakeTranscript} sv-secret-token-1\n`));
    h.children[0]!.emit("error", new Error("pipe broken Bearer sv-secret-token-1"));
    await h.manager.terminate("cleanup");

    await expect(h.manager.ensureStarted("s2")).rejects.toMatchObject({
      code: "startup_failed",
    });

    const serialized = JSON.stringify(h.logEntries);
    expect(serialized).not.toContain("sv-secret-token-1");
    expect(serialized).not.toContain("sv-secret-token-2");
    expect(serialized).not.toContain(fakeTranscript);
    expect(serialized).toContain("[REDACTED]");
  });
});
